import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

const R2_ACCOUNT_ID = process.env.R2_ACCOUNT_ID!;
const R2_ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID!;
const R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY!;
const R2_BUCKET_NAME = process.env.R2_BUCKET_NAME!;

// R2_ENDPOINT solo existe para desarrollo local contra un S3 de pruebas; en producción va vacío.
const R2_ENDPOINT = process.env.R2_ENDPOINT;

export const r2Client = new S3Client({
  region: "auto",
  endpoint: R2_ENDPOINT || `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  forcePathStyle: Boolean(R2_ENDPOINT),
  credentials: {
    accessKeyId: R2_ACCESS_KEY_ID,
    secretAccessKey: R2_SECRET_ACCESS_KEY,
  },
});

export async function getPresignedUploadUrl(
  objectKey: string,
  contentType: string
): Promise<string> {
  const command = new PutObjectCommand({
    Bucket: R2_BUCKET_NAME,
    Key: objectKey,
    ContentType: contentType,
  });
  return getSignedUrl(r2Client, command, { expiresIn: 3600 });
}

export async function getSignedReadUrl(
  objectKey: string,
  expiresIn: number = 3600
): Promise<string> {
  const command = new GetObjectCommand({
    Bucket: R2_BUCKET_NAME,
    Key: objectKey,
  });
  return getSignedUrl(r2Client, command, { expiresIn });
}

const CACHEABLE_BUCKET_SECONDS = 3600;
const CACHEABLE_TTL_SECONDS = 2 * CACHEABLE_BUCKET_SECONDS;
const CACHEABLE_MARGIN_SECONDS = 300;

/**
 * URL de lectura que se repite idéntica durante una hora: se firma con la hora
 * redondeada hacia abajo y vence dos horas después. Así el navegador reconoce
 * la imagen y la toma de su caché en vez de bajarla otra vez en cada visita
 * (lo que más pesa con datos móviles). `maxAge` es cuánto puede guardarse la
 * redirección a esa URL sin que llegue vencida.
 */
export async function getCacheableSignedReadUrl(
  objectKey: string
): Promise<{ url: string; maxAge: number }> {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const bucketStart = nowSeconds - (nowSeconds % CACHEABLE_BUCKET_SECONDS);
  const command = new GetObjectCommand({
    Bucket: R2_BUCKET_NAME,
    Key: objectKey,
  });
  const url = await getSignedUrl(r2Client, command, {
    expiresIn: CACHEABLE_TTL_SECONDS,
    signingDate: new Date(bucketStart * 1000),
  });
  const maxAge = bucketStart + CACHEABLE_TTL_SECONDS - nowSeconds - CACHEABLE_MARGIN_SECONDS;
  return { url, maxAge };
}

/**
 * PUT prefirmado que solo acepta exactamente `contentLength` bytes: el tamaño
 * entra en la firma, así que el navegador no puede subir más de lo reservado.
 */
export async function getPresignedSizedUploadUrl(
  objectKey: string,
  contentType: string,
  contentLength: number,
  expiresIn: number
): Promise<string> {
  const command = new PutObjectCommand({
    Bucket: R2_BUCKET_NAME,
    Key: objectKey,
    ContentType: contentType,
    ContentLength: contentLength,
  });
  return getSignedUrl(r2Client, command, {
    expiresIn,
    signableHeaders: new Set(["content-length", "content-type"]),
  });
}

/** Tamaño y ETag del objeto, o null si no existe. */
export async function headObject(objectKey: string): Promise<{ size: number; etag: string } | null> {
  try {
    const head = await r2Client.send(new HeadObjectCommand({ Bucket: R2_BUCKET_NAME, Key: objectKey }));
    return head.ContentLength !== undefined && head.ETag ? { size: head.ContentLength, etag: head.ETag } : null;
  } catch {
    return null;
  }
}

/**
 * Descarga el objeto solo si sigue siendo la versión medida (mismo ETag): si
 * alguien lo reescribió entre la medición y la lectura, falla en vez de
 * devolver bytes distintos de los verificados.
 */
export async function getObjectIfMatch(objectKey: string, etag: string): Promise<Buffer | null> {
  try {
    const res = await r2Client.send(new GetObjectCommand({ Bucket: R2_BUCKET_NAME, Key: objectKey, IfMatch: etag }));
    return res.Body ? Buffer.from(await res.Body.transformToByteArray()) : null;
  } catch {
    return null;
  }
}

export async function putObject(
  objectKey: string,
  body: Buffer,
  contentType: string,
  abortSignal?: AbortSignal
): Promise<void> {
  await r2Client.send(
    new PutObjectCommand({ Bucket: R2_BUCKET_NAME, Key: objectKey, Body: body, ContentType: contentType }),
    { abortSignal }
  );
}

/** Tamaño real del objeto en el bucket, o null si no existe. */
export async function getObjectSize(objectKey: string): Promise<number | null> {
  try {
    const head = await r2Client.send(
      new HeadObjectCommand({ Bucket: R2_BUCKET_NAME, Key: objectKey })
    );
    return head.ContentLength ?? null;
  } catch {
    return null;
  }
}

export async function deleteObject(objectKey: string): Promise<void> {
  const command = new DeleteObjectCommand({
    Bucket: R2_BUCKET_NAME,
    Key: objectKey,
  });
  await r2Client.send(command);
}

/**
 * Como deleteObjects, pero devuelve las claves que R2 no pudo borrar
 * (DeleteObjects responde 200 aunque algunos objetos fallen).
 */
export async function deleteObjectsReport(objectKeys: string[], abortSignal?: AbortSignal): Promise<Set<string>> {
  const failed = new Set<string>();
  for (let i = 0; i < objectKeys.length; i += 1000) {
    const batch = objectKeys.slice(i, i + 1000);
    try {
      // Un aborto cuenta como fallo: quien llama lo trata como limpieza pendiente
      const res = await r2Client.send(
        new DeleteObjectsCommand({ Bucket: R2_BUCKET_NAME, Delete: { Objects: batch.map((Key) => ({ Key })) } }),
        { abortSignal }
      );
      for (const err of res.Errors ?? []) if (err.Key) failed.add(err.Key);
    } catch {
      batch.forEach((k) => failed.add(k));
    }
  }
  return failed;
}

export async function deleteObjects(objectKeys: string[]): Promise<void> {
  // DeleteObjects acepta como máximo 1000 claves por llamada
  for (let i = 0; i < objectKeys.length; i += 1000) {
    const command = new DeleteObjectsCommand({
      Bucket: R2_BUCKET_NAME,
      Delete: {
        Objects: objectKeys.slice(i, i + 1000).map((Key) => ({ Key })),
      },
    });
    await r2Client.send(command);
  }
}

export function getObjectKey(
  userId: string,
  projectId: string,
  photoId: string,
  ext: string
): string {
  return `${userId}/${projectId}/originals/${photoId}.${ext}`;
}

export function getGuestStagingKey(userId: string, projectId: string, uploadId: string, ext: string) {
  return `${userId}/${projectId}/guest-staging/${uploadId}.${ext}`;
}

export function getThumbnailKey(
  userId: string,
  projectId: string,
  photoId: string
): string {
  return `${userId}/${projectId}/thumbnails/${photoId}.webp`;
}

/**
 * Clave de la vista previa (`previews/{id}.webp`), derivada de la del original
 * para no necesitar columna nueva. Null si la clave no sigue el formato.
 */
export function getPreviewKey(objectKey: string): string | null {
  const match = /^([^/]+)\/([^/]+)\/originals\/([^/]+?)(\.[^./]+)?$/.exec(objectKey);
  return match ? `${match[1]}/${match[2]}/previews/${match[3]}.webp` : null;
}

/** Marca de que el original no se puede convertir: no se vuelve a intentar. */
export function previewFailureKey(previewKey: string) {
  return `${previewKey}.failed`;
}

/** El original y todo lo que se deriva de él: miniatura, vista previa y su marca de fallo. */
export function photoObjectKeys(photo: { objectKey: string; thumbnailKey: string | null }): string[] {
  const preview = getPreviewKey(photo.objectKey);
  return [photo.objectKey, photo.thumbnailKey, preview, preview && previewFailureKey(preview)].filter(
    (k): k is string => Boolean(k)
  );
}

/** Descarga el objeto completo, o null si no existe. */
export async function getObjectBuffer(objectKey: string, abortSignal?: AbortSignal): Promise<Buffer | null> {
  try {
    const res = await r2Client.send(new GetObjectCommand({ Bucket: R2_BUCKET_NAME, Key: objectKey }), {
      abortSignal,
    });
    return res.Body ? Buffer.from(await res.Body.transformToByteArray()) : null;
  } catch {
    return null;
  }
}


/** Una página (hasta 1000) de las claves bajo `prefix`. */
export async function listObjectsPage(
  prefix: string,
  continuationToken?: string,
  abortSignal?: AbortSignal
): Promise<{ objects: { key: string; lastModified: Date | null }[]; next?: string }> {
  const res = await r2Client.send(
    new ListObjectsV2Command({
      Bucket: R2_BUCKET_NAME,
      Prefix: prefix,
      ContinuationToken: continuationToken,
      MaxKeys: 1000,
    }),
    { abortSignal }
  );
  return {
    objects: (res.Contents ?? []).flatMap((o) => (o.Key ? [{ key: o.Key, lastModified: o.LastModified ?? null }] : [])),
    next: res.IsTruncated ? res.NextContinuationToken : undefined,
  };
}
