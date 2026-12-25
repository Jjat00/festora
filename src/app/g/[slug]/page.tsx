import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { cookies } from "next/headers";
import { prisma } from "@/lib/prisma";
import { verifyPinToken } from "@/lib/pin";
import { GalleryView } from "@/components/gallery/gallery-view";
import { GalleryDownload } from "@/components/gallery/gallery-download";
import { GuestUpload } from "@/components/gallery/guest-upload";
import { SalviaHero } from "@/components/gallery/themes/salvia-hero";
import { greatVibes, cormorant } from "@/components/gallery/themes/fonts";
import { toGalleryTheme } from "@/lib/themes";

export default async function GalleryPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;

  const project = await prisma.project.findUnique({
    where: { slug },
    select: {
      id: true,
      name: true,
      clientName: true,
      type: true,
      date: true,
      pin: true,
      status: true,
      selectionDeadline: true,
      coverPhrase: true,
      coverKey: true,
      guestUploads: true,
      guestUploadsUntil: true,
      theme: true,
      user: { select: { name: true } },
      photos: {
        select: {
          id: true,
          thumbnailKey: true,
          originalFilename: true,
          width: true,
          height: true,
          order: true,
          llmCategory: true,
          compositeScore: true,
          selection: { select: { id: true } },
          source: true,
        },
        orderBy: { order: "asc" },
      },
      _count: { select: { selections: true } },
    },
  });

  if (!project || project.status === "ARCHIVED") notFound();

  // Check PIN if required
  if (project.pin) {
    const cookieStore = await cookies();
    const pinCookie = cookieStore.get(`festora_pin_${slug}`);
    if (!pinCookie || !(await verifyPinToken(pinCookie.value, slug, project.pin))) {
      redirect(`/g/${slug}/pin`);
    }
  }

  const renderedAt = new Date();
  const isLocked =
    project.status === "LOCKED" ||
    (project.selectionDeadline !== null && project.selectionDeadline < renderedAt);

  const coverPhoto = project.photos.find(p => p.thumbnailKey === project.coverKey) || project.photos[0];
  const theme = toGalleryTheme(project.theme);
  const acceptsUploads =
    project.guestUploads &&
    (project.guestUploadsUntil === null || project.guestUploadsUntil > new Date());
  const guestCount = project.photos.filter((p) => p.source === "GUEST").length;

  return (
    <div
      data-theme={theme === "default" ? undefined : theme}
      data-theme-fonts={theme === "default" ? undefined : `${greatVibes.variable} ${cormorant.variable}`}
      className={`min-h-screen bg-background ${theme === "default" ? "" : `${greatVibes.variable} ${cormorant.variable}`}`}
    >
      {theme === "salvia" ? (
        <SalviaHero
          title={project.name}
          subtitle={project.clientName && project.clientName !== project.name ? project.clientName : null}
          phrase={project.coverPhrase}
          coverPhotoId={coverPhoto?.id ?? null}
        />
      ) : (
      <>
      {/* Hero Section */}
      <div className="relative flex h-[60vh] min-h-[400px] w-full flex-col items-center justify-center overflow-hidden">
        {coverPhoto ? (
          <div className="absolute inset-0 z-0">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              // Va desenfocada y oscurecida: la miniatura basta y no obliga a
              // bajar el original de varios MB antes de ver la galería
              src={`/api/photo/${coverPhoto.id}/thumbnail`}
              alt="Portada de galería"
              fetchPriority="high"
              className="h-full w-full object-cover"
            />
            <div className="absolute inset-0 bg-black/50 backdrop-blur-sm" />
          </div>
        ) : (
          <div className="absolute inset-0 z-0 bg-zinc-900" />
        )}

        <div className="relative z-10 flex flex-col items-center px-4 text-center">
          <h1 className="mb-2 text-4xl font-light tracking-tight text-white md:text-6xl">
            {project.name}
          </h1>
          <p className="mb-8 text-lg font-light uppercase tracking-widest text-white/80 md:text-xl">
            {project.user.name || "Fotógrafo"}
          </p>

          {project.coverPhrase && (
            <div className="mx-auto mt-4 max-w-2xl">
              <p className="font-serif text-xl italic text-white/90 md:text-2xl">
                "{project.coverPhrase}"
              </p>
            </div>
          )}
        </div>

        {/* Decorative gradient overlay at bottom (sutil en claro, completo en oscuro) */}
        <div className="absolute bottom-0 left-0 right-0 z-10 h-32 bg-linear-to-t from-background to-transparent opacity-50 dark:opacity-100" />
      </div>
      </>
      )}

      <div className="mx-auto max-w-7xl px-4 py-8">
        <div className="mb-8 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <p className="text-sm text-muted-foreground">
              {project.photos.length} foto{project.photos.length !== 1 && "s"}
              {guestCount > 0 && ` · ${guestCount} de invitados`}
            </p>
            <p className="text-sm font-medium">
              {project._count.selections} favorita
              {project._count.selections !== 1 && "s"} seleccionada
              {project._count.selections !== 1 && "s"}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
          {acceptsUploads && (
            <GuestUpload slug={slug} closesAt={project.guestUploadsUntil?.toISOString() ?? null} />
          )}
          {project.photos.length > 0 && (
            <GalleryDownload
              slug={slug}
              projectName={project.name}
              totalCount={project.photos.length}
              favoritesCount={project._count.selections}
            />
          )}
          </div>
        </div>

        {acceptsUploads && project.photos.length === 0 && (
          <div className="mb-10 rounded-2xl border border-dashed border-border px-6 py-12 text-center">
            <p className="text-lg">Aún no hay fotos.</p>
            <p className="mt-1 text-sm text-muted-foreground">Sé el primero en compartir las tuyas.</p>
          </div>
        )}

        {isLocked && (
          <div className="mb-6 rounded-lg bg-yellow-500/10 p-3 text-center text-sm text-yellow-500">
            Las selecciones están bloqueadas
          </div>
        )}

        <GalleryView
          // Sin `key`: al refrescar tras una subida la vista incorpora las fotos
          // nuevas sin remontarse, para no perder favoritas que se están guardando
          projectId={project.id}
          slug={slug}
          serverNow={renderedAt.getTime()}
          photos={project.photos.map((p) => ({
            id: p.id,
            thumbnailKey: p.thumbnailKey,
            filename: p.originalFilename,
            selected: p.selection !== null,
            width: p.width,
            height: p.height,
            category: p.llmCategory,
            compositeScore: p.compositeScore,
          }))}
          isLocked={isLocked}
        />

        {/* Nota de privacidad para el invitado */}
        <footer className="mt-16 border-t border-border/50 pt-6 text-center">
          <p className="text-xs font-light text-muted-foreground">
            Galería privada. Solo la ve quien tenga este enlace: no aparece en
            buscadores ni se comparte con nadie.{" "}
            <Link
              href="/privacidad"
              className="font-medium text-foreground/80 underline-offset-4 transition-colors hover:text-foreground hover:underline"
            >
              Cómo protegemos tus fotos
            </Link>
          </p>
        </footer>
      </div>
    </div>
  );
}
