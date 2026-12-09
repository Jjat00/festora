"use server";

import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { canAccessGallery, selectionsLocked, setPhotoSelection } from "@/lib/selection";

/**
 * Favorita desde el panel del fotógrafo: solo el dueño del proyecto. La galería
 * pública usa PUT /api/g/[slug]/selection, que reintenta con mala señal.
 */
export async function toggleSelection(projectId: string, photoId: string) {
  const session = await auth();
  if (!session?.user?.id) throw new Error("Not authenticated");

  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { id: true, userId: true, status: true, selectionDeadline: true },
  });
  if (!project || project.userId !== session.user.id) throw new Error("Project not found");
  if (selectionsLocked(project)) throw new Error("Selections are locked");

  const photo = await prisma.photo.findFirst({
    where: { id: photoId, projectId },
    select: { id: true, selection: { select: { id: true } } },
  });
  if (!photo) throw new Error("Photo not found");

  const selected = photo.selection === null;
  await setPhotoSelection(projectId, photoId, selected);
  const totalSelected = await prisma.selection.count({ where: { projectId } });
  return { selected, totalSelected };
}

export async function computeSmartOrder(projectId: string): Promise<string[]> {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { slug: true, pin: true, userId: true, status: true },
  });
  if (!project || project.status === "ARCHIVED" || !(await canAccessGallery(project))) {
    return [];
  }

  // Get selected photos with IA fields
  const selectedPhotos = await prisma.photo.findMany({
    where: {
      projectId,
      selection: { isNot: null },
    },
    select: {
      id: true,
      llmTags: true,
      llmCategory: true,
      emotionValence: true,
      compositeScore: true,
    },
  });

  // Get non-selected photos with IA fields
  const unselectedPhotos = await prisma.photo.findMany({
    where: {
      projectId,
      selection: null,
    },
    select: {
      id: true,
      order: true,
      llmTags: true,
      llmCategory: true,
      emotionValence: true,
      compositeScore: true,
      llmDiscardReason: true,
    },
    orderBy: { order: "asc" },
  });

  if (selectedPhotos.length < 5) {
    // Not enough signal — return all photos in original order
    const allPhotos = await prisma.photo.findMany({
      where: { projectId },
      select: { id: true },
      orderBy: { order: "asc" },
    });
    return allPhotos.map((p) => p.id);
  }

  // Build preference profile
  const tagFrequency = new Map<string, number>();
  const categoryFrequency = new Map<string, number>();
  let valenceSum = 0;
  let valenceCount = 0;
  let scoreSum = 0;
  let scoreCount = 0;

  for (const photo of selectedPhotos) {
    for (const tag of photo.llmTags) {
      tagFrequency.set(tag, (tagFrequency.get(tag) ?? 0) + 1);
    }
    if (photo.llmCategory) {
      categoryFrequency.set(
        photo.llmCategory,
        (categoryFrequency.get(photo.llmCategory) ?? 0) + 1
      );
    }
    if (photo.emotionValence !== null) {
      valenceSum += photo.emotionValence;
      valenceCount++;
    }
    if (photo.compositeScore !== null) {
      scoreSum += photo.compositeScore;
      scoreCount++;
    }
  }

  const avgValence = valenceCount > 0 ? valenceSum / valenceCount : null;
  const avgScore = scoreCount > 0 ? scoreSum / scoreCount : 50;

  // Score each unselected photo
  const scored = unselectedPhotos.map((photo) => {
    let affinity = 0;

    // Tag match: +2 per matching tag, weighted by frequency
    for (const tag of photo.llmTags) {
      const freq = tagFrequency.get(tag);
      if (freq) affinity += 2 * freq;
    }

    // Category match: +3, weighted by frequency
    if (photo.llmCategory) {
      const freq = categoryFrequency.get(photo.llmCategory);
      if (freq) affinity += 3 * freq;
    }

    // Valence proximity: +1 if within ±0.3
    if (
      avgValence !== null &&
      photo.emotionValence !== null &&
      Math.abs(photo.emotionValence - avgValence) <= 0.3
    ) {
      affinity += 1;
    }

    // Quality baseline
    affinity += (photo.compositeScore ?? avgScore) * 0.1;

    // Discard penalty
    if (photo.llmDiscardReason) {
      affinity -= 5;
    }

    return { id: photo.id, affinity };
  });

  // Sort by affinity descending
  scored.sort((a, b) => b.affinity - a.affinity);

  // Return selected IDs first (preserve their order), then scored unselected
  const selectedIds = selectedPhotos.map((p) => p.id);
  return [...selectedIds, ...scored.map((s) => s.id)];
}
