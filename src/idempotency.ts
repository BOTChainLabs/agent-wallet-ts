import { randomBytes } from "node:crypto";

/**
 * Returns a new opaque key suitable for Idempotency-Key (≤128 chars).
 * Callers must pass it explicitly to write methods; the SDK never
 * auto-attaches a generated key.
 */
export function generateIdempotencyKey(): string {
  return `idem_${randomBytes(16).toString("hex")}`;
}

/**
 * Idempotency-Key Wallet Service requires for POST .../payment-readiness.
 * Pass as `PaymentReadinessInput.idempotencyKey`.
 */
export function canonicalPaymentReadyKey(
  walletId: string,
  chainId: number,
  asset: string,
): string {
  return `payment-ready:${walletId.trim()}:${chainId}:${asset.trim().toLowerCase()}`;
}

/**
 * Idempotency-Key Wallet Service requires for
 * POST .../payment-setup/permit2-approval (canonical setup, not refresh).
 */
export function canonicalPermit2SetupKey(
  walletId: string,
  chainId: number,
  asset: string,
): string {
  return `permit2-setup:${walletId.trim()}:${chainId}:${asset.trim().toLowerCase()}`;
}
