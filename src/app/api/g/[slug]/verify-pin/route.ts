import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { verifyPin, createPinToken } from "@/lib/pin";
import { PIN_COOKIE_MAX_AGE, PIN_FAILURES_LIMIT, PIN_FAILURES_WINDOW_MS } from "@/lib/constants";
import { refundAttempt, takeAttempt } from "@/lib/rate-limit";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ slug: string }> }
) {
  const { slug } = await params;
  const body = (await req.json().catch(() => null)) as { pin?: unknown } | null;
  const pin = body?.pin;

  if (typeof pin !== "string" || !pin) {
    return NextResponse.json({ error: "PIN required" }, { status: 400 });
  }

  const project = await prisma.project.findUnique({
    where: { slug },
    select: { id: true, pin: true, status: true },
  });

  if (!project || !project.pin) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  if (project.status === "ARCHIVED") {
    return NextResponse.json({ error: "Gallery not available" }, { status: 410 });
  }

  // Vercel fija x-forwarded-for con la IP real del visitante
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0].trim() || "unknown";
  const attemptKey = `pin:${slug}:${ip}`;
  if (!takeAttempt(attemptKey, PIN_FAILURES_LIMIT, PIN_FAILURES_WINDOW_MS)) {
    return NextResponse.json(
      { error: "Demasiados intentos. Espera unos minutos y vuelve a probar." },
      { status: 429 }
    );
  }

  const valid = await verifyPin(pin, project.pin);
  if (!valid) {
    return NextResponse.json({ error: "Invalid PIN" }, { status: 401 });
  }

  refundAttempt(attemptKey);
  const token = await createPinToken(slug, project.pin);

  const response = NextResponse.json({ success: true });
  response.cookies.set(`festora_pin_${slug}`, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: PIN_COOKIE_MAX_AGE,
    path: "/",
  });

  return response;
}
