import sharp from "sharp";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import {
  deleteObjectsReport,
  getObjectBuffer,
  getPreviewKey,
  headObject,
  listObjectsPage,
  previewFailureKey,
  putObject,
} from "@/lib/r2";
import { PREVIEW_MAX_SIZE } from "@/lib/constants";

// El sharp del servidor no decodifica HEIC: esas fotos muestran la miniatura
// hasta que el navegador del fotógrafo suba su vista previa.
const UNSUPPORTED = /\.(heic|heif)$/i;
// Tope de decodificación: un original de 20 MB anda por los 50 MP
const MAX_INPUT_PIXELS = 120_000_000;
// Generaciones simultáneas en todo el sistema (cada una retiene un original
// en memoria y una conexión a la base mientras dura)
const GENERATION_SLOTS = 3;
// Espacios de nombres para los candados de transacción (int, int)
const LOCK_PHOTO = 0x46_50_01; // por foto: generar y borrar nunca se cruzan
const LOCK_SLOT = 0x46_50_02; // cupos globales
const LOCK_PROJECT = 0x46_50_03; // por proyecto: compartido al generar, exclusivo al borrar el proyecto
// La transacción vence a los 50 s; todo lo externo se corta antes, a los 40,
// para que nada se publique cuando el candado ya se soltó.
const TX_TIMEOUT_MS = 50_000;
const WORK_BUDGET_MS = 40_000;

/** Genera la vista previa WebP de un original. */
export async function renderPreview(original: Buffer): Promise<Buffer> {
  return sharp(original, { limitInputPixels: MAX_INPUT_PIXELS, failOn: "error" })
    .rotate() // aplica la orientación EXIF
    .resize({
      width: PREVIEW_MAX_SIZE,
      height: PREVIEW_MAX_SIZE,
      fit: "inside",
      withoutEnlargement: true,
    })
    .webp({ quality: 80 })
    .toBuffer();
}

async function tryLock(tx: Prisma.TransactionClient, namespace: number, key: number | string) {
  const rows =
    typeof key === "number"
      ? await tx.$queryRaw<{ ok: boolean }[]>`SELECT pg_try_advisory_xact_lock(${namespace}::int, ${key}::int) AS ok`
      : await tx.$queryRaw<{ ok: boolean }[]>`SELECT pg_try_advisory_xact_lock(${namespace}::int, hashtext(${key})) AS ok`;
  return rows[0]?.ok === true;
}

/**
 * Toma (esperando) el candado de cada foto que se va a borrar, el mismo que
 * usa la generación de la vista previa: mientras el borrado no termine, nadie
 * puede escribir una vista previa de esas fotos, y una generación en curso
 * termina antes de que el borrado empiece.
 */
export async function lockPhotosForDeletion(tx: Prisma.TransactionClient, objectKeys: string[]) {
  const keys = objectKeys.map(getPreviewKey).filter((k): k is string => Boolean(k));
  if (keys.length === 0) return;
  // El candado real es hashtext(clave): se calcula en la base, se quitan los
  // repetidos y se toman en orden numérico. Ordenar el texto no basta, porque
  // dos claves distintas pueden compartir hash y cruzar el orden entre borrados.
  const rows = await tx.$queryRaw<{ h: number }[]>`
    SELECT DISTINCT hashtext(k) AS h FROM unnest(${keys}::text[]) AS k ORDER BY h`;
  for (const { h } of rows) {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(${LOCK_PHOTO}::int, ${h}::int)::text AS locked`;
  }
}

/**
 * Toma (esperando) el candado exclusivo del proyecto antes de borrarlo. Cada
 * generación de vista previa tiene el mismo candado en modo compartido: el
 * borrado espera a que terminen las que están en curso, y las que empiecen
 * después ya no encuentran la foto y no escriben nada.
 */
export async function lockProjectForDeletion(tx: Prisma.TransactionClient, projectId: string) {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(${LOCK_PROJECT}::int, hashtext(${projectId}))::text AS locked`;
}

// Avisos de escrituras del servidor, fuera de las carpetas de los usuarios
const PENDING_PREFIX = "_pending/previews/";
// Pasado este tiempo cualquier escritura en vuelo ya se resolvió en R2
const PENDING_SETTLE_MS = 60 * 60 * 1000;

/**
 * Aviso propio de cada intento (`_pending/previews/{previewKey}/{intento}`):
 * nunca se sobrescribe, y un intento solo borra el suyo, así que el éxito de
 * uno no hace olvidar la escritura en duda de otro.
 */
function newPendingKey(previewKey: string) {
  return `${PENDING_PREFIX}${previewKey}/${Date.now()}-${crypto.randomUUID()}`;
}

/**
 * Busca la foto dueña de un original sin pasarse del presupuesto: la consulta
 * corre con `statement_timeout`, así que la base la corta de verdad. Devuelve
 * undefined si no hubo respuesta a tiempo.
 */
async function findPhotoBounded(
  projectId: string,
  base: string,
  budget: AbortSignal
): Promise<{ objectKey: string } | null | undefined> {
  if (budget.aborted) return undefined;
  try {
    return await prisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe("SET LOCAL statement_timeout = 5000");
        return tx.photo.findFirst({
          where: { projectId, OR: [{ objectKey: base }, { objectKey: { startsWith: `${base}.` } }] },
          select: { objectKey: true },
        });
      },
      { maxWait: 3_000, timeout: 6_000 }
    );
  } catch {
    return undefined;
  }
}

/**
 * Revisa los avisos de escrituras de vistas previas que quedaron en duda.
 * Si la foto ya no existe, borra la vista previa y su marca de fallo; en
 * cualquier caso, quita el aviso cuando ya no hace falta. Solo mira avisos con
 * más de una hora, cuando ninguna escritura sigue en vuelo, y nunca toca lo
 * que sube el navegador del fotógrafo (esas subidas no dejan aviso). Lo que
 * no termine dentro del presupuesto queda para la siguiente ejecución, y como
 * los avisos resueltos se borran, cada ejecución avanza.
 */
export async function reconcilePendingPreviews(
  budgetMs = 40_000
): Promise<{ resolved: number; orphansDeleted: number; pending: number }> {
  const budget = AbortSignal.timeout(budgetMs);
  const cutoff = Date.now() - PENDING_SETTLE_MS;
  let resolved = 0;
  let orphansDeleted = 0;
  let pending = 0;
  let token: string | undefined;
  try {
    do {
      const page = await listObjectsPage(PENDING_PREFIX, token, budget);
      token = page.next;
      for (const marker of page.objects) {
        if (budget.aborted) return { resolved, orphansDeleted, pending: pending + 1 };
        const match = /^([^/]+)\/([^/]+)\/previews\/([^/]+)\.webp\/[^/]+$/.exec(
          marker.key.slice(PENDING_PREFIX.length)
        );
        // Cada aviso es único y nunca se reescribe: su fecha es la de su intento
        if (!match || !marker.lastModified || marker.lastModified.getTime() > cutoff) {
          pending++;
          continue;
        }
        const [, userId, projectId, uuid] = match;
        const previewKey = `${userId}/${projectId}/previews/${uuid}.webp`;
        const base = `${userId}/${projectId}/originals/${uuid}`;
        const photo = await findPhotoBounded(projectId, base, budget);
        if (photo === undefined) {
          pending++; // sin respuesta de la base a tiempo: el aviso queda
          continue;
        }
        const own = photo !== null && getPreviewKey(photo.objectKey) === previewKey;
        if (!own) {
          const failed = await deleteObjectsReport([previewKey, previewFailureKey(previewKey)], budget);
          if (failed.size > 0) {
            pending++;
            continue; // el aviso queda para reintentar
          }
          orphansDeleted++;
        }
        const failed = await deleteObjectsReport([marker.key], budget);
        if (failed.size > 0) pending++;
        else resolved++;
      }
    } while (token && !budget.aborted);
  } catch (error) {
    // Presupuesto agotado o R2 caído: lo pendiente sigue en sus avisos
    if (!budget.aborted) throw error;
  }
  return { resolved, orphansDeleted, pending };
}

/**
 * Devuelve la clave de la vista previa de la foto, generándola si falta (fotos
 * anteriores a la vista previa, de invitados o cuya subida falló). Null si no
 * está disponible ahora: no se puede generar, otra petición la está generando
 * o se acabaron los cupos. Quien llama muestra entonces la miniatura, nunca el
 * original.
 */
export async function ensurePreview(photo: {
  id: string;
  projectId: string;
  objectKey: string;
}): Promise<string | null> {
  const previewKey = getPreviewKey(photo.objectKey);
  if (!previewKey) return null;
  if (await headObject(previewKey)) return previewKey;
  if (UNSUPPORTED.test(photo.objectKey)) return null;
  const failureKey = previewFailureKey(previewKey);
  if (await headObject(failureKey)) return null;

  const budget = AbortSignal.timeout(WORK_BUDGET_MS);
  let wrote = false;
  let ready = false;
  try {
    ready = await prisma.$transaction(
      async (tx) => {
        // Candados de transacción: se sueltan solos al terminar, aunque la función muera
        if (!(await tryLock(tx, LOCK_PHOTO, previewKey))) return false;
        const [projectLock] = await tx.$queryRaw<{ ok: boolean }[]>`
          SELECT pg_try_advisory_xact_lock_shared(${LOCK_PROJECT}::int, hashtext(${photo.projectId})) AS ok`;
        if (projectLock?.ok !== true) return false; // el proyecto se está borrando
        let slot = false;
        for (let i = 0; i < GENERATION_SLOTS && !slot; i++) slot = await tryLock(tx, LOCK_SLOT, i);
        if (!slot) return false;

        // Con el candado tomado: la foto sigue ahí y nadie la generó o la marcó mientras tanto
        const exists = await tx.photo.findUnique({ where: { id: photo.id }, select: { id: true } });
        if (!exists) return false;
        if (await headObject(previewKey)) return true;
        if (await headObject(failureKey)) return false;

        const original = await getObjectBuffer(photo.objectKey, budget);
        if (!original || budget.aborted) return false;
        let preview: Buffer | null;
        try {
          preview = await renderPreview(original);
        } catch {
          preview = null; // archivo que sharp no entiende
        }
        if (budget.aborted) return false;
        // Aviso durable ANTES de escribir: si la escritura queda en duda (se
        // cortó, la función murió), R2 podría confirmarla más tarde, incluso
        // después de un borrado. reconcilePendingPreviews revisa estos avisos.
        const marker = newPendingKey(previewKey);
        await putObject(marker, Buffer.alloc(0), "text/plain", budget);
        wrote = true;
        if (preview) {
          await putObject(previewKey, preview, "image/webp", budget);
        } else {
          // Marca para no reintentar el original ilegible en cada visita
          await putObject(failureKey, Buffer.alloc(0), "text/plain", budget);
        }
        // Escritura confirmada: el aviso sobra (si no se borra, el barrido lo quita)
        await deleteObjectsReport([marker]).catch(() => {});
        return preview !== null;
      },
      { maxWait: 2_000, timeout: TX_TIMEOUT_MS }
    );
  } catch {
    ready = false;
  } finally {
    // Con los candados, borrar la foto o el proyecto espera a que esta
    // generación termine. Si aun así la foto ya no está, se limpia aquí; lo
    // que R2 confirme más tarde lo recoge reconcilePendingPreviews por su aviso.
    if (wrote) {
      const stillThere = await prisma.photo
        .findUnique({ where: { id: photo.id }, select: { id: true } })
        .catch(() => null);
      if (!stillThere) {
        const failed = await deleteObjectsReport([previewKey, failureKey]).catch(
          () => new Set([previewKey, failureKey])
        );
        if (failed.size > 0) console.error("[preview] No se pudo limpiar tras borrar la foto:", [...failed]);
        ready = false;
      }
    }
  }
  return ready ? previewKey : null;
}
