import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import {
  getPresignedUploadUrl,
  getObjectKey,
  getThumbnailKey,
  getPreviewKey,
} from "@/lib/r2";
import {
  ALLOWED_IMAGE_TYPES,
  MAX_FILE_SIZE,
  DEFAULT_STORAGE_LIMIT,
} from "@/lib/constants";
import { cleanupExpiredGuestUploads, lockOwner, ownerUsage } from "@/lib/guest-upload";

export async function POST(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const body = await req.json();
  const { projectId, files } = body as {
    projectId: string;
    files: { filename: string; contentType: string; size?: number }[];
  };

  if (!projectId || !files?.length) {
    return NextResponse.json({ error: "Missing fields" }, { status: 400 });
  }

  // Verify project ownership
  const project = await prisma.project.findUnique({
    where: { id: projectId, userId: session.user.id },
    select: { id: true },
  });
  if (!project) {
    return NextResponse.json({ error: "Project not found" }, { status: 404 });
  }

  // Reservas de invitados vencidas dejan de ocupar cuota antes de medir (no-op sin álbum)
  await cleanupExpiredGuestUploads({ ownerId: session.user.id }, 2_000);

  // Check storage limit (bajo el mismo lock que las subidas de invitados)
  const uploadSize = files.reduce((sum, f) => sum + (f.size ?? 0), 0);
  const storage = await prisma.$transaction(async (tx) => {
    await lockOwner(tx, session.user!.id!);
    const user = await tx.user.findUnique({
      where: { id: session.user!.id! },
      select: { storageLimit: true },
    });
    return {
      used: await ownerUsage(tx, session.user!.id!),
      limit: Number(user?.storageLimit ?? DEFAULT_STORAGE_LIMIT),
    };
  });

  if (storage.used + uploadSize > storage.limit) {
    return NextResponse.json(
      {
        error: "STORAGE_LIMIT_EXCEEDED",
        used: storage.used,
        limit: storage.limit,
      },
      { status: 403 }
    );
  }

  // Validate files
  for (const file of files) {
    if (!ALLOWED_IMAGE_TYPES.includes(file.contentType)) {
      return NextResponse.json(
        { error: `Invalid file type: ${file.contentType}` },
        { status: 400 }
      );
    }
    if (file.size && file.size > MAX_FILE_SIZE) {
      return NextResponse.json(
        { error: `File too large: ${file.filename}` },
        { status: 400 }
      );
    }
  }

  // Generate presigned URLs
  const presignedUrls = await Promise.all(
    files.map(async (file) => {
      const photoId = crypto.randomUUID();
      const ext = /\.([a-z0-9]{1,5})$/i.exec(file.filename)?.[1] ?? "jpg";
      const objectKey = getObjectKey(
        session.user!.id!,
        projectId,
        photoId,
        ext
      );
      const thumbnailKey = getThumbnailKey(
        session.user!.id!,
        projectId,
        photoId
      );

      // La vista previa la genera el navegador, igual que la miniatura; si no
      // llega a subirse, /api/photo/[id]/view la genera la primera vez.
      const previewKey = getPreviewKey(objectKey);

      const [uploadUrl, thumbnailUploadUrl, previewUploadUrl] = await Promise.all([
        getPresignedUploadUrl(objectKey, file.contentType),
        getPresignedUploadUrl(thumbnailKey, "image/webp"),
        previewKey ? getPresignedUploadUrl(previewKey, "image/webp") : null,
      ]);

      return { objectKey, thumbnailKey, uploadUrl, thumbnailUploadUrl, previewUploadUrl };
    })
  );

  return NextResponse.json({ presignedUrls });
}
