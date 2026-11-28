# agent-wallet-ts

BOT Chain **服务端钱包 SDK**（TypeScript / Node）。项目后端持项目 API Key，调用 Wallet Service 完成反事实建户、部署报价、自付部署、白名单与受限转账。

Owner 私钥由平台 Key Worker 保管；本 SDK **不接收、不存储** Owner 私钥，也不构造 UserOperation / 自填 Gas。签名与上链由 Wallet API 完成。

| 链 | chain ID | 说明 |
| --- | --- | --- |
| Bohr 测试网 | `968` | 本期示例与验收必验 |
| BOT 主网 | `677` | 需平台开通项目与链配置 |

与 [`agent-wallet-go`](../agent-wallet-go/) 方法面、错误语义对齐；与付款 SDK、[`agent-identity-ts`](../agent-identity-ts/)（链直连身份）**不是同一个产品**。不要做成浏览器 SDK——API Key 只能放后端。

## 安装

```bash
npm install @botchainlabs/agent-wallet@0.1.0
```

要求 **Node.js ≥ 20**（原生 `fetch`）。

## 快速开始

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
  idempotencyKey: generateIdempotencyKey(), // 写操作必须由调用方传入
});
```

写操作（创建 / 自付部署 / 白名单 / 转账）**必须**带幂等键；缺省本地抛错，SDK **不会**静默生成。

### 自付部署

```ts
const quote = await client.getDeploymentQuote(walletId);
// funding_required 时向 quote.accountAddress 转入 ≥ recommendedDeposit（最小单位十进制字符串）

try {
  const dep = await client.deployWallet(walletId, {
    idempotencyKey: deployKey, // 仅 header；body {}
  });
  const w = await client.waitForDeployment(walletId, {
    userOpHash: dep.userOpHash,
  });
} catch (err) {
  if (isInsufficientGasBalance(err)) {
    // 读 err.quote → 充值 → 用同一个 deployKey 重试
  }
}
```

`submission_unknown` / `DEPLOYMENT_SUBMISSION_UNAVAILABLE`：继续 `waitForDeployment` 或原键重放，**不要**新开部署。`DEPLOYMENT_REJECTED`：换**新**幂等键。

### 错误分类

| 辅助函数 | 含义 |
| --- | --- |
| `isRetryable(err)` | 503 / 5xx、`ErrRequestTimeout`（HTTP 头或体超时）、`ErrWaitTimeout`；可退避后**原幂等键**或查结果。调用方 abort 不可重试 |
| `isInsufficientGasBalance(err)` | 422，`details` 为完整报价（`err.quote`） |
| `isDeploymentInProgress(err)` | 409，有活跃部署；原部署键重放后等待 |
| `isWalletAlreadyDeployed(err)` | 409，已部署；重新 `getWallet` 后继续 |
| `isSubmissionUnknown(err)` | 提交是否上链未确认 |

区分 `user_op_hash`（ERC-4337）与 `tx_hash`（链上交易）。HTTP 错误类型为 `WalletApiError`（`status` / `errorCode` / `details`）。

## API 面

| 方法 | HTTP |
| --- | --- |
| `createWallet` | `POST /v1/wallets` |
| `getWallet` | `GET /v1/wallets/{id}` → `WalletDetail` |
| `getWalletByExternalId` | `GET /v1/wallets/by-external-id/...` |
| `getDeploymentQuote` | `GET .../deployment-quote` |
| `deployWallet` | `POST .../deployments` |
| `waitForDeployment` | 轮询 `getWallet`（可选兼查 UserOp） |
| `listAllowlist` / `addAllowlist` / `removeAllowlist` | allowlist |
| `transfer` / `getUserOperation` | 转账与查 Op |

不做：平台赞助 `provision` / `POST .../deploy`、AgentPay 六个支付接口。契约见 `wallet-service/docs/openapi/wallet-external.v1.yaml`（`0.1.0`）。

## 示例

```bash
cp .env.example .env   # 填入 WALLET_API_KEY
set -a && source .env && set +a
npx tsx examples/self-funded-deploy.ts
# 可选：TRANSFER_TO=0x... 继续白名单与转账
```

示例默认使用稳定的 `EXTERNAL_AGENT_ID` 与各步幂等键（见 `.env.example`），充值后重启会重放同一钱包 / 部署 / 转账。需要全新跑时改 `EXTERNAL_AGENT_ID`（及对应键）；`DEPLOYMENT_REJECTED` 后换 `DEPLOY_IDEMPOTENCY_KEY`。只打印充值地址与金额并轮询报价，**不内置链上转账私钥**。

## 安全

- `WALLET_API_KEY` 只放后端环境变量 / 密钥系统，不要进浏览器或移动端。
- 示例用 `.env`（已 gitignore）；`.env.example` 只含变量名。
- 默认不把 API Key 写入日志。

## 开发

```bash
npm test
npm run build
```
