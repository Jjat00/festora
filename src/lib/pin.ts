import { createHash } from "node:crypto";
import bcrypt from "bcryptjs";
import { SignJWT, jwtVerify } from "jose";

function pinSecret(): Uint8Array {
  const secret = process.env.AUTH_SECRET;
  // Sin secreto se falla: con uno por defecto cualquiera podría firmar accesos
  if (!secret) throw new Error("AUTH_SECRET is not set");
  return new TextEncoder().encode(secret);
}

/** Huella del PIN vigente: al cambiarlo, los accesos dados con el anterior dejan de valer. */
function pinVersion(pinHash: string): string {
  return createHash("sha256").update(pinHash).digest("base64url").slice(0, 16);
}

export async function hashPin(pin: string): Promise<string> {
  return bcrypt.hash(pin, 10);
}

export async function verifyPin(pin: string, hash: string): Promise<boolean> {
  return bcrypt.compare(pin, hash);
}

export async function createPinToken(slug: string, pinHash: string): Promise<string> {
  return new SignJWT({ slug, v: pinVersion(pinHash) })
    .setProtectedHeader({ alg: "HS256" })
    .setExpirationTime("7d")
    .sign(pinSecret());
}

export async function verifyPinToken(
  token: string,
  slug: string,
  pinHash: string
): Promise<boolean> {
  try {
    const { payload } = await jwtVerify(token, pinSecret());
    if (payload.slug !== slug) return false;
    // Los accesos emitidos antes de incluir la huella se aceptan hasta que
    // venzan solos (7 días), para no volver a pedir el PIN a quien ya entró.
    return payload.v === undefined || payload.v === pinVersion(pinHash);
  } catch {
    return false;
  }
}
