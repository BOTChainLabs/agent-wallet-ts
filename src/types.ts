/**
 * Types mirror wallet-service OpenAPI `wallet-external.v1.yaml` (info.version 0.1.0).
 * Amounts are BOT / token smallest-unit decimal integer strings.
 * Distinguish `user_op_hash` (ERC-4337) from `tx_hash` (on-chain transaction).
 */

export const DeploymentStatus = {
  Predicted: "PREDICTED",
  Deploying: "DEPLOYING",
  Deployed: "DEPLOYED",
} as const;
export type DeploymentStatus =
  (typeof DeploymentStatus)[keyof typeof DeploymentStatus];

export const DeploymentGasPolicy = {
  AccountFunded: "ACCOUNT_FUNDED",
  PlatformSponsored: "PLATFORM_SPONSORED",
} as const;
export type DeploymentGasPolicy =
  (typeof DeploymentGasPolicy)[keyof typeof DeploymentGasPolicy];

export const WalletStatus = {
  Active: "ACTIVE",
  Paused: "PAUSED",
  Revoked: "REVOKED",
} as const;
export type WalletStatus = (typeof WalletStatus)[keyof typeof WalletStatus];

export const UserOpStatus = {
  Built: "BUILT",
  Signed: "SIGNED",
  Submitted: "SUBMITTED",
  Included: "INCLUDED",
  Succeeded: "SUCCEEDED",
  Reverted: "REVERTED",
  Failed: "FAILED",
} as const;
export type UserOpStatus = (typeof UserOpStatus)[keyof typeof UserOpStatus];

export const UserOpType = {
  Deploy: "DEPLOY",
  Transfer: "TRANSFER",
} as const;
export type UserOpType = (typeof UserOpType)[keyof typeof UserOpType];

export const AllowlistStatus = {
  Active: "ACTIVE",
  Revoked: "REVOKED",
} as const;
export type AllowlistStatus =
  (typeof AllowlistStatus)[keyof typeof AllowlistStatus];

/** Native BOT sentinel for transfer `token_address`. */
export const TokenBOTNative = "BOT_NATIVE";

export const RequestSource = {
  API: "API",
  Console: "CONSOLE",
  Admin: "ADMIN",
} as const;
export type RequestSource = (typeof RequestSource)[keyof typeof RequestSource];

/**
 * Wallet protection modes (GET/PUT .../auth-mode).
 * `setAuthMode("AGENT_AUTH_REQUIRED")` is pre-binding wallet admin state —
 * not Auth SwitchToAuthPaymentMode (that lives in the Auth SDK).
 */
export const AuthMode = {
  Legacy: "LEGACY",
  AgentAuthRequired: "AGENT_AUTH_REQUIRED",
} as const;
export type AuthMode = (typeof AuthMode)[keyof typeof AuthMode];

export const AuthModeSource = {
  Migration: "MIGRATION",
  Manual: "MANUAL",
} as const;
export type AuthModeSource =
  (typeof AuthModeSource)[keyof typeof AuthModeSource];

/** Must be sent as `confirmation` when setting LEGACY. */
export const AuthModeDowngradeConfirm = "DISABLE_AGENT_AUTH";

export const PaymentReadinessStatus = {
  Ready: "READY",
  SetupInProgress: "SETUP_IN_PROGRESS",
} as const;
export type PaymentReadinessStatus =
  (typeof PaymentReadinessStatus)[keyof typeof PaymentReadinessStatus];

/** Only allowance policy Wallet Service accepts for Permit2 setup. */
export const Permit2ApprovalPolicy = "K0_CONFIGURED_LIMIT";

export const ChainId = {
  BohrTestnet: 968,
  BOTMainnet: 677,
} as const;

export type WalletClientConfig = {
  baseUrl: string;
  apiKey: string;
  /**
   * Injected fetch (defaults to global `fetch`).
   * Custom implementations must refuse redirects the same way the default
   * path does (`redirect: "error"`); the SDK cannot stop a custom fetch from
   * forwarding `X-API-Key` to a next hop.
   */
  fetch?: typeof fetch;
  /** Per-request HTTP timeout in ms (default 30_000). Separate from waitForDeployment timeout. */
  defaultTimeoutMs?: number;
  /**
   * Permit `http://` only for localhost / loopback hosts.
   * Production `baseUrl` must be absolute `https://`.
   */
  allowHttpLocalhost?: boolean;
};

/** Optional per-call HTTP controls (passed through to fetch + body read). */
export type RequestOptions = {
  signal?: AbortSignal;
  /** Override defaultTimeoutMs for this call only. */
  timeoutMs?: number;
};

/**
 * Body for POST /v1/wallets. `idempotencyKey` is required (header); SDK never invents one.
 * External projects must not send `callback_url`; the field is not exposed.
 */
export type CreateWalletInput = {
  externalAgentId: string;
  chainId: number;
  identityId?: string;
  idempotencyKey: string;
};

export type NextAction = {
  method: string;
  path: string;
};

export type CreateWalletResult = {
  wallet: Wallet;
  replayed: boolean;
  nextAction?: NextAction;
};

/** Base wallet object (create / by-external-id / waitForDeployment). */
export type Wallet = {
  walletId: string;
  projectId: string;
  externalAgentId: string;
  identityId?: string | null;
  chainId: number;
  ownerAddress: string;
  accountAddress: string;
  deploymentStatus: string;
  deploymentGasPolicy?: string;
  status: string;
  deployTxHash?: string | null;
  createdAt: string;
  updatedAt: string;
};

/** GET /v1/wallets/{id} — wallet + chain snapshot + balance. */
export type WalletDetail = Wallet & {
  gasFundingTxHash?: string | null;
  deployedAt?: string | null;
  chain: ChainSnapshot;
  latestUserOp?: UserOp | null;
  balance: BalanceSummary;
};

export type ChainSnapshot = {
  chainId: number;
  accountImpl: string;
  accountFactory: string;
  entryPoint: string;
  kernelVersion: string;
  validatorAddress: string;
  salt: string;
};

export type BalanceSummary = {
  native?: string | null;
  nativeSpendable?: string | null;
  gasReserve?: string | null;
  tokens?: TokenBalanceView[];
  fetchedAt?: string | null;
  unavailable?: string;
};

export type TokenBalanceView = {
  tokenAddress: string;
  symbol?: string;
  decimals?: number | null;
  balance?: string;
  spendable?: string;
  unavailable?: string;
};

/** GET .../deployment-quote (and 422 INSUFFICIENT_GAS_BALANCE details). */
export type DeploymentQuote = {
  chainId: number;
  accountAddress: string;
  currentBalance: string;
  requiredBalance: string;
  recommendedDeposit: string;
  fundingRequired: boolean;
  /** ISO-8601; quote TTL is 60s server-side. */
  expiresAt: string;
};

/** Self-funded deploy response (not a full UserOp). */
export type AccountFundedDeployment = {
  walletId: string;
  chainId: number;
  userOpHash: string;
  status: string;
  deploymentStatus: string;
  submissionUnknown?: boolean;
  txHash?: string | null;
  gasCost?: string | null;
};

export type AllowlistInput = {
  chainId?: number;
  address: string;
  allowedActions?: string;
  createdBy: string;
  label?: string;
  idempotencyKey: string;
};

export type AllowlistEntry = {
  entryId: string;
  walletId: string;
  chainId: number;
  address: string;
  label?: string | null;
  allowedActions: string;
  status: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

export type TransferInput = {
  receiver: string;
  tokenAddress: string;
  amount: string;
  requestSource?: string;
  idempotencyKey: string;
};

/** GET /v1/user-operations/{hash} (and transfer 202 body). */
export type UserOp = {
  userOpHash: string;
  walletId: string;
  chainId: number;
  opType: string;
  status: string;
  sender: string;
  nonce?: string | null;
  receiver?: string | null;
  tokenAddress?: string | null;
  amount?: string | null;
  bundlerRef?: string | null;
  txHash?: string | null;
  blockNumber?: number | null;
  gasCost?: string | null;
  attempt: number;
  lastError?: string | null;
  submissionUnknown?: boolean;
  createdAt: string;
  updatedAt: string;
};

export type WaitForDeploymentOptions = {
  userOpHash?: string;
  /** Overall wait budget in ms (default 5 minutes). */
  timeoutMs?: number;
  /** Poll interval in ms (default 2_000). Bounded by the wait timeout. */
  pollIntervalMs?: number;
  signal?: AbortSignal;
};

/**
 * PUT /v1/wallets/{walletId}/auth-mode.
 * `idempotencyKey` is required (header); SDK never invents one.
 * `confirmation` must be DISABLE_AGENT_AUTH when authMode is LEGACY.
 */
export type SetAuthModeInput = {
  walletId: string;
  authMode: "LEGACY" | "AGENT_AUTH_REQUIRED" | string;
  reason: string;
  confirmation?: string;
  idempotencyKey: string;
};

/** GET/PUT .../auth-mode response. `updatedAt` may be null for migration defaults. */
export type AuthModeView = {
  walletId: string;
  authMode: string;
  authModeSource: string;
  updatedAt: string | null;
  replayed: boolean;
};

/**
 * POST /v1/auth-resource-control-assertions.
 * `resource` / `grant` / `grantLimits` must match the Auth binding challenge;
 * do not invent payer.
 */
export type CreateResourceControlAssertionInput = {
  challengeToken: string;
  resource: Record<string, unknown>;
  grant: Record<string, unknown>;
  grantLimits: Record<string, unknown>;
  idempotencyKey: string;
};

/** Assertion API response. Hand `resourceControlAssertion` to Auth CreateBinding. */
export type ResourceControlAssertionResult = {
  resourceControlAssertion: string;
  resource: Record<string, unknown>;
  grant: Record<string, unknown>;
  grantLimits: Record<string, unknown>;
  expiresAt: string;
  replayed: boolean;
};

/**
 * POST /v1/auth-wallet-exit-assertions.
 * `authProjectId` is the Auth Controller project that will call DisablePaymentProtection.
 * Uses project X-API-Key only — never Controller Key.
 */
export type CreateWalletExitAssertionInput = {
  walletId: string;
  authProjectId: string;
  idempotencyKey: string;
};

/** Hand `walletExitAssertion` to Auth DisablePaymentProtection for pre-bind exit. */
export type WalletExitAssertionResult = {
  walletExitAssertion: string;
  walletId: string;
  walletProjectId: string;
  authProjectId: string;
  purpose: string;
  expiresAt: string;
  replayed: boolean;
};

/**
 * POST /v1/wallets/{walletId}/payment-readiness.
 * `idempotencyKey` must be `canonicalPaymentReadyKey(walletId, chainId, asset)`.
 */
export type PaymentReadinessInput = {
  walletId: string;
  chainId: number;
  /** Configured USDT address. */
  asset: string;
  /** Non-zero; used for PAYMENT/ALL allowlist check. */
  receiver: string;
  idempotencyKey: string;
};

/**
 * Readiness answer. READY → HTTP 200; SETUP_IN_PROGRESS → HTTP 202
 * (Approve outstanding). Both are success responses from this SDK method.
 */
export type PaymentReadinessResult = {
  status: string;
  userOpHash?: string;
  replayed?: boolean;
};

/**
 * POST .../payment-setup/permit2-approval.
 * Body must not include target/spender/amount/calldata.
 * `idempotencyKey` must be `canonicalPermit2SetupKey(walletId, chainId, asset)`.
 * Prefer calling before `setAuthMode("AGENT_AUTH_REQUIRED")`.
 */
export type CreatePermit2ApprovalInput = {
  walletId: string;
  /** Must equal the API Key's project. */
  payerProjectId: string;
  chainId: number;
  asset: string;
  /** Defaults to Permit2ApprovalPolicy when omitted. */
  approvalPolicy?: string;
  approvalId: string;
  idempotencyKey: string;
};

/** Unwrapped permit2-approval response envelope. */
export type CreatePermit2ApprovalResult = {
  userOperation: UserOp;
  replayed: boolean;
};
