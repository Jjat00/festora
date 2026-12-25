import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { canViewPhotos } from "@/lib/selection";
import { getCacheableSignedReadUrl } from "@/lib/r2";
import { ensurePreview } from "@/lib/preview";

// Generar una vista previa que falta puede tomar unos segundos con originales grandes
export const maxDuration = 60;

/**
 * La foto ampliada (lightbox, portada). Entrega la vista previa de 1600 px, no
 * el original: el original solo se baja al descargar (/download). Si la vista
 * previa no existe, se genera aquí una vez y queda para todos; mientras no se
 * pueda (otra petición la está generando, HEIC, archivo ilegible) se entrega
 * la miniatura.
 */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  const photo = await prisma.photo.findUnique({
    where: { id },
    select: {
      id: true,
      projectId: true,
      objectKey: true,
      thumbnailKey: true,
      project: { select: { slug: true, pin: true, userId: true, status: true } },
    },
  });

  // 404 también sin permiso: no se confirma que la foto exista
  if (!photo || !(await canViewPhotos(photo.project))) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const previewKey = await ensurePreview(photo);
  // Sin vista previa, la miniatura (como /thumbnail, el original solo si una
  // foto muy antigua no tuviera miniatura)
  const key = previewKey ?? photo.thumbnailKey ?? photo.objectKey;
  const { url, maxAge } = await getCacheableSignedReadUrl(key);
  const response = NextResponse.redirect(url);
  // Solo mientras la URL firmada sigue vigente (margen de 5 min incluido). Si
  // se entregó la miniatura, se vuelve a pedir pronto por si ya hay vista previa.
  response.headers.set("Cache-Control", `private, max-age=${previewKey ? maxAge : 60}`);
  return response;
}
