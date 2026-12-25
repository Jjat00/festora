/**
 * Freno de intentos fallidos en memoria. Cada instancia del servidor lleva su
 * propia cuenta, así que frena la fuerza bruta pero no es un tope global.
 */
type Entry = { count: number; resetAt: number };

const MAX_KEYS = 10_000;
const attempts = new Map<string, Entry>();

/** Anota un intento y dice si se permite. Se cuenta antes de verificar para que no se cuelen en paralelo. */
export function takeAttempt(key: string, limit: number, windowMs: number): boolean {
  const now = Date.now();
  const entry = attempts.get(key);
  if (!entry || entry.resetAt <= now) {
    if (attempts.size >= MAX_KEYS) {
      for (const [k, e] of attempts) if (e.resetAt <= now) attempts.delete(k);
      if (attempts.size >= MAX_KEYS) attempts.delete(attempts.keys().next().value!);
    }
    attempts.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (entry.count >= limit) return false;
  entry.count++;
  return true;
}

/** Devuelve el intento que resultó correcto: solo cuentan los fallidos. */
export function refundAttempt(key: string) {
  const entry = attempts.get(key);
  if (entry && entry.count > 0) entry.count--;
}
