import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { canAccessGallery, selectionsLocked, setPhotoSelection } from "@/lib/selection";

const MAX_WINDOW_MS = 15_000;

/**
 * Marca o desmarca una favorita desde la galería pública.
 *
 * Es una ruta y no una Server Action porque el navegador del cliente necesita
 * reintentar con mala señal y mandar varias a la vez: las Server Actions se
 * encolan de a una y dejan de existir cuando se publica una versión nueva con
 * la galería abierta. El cuerpo dice el estado final (`selected`), no "invertir",
 * así que un reintento nunca deshace el favorito.
 *
 * `expiresAt` (hora del servidor, en ms) es el plazo que el navegador le da a
 * este intento: pasado ese momento ya dejó de esperarlo y puede haber mandado
 * otro estado. Si la escritura no termina antes, se deshace, para que un
 * intento atrasado nunca pise un toque posterior.
 */
export async function PUT(
  req: NextRequest,
  { params }: { params: Promise<{ slug: string }> }
) {
  const { slug } = await params;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ error: "invalid" }, 400);
  }
  const { photoId, selected, expiresAt } = (body ?? {}) as {
    photoId?: unknown;
    selected?: unknown;
    expiresAt?: unknown;
  };
  if (
    typeof photoId !== "string" ||
    !photoId ||
    typeof selected !== "boolean" ||
    typeof expiresAt !== "number" ||
    !Number.isFinite(expiresAt)
  ) {
    return json({ error: "invalid" }, 400);
  }
  // Nunca más de 15 s, aunque el reloj del navegador diga otra cosa
  const deadline = Math.min(expiresAt, Date.now() + MAX_WINDOW_MS);
  if (Date.now() > deadline) return json({ error: "expired", serverNow: Date.now() }, 408);

  const project = await prisma.project.findUnique({
    where: { slug },
    select: {
      id: true,
      slug: true,
      pin: true,
      userId: true,
      status: true,
      selectionDeadline: true,
    },
  });
  if (!project || project.status === "ARCHIVED") return json({ error: "not_found" }, 404);
  if (!(await canAccessGallery(project))) return json({ error: "unauthorized" }, 401);
  if (selectionsLocked(project)) {
    // Con el estado real, para que el navegador muestre lo que quedó guardado
    const current = await prisma.selection.findFirst({
      where: { projectId: project.id, photoId },
      select: { id: true },
    });
    return json({ error: "locked", selected: current !== null, serverNow: Date.now() }, 409);
  }

  const photo = await prisma.photo.findFirst({
    where: { id: photoId, projectId: project.id },
    select: { id: true },
  });
  if (!photo) return json({ error: "not_found" }, 404);

  const applied = await setPhotoSelection(project.id, photoId, selected, deadline);
  if (!applied) return json({ error: "expired", serverNow: Date.now() }, 408);
  return json({ selected, serverNow: Date.now() }, 200);
}

function json(data: unknown, status: number) {
  return NextResponse.json(data, { status, headers: { "Cache-Control": "no-store" } });
}
