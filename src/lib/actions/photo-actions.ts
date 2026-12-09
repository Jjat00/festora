"use server";

import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { deleteObjectsReport, photoObjectKeys } from "@/lib/r2";
import { lockPhotosForDeletion } from "@/lib/preview";
import { DEFAULT_STORAGE_LIMIT } from "@/lib/constants";
import type { ConfirmUploadInput } from "@/lib/types";
import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { dispatchPhotoAnalysis, generateAlbumSuggestions } from "@/lib/actions/ai-actions";
import { dispatchEmbeddingGeneration } from "@/lib/actions/embedding-actions";
import { lockOwner, ownerUsage } from "@/lib/guest-upload";

async function getAuthenticatedUserId(): Promise<string> {
  const session = await auth();
  if (!session?.user?.id) throw new Error("Not authenticated");
  return session.user.id;
}

export async function confirmUpload(
  projectId: string,
  uploads: ConfirmUploadInput[]
) {
  const userId = await getAuthenticatedUserId();

  // Verify project ownership
  const project = await prisma.project.findUnique({
    where: { id: projectId, userId },
    select: { id: true },
  });
  if (!project) throw new Error("Project not found");

  // Comprobar cuota e insertar bajo el mismo lock que las subidas de invitados:
  // así dos confirmaciones simultáneas no pueden pasarse juntas del límite.
  const photos = await prisma.$transaction(async (tx) => {
    await lockOwner(tx, userId);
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
        where: { id },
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
