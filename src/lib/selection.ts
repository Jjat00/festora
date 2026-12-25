import { cookies } from "next/headers";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { verifyPinToken } from "@/lib/pin";

type GalleryProject = { slug: string; pin: string | null; userId: string };

/**
 * Quien puede ver la galería puede marcar favoritas: sin PIN, cualquiera con el
 * enlace; con PIN, quien tenga la cookie válida de esa galería. El fotógrafo
 * dueño entra siempre con su sesión.
 */
export async function canAccessGallery(project: GalleryProject): Promise<boolean> {
  if (!project.pin) return true;
  const cookieStore = await cookies();
  const pinCookie = cookieStore.get(`festora_pin_${project.slug}`);
  if (pinCookie && (await verifyPinToken(pinCookie.value, project.slug, project.pin))) return true;
  const session = await auth();
  return session?.user?.id === project.userId;
}

/**
 * Acceso a las fotos de un proyecto: el dueño siempre; los demás, solo si la
 * galería no está archivada y pasaron el PIN (si lo hay).
 */
export async function canViewPhotos(project: GalleryProject & { status: string }): Promise<boolean> {
  if (project.status !== "ARCHIVED") return canAccessGallery(project);
  const session = await auth();
  return session?.user?.id === project.userId;
}

/** Igual, para las Server Actions de la galería, que solo reciben el id del proyecto. */
export async function canAccessProject(projectId: string): Promise<boolean> {
  if (typeof projectId !== "string") return false;
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { slug: true, pin: true, userId: true, status: true },
  });
  return project !== null && canViewPhotos(project);
}

export function selectionsLocked(project: {
  status: string;
  selectionDeadline: Date | null;
}): boolean {
  return (
    project.status === "LOCKED" ||
    project.status === "ARCHIVED" ||
    (project.selectionDeadline !== null && project.selectionDeadline < new Date())
  );
}

class DeadlinePassed extends Error {}

/**
 * Deja la foto en el estado pedido (marcada o no). Es idempotente a propósito:
 * con mala señal el navegador reintenta, y un "toggle" repetido deshacía el
 * favorito; dos peticiones iguales ahora dejan el mismo resultado.
 *
 * Con `deadline` (ms, hora del servidor) la escritura solo se confirma si
 * termina antes de ese momento; si no, se deshace y devuelve false.
 */
export async function setPhotoSelection(
  projectId: string,
  photoId: string,
  selected: boolean,
  deadline?: number
): Promise<boolean> {
  try {
    await prisma.$transaction(async (tx) => {
      if (selected) {
        await tx.selection.createMany({
          data: [{ projectId, photoId }],
          skipDuplicates: true,
        });
      } else {
        await tx.selection.deleteMany({ where: { projectId, photoId } });
      }
      if (deadline !== undefined && Date.now() > deadline) throw new DeadlinePassed();
    });
    return true;
  } catch (error) {
    if (error instanceof DeadlinePassed) return false;
    throw error;
  }
}
