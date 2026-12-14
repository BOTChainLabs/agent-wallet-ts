/** BOT Chain server-side wallet SDK (`@botchainlabs/agent-wallet`). */

export { WalletClient } from "./client.js";
export { generateIdempotencyKey } from "./idempotency.js";
export {
  ErrorCode,
  ErrMissingApiKey,
  ErrMissingBaseUrl,
  ErrInvalidBaseUrl,
  ErrInsecureBaseUrl,
  ErrRedirectNotAllowed,
  ErrMissingIdempotencyKey,
  ErrMissingWalletId,
  ErrRequestTimeout,
  ErrWaitTimeout,
  WalletApiError,
  WalletClientError,
  isRetryable,
  isInsufficientGasBalance,
  isDeploymentInProgress,
  isWalletAlreadyDeployed,
  isSubmissionUnknown,
} from "./errors.js";
export type {
  AccountFundedDeployment,
  AllowlistEntry,
  AllowlistInput,
  BalanceSummary,
  ChainSnapshot,
  CreateWalletInput,
  CreateWalletResult,
  DeploymentQuote,
  NextAction,
  RequestOptions,
  TokenBalanceView,
  TransferInput,
  UserOp,
  WaitForDeploymentOptions,
  Wallet,
  WalletClientConfig,
  WalletDetail,
} from "./types.js";
export {
  AllowlistStatus,
  ChainId,
  DeploymentGasPolicy,
  DeploymentStatus,
  RequestSource,
  TokenBOTNative,
  UserOpStatus,
  UserOpType,
  WalletStatus,
} from "./types.js";
