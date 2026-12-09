"use client";

import { useState, useCallback, useMemo, useRef, useEffect } from "react";
import { computeSmartOrder } from "@/lib/actions/selection-actions";
import { searchGalleryPhotos, type GallerySearchResult } from "@/lib/actions/search-actions";
import { SearchBar } from "@/components/search-bar";
import { Lightbox } from "@/components/lightbox";

interface GalleryPhoto {
  id: string;
  thumbnailKey: string | null;
  filename: string;
  selected: boolean;
  width?: number | null;
  height?: number | null;
  category?: string | null;
  compositeScore?: number | null;
}

function capitalize(s: string) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function PhotoCard({
  photo,
  index,
  isLocked,
  isMasonry = false,
  onOpen,
  onToggle,
}: {
  photo: GalleryPhoto;
  index: number;
  isLocked: boolean;
  isMasonry?: boolean;
  onOpen: (i: number) => void;
  onToggle: (id: string) => void;
}) {
  const [loaded, setLoaded] = useState(false);
  const aspect =
    photo.width && photo.height ? photo.width / photo.height : 3 / 2;
  const ratio =
    isMasonry && photo.width && photo.height
      ? `${photo.width} / ${photo.height}`
      : "3 / 2";

  return (
    <div
      className={`group relative cursor-zoom-in overflow-hidden transition-all ${
        photo.selected
          ? "ring-1 ring-accent/50"
          : ""
      }`}
      style={
        isMasonry
          ? {
              flexGrow: aspect,
              flexBasis: `calc(${aspect} * var(--target-height, 120px))`,
            }
          : undefined
      }
      onClick={() => onOpen(index)}
    >
      <div
        className="relative w-full overflow-hidden"
        style={{ aspectRatio: ratio }}
      >
        <div
          className={`absolute inset-0 bg-muted transition-opacity duration-300 ${
            loaded ? "opacity-0" : "animate-pulse opacity-100"
          }`}
        />
        <img
          src={`/api/photo/${photo.id}/thumbnail`}
          alt={photo.filename}
          // Sin filtros ni capas por foto: en celulares de gama baja cientos de
          // capas compuestas agotan la memoria de la GPU y la página se traba.
          className={`absolute inset-0 h-full w-full object-cover transition-opacity duration-300 ${
            loaded ? "opacity-100" : "opacity-0"
          }`}
          loading="lazy"
          decoding="async"
          onLoad={() => setLoaded(true)}
          ref={(node) => {
            if (node?.complete) setLoaded(true);
          }}
        />
      </div>

      <button
        onClick={(e) => {
          e.stopPropagation();
          onToggle(photo.id);
        }}
        disabled={isLocked}
        // En pantallas táctiles no hay hover: el corazón tiene que verse siempre
        // y el área de toque ser de un dedo, no de un puntero.
        className={`absolute right-1 top-1 rounded-full p-2.5 transition-colors active:scale-90 sm:right-2 sm:top-2 sm:p-1.5 ${
          photo.selected
            ? "bg-accent text-accent-foreground"
            : "bg-black/45 text-white/80 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 focus-visible:opacity-100 hover:bg-black/60 hover:text-white"
        } ${isLocked ? "cursor-default" : "cursor-pointer"}`}
        aria-label={
          photo.selected ? "Quitar de favoritas" : "Agregar a favoritas"
        }
      >
        <svg
          className="h-4 w-4"
          viewBox="0 0 20 20"
          fill={photo.selected ? "currentColor" : "none"}
          stroke="currentColor"
          strokeWidth={1.5}
        >
          <path
            fillRule="evenodd"
            d="M3.172 5.172a4 4 0 015.656 0L10 6.343l1.172-1.171a4 4 0 115.656 5.656L10 17.657l-6.828-6.829a4 4 0 010-5.656z"
            clipRule="evenodd"
          />
        </svg>
      </button>
    </div>
  );
}

type SaveResult =
  | { kind: "ok" }
  | { kind: "locked"; selected: boolean | null }
  | { kind: "rejected" };

// El navegador deja de esperar un intento a los 20 s; el servidor solo acepta
// escribirlo durante los primeros 15 (en su propio reloj). Así un intento que
// el navegador dio por perdido nunca se aplica después de uno más nuevo.
const ATTEMPT_TIMEOUT_MS = 20_000;
const SERVER_WINDOW_MS = 15_000;
const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 15000, 30000];

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/** Espera a que vuelva la conexión, como mucho `maxMs`. */
function waitForOnline(maxMs: number) {
  if (typeof navigator === "undefined" || navigator.onLine) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      window.removeEventListener("online", done);
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, maxMs);
    window.addEventListener("online", done);
  });
}

/**
 * Diferencia entre el reloj del servidor y el del navegador. Se estima por lo
 * bajo (hora del servidor al responder contra la hora local al recibir), así
 * que el plazo que se manda nunca es más largo de lo que el navegador espera.
 */
type ServerClock = { offset: number };

function learnServerTime(clock: ServerClock, data: unknown) {
  const serverNow = (data as { serverNow?: unknown } | null)?.serverNow;
  if (typeof serverNow === "number" && Number.isFinite(serverNow)) {
    clock.offset = serverNow - Date.now();
  }
}

/**
 * Guarda el estado final de una favorita. Con mala señal reintenta sin límite
 * (con espera creciente hasta 30 s) mientras la página siga abierta: un fallo
 * de red no dice si el servidor guardó o no, así que rendirse y revertir podía
 * dejar en la base algo distinto de lo que la persona ve.
 */
async function saveSelection(
  slug: string,
  photoId: string,
  selected: boolean,
  clock: ServerClock,
  onRetrying: () => void,
): Promise<SaveResult> {
  for (let attempt = 0; ; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ATTEMPT_TIMEOUT_MS);
    const sentAt = Date.now();
    // Cierto = el servidor contestó que no escribió (plazo vencido) o que sí
    let settled = false;
    try {
      const res = await fetch(`/api/g/${encodeURIComponent(slug)}/selection`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          photoId,
          selected,
          expiresAt: sentAt + clock.offset + SERVER_WINDOW_MS,
        }),
        // Sigue viva aunque la persona cierre la pestaña justo después del toque
        keepalive: true,
        cache: "no-store",
        signal: controller.signal,
      });
      const data: unknown = await res.json().catch(() => null);
      learnServerTime(clock, data);
      if (res.ok) return { kind: "ok" };
      if (res.status === 409) {
        const current = (data as { selected?: unknown } | null)?.selected;
        return { kind: "locked", selected: typeof current === "boolean" ? current : null };
      }
      // 408 de la propia ruta: no escribió nada y el reloj ya se corrigió
      if (res.status === 408 && (data as { error?: unknown } | null)?.error === "expired") {
        settled = true;
      } else if (res.status < 500 && res.status !== 408 && res.status !== 429) {
        // 400, 401, 404: la ruta respondió y no escribió; reintentar no cambia nada
        return { kind: "rejected" };
      }
    } catch {
      // Error de red o tiempo agotado: no se sabe si el servidor lo recibió
    } finally {
      clearTimeout(timer);
    }
    if (attempt >= 1) onRetrying();
    // Si el resultado es incierto, ese intento podría seguir vivo en el
    // servidor: el siguiente sale solo cuando su plazo ya venció con certeza
    // (el plazo se calculó con un reloj estimado por lo bajo, más 2 s de margen
    // para el commit). Así nunca hay dos escrituras de la misma foto que puedan
    // confirmarse en desorden.
    const notBefore = settled ? 0 : sentAt + SERVER_WINDOW_MS + 2000;
    const backoff = settled && attempt === 0 ? 0 : RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)];
    await waitForOnline(30_000);
    await sleep(Math.max(backoff, notBefore - Date.now()));
  }
}

// Sugerir el orden por gustos al llegar a 5 favoritas y luego cada 10 más
function shouldSuggestOrder(count: number) {
  return count >= 5 && (count - 5) % 10 === 0;
}

/**
 * Al refrescar la página (por ejemplo, tras una subida de invitados) llegan
 * las fotos nuevas sin perder lo que la persona ya marcó: se conserva el orden
 * y el corazón de las que ya estaban y se agregan las nuevas al final.
 */
function mergePhotos(prev: GalleryPhoto[], incoming: GalleryPhoto[]): GalleryPhoto[] {
  const incomingById = new Map(incoming.map((p) => [p.id, p]));
  const kept = prev.flatMap((p) => {
    const fresh = incomingById.get(p.id);
    return fresh ? [{ ...fresh, selected: p.selected }] : [];
  });
  const known = new Set(prev.map((p) => p.id));
  return [...kept, ...incoming.filter((p) => !known.has(p.id))];
}

export function GalleryView({
  projectId,
  slug,
  photos,
  serverNow,
  isLocked: initiallyLocked,
}: {
  projectId: string;
  slug: string;
  photos: GalleryPhoto[];
  /** Hora del servidor al generar la página, para fijar plazos en su reloj */
  serverNow: number;
  isLocked: boolean;
}) {
  const [searchResults, setSearchResults] = useState<GallerySearchResult[] | null>(null);
  const [isSearching, setIsSearching] = useState(false);
  const searchFn = useCallback(
    (query: string) => searchGalleryPhotos(projectId, query),
    [projectId],
  );
  const [photoStates, setPhotoStates] = useState(photos);
  const [prevPhotos, setPrevPhotos] = useState(photos);
  if (photos !== prevPhotos) {
    setPrevPhotos(photos);
    setPhotoStates((prev) => mergePhotos(prev, photos));
  }
  const clockRef = useRef<ServerClock>({ offset: 0 });
  useEffect(() => {
    clockRef.current.offset = serverNow - Date.now();
  }, [serverNow]);
  const [retrying, setRetrying] = useState(false);
  const [needsReload, setNeedsReload] = useState(false);
  const [lockedNow, setLockedNow] = useState(false);
  const isLocked = initiallyLocked || lockedNow;
  // El lightbox recibe una copia fija de la lista al abrirse: si la vista
  // cambia por debajo (quitar una favorita en "Mis favoritas"), la foto que
  // se está viendo no se cambia por otra.
  const [lightbox, setLightbox] = useState<{ ids: string[]; index: number } | null>(null);
  const [suggestedOrder, setSuggestedOrder] = useState<string[] | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingSaves, setPendingSaves] = useState(0);
  const [activeCategory, setActiveCategory] = useState<string | null>(null);
  const gridTopRef = useRef<HTMLDivElement>(null);

  // Estado de sincronización por foto: lo que la persona quiere (desired) y lo
  // último que confirmó el servidor (confirmed). Cada foto tiene como mucho una
  // petición en vuelo; si se toca de nuevo mientras viaja, al terminar se manda
  // el último estado deseado.
  const syncRef = useRef<{
    desired: Map<string, boolean>;
    confirmed: Map<string, boolean>;
    inflight: Set<string>;
  } | null>(null);
  function getSync() {
    if (!syncRef.current) {
      const initial = photos.map((p) => [p.id, p.selected] as const);
      syncRef.current = {
        desired: new Map(initial),
        confirmed: new Map(initial),
        inflight: new Set(),
      };
    }
    return syncRef.current;
  }

  const total = useMemo(
    () => photoStates.reduce((n, p) => n + (p.selected ? 1 : 0), 0),
    [photoStates],
  );

  // Avisar antes de cerrar si quedan favoritas sin guardar
  useEffect(() => {
    if (pendingSaves === 0) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [pendingSaves]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 6000);
    return () => clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    if (!suggestedOrder) return;
    const timer = setTimeout(() => setSuggestedOrder(null), 10000);
    return () => clearTimeout(timer);
  }, [suggestedOrder]);

  // Categorías disponibles con conteo, ordenadas por cantidad
  const categories = useMemo(() => {
    const counts = new Map<string, number>();
    for (const p of photoStates) {
      if (p.category) counts.set(p.category, (counts.get(p.category) ?? 0) + 1);
    }
    return Array.from(counts.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count);
  }, [photoStates]);

  // Mostrar tab "Destacadas" solo si hay fotos con score
  const destacadasCount = useMemo(() => {
    const withScore = photoStates
      .filter((p) => p.compositeScore != null)
      .sort((a, b) => (b.compositeScore ?? 0) - (a.compositeScore ?? 0));
    return Math.max(10, Math.ceil(withScore.length * 0.2));
  }, [photoStates]);

  const hasDestacadas = useMemo(
    () => photoStates.some((p) => p.compositeScore != null),
    [photoStates],
  );

  // Fotos visibles según el tab activo o los resultados de búsqueda
  const visiblePhotos = useMemo(() => {
    // Cuando hay búsqueda activa, mapear resultados a GalleryPhoto
    if (searchResults !== null) {
      const stateMap = new Map(photoStates.map((p) => [p.id, p]));
      return searchResults.map((r) => {
        const existing = stateMap.get(r.id);
        return {
          id: r.id,
          thumbnailKey: r.thumbnailKey,
          filename: existing?.filename ?? r.originalFilename,
          selected: existing?.selected ?? r.selected,
          width: r.width,
          height: r.height,
          category: r.llmCategory,
          compositeScore: r.compositeScore,
        };
      });
    }

    if (activeCategory === null) return photoStates;
    if (activeCategory === "_favorites")
      return photoStates.filter((p) => p.selected);
    if (activeCategory === "destacadas") {
      return [...photoStates]
        .filter((p) => p.compositeScore != null)
        .sort((a, b) => (b.compositeScore ?? 0) - (a.compositeScore ?? 0))
        .slice(0, destacadasCount);
    }
    return photoStates.filter((p) => p.category === activeCategory);
  }, [photoStates, activeCategory, destacadasCount, searchResults]);

  const lightboxPhotos = useMemo(() => {
    if (!lightbox) return [];
    const stateMap = new Map(photoStates.map((p) => [p.id, p]));
    return lightbox.ids.flatMap((id) => {
      const p = stateMap.get(id);
      return p ? [{ id: p.id, filename: p.filename, selected: p.selected }] : [];
    });
  }, [lightbox, photoStates]);

  function setSelectedInUi(photoId: string, selected: boolean) {
    setPhotoStates((prev) =>
      prev.map((p) => (p.id === photoId ? { ...p, selected } : p)),
    );
  }

  function confirmedCount() {
    let n = 0;
    for (const v of getSync().confirmed.values()) if (v) n++;
    return n;
  }

  async function flush(photoId: string) {
    const sync = getSync();
    if (sync.inflight.has(photoId)) return;
    sync.inflight.add(photoId);
    setPendingSaves((n) => n + 1);
    let gainedFavorite = false;
    try {
      while (sync.desired.get(photoId) !== sync.confirmed.get(photoId)) {
        const want = sync.desired.get(photoId) === true;
        const result = await saveSelection(slug, photoId, want, clockRef.current, () =>
          setRetrying(true),
        );
        if (result.kind === "ok") {
          sync.confirmed.set(photoId, want);
          gainedFavorite = want;
          setRetrying(false);
          continue;
        }
        if (result.kind === "locked") {
          // El servidor dijo qué quedó guardado: eso es lo que se muestra
          const saved = result.selected ?? sync.confirmed.get(photoId) === true;
          sync.confirmed.set(photoId, saved);
          sync.desired.set(photoId, saved);
          setSelectedInUi(photoId, saved);
          setLockedNow(true);
          setNotice("La selección de favoritas ya se cerró.");
        } else {
          // PIN vencido o galería que ya no existe: solo recargar dice la verdad
          setNeedsReload(true);
        }
        break;
      }
    } finally {
      sync.inflight.delete(photoId);
      setPendingSaves((n) => n - 1);
    }

    const count = confirmedCount();
    if (count === 0) setActiveCategory((c) => (c === "_favorites" ? null : c));
    if (gainedFavorite && shouldSuggestOrder(count)) {
      // En segundo plano y sin mover nada: la persona decide si reordena
      computeSmartOrder(projectId)
        .then((ids) => {
          if (ids.length > 0) setSuggestedOrder(ids);
        })
        .catch(() => {});
    }
  }

  function handleToggle(photoId: string) {
    if (isLocked || needsReload) return;
    const sync = getSync();
    if (!sync.desired.has(photoId)) {
      // Foto que llegó al refrescar: parte de lo que dice el servidor
      const current = photoStates.find((p) => p.id === photoId)?.selected === true;
      sync.desired.set(photoId, current);
      sync.confirmed.set(photoId, current);
    }
    const next = !(sync.desired.get(photoId) === true);
    sync.desired.set(photoId, next);
    // Se ve al instante; la petición viaja aparte y nunca bloquea otros toques
    setSelectedInUi(photoId, next);
    void flush(photoId);
  }

  function applySuggestedOrder() {
    if (!suggestedOrder) return;
    const idOrder = new Map(suggestedOrder.map((id, i) => [id, i]));
    setPhotoStates((prev) =>
      [...prev].sort(
        (a, b) =>
          (idOrder.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
          (idOrder.get(b.id) ?? Number.MAX_SAFE_INTEGER),
      ),
    );
    setSuggestedOrder(null);
    setActiveCategory(null);
    gridTopRef.current?.scrollIntoView({ block: "start" });
  }

  function openLightbox(index: number) {
    setLightbox({ ids: visiblePhotos.map((p) => p.id), index });
  }

  const tabBase =
    "shrink-0 rounded-full px-3.5 py-1.5 text-sm font-medium transition-colors whitespace-nowrap";
  const tabActive = "bg-foreground text-background";
  const tabInactive = "text-muted-foreground hover:text-foreground";

  return (
    <div>
      {/* Barra sticky: búsqueda + tabs de categoría + contador */}
      <div ref={gridTopRef} aria-hidden />
      <div className="sticky top-0 z-10 mb-6 border-b border-border bg-background/95">
        {/* Barra de búsqueda */}
        <div className="flex items-center justify-between gap-3 px-3 pt-3 pb-1">
          <SearchBar
            projectId={projectId}
            onResults={setSearchResults}
            onSearching={setIsSearching}
            searchFn={searchFn}
          />
          {/* Contador de favoritas — mobile */}
          <div className="shrink-0 rounded-full bg-accent px-3 py-1 text-xs font-medium text-accent-foreground sm:hidden">
            {total} favorita{total !== 1 && "s"}
          </div>
        </div>

        {/* Tabs de categoría — ocultas durante búsqueda */}
        {searchResults === null && (
          <div className="flex items-center gap-3 px-1 pb-3 pt-1 sm:py-3">
            <div className="relative min-w-0 flex-1">
              <div className="flex gap-1.5 overflow-x-auto pb-0.5 scrollbar-none">
                <button
                  onClick={() => setActiveCategory(null)}
                  className={`${tabBase} ${activeCategory === null ? tabActive : tabInactive}`}
                >
                  Todas
                  <span className="ml-1.5 opacity-60">{photoStates.length}</span>
                </button>

                {total > 0 && (
                  <button
                    onClick={() => setActiveCategory("_favorites")}
                    className={`${tabBase} ${activeCategory === "_favorites" ? tabActive : tabInactive}`}
                  >
                    ♥ Mis favoritas
                    <span className="ml-1.5 opacity-60">{total}</span>
                  </button>
                )}

                {hasDestacadas && (
                  <button
                    onClick={() => setActiveCategory("destacadas")}
                    className={`${tabBase} ${activeCategory === "destacadas" ? tabActive : tabInactive}`}
                  >
                    ✦ Destacadas
                  </button>
                )}

                {categories.map((cat) => (
                  <button
                    key={cat.name}
                    onClick={() => setActiveCategory(cat.name)}
                    className={`${tabBase} ${activeCategory === cat.name ? tabActive : tabInactive}`}
                  >
                    {capitalize(cat.name)}
                    <span className="ml-1.5 opacity-60">{cat.count}</span>
                  </button>
                ))}
              </div>
              <div className="pointer-events-none absolute right-0 top-0 h-full w-8 bg-gradient-to-l from-background/90 to-transparent sm:hidden" />
            </div>

            {/* Contador de favoritas — desktop */}
            <div className="hidden shrink-0 rounded-full bg-accent px-3 py-1 text-sm font-medium text-accent-foreground sm:block">
              {total} favorita{total !== 1 && "s"}
            </div>
          </div>
        )}

        {/* Indicador de resultados de búsqueda */}
        {searchResults !== null && (
          <div className="px-3 pb-2 text-xs text-muted-foreground">
            {isSearching
              ? "Buscando..."
              : `${searchResults.length} resultado${searchResults.length !== 1 ? "s" : ""}`}
          </div>
        )}
      </div>

      {/* Mensaje cuando no hay fotos */}
      {visiblePhotos.length === 0 && !isSearching && (
        <p className="py-20 text-center text-sm text-muted-foreground">
          {searchResults !== null
            ? "No se encontraron fotos para esta búsqueda"
            : "No hay fotos en esta categoría"}
        </p>
      )}

      {/* Grid */}
      <div
        className="flex flex-wrap gap-px after:content-[''] after:grow-10"
        style={
          {
            "--target-height": "clamp(120px, 15vw, 250px)",
          } as React.CSSProperties
        }
      >
        {visiblePhotos.map((photo, i) => (
          <PhotoCard
            key={photo.id}
            photo={photo}
            index={i}
            isLocked={isLocked}
            isMasonry
            onOpen={openLightbox}
            onToggle={handleToggle}
          />
        ))}
      </div>

      {/* Lightbox — navega dentro de la vista que estaba activa al abrirlo */}
      {lightbox !== null && lightboxPhotos.length > 0 && (
        <Lightbox
          photos={lightboxPhotos}
          initialIndex={Math.min(lightbox.index, lightboxPhotos.length - 1)}
          onClose={() => setLightbox(null)}
          onToggleSelection={isLocked ? undefined : handleToggle}
          showDownload
        />
      )}

      {/* Guardando / errores / sugerencia de orden */}
      <div
        className="pointer-events-none fixed inset-x-0 bottom-4 z-[60] flex flex-col items-center gap-2 px-4"
        aria-live="polite"
      >
        {needsReload && (
          <div className="pointer-events-auto flex max-w-sm items-center gap-3 rounded-2xl bg-red-600 py-2 pl-4 pr-2 text-sm text-white shadow-lg">
            <span>No pudimos guardar tus favoritas. Recarga la página para continuar.</span>
            <button
              onClick={() => window.location.reload()}
              className="shrink-0 rounded-full bg-white px-3 py-1 text-xs font-medium text-red-700"
            >
              Recargar
            </button>
          </div>
        )}
        {notice && (
          <div className="pointer-events-auto max-w-sm rounded-2xl bg-red-600 px-4 py-2.5 text-center text-sm text-white shadow-lg">
            {notice}
          </div>
        )}
        {suggestedOrder && !notice && lightbox === null && (
          <div className="pointer-events-auto flex items-center gap-3 rounded-full bg-foreground py-1.5 pl-4 pr-1.5 text-sm text-background shadow-lg">
            <span>Podemos ordenar las fotos según tus gustos</span>
            <button
              onClick={applySuggestedOrder}
              className="rounded-full bg-background px-3 py-1 text-xs font-medium text-foreground"
            >
              Ordenar
            </button>
            <button
              onClick={() => setSuggestedOrder(null)}
              className="rounded-full px-2 py-1 text-xs opacity-70"
              aria-label="Descartar sugerencia"
            >
              ✕
            </button>
          </div>
        )}
        {pendingSaves > 0 && !notice && !needsReload && (
          <div className="rounded-full bg-foreground/80 px-3 py-1 text-xs text-background">
            {retrying
              ? "Sin señal: guardaremos tus favoritas cuando vuelva la conexión…"
              : "Guardando favoritas…"}
          </div>
        )}
      </div>
    </div>
  );
}
