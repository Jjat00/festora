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
    select: { objectKey: true },
  });

  if (!photo) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const { url, maxAge } = await getCacheableSignedReadUrl(photo.objectKey);
  const response = NextResponse.redirect(url);
  // Solo mientras la URL firmada sigue vigente (margen de 5 min incluido)
  response.headers.set("Cache-Control", `private, max-age=${maxAge}`);
  return response;
}
