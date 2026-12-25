"use client";

import { useState, useCallback, useRef, useEffect, startTransition } from "react";
import { useRouter } from "next/navigation";
import { confirmUpload } from "@/lib/actions/photo-actions";
import type { ConfirmUploadInput, PresignedUrlResult } from "@/lib/types";
import {
  ALLOWED_IMAGE_TYPES,
  MAX_FILE_SIZE,
  MAX_CONCURRENT_UPLOADS,
  THUMBNAIL_MAX_WIDTH,
  PREVIEW_MAX_SIZE,
} from "@/lib/constants";

interface StagedFile {
  file: File;
  previewUrl: string;
  status: "staged" | "uploading" | "done" | "error";
  /** Ya está en R2 pero falló el registro: al reintentar solo se registra */
  uploaded?: ConfirmUploadInput;
  /** El navegador no pudo abrir la imagen: reintentar no sirve */
  unreadable?: boolean;
}

const UPLOAD_CHUNK = 24;
const RETRY_DELAYS_MS = [1000, 3000];

class UnreadableImage extends Error {}

/** Reintenta ante fallos pasajeros (mala señal, errores del almacenamiento). */
async function withRetry<T>(task: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await task();
    } catch (err) {
      if (attempt >= RETRY_DELAYS_MS.length) throw err;
      await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt]));
    }
  }
}

async function putFile(url: string, body: Blob, contentType: string) {
  const res = await fetch(url, { method: "PUT", body, headers: { "Content-Type": contentType } });
  // fetch no falla con un 403 o un 500: sin esto la foto se registraba sin archivo
  if (!res.ok) throw new Error(`Upload failed: ${res.status}`);
}

async function requestUploadUrls(
  projectId: string,
  files: File[]
): Promise<{ urls: PresignedUrlResult[] } | { limitError: string }> {
  const res = await fetch("/api/upload/presign", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      projectId,
      files: files.map((f) => ({ filename: f.name, contentType: f.type, size: f.size })),
    }),
  });
  if (res.ok) return { urls: (await res.json()).presignedUrls };
  const data = await res.json().catch(() => null);
  if (data?.error === "STORAGE_LIMIT_EXCEEDED") {
    return {
      limitError: `Almacenamiento insuficiente. Usados: ${formatBytes(data.used)}, límite: ${formatBytes(data.limit)}`,
    };
  }
  throw new Error(`Presign failed: ${res.status}`);
}

/** Sube el original y sus versiones reducidas; solo termina bien si R2 los aceptó. */
async function uploadPhoto(file: File, urls: PresignedUrlResult): Promise<ConfirmUploadInput> {
  const { thumbnail, preview, dimensions } = await prepareImage(file).catch(() => {
    throw new UnreadableImage();
  });
  await Promise.all([
    withRetry(() => putFile(urls.uploadUrl, file, file.type)),
    withRetry(() => putFile(urls.thumbnailUploadUrl, thumbnail, "image/webp")),
    // Opcional: si falla, el servidor la genera la primera vez que se ve
    preview && urls.previewUploadUrl
      ? putFile(urls.previewUploadUrl, preview, "image/webp").catch(() => null)
      : null,
  ]);
  return {
    objectKey: urls.objectKey,
    thumbnailKey: urls.thumbnailKey,
    originalFilename: file.name,
    width: dimensions.width,
    height: dimensions.height,
    size: file.size,
  };
}

function loadImage(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = (e) => {
      URL.revokeObjectURL(url);
      reject(e);
    };
    img.src = url;
  });
}

/** Reduce la imagen para que su lado mayor (o su ancho) no pase de `max`. */
function resizeToWebp(img: HTMLImageElement, max: number, longEdge: boolean): Promise<Blob> {
  const reference = longEdge ? Math.max(img.width, img.height) : img.width;
  const scale = Math.min(1, max / reference);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(img.width * scale);
  canvas.height = Math.round(img.height * scale);
  const ctx = canvas.getContext("2d")!;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) =>
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("Failed to resize image"))),
      "image/webp",
      0.8
    )
  );
}

/**
 * Decodifica la foto una sola vez y saca de ahí la miniatura, la vista previa
 * que se muestra al ampliar (el original solo se descarga) y las dimensiones.
 */
async function prepareImage(file: File) {
  const img = await loadImage(file);
  const thumbnail = await resizeToWebp(img, THUMBNAIL_MAX_WIDTH, false);
  const preview = await resizeToWebp(img, PREVIEW_MAX_SIZE, true).catch(() => null);
  return {
    thumbnail,
    preview,
    dimensions: { width: img.naturalWidth, height: img.naturalHeight },
  };
}

function isDuplicate(file: File, existing: StagedFile[]): boolean {
  return existing.some(
    (s) => s.file.name === file.name && s.file.size === file.size
  );
}

function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  const value = bytes / Math.pow(1024, i);
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[i]}`;
}

export function UploadZone({
  projectId,
  storageUsed,
  storageLimit,
}: {
  projectId: string;
  storageUsed: number;
  storageLimit: number;
}) {
  const router = useRouter();
  const [stagedFiles, setStagedFiles] = useState<StagedFile[]>([]);
  const [isUploading, setIsUploading] = useState(false);
  const [uploadedCount, setUploadedCount] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const [storageError, setStorageError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const dragCounter = useRef(0);

  // Las ya guardadas cuentan en storageUsed, que se refresca con cada tanda
  const stagedSize = stagedFiles.reduce((sum, s) => sum + (s.status === "done" ? 0 : s.file.size), 0);
  const failedCount = stagedFiles.filter((s) => s.status === "error").length;
  const unreadableCount = stagedFiles.filter((s) => s.unreadable).length;
  const wouldExceed = storageUsed + stagedSize > storageLimit;
  const availableSpace = storageLimit - storageUsed;

  // Cleanup preview URLs on unmount
  useEffect(() => {
    return () => {
      stagedFiles.forEach((s) => URL.revokeObjectURL(s.previewUrl));
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const addFiles = useCallback(
    async (fileList: FileList) => {
      // Use a Set for O(1) duplicate lookup
      const existingKeys = new Set(
        stagedFiles.map((s) => `${s.file.name}-${s.file.size}`)
      );
      const newFiles = Array.from(fileList).filter(
        (f) =>
          ALLOWED_IMAGE_TYPES.includes(f.type) &&
          f.size <= MAX_FILE_SIZE &&
          !existingKeys.has(`${f.name}-${f.size}`)
      );
      if (newFiles.length === 0) return;
      setStorageError(null);

      // Add files in chunks of 20 to keep the main thread free between renders
      const CHUNK = 20;
      for (let i = 0; i < newFiles.length; i += CHUNK) {
        const chunk = newFiles.slice(i, i + CHUNK);
        const newStaged: StagedFile[] = chunk.map((file) => ({
          file,
          previewUrl: URL.createObjectURL(file),
          status: "staged" as const,
        }));
        startTransition(() => {
          setStagedFiles((prev) => [...prev, ...newStaged]);
        });
        // Yield to the main thread between chunks so the UI stays responsive
        await new Promise<void>((r) => setTimeout(r, 0));
      }
    },
    [stagedFiles]
  );

  const removeFile = useCallback((index: number) => {
    setStagedFiles((prev) => {
      const removed = prev[index];
      if (removed) URL.revokeObjectURL(removed.previewUrl);
      return prev.filter((_, i) => i !== index);
    });
  }, []);

  const handleUpload = useCallback(async () => {
    if (stagedFiles.length === 0 || isUploading) return;

    setIsUploading(true);
    setUploadedCount(0);
    setStorageError(null);
    setStagedFiles((prev) =>
      prev.map((s) => ({ ...s, status: "uploading" as const, unreadable: false }))
    );

    const update = (file: File, patch: Partial<StagedFile>) =>
      setStagedFiles((prev) => prev.map((s) => (s.file === file ? { ...s, ...patch } : s)));

    // Por tandas: cada una pide sus URLs (vencen en una hora) justo antes de
    // usarlas y se registra al terminar, así un álbum grande con internet lento
    // no llega con URLs vencidas ni pierde lo ya subido si se cierra la pestaña.
    let outOfSpace = false;
    for (let i = 0; i < stagedFiles.length; i += UPLOAD_CHUNK) {
      const chunk = stagedFiles.slice(i, i + UPLOAD_CHUNK);
      // Las que ya están en R2 y solo faltó registrar no se vuelven a subir
      const uploaded = new Map<File, ConfirmUploadInput>();
      for (const s of chunk) if (s.uploaded) uploaded.set(s.file, s.uploaded);

      try {
        const pending = chunk.filter((s) => !s.uploaded).map((s) => s.file);
        if (pending.length > 0 && !outOfSpace) {
          const res = await withRetry(() => requestUploadUrls(projectId, pending));
          if ("limitError" in res) {
            outOfSpace = true;
            setStorageError(res.limitError);
          } else {
            for (let k = 0; k < pending.length; k += MAX_CONCURRENT_UPLOADS) {
              await Promise.all(
                pending.slice(k, k + MAX_CONCURRENT_UPLOADS).map(async (file, offset) => {
                  try {
                    uploaded.set(file, await uploadPhoto(file, res.urls[k + offset]));
                  } catch (err) {
                    update(file, { status: "error", unreadable: err instanceof UnreadableImage });
                  }
                  setUploadedCount((c) => c + 1);
                })
              );
            }
          }
        }

        if (uploaded.size > 0) {
          // Repetirlo es seguro: el servidor ignora las que ya registró
          await withRetry(() => confirmUpload(projectId, [...uploaded.values()]));
        }
        for (const s of chunk) {
          update(s.file, uploaded.has(s.file) ? { status: "done", uploaded: undefined } : { status: "error" });
        }
      } catch (err) {
        console.error("[upload]", err);
        for (const s of chunk) update(s.file, { status: "error", uploaded: uploaded.get(s.file) });
      }
    }

    // Solo se quitan las que quedaron guardadas; las demás esperan un reintento
    setStagedFiles((prev) => {
      prev.forEach((s) => s.status === "done" && URL.revokeObjectURL(s.previewUrl));
      return prev.filter((s) => s.status !== "done");
    });
    setIsUploading(false);
    setUploadedCount(0);
    router.refresh();
  }, [stagedFiles, isUploading, projectId, router]);

  const handleDragEnter = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounter.current++;
    setIsDragging(true);
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounter.current--;
    if (dragCounter.current === 0) setIsDragging(false);
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
  }, []);

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      dragCounter.current = 0;
      setIsDragging(false);
      if (!isUploading && e.dataTransfer.files.length > 0) {
        addFiles(e.dataTransfer.files);
      }
    },
    [isUploading, addFiles]
  );

  const progressPercent =
    stagedFiles.length > 0
      ? Math.round((uploadedCount / stagedFiles.length) * 100)
      : 0;

  const hasFiles = stagedFiles.length > 0;

  return (
    <div
      className="mb-8"
      onDragEnter={handleDragEnter}
      onDragLeave={handleDragLeave}
      onDragOver={handleDragOver}
      onDrop={handleDrop}
    >
      {/* Compact storage bar */}
      <div className="mb-3 flex items-center gap-3">
        <div className="h-2 flex-1 overflow-hidden rounded-full bg-border">
          <div
            className={`h-full rounded-full transition-all ${
              storageUsed / storageLimit > 0.95
                ? "bg-red-500"
                : storageUsed / storageLimit > 0.8
                  ? "bg-amber-500"
                  : "bg-foreground"
            }`}
            style={{
              width: `${Math.min((storageUsed / storageLimit) * 100, 100)}%`,
            }}
          />
        </div>
        <span className="shrink-0 text-xs text-muted-foreground">
          {formatBytes(storageUsed)} de {formatBytes(storageLimit)}
        </span>
      </div>

      {/* Storage warning */}
      {wouldExceed && hasFiles && (
        <div className="mb-3 rounded-lg border border-amber-500/50 bg-amber-500/10 px-3 py-2 text-sm text-amber-500">
          Las fotos seleccionadas ({formatBytes(stagedSize)}) exceden el espacio
          disponible ({formatBytes(Math.max(0, availableSpace))})
        </div>
      )}

      {/* Storage error from server */}
      {storageError && (
        <div className="mb-3 rounded-lg border border-red-500/50 bg-red-500/10 px-3 py-2 text-sm text-red-500">
          {storageError}
        </div>
      )}

      {/* Fotos que no se guardaron */}
      {!isUploading && failedCount > 0 && (
        <div role="alert" className="mb-3 rounded-lg border border-red-500/50 bg-red-500/10 px-3 py-2 text-sm text-red-500">
          {failedCount === 1 ? "1 foto no se guardó." : `${failedCount} fotos no se guardaron.`}{" "}
          {failedCount > unreadableCount && "Siguen aquí abajo para que las reintentes. "}
          {unreadableCount > 0 &&
            `${unreadableCount === 1 ? "Una no se pudo" : `${unreadableCount} no se pudieron`} abrir en este navegador: si es HEIC, conviértela a JPG o súbela desde Safari.`}
        </div>
      )}

      {/* Drop zone */}
      <button
        type="button"
        onClick={() => !isUploading && inputRef.current?.click()}
        disabled={isUploading}
        className={`flex w-full cursor-pointer flex-col items-center justify-center rounded-lg border-2 border-dashed transition-colors ${
          isDragging
            ? "border-foreground bg-foreground/5"
            : "border-border hover:border-accent"
        } ${isUploading ? "pointer-events-none opacity-50" : ""} ${
          hasFiles ? "p-4" : "p-8"
        }`}
      >
        <p className={`font-medium ${hasFiles ? "text-sm" : ""}`}>
          {hasFiles
            ? "Arrastra o haz clic para agregar más fotos"
            : "Arrastra fotos o haz clic para seleccionar"}
        </p>
        {!hasFiles && (
          <p className="mt-1 text-sm text-muted-foreground">
            JPG, PNG, WebP, HEIC. Máximo 20MB por foto.
          </p>
        )}
      </button>

      <input
        ref={inputRef}
        type="file"
        multiple
        accept={ALLOWED_IMAGE_TYPES.join(",")}
        className="hidden"
        onChange={(e) => {
          if (e.target.files) addFiles(e.target.files);
          e.target.value = "";
        }}
        disabled={isUploading}
      />

      {/* Staged files preview */}
      {hasFiles && (
        <div className="mt-4">
          {/* Header with count and upload button */}
          <div className="mb-3 flex items-center justify-between">
            <p className="text-sm text-muted-foreground">
              {isUploading
                ? `Subiendo ${uploadedCount} de ${stagedFiles.length}...`
                : `${stagedFiles.length} foto${stagedFiles.length !== 1 ? "s" : ""} seleccionada${stagedFiles.length !== 1 ? "s" : ""}`}
            </p>
            {!isUploading && (
              <button
                type="button"
                onClick={handleUpload}
                className="rounded-lg bg-foreground px-4 py-2 text-sm font-medium text-background transition-opacity hover:opacity-90 disabled:opacity-50"
                disabled={stagedFiles.length === 0 || wouldExceed}
              >
                {failedCount > 0 ? "Reintentar" : "Subir fotos"}
              </button>
            )}
          </div>

          {/* Progress bar */}
          {isUploading && (
            <div className="mb-3 h-1 overflow-hidden rounded-full bg-border">
              <div
                className="h-full rounded-full bg-foreground transition-all duration-300 ease-out"
                style={{ width: `${progressPercent}%` }}
              />
            </div>
          )}

          {/* Thumbnails grid */}
          <div className="grid grid-cols-3 gap-3 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6">
            {stagedFiles.map((staged, index) => (
              <div
                key={`${staged.file.name}-${staged.file.size}`}
                className="group relative aspect-square overflow-hidden rounded-lg bg-border"
              >
                <img
                  src={staged.previewUrl}
                  alt={staged.file.name}
                  className="h-full w-full object-cover"
                  loading="lazy"
                  decoding="async"
                />

                {/* Remove button (only when not uploading) */}
                {!isUploading && (
                  <button
                    type="button"
                    onClick={() => removeFile(index)}
                    className={`absolute right-1 top-1 flex h-6 w-6 items-center justify-center rounded-full bg-black/60 text-xs text-white transition-opacity group-hover:opacity-100 ${
                      staged.status === "error" ? "z-10" : "opacity-0"
                    }`}
                  >
                    ×
                  </button>
                )}

                {/* Upload status overlay */}
                {staged.status === "uploading" && (
                  <div className="absolute inset-0 flex items-center justify-center bg-black/40">
                    <div className="h-5 w-5 animate-spin rounded-full border-2 border-white/30 border-t-white" />
                  </div>
                )}
                {staged.status === "done" && (
                  <div className="absolute inset-0 flex items-center justify-center bg-black/40">
                    <svg
                      className="h-6 w-6 text-white"
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                      strokeWidth={2.5}
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        d="M5 13l4 4L19 7"
                      />
                    </svg>
                  </div>
                )}
                {staged.status === "error" && (
                  <div className="absolute inset-0 flex items-center justify-center bg-red-900/40">
                    <svg
                      className="h-6 w-6 text-white"
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                      strokeWidth={2.5}
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        d="M6 18L18 6M6 6l12 12"
                      />
                    </svg>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
