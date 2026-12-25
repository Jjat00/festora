"use server";

import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { canAccessProject } from "@/lib/selection";
import { generateQueryEmbedding } from "@/lib/ai/embeddings";

export interface SearchResult {
  id: string;
  thumbnailKey: string | null;
  originalFilename: string;
  width: number | null;
  height: number | null;
  llmCategory: string | null;
  compositeScore: number | null;
  similarity: number;
}

export interface GallerySearchResult extends SearchResult {
  selected: boolean;
}

const MIN_SIMILARITY = 0.3;
const MAX_QUERY_LENGTH = 200;
const MAX_RESULTS = 50;

/** Columnas de cada búsqueda; `p` es "Photo". */
const PROJECT_COLUMNS = `p.id, p."thumbnailKey", p."originalFilename", p.width, p.height,
  p."llmCategory", p."compositeScore"`;
const GALLERY_COLUMNS = `${PROJECT_COLUMNS},
  EXISTS (SELECT 1 FROM "Selection" s WHERE s."photoId" = p.id) AS selected`;

/** Busca por cosine similarity en pgvector. Lanza si Gemini no responde. */
async function searchByEmbedding<T extends SearchResult>(
  columns: string,
  projectId: string,
  query: string,
  limit: number,
): Promise<T[]> {
  const queryEmbedding = await generateQueryEmbedding(query);
  const results = await prisma.$queryRawUnsafe<T[]>(
    `SELECT ${columns}, 1 - (p.embedding <=> $1::vector) AS similarity
    FROM "Photo" p
    WHERE p."projectId" = $2
      AND p.embedding IS NOT NULL
      AND p."embeddingStatus" = 'DONE'
    ORDER BY p.embedding <=> $1::vector
    LIMIT $3`,
    `[${queryEmbedding.join(",")}]`,
    projectId,
    limit,
  );
  return results.filter((r) => r.similarity >= MIN_SIMILARITY);
}

/**
 * Respaldo sin IA: busca las palabras en las descripciones ya guardadas.
 * Basta con que coincida una palabra; las que más coinciden salen primero.
 */
async function searchByDescription<T extends SearchResult>(
  columns: string,
  projectId: string,
  query: string,
  limit: number,
): Promise<T[]> {
  return prisma.$queryRawUnsafe<T[]>(
    `SELECT ${columns},
      ts_rank(to_tsvector('spanish', p."embeddingDescription"), q.words)::float8 AS similarity
    FROM "Photo" p,
      (SELECT replace(plainto_tsquery('spanish', $1)::text, '&', '|')::tsquery AS words) q
    WHERE p."projectId" = $2
      AND to_tsvector('spanish', p."embeddingDescription") @@ q.words
    ORDER BY similarity DESC, p.id
    LIMIT $3`,
    query,
    projectId,
    limit,
  );
}

async function searchPhotos<T extends SearchResult>(
  columns: string,
  projectId: string,
  query: string,
  limit: number,
): Promise<T[]> {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_RESULTS) return [];
  const trimmed = query.trim();
  if (!trimmed || trimmed.length > MAX_QUERY_LENGTH) return [];

  try {
    return await searchByEmbedding<T>(columns, projectId, trimmed, limit);
  } catch (err) {
    console.error("[search] Falló la búsqueda por embeddings, se usa el respaldo por texto:", err);
    const results = await searchByDescription<T>(columns, projectId, trimmed, limit);
    // Sin coincidencias no se sabe si las hay: que la interfaz muestre el fallo, no "0 resultados"
    if (results.length === 0) throw err;
    return results;
  }
}

/**
 * Búsqueda semántica de fotos para el fotógrafo (autenticado).
 */
export async function searchProjectPhotos(
  projectId: string,
  query: string,
  limit: number = 20,
): Promise<SearchResult[]> {
  const session = await auth();
  if (!session?.user?.id) throw new Error("Not authenticated");

  // Verificar ownership
  const project = await prisma.project.findUnique({
    where: { id: projectId, userId: session.user.id },
    select: { id: true },
  });
  if (!project) throw new Error("Project not found");

  return searchPhotos<SearchResult>(PROJECT_COLUMNS, projectId, query, limit);
}

/**
 * Búsqueda semántica de fotos para la galería pública (cliente).
 * Una Server Action se puede llamar sin pasar por la página, así que el PIN se
 * comprueba también aquí.
 */
export async function searchGalleryPhotos(
  projectId: string,
  query: string,
  limit: number = 20,
): Promise<GallerySearchResult[]> {
  if (!(await canAccessProject(projectId))) throw new Error("Not authorized");

  return searchPhotos<GallerySearchResult>(GALLERY_COLUMNS, projectId, query, limit);
}
