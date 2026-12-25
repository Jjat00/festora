"use server";

import { prisma } from "@/lib/prisma";
import { canAccessProject } from "@/lib/selection";
import { STALE_QUEUED_MINUTES, processPhoto } from "@/lib/ai/embedding-jobs";

/**
 * Retorna el progreso de generación de embeddings de un proyecto.
 * Procesa 1 foto PENDING sincrónicamente en cada llamada — garantizado
 * en Vercel Hobby (sin cron por minuto ni after()). El polling del
 * cliente sigue llamando hasta terminar todas.
 */
export async function getEmbeddingProgress(
  projectId: string,
): Promise<{ done: number; total: number; failed: number }> {
  if (!(await canAccessProject(projectId))) throw new Error("Not authorized");

  // Rescatar QUEUED stuck (dispatcher anterior murió)
  const staleThreshold = new Date(Date.now() - STALE_QUEUED_MINUTES * 60 * 1000);
  await prisma.photo.updateMany({
    where: {
      projectId,
      embeddingStatus: "QUEUED",
      OR: [
        { embeddingUpdatedAt: null },
        { embeddingUpdatedAt: { lt: staleThreshold } },
      ],
    },
    data: { embeddingStatus: "PENDING" },
  });

  // Buscar 1 foto PENDING para procesar en este ciclo
  const nextPhoto = await prisma.photo.findFirst({
    where: { projectId, embeddingStatus: "PENDING" },
    select: { id: true, objectKey: true, thumbnailKey: true },
  });

  // Procesar 1 foto sincrónicamente
  if (nextPhoto) {
    await processPhoto(nextPhoto);
  }

  // Contar estados después de procesar
  const groups = await prisma.photo.groupBy({
    by: ["embeddingStatus"],
    where: { projectId },
    _count: true,
  });

  let done = 0;
  let failed = 0;
  let total = 0;
  for (const g of groups) {
    total += g._count;
    if (g.embeddingStatus === "DONE") done = g._count;
    if (g.embeddingStatus === "FAILED") failed = g._count;
  }

  return { done, total, failed };
}
