import { randomBytes } from "node:crypto";

/**
 * Returns a new opaque key suitable for Idempotency-Key (≤128 chars).
 * Callers must pass it explicitly to write methods; the SDK never
 * auto-attaches a generated key.
 */
export function generateIdempotencyKey(): string {
  return `idem_${randomBytes(16).toString("hex")}`;
}
