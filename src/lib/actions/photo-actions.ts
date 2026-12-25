"use server";

import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { deleteObjectsReport, getObjectSize, photoObjectKeys } from "@/lib/r2";
import { lockPhotosForDeletion } from "@/lib/preview";
import { DEFAULT_STORAGE_LIMIT, MAX_FILE_SIZE } from "@/lib/constants";
import type { ConfirmUploadInput } from "@/lib/types";
import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { dispatchPhotoAnalysis, generateAlbumSuggestions } from "@/lib/ai/photo-analysis";
import { dispatchEmbeddingGeneration } from "@/lib/ai/embedding-jobs";
import { lockOwner, ownerUsage } from "@/lib/guest-upload";

async function getAuthenticatedUserId(): Promise<string> {
  const session = await auth();
  if (!session?.user?.id) throw new Error("Not authenticated");
  return session.user.id;
}

const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const SIZE_CHECK_CONCURRENCY = 20;

/**
 * Las claves que confirma el navegador tienen que ser las que emitió presign
 * para este usuario y proyecto, con la miniatura de la misma foto. Sin esto,
 * una cuenta podía registrar como suya la foto de otro y leerla o borrarla.
 */
function assertOwnUploads(userId: string, projectId: string, uploads: ConfirmUploadInput[]) {
  if (!Array.isArray(uploads)) throw new Error("Invalid upload");
  const base = `${userId}/${projectId}/`;
  const seen = new Set<string>();
  for (const u of uploads) {
    if (typeof u?.objectKey !== "string" || !u.objectKey.startsWith(`${base}originals/`)) {
      throw new Error("Invalid upload");
    }
    const id = new RegExp(`^(${UUID})\\.[^/]+$`).exec(u.objectKey.slice(`${base}originals/`.length))?.[1];
    if (!id || u.thumbnailKey !== `${base}thumbnails/${id}.webp` || seen.has(id)) {
      throw new Error("Invalid upload");
    }
    if (!Number.isInteger(u.size) || u.size < 0 || u.size > MAX_FILE_SIZE) throw new Error("Invalid upload");
    seen.add(id);
  }
}

/** Tamaño medido en R2, para que la cuota no dependa de lo que diga el navegador. */
async function withRealSizes(uploads: ConfirmUploadInput[]): Promise<ConfirmUploadInput[]> {
  const measured: ConfirmUploadInput[] = [];
  for (let i = 0; i < uploads.length; i += SIZE_CHECK_CONCURRENCY) {
    measured.push(
      ...(await Promise.all(
        uploads.slice(i, i + SIZE_CHECK_CONCURRENCY).map(async (u) => ({
          ...u,
          size: (await getObjectSize(u.objectKey)) ?? u.size,
        }))
      ))
    );
  }
  return measured;
}

export async function confirmUpload(
  projectId: string,
  input: ConfirmUploadInput[]
) {
  const userId = await getAuthenticatedUserId();

  // Verify project ownership
  const project = await prisma.project.findUnique({
    where: { id: projectId, userId },
    select: { id: true },
  });
  if (!project) throw new Error("Project not found");

  assertOwnUploads(userId, projectId, input);
  const measured = await withRealSizes(input);

  // Comprobar cuota e insertar bajo el mismo lock que las subidas de invitados:
  // así dos confirmaciones simultáneas no pueden pasarse juntas del límite.
  const photos = await prisma.$transaction(async (tx) => {
    await lockOwner(tx, userId);
    // Una clave ya registrada no se registra dos veces: borrar una copia
    // dejaría a la otra sin archivo. Se omite en vez de fallar para que el
    // navegador pueda repetir la confirmación si se le cortó la respuesta.
    const registered = new Set(
      (
        await tx.photo.findMany({
          where: { projectId, objectKey: { in: measured.map((u) => u.objectKey) } },
          select: { objectKey: true },
        })
      ).map((p) => p.objectKey)
    );
    const uploads = measured.filter((u) => !registered.has(u.objectKey));
    if (uploads.length === 0) return [];

    const user = await tx.user.findUnique({
      where: { id: userId },
      select: { storageLimit: true },
    });
    const storageLimit = Number(user?.storageLimit ?? DEFAULT_STORAGE_LIMIT);
    const currentUsage = await ownerUsage(tx, userId);
    const uploadSize = uploads.reduce((sum, u) => sum + u.size, 0);

    if (currentUsage + uploadSize > storageLimit) {
      throw new Error("STORAGE_LIMIT_EXCEEDED");
    }

    // Get current max order
    const lastPhoto = await tx.photo.findFirst({
      where: { projectId },
      orderBy: { order: "desc" },
      select: { order: true },
    });
    const startOrder = (lastPhoto?.order ?? -1) + 1;

    return tx.photo.createManyAndReturn({
      data: uploads.map((upload, index) => ({
        projectId,
        objectKey: upload.objectKey,
        thumbnailKey: upload.thumbnailKey,
        originalFilename: upload.originalFilename,
        order: startOrder + index,
        width: upload.width,
        height: upload.height,
        size: upload.size,
      })),
    });
  });

  // Disparar generación de embeddings en background (independiente del análisis AI)
  after(() =>
    dispatchEmbeddingGeneration(
      photos.map((p) => ({
        id: p.id,
        objectKey: p.objectKey,
        thumbnailKey: p.thumbnailKey,
      })),
    ),
  );

  revalidatePath(`/projects/${projectId}/photos`);

  return { photos };
}

/**
 * Borra los archivos de las fotos en R2 y, solo de las que quedaron sin
 * archivos, la fila. Si R2 no pudo borrar algo, la foto sigue en la lista y se
 * puede volver a intentar: así nada queda en el bucket sin quién lo reclame.
 * Todo ocurre con el candado de cada foto tomado, el mismo de la generación de
 * vistas previas, así que ninguna se escribe a mitad del borrado.
 * Devuelve cuántas fotos no se pudieron borrar del todo.
 */
async function removePhotos(photos: { id: string; objectKey: string; thumbnailKey: string | null }[]) {
  return prisma.$transaction(
    async (tx) => {
      await lockPhotosForDeletion(tx, photos.map((p) => p.objectKey));
      const failed = await deleteObjectsReport(photos.flatMap(photoObjectKeys));
      const clean = photos.filter((p) => photoObjectKeys(p).every((k) => !failed.has(k)));
      if (clean.length > 0) {
        await tx.photo.deleteMany({ where: { id: { in: clean.map((p) => p.id) } } });
      }
      return photos.length - clean.length;
    },
    { maxWait: 10_000, timeout: 120_000 }
  );
}

const PARTIAL_DELETE_ERROR = "No se pudieron borrar todos los archivos. Inténtalo de nuevo.";

export async function deletePhoto(photoId: string) {
  const userId = await getAuthenticatedUserId();

  const photo = await prisma.photo.findFirst({
    where: { id: photoId, project: { userId } },
    select: { id: true, projectId: true, objectKey: true, thumbnailKey: true },
  });
  if (!photo) throw new Error("Photo not found");

  const pending = await removePhotos([photo]);
  revalidatePath(`/projects/${photo.projectId}/photos`);
  if (pending > 0) throw new Error(PARTIAL_DELETE_ERROR);
}

export async function deletePhotos(photoIds: string[], projectId: string) {
  const userId = await getAuthenticatedUserId();

  const photos = await prisma.photo.findMany({
    where: { id: { in: photoIds }, project: { userId, id: projectId } },
    select: { id: true, objectKey: true, thumbnailKey: true },
  });
  if (photos.length === 0) return;

  const pending = await removePhotos(photos);
  revalidatePath(`/projects/${projectId}/photos`);
  if (pending > 0) throw new Error(PARTIAL_DELETE_ERROR);
}

export async function reorderPhotos(projectId: string, photoIds: string[]) {
  const userId = await getAuthenticatedUserId();

  // Verify project ownership
  const project = await prisma.project.findUnique({
    where: { id: projectId, userId },
    select: { id: true },
  });
  if (!project) throw new Error("Project not found");

  await prisma.$transaction(
    photoIds.map((id, index) =>
      prisma.photo.update({
        where: { id, projectId },
        data: { order: index },
      })
    )
  );

  revalidatePath(`/projects/${projectId}/photos`);
}

/**
 * Dispara el análisis IA de las fotos pendientes de un proyecto.
 * Llamado manualmente desde el dashboard (botón con confirmación).
 * Solo procesa fotos con aiStatus PENDING o FAILED.
 */
export async function triggerProjectAnalysis(projectId: string): Promise<{ queued: number }> {
  const userId = await getAuthenticatedUserId();

  const project = await prisma.project.findUnique({
    where: { id: projectId, userId },
    select: { id: true },
  });
  if (!project) throw new Error("Project not found");

  const photos = await prisma.photo.findMany({
    where: { projectId, aiStatus: { in: ["PENDING", "FAILED"] } },
    select: { id: true, objectKey: true, thumbnailKey: true },
  });

  if (photos.length === 0) return { queued: 0 };

  after(() => dispatchPhotoAnalysis(photos));

  revalidatePath(`/projects/${projectId}/photos`);
  return { queued: photos.length };
}

/**
 * Resetea fotos QUEUED atascadas (el proceso after() murió) y relanza el análisis.
 * Marca las QUEUED como FAILED, luego triggerProjectAnalysis las recoge.
 */
export async function restartStalledAnalysis(projectId: string): Promise<{ queued: number }> {
  const userId = await getAuthenticatedUserId();

  const project = await prisma.project.findUnique({
    where: { id: projectId, userId },
    select: { id: true },
  });
  if (!project) throw new Error("Project not found");

  // Reset QUEUED → FAILED so triggerProjectAnalysis picks them up
  await prisma.photo.updateMany({
    where: { projectId, aiStatus: "QUEUED" },
    data: { aiStatus: "FAILED" },
  });

  // Now trigger normally (picks up PENDING + FAILED)
  const photos = await prisma.photo.findMany({
    where: { projectId, aiStatus: { in: ["PENDING", "FAILED"] } },
    select: { id: true, objectKey: true, thumbnailKey: true },
  });

  if (photos.length === 0) return { queued: 0 };

  after(() => dispatchPhotoAnalysis(photos));

  revalidatePath(`/projects/${projectId}/photos`);
  return { queued: photos.length };
}

/**
 * Genera álbumes sugeridos a partir de las categorías de IA.
 * Requiere que las fotos ya hayan sido analizadas.
 */
export async function triggerAlbumGeneration(projectId: string): Promise<{ albums: number }> {
  const userId = await getAuthenticatedUserId();

  const project = await prisma.project.findUnique({
    where: { id: projectId, userId },
    select: { id: true },
  });
  if (!project) throw new Error("Project not found");

  const result = await generateAlbumSuggestions(projectId);

  revalidatePath(`/projects/${projectId}/albums`);
  return result;
}

export async function getProjectPhotos(projectId: string) {
  const userId = await getAuthenticatedUserId();

  const project = await prisma.project.findUnique({
    where: { id: projectId, userId },
    select: { id: true },
  });
  if (!project) throw new Error("Project not found");

  return prisma.photo.findMany({
    where: { projectId },
    include: { selection: { select: { id: true } } },
    orderBy: { order: "asc" },
  });
}
