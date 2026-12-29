# agent-wallet-ts

BOT Chain **server-side wallet SDK** (TypeScript / Node). Your project backend holds a project API Key and calls Wallet Service for counterfactual wallet creation, deployment quotes, account-funded deploy, allowlist, restricted transfers, and related wallet admin APIs (`auth-mode`, resource-control assertions, payment readiness).

Owner private keys stay with the platform Key Worker. This SDK **does not accept or store** Owner keys, and it does not build UserOperations or estimate gas itself. Signing and on-chain submission are done by Wallet API.

| Chain | Chain ID | Notes |
| --- | --- | --- |
| Bohr testnet | `968` | Required for current examples and acceptance |
| BOT mainnet | `677` | Needs project and chain config from the platform |

Aligned with [`agent-wallet-go`](../agent-wallet-go/) on method surface and error semantics. Not the same product as the payment SDK or [`agent-identity-ts`](../agent-identity-ts/) (direct on-chain identity). Do not ship this as a browser SDK — the API Key must stay on the server.

## Install

```bash
npm install @botchainlabs/agent-wallet@0.2.0
```

Requires **Node.js ≥ 20** (native `fetch`).

## Quick start

```ts
import {
  WalletClient,
  generateIdempotencyKey,
  isInsufficientGasBalance,
} from "@botchainlabs/agent-wallet";

const client = new WalletClient({
  baseUrl: "https://wallet-api.bohr.life",
  apiKey: process.env.WALLET_API_KEY!,
});

const created = await client.createWallet({
  externalAgentId: "agent_demo_001",
  chainId: 968,
  idempotencyKey: generateIdempotencyKey(), // required on all write calls
});
```

Write operations that create side effects with ambiguous retry semantics (create / account-funded deploy / **add** allowlist / transfer) **must** supply an idempotency key. Omitting it throws locally; the SDK **never** generates one silently. `removeAllowlist` is exempt: it has no idempotency-key parameter; repeating DELETE on an already-`REVOKED` entry still returns 200 (natural idempotency by `entryId` + target status).

### Account-funded deploy

```ts
const quote = await client.getDeploymentQuote(walletId);
// When funding_required, send ≥ recommendedDeposit (smallest-unit decimal string) to quote.accountAddress

try {
  const dep = await client.deployWallet(walletId, {
    idempotencyKey: deployKey, // header only; body is {}
  });
  const w = await client.waitForDeployment(walletId, {
    userOpHash: dep.userOpHash,
  });
} catch (err) {
  if (isInsufficientGasBalance(err)) {
    // Read err.quote → fund → retry with the same deployKey
  }
}
```

For `submission_unknown` / `DEPLOYMENT_SUBMISSION_UNAVAILABLE`: keep calling `waitForDeployment` or replay with the same key — **do not** start a new deploy. For `DEPLOYMENT_REJECTED`: use a **new** idempotency key.

### Error helpers

| Helper | Meaning |
| --- | --- |
| `isRetryable(err)` | 503 / 5xx, `ErrRequestTimeout` (HTTP header or body timeout), `ErrWaitTimeout`; safe to back off and **reuse the same idempotency key** or re-query. Caller abort is not retryable |
| `isInsufficientGasBalance(err)` | 422; `details` is a full quote (`err.quote`) |
| `isDeploymentInProgress(err)` | 409; active deploy — replay with the original deploy key, then wait |
| `isWalletAlreadyDeployed(err)` | 409; already deployed — re-`getWallet` and continue |
| `isSubmissionUnknown(err)` | Whether Bundler acceptance is still unknown |
| `isFundRequired(err)` | 422 `FUND_REQUIRED` (need USDT / BOT for setup) |
| `isLegacyPaymentForbidden(err)` | protected wallet blocked a legacy payment write |

Distinguish `user_op_hash` (ERC-4337) from `tx_hash` (on-chain transaction). HTTP failures are `WalletApiError` (`status` / `errorCode` / `details`).

## API surface

| Method | HTTP |
| --- | --- |
| `createWallet` | `POST /v1/wallets` |
| `getWallet` | `GET /v1/wallets/{id}` → `WalletDetail` |
| `getWalletByExternalId` | `GET /v1/wallets/by-external-id/...` |
| `getDeploymentQuote` | `GET .../deployment-quote` |
| `deployWallet` | `POST .../deployments` |
| `waitForDeployment` | Polls `getWallet` (optionally also UserOp) |
| `listAllowlist` / `addAllowlist` / `removeAllowlist` | Allowlist |
| `transfer` / `getUserOperation` | Transfer and UserOp lookup |
| `getAuthMode` / `setAuthMode` | `GET` / `PUT .../auth-mode` |
| `createResourceControlAssertion` | `POST /v1/auth-resource-control-assertions` |
| `createWalletExitAssertion` | `POST /v1/auth-wallet-exit-assertions` (pre-bind Auth exit) |
| `ensurePaymentReadiness` | `POST .../payment-readiness` (200 READY / 202 setup) |
| `createPermit2Approval` | `POST .../payment-setup/permit2-approval` |

Out of scope: platform-sponsored `provision` / `POST .../deploy`, AgentPay payment endpoints (`payment-approvals` / `payment-authorizations` / x402), and Auth payment signing / product intents (use the Auth SDK). How to bind a platform wallet to Auth is documented in Auth’s control-plane guide, not here. Contract: `wallet-service` live handlers + `docs/openapi/wallet-external.v1.yaml` (`0.1.0`; auth-mode / assertions / readiness may lag OpenAPI).

## Example

```bash
cp .env.example .env   # set WALLET_API_KEY
set -a && source .env && set +a
npx tsx examples/self-funded-deploy.ts
# Optional: TRANSFER_TO=0x... to continue allowlist + transfer
```

The example uses a stable `EXTERNAL_AGENT_ID` and per-step idempotency keys (see `.env.example`), so restarting after funding replays the same wallet / deploy / transfer. For a fresh run, change `EXTERNAL_AGENT_ID` (and the related keys); after `DEPLOYMENT_REJECTED`, change `DEPLOY_IDEMPOTENCY_KEY`. It only prints the funding address and amount and re-polls the quote — **no on-chain transfer private key is embedded**.

## Security

- Keep `WALLET_API_KEY` in backend env / secret storage only — never in browsers or mobile apps.
- `baseUrl` must be absolute `https://`. Local `http://` is only allowed with `allowHttpLocalhost` on loopback hosts (`localhost` / `127.0.0.0/8` / `::1`).
- Default requests use `redirect: "error"` so `X-API-Key` is not forwarded to a next hop. Injected `fetch` implementations must enforce the same policy.
- `CreateWalletInput` does not expose `callbackUrl`; external projects must omit `callback_url` server-side as well.
- Examples use `.env` (gitignored); `.env.example` has variable names only.
- The SDK does not log the API Key by default.

## Development

```bash
npm test
npm run build
```
