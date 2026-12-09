import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getCacheableSignedReadUrl } from "@/lib/r2";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  const photo = await prisma.photo.findUnique({
    where: { id },
    select: { thumbnailKey: true, objectKey: true },
  });

  if (!photo) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const key = photo.thumbnailKey ?? photo.objectKey;
  // La URL firmada se repite durante una hora: el navegador reutiliza la
  // miniatura de su caché y la redirección se guarda solo mientras la URL vale.
  const { url, maxAge } = await getCacheableSignedReadUrl(key);
  const response = NextResponse.redirect(url, { status: 302 });
  response.headers.set("Cache-Control", `private, max-age=${maxAge}`);
  return response;
}
