# Changelog

## 0.1.0

- Initial release, aligned with `wallet-external.v1.yaml` `0.1.0` and `agent-wallet-go` v0.1.0.
- `WalletClient`: create / get / quote / account-funded deploy / wait for deploy / allowlist / transfer / get UserOp.
- Error helpers: `isRetryable`, `isInsufficientGasBalance`, `isDeploymentInProgress`, `isWalletAlreadyDeployed`, `isSubmissionUnknown`.
- `waitForDeployment` forwards the wait deadline and caller `AbortSignal` to each poll request; HTTP timeout covers the response body; `ErrRequestTimeout` is retryable (same idempotency key).
- Example: `examples/self-funded-deploy.ts` (chain 968 account-funded path).
