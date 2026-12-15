# Changelog

## Unreleased

- Auth pre-binding admin surface: `getAuthMode`, `setAuthMode`, `createResourceControlAssertion` (project `X-API-Key` only; no Auth payment signing).
- P1 payment setup: `ensurePaymentReadiness`, `createPermit2Approval`, plus `canonicalPaymentReadyKey` / `canonicalPermit2SetupKey` and `isFundRequired` / `isLegacyPaymentForbidden`.
- Remove public `callbackUrl` from create-wallet input (external projects must not set `callback_url`).
- Require absolute HTTPS `baseUrl`; opt-in `allowHttpLocalhost` for loopback HTTP only.
- Reject `baseUrl` values that include a query string (path join would otherwise absorb `/v1/...` into the query).
- Default fetch uses `redirect: "error"`; maps redirect failures to `ErrRedirectNotAllowed`.

## 0.1.0

- Initial release, aligned with `wallet-external.v1.yaml` `0.1.0` and `agent-wallet-go` v0.1.0.
- `WalletClient`: create / get / quote / account-funded deploy / wait for deploy / allowlist / transfer / get UserOp.
- Error helpers: `isRetryable`, `isInsufficientGasBalance`, `isDeploymentInProgress`, `isWalletAlreadyDeployed`, `isSubmissionUnknown`.
- `waitForDeployment` forwards the wait deadline and caller `AbortSignal` to each poll request; HTTP timeout covers the response body; `ErrRequestTimeout` is retryable (same idempotency key).
- Example: `examples/self-funded-deploy.ts` (chain 968 account-funded path).
