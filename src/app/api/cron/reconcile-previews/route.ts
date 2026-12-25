import { NextResponse } from "next/server";
import { reconcilePendingPreviews } from "@/lib/preview";

export const maxDuration = 60;

/**
 * Cron diario: resuelve las escrituras de vistas previas que quedaron en duda
 * (ver reconcilePendingPreviews). Va aparte del cron de embeddings para no
 * quitarle tiempo. Protegido con CRON_SECRET.
 */
export async function GET(request: Request) {
  const authHeader = request.headers.get("authorization");
  if (!process.env.CRON_SECRET || authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    return NextResponse.json(await reconcilePendingPreviews());
  } catch (err) {
    console.error("[preview-reconcile] Error:", err);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
