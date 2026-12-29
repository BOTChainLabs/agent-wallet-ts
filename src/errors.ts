import type { AccountFundedDeployment, DeploymentQuote } from "./types.js";

/** Stable error codes aligned with wallet-external.v1.yaml / W5 §2.2. */
export const ErrorCode = {
  ProjectAuthRequired: "PROJECT_AUTH_REQUIRED",
  PlatformSponsorshipRequired: "PLATFORM_SPONSORSHIP_REQUIRED",
  WhitelistDenied: "WHITELIST_DENIED",
  TokenNotAllowed: "TOKEN_NOT_ALLOWED",
  NotFound: "NOT_FOUND",
  InvalidRequest: "INVALID_REQUEST",
  DeploymentGasPolicyConflict: "DEPLOYMENT_GAS_POLICY_CONFLICT",
  WalletNotReady: "WALLET_NOT_READY",
  WalletAlreadyDeployed: "WALLET_ALREADY_DEPLOYED",
  DeploymentInProgress: "DEPLOYMENT_IN_PROGRESS",
  IdempotencyKeyConflicts: "IDEMPOTENCY_KEY_CONFLICTS",
  InsufficientGasBalance: "INSUFFICIENT_GAS_BALANCE",
  DeploymentRejected: "DEPLOYMENT_REJECTED",
  InsufficientBalance: "INSUFFICIENT_BALANCE",
  DeploymentEstimateUnavailable: "DEPLOYMENT_ESTIMATE_UNAVAILABLE",
  DeploymentSubmissionUnavailable: "DEPLOYMENT_SUBMISSION_UNAVAILABLE",
  InternalError: "INTERNAL_ERROR",
  NotImplemented: "NOT_IMPLEMENTED",
  SetupInProgress: "SETUP_IN_PROGRESS",
  FundRequired: "FUND_REQUIRED",
  LegacyPaymentForbidden: "LEGACY_PAYMENT_FORBIDDEN",
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

/** Local validation sentinel errors (before any HTTP call). */
export class WalletClientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WalletClientError";
  }
}

export const ErrMissingApiKey = new WalletClientError(
  "wallet: missing API Key",
);
export const ErrMissingBaseUrl = new WalletClientError(
  "wallet: missing base URL",
);
export const ErrInvalidBaseUrl = new WalletClientError(
  "wallet: base URL must be an absolute http(s) URL without a query string",
);
export const ErrInsecureBaseUrl = new WalletClientError(
  "wallet: base URL must use https (or allowHttpLocalhost for loopback http)",
);
export const ErrRedirectNotAllowed = new WalletClientError(
  "wallet: HTTP redirect is not allowed",
);
export const ErrMissingIdempotencyKey = new WalletClientError(
  "wallet: missing Idempotency-Key",
);
export const ErrMissingWalletId = new WalletClientError(
  "wallet: missing wallet id",
);
export const ErrWaitTimeout = new WalletClientError(
  "wallet: wait for deployment timed out",
);
/**
 * Single HTTP request timeout (response headers or body).
 * Write ops can safely retry with the same idempotency key, or re-query.
 * Distinct from caller AbortSignal cancellation.
 */
export const ErrRequestTimeout = new WalletClientError(
  "wallet: request timed out",
);

/**
 * Wallet Service HTTP error body.
 * Aligned with Go `wallet.APIError` and the TS helpers below.
 */
export class WalletApiError extends Error {
  readonly status: number;
  readonly errorCode: string;
  readonly errorMessage: string;
  /** Set when errorCode is INSUFFICIENT_GAS_BALANCE. */
  readonly quote?: DeploymentQuote;
  /**
   * Set when details carry an AccountFundedDeployment projection
   * (e.g. DEPLOYMENT_SUBMISSION_UNAVAILABLE / DEPLOYMENT_REJECTED).
   */
  readonly deployment?: AccountFundedDeployment;
  /** Raw JSON details when not decoded as quote/deployment. */
  readonly details?: unknown;
  readonly body?: string;

  constructor(opts: {
    status: number;
    errorCode?: string;
    errorMessage?: string;
    quote?: DeploymentQuote;
    deployment?: AccountFundedDeployment;
    details?: unknown;
    body?: string;
  }) {
    const code = opts.errorCode ?? "";
    const msg = opts.errorMessage ?? "";
    super(
      code && msg
        ? `wallet: HTTP ${opts.status} ${code}: ${msg}`
        : msg
          ? `wallet: HTTP ${opts.status}: ${msg}`
          : `wallet: HTTP ${opts.status}`,
    );
    this.name = "WalletApiError";
    this.status = opts.status;
    this.errorCode = code;
    this.errorMessage = msg;
    if (opts.quote !== undefined) this.quote = opts.quote;
    if (opts.deployment !== undefined) this.deployment = opts.deployment;
    if (opts.details !== undefined) this.details = opts.details;
    if (opts.body !== undefined) this.body = opts.body;
  }
}

/**
 * Whether the caller may safely retry with the same idempotency key after backoff
 * (or re-query). Aligned with Go `IsRetryable`.
 *
 * Retryable: 503 estimate/submit unavailable, 5xx, `ErrWaitTimeout`,
 * `ErrRequestTimeout` (HTTP header or body). Not retryable: caller abort,
 * 4xx business codes (including INSUFFICIENT_GAS_BALANCE / DEPLOYMENT_REJECTED).
 */
export function isRetryable(err: unknown): boolean {
  if (err instanceof WalletApiError) {
    switch (err.errorCode) {
      case ErrorCode.DeploymentEstimateUnavailable:
      case ErrorCode.DeploymentSubmissionUnavailable:
      case ErrorCode.InternalError:
        return true;
      default:
        break;
    }
    if (err.status >= 500) return true;
    return false;
  }
  if (isSentinel(err, ErrWaitTimeout) || isSentinel(err, ErrRequestTimeout)) {
    return true;
  }
  return false;
}

function isSentinel(err: unknown, sentinel: WalletClientError): boolean {
  return (
    err === sentinel ||
    (err instanceof WalletClientError && err.message === sentinel.message)
  );
}

/** 422 INSUFFICIENT_GAS_BALANCE. */
export function isInsufficientGasBalance(err: unknown): boolean {
  return (
    err instanceof WalletApiError &&
    err.errorCode === ErrorCode.InsufficientGasBalance
  );
}

/**
 * 409 DEPLOYMENT_IN_PROGRESS (active deployment UserOp).
 * Replay DeployWallet with the original idempotency key, then wait —
 * do not start a new quote/deploy.
 */
export function isDeploymentInProgress(err: unknown): boolean {
  return (
    err instanceof WalletApiError &&
    err.errorCode === ErrorCode.DeploymentInProgress
  );
}

/**
 * 409 WALLET_ALREADY_DEPLOYED.
 * Re-fetch the wallet; if deployment_status is DEPLOYED, no further deploy is needed.
 */
export function isWalletAlreadyDeployed(err: unknown): boolean {
  return (
    err instanceof WalletApiError &&
    err.errorCode === ErrorCode.WalletAlreadyDeployed
  );
}

/**
 * Whether Bundler acceptance is still unknown.
 * Prefer continuing waitForDeployment / re-query; do not start a new deploy.
 */
export function isSubmissionUnknown(err: unknown): boolean {
  return (
    err instanceof WalletApiError &&
    err.deployment !== undefined &&
    err.deployment.submissionUnknown === true
  );
}

/** 422 FUND_REQUIRED (Kernel needs USDT / BOT gas for setup). */
export function isFundRequired(err: unknown): boolean {
  return (
    err instanceof WalletApiError && err.errorCode === ErrorCode.FundRequired
  );
}

/** LEGACY_PAYMENT_FORBIDDEN under AGENT_AUTH_REQUIRED. */
export function isLegacyPaymentForbidden(err: unknown): boolean {
  return (
    err instanceof WalletApiError &&
    err.errorCode === ErrorCode.LegacyPaymentForbidden
  );
}

export function decodeApiError(status: number, raw: string): WalletApiError {
  let errorCode = "";
  let errorMessage = "";
  let details: unknown;
  let quote: DeploymentQuote | undefined;
  let deployment: AccountFundedDeployment | undefined;

  try {
    const envelope = JSON.parse(raw) as {
      error_code?: string;
      error_message?: string;
      details?: unknown;
    };
    errorCode = envelope.error_code ?? "";
    errorMessage = envelope.error_message ?? "";
    details = envelope.details;
    if (details != null && typeof details === "object") {
      if (errorCode === ErrorCode.InsufficientGasBalance) {
        const q = mapDeploymentQuote(details as Record<string, unknown>);
        if (q.accountAddress) quote = q;
      } else {
        const d = mapAccountFundedDeployment(
          details as Record<string, unknown>,
        );
        if (d.userOpHash) deployment = d;
      }
    }
  } catch {
    // Non-JSON response body
  }

  if (!errorCode && !errorMessage) {
    errorMessage = raw.trim() || statusText(status);
    if (status >= 500) errorCode = ErrorCode.InternalError;
  }

  return new WalletApiError({
    status,
    errorCode,
    errorMessage,
    quote,
    deployment,
    details,
    body: raw,
  });
}

function statusText(status: number): string {
  const map: Record<number, string> = {
    400: "Bad Request",
    401: "Unauthorized",
    403: "Forbidden",
    404: "Not Found",
    409: "Conflict",
    422: "Unprocessable Entity",
    500: "Internal Server Error",
    502: "Bad Gateway",
    503: "Service Unavailable",
  };
  return map[status] ?? `HTTP ${status}`;
}

/** Used by client response mapping; also exported when errors embed quote/deploy. */
export function mapDeploymentQuote(
  raw: Record<string, unknown>,
): DeploymentQuote {
  return {
    chainId: num(raw.chain_id),
    accountAddress: str(raw.account_address),
    currentBalance: str(raw.current_balance),
    requiredBalance: str(raw.required_balance),
    recommendedDeposit: str(raw.recommended_deposit),
    fundingRequired: Boolean(raw.funding_required),
    expiresAt: str(raw.expires_at),
  };
}

export function mapAccountFundedDeployment(
  raw: Record<string, unknown>,
): AccountFundedDeployment {
  const out: AccountFundedDeployment = {
    walletId: str(raw.wallet_id),
    chainId: num(raw.chain_id),
    userOpHash: str(raw.user_op_hash),
    status: str(raw.status),
    deploymentStatus: str(raw.deployment_status),
  };
  if (raw.submission_unknown === true) out.submissionUnknown = true;
  if ("tx_hash" in raw) out.txHash = raw.tx_hash == null ? null : str(raw.tx_hash);
  if ("gas_cost" in raw)
    out.gasCost = raw.gas_cost == null ? null : str(raw.gas_cost);
  return out;
}

function str(v: unknown): string {
  return v == null ? "" : String(v);
}

function num(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v === "string" && v !== "") return Number(v);
  return 0;
}
