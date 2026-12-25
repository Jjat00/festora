import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { canViewPhotos } from "@/lib/selection";
import { r2Client } from "@/lib/r2";
import { GetObjectCommand } from "@aws-sdk/client-s3";
import { contentDispositionAttachment } from "@/lib/safe-filename";

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  const photo = await prisma.photo.findUnique({
    where: { id },
    select: {
      objectKey: true,
      originalFilename: true,
      project: { select: { slug: true, pin: true, userId: true, status: true } },
    },
  });

  // 404 también sin permiso: no se confirma que la foto exista
  if (!photo || !(await canViewPhotos(photo.project))) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const command = new GetObjectCommand({
    Bucket: process.env.R2_BUCKET_NAME!,
    Key: photo.objectKey,
  });
  const response = await r2Client.send(command);

  return new NextResponse(response.Body as ReadableStream, {
    headers: {
      "Content-Type": response.ContentType || "image/jpeg",
      "Content-Disposition": contentDispositionAttachment(photo.originalFilename),
    },
  });
}
