/**
 * Walks the BOT Chain testnet (968) self-funded wallet path:
 * create → quote → (manual top-up) → deploy → wait → allowlist → transfer → get UserOp.
 *
 * Required env: WALLET_API_KEY
 * Optional: WALLET_BASE_URL, CHAIN_ID (default 968), EXTERNAL_AGENT_ID, TRANSFER_TO,
 * TRANSFER_AMOUNT, and the *_IDEMPOTENCY_KEY vars.
 *
 * Defaults use a stable external_agent_id and fixed idempotency keys so a
 * restart after funding (or a lost HTTP response) replays the same resources.
 *
 * After DEPLOYMENT_REJECTED, set a new DEPLOY_IDEMPOTENCY_KEY.
 * This example never takes an Owner private key.
 *
 * Run: npx tsx examples/self-funded-deploy.ts
 * (or: node --import tsx examples/self-funded-deploy.ts)
 */

import {
  WalletClient,
  WalletApiError,
  DeploymentStatus,
  TokenBOTNative,
  RequestSource,
  isInsufficientGasBalance,
  isDeploymentInProgress,
  isWalletAlreadyDeployed,
  isRetryable,
  type AccountFundedDeployment,
  type DeploymentQuote,
  type Wallet,
} from "../src/index.js";

const defaultExternalAgentId = "sdk_demo_self_funded_968";
const defaultCreateKey = "idem-create-sdk-demo-self-funded-968";
const defaultDeployKey = "idem-deploy-sdk-demo-self-funded-968";
const defaultAllowlistKey = "idem-allowlist-sdk-demo-self-funded-968";
const defaultTransferKey = "idem-transfer-sdk-demo-self-funded-968";

function envOr(key: string, fallback: string): string {
  const v = process.env[key]?.trim();
  return v || fallback;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

async function main(): Promise<void> {
  const baseUrl = envOr("WALLET_BASE_URL", "https://wallet-api.bohr.life");
  const apiKey = process.env.WALLET_API_KEY?.trim() ?? "";
  if (!apiKey) {
    throw new Error("WALLET_API_KEY is required (project API key; server-side only)");
  }
  const chainId = Number(envOr("CHAIN_ID", "968"));
  const externalId = envOr("EXTERNAL_AGENT_ID", defaultExternalAgentId);
  const transferTo = process.env.TRANSFER_TO?.trim() ?? "";
  const transferAmount = envOr("TRANSFER_AMOUNT", "1000000000000000"); // 0.001 BOT

  const createKey = envOr("CREATE_IDEMPOTENCY_KEY", defaultCreateKey);
  const deployKey = envOr("DEPLOY_IDEMPOTENCY_KEY", defaultDeployKey);
  const allowlistKey = envOr("ALLOWLIST_IDEMPOTENCY_KEY", defaultAllowlistKey);
  const transferKey = envOr("TRANSFER_IDEMPOTENCY_KEY", defaultTransferKey);

  console.log("resume with the same env (defaults are stable across restarts):");
  console.log(`  EXTERNAL_AGENT_ID=${externalId}`);
  console.log(`  CREATE_IDEMPOTENCY_KEY=${createKey}`);
  console.log(`  DEPLOY_IDEMPOTENCY_KEY=${deployKey}`);
  console.log(`  ALLOWLIST_IDEMPOTENCY_KEY=${allowlistKey}`);
  console.log(`  TRANSFER_IDEMPOTENCY_KEY=${transferKey}`);

  const client = new WalletClient({ baseUrl, apiKey });

  const created = await client.createWallet({
    externalAgentId: externalId,
    chainId,
    idempotencyKey: createKey,
  });
  let w = created.wallet;
  console.log(
    `wallet_id=${w.walletId} account=${w.accountAddress} replayed=${created.replayed} deployment_status=${w.deploymentStatus}`,
  );

  if (w.deploymentStatus !== DeploymentStatus.Deployed) {
    let deployment: AccountFundedDeployment | undefined;
    let alreadyDeployed = false;
    try {
      const ensured = await ensureDeployment(client, w, deployKey);
      deployment = ensured.deployment;
      alreadyDeployed = ensured.alreadyDeployed;
    } catch (err) {
      if (isWalletAlreadyDeployed(err)) {
        alreadyDeployed = true;
      } else {
        throw err;
      }
    }

    if (alreadyDeployed) {
      const detail = await client.getWallet(w.walletId);
      if (detail.deploymentStatus !== DeploymentStatus.Deployed) {
        throw new Error(
          `server said already deployed but wallet status is ${detail.deploymentStatus}`,
        );
      }
      w = strip(detail);
      console.log("wallet is DEPLOYED (snapshot/key lag) — skip deploy/wait");
    } else if (deployment) {
      console.log(
        `deploy user_op_hash=${deployment.userOpHash} status=${deployment.status} submission_unknown=${deployment.submissionUnknown ?? false}`,
      );
      w = await client.waitForDeployment(w.walletId, {
        userOpHash: deployment.userOpHash,
        timeoutMs: 10 * 60_000,
        pollIntervalMs: 3_000,
      });
    }
  } else {
    console.log("wallet already DEPLOYED; skip quote/deploy");
  }
  console.log(`DEPLOYED wallet_id=${w.walletId}`);

  if (!transferTo) {
    console.log("TRANSFER_TO unset — skip allowlist/transfer. Set TRANSFER_TO to continue.");
    return;
  }

  const entry = await client.addAllowlist(w.walletId, {
    address: transferTo,
    allowedActions: "TRANSFER",
    createdBy: "self_funded_deploy_example",
    idempotencyKey: allowlistKey,
  });
  console.log(`allowlist entry_id=${entry.entryId}`);

  const op = await client.transfer(w.walletId, {
    receiver: transferTo,
    tokenAddress: TokenBOTNative,
    amount: transferAmount,
    requestSource: RequestSource.API,
    idempotencyKey: transferKey,
  });
  console.log(`transfer user_op_hash=${op.userOpHash} status=${op.status}`);

  const got = await client.getUserOperation(op.userOpHash);
  console.log(`user_op status=${got.status} tx_hash=${got.txHash ?? ""}`);
}

async function ensureDeployment(
  client: WalletClient,
  w: Wallet,
  deployKey: string,
): Promise<{ deployment?: AccountFundedDeployment; alreadyDeployed: boolean }> {
  if (w.deploymentStatus === DeploymentStatus.Deploying) {
    console.log(
      "deployment_status=DEPLOYING; replaying DeployWallet with the same idempotency key",
    );
    const deployment = await deployWithKey(client, w.walletId, deployKey);
    return { deployment, alreadyDeployed: false };
  }

  for (;;) {
    let quote: DeploymentQuote;
    try {
      quote = await client.getDeploymentQuote(w.walletId);
    } catch (err) {
      if (isWalletAlreadyDeployed(err)) {
        console.log("quote: WALLET_ALREADY_DEPLOYED; will re-get wallet");
        return { alreadyDeployed: true };
      }
      if (isDeploymentInProgress(err)) {
        console.log(
          "quote: DEPLOYMENT_IN_PROGRESS; replaying DeployWallet with the same idempotency key",
        );
        const deployment = await deployWithKey(client, w.walletId, deployKey);
        return { deployment, alreadyDeployed: false };
      }
      if (isRetryable(err)) {
        console.log(`quote transient error (${err}); waiting then retrying`);
        await sleep(2_000);
        continue;
      }
      throw err;
    }

    if (quote.fundingRequired) {
      console.log(
        `funding required — send ≥ ${quote.recommendedDeposit} (smallest units) to ${quote.accountAddress} ; quote expires ${quote.expiresAt}`,
      );
      try {
        quote = await waitUntilFunded(client, w.walletId);
      } catch (err) {
        if (isWalletAlreadyDeployed(err)) {
          console.log("funding wait: WALLET_ALREADY_DEPLOYED; will re-get wallet");
          return { alreadyDeployed: true };
        }
        if (isDeploymentInProgress(err)) {
          console.log("funding wait hit DEPLOYMENT_IN_PROGRESS; replaying DeployWallet");
          const deployment = await deployWithKey(client, w.walletId, deployKey);
          return { deployment, alreadyDeployed: false };
        }
        throw err;
      }
    }

    console.log(
      `funded current_balance=${quote.currentBalance} required=${quote.requiredBalance}`,
    );
    try {
      const deployment = await deployWithKey(client, w.walletId, deployKey);
      return { deployment, alreadyDeployed: false };
    } catch (err) {
      if (isWalletAlreadyDeployed(err)) {
        console.log("deploy: WALLET_ALREADY_DEPLOYED; will re-get wallet");
        return { alreadyDeployed: true };
      }
      throw err;
    }
  }
}

async function deployWithKey(
  client: WalletClient,
  walletId: string,
  deployKey: string,
): Promise<AccountFundedDeployment> {
  for (;;) {
    try {
      return await client.deployWallet(walletId, { idempotencyKey: deployKey });
    } catch (err) {
      if (isWalletAlreadyDeployed(err)) throw err;
      if (isInsufficientGasBalance(err)) {
        const api = err as WalletApiError;
        if (api.quote) {
          console.log(
            `still underfunded (need ~${api.quote.recommendedDeposit}); top up and retrying with the SAME idempotency key`,
          );
        } else {
          console.log(
            "still underfunded; top up and retrying with the SAME idempotency key",
          );
        }
        try {
          await waitUntilFunded(client, walletId);
        } catch (fundErr) {
          if (isDeploymentInProgress(fundErr)) continue;
          throw fundErr;
        }
        continue;
      }
      if (isRetryable(err)) {
        console.log(`transient deploy error (${err}); retrying same key after short wait`);
        await sleep(3_000);
        continue;
      }
      throw new Error(
        `${err instanceof Error ? err.message : String(err)} (on DEPLOYMENT_REJECTED set a new DEPLOY_IDEMPOTENCY_KEY)`,
      );
    }
  }
}

async function waitUntilFunded(
  client: WalletClient,
  walletId: string,
): Promise<DeploymentQuote> {
  for (;;) {
    try {
      const quote = await client.getDeploymentQuote(walletId);
      if (!quote.fundingRequired) return quote;
      console.log(
        `funding required — send ≥ ${quote.recommendedDeposit} (smallest units) to ${quote.accountAddress} ; quote expires ${quote.expiresAt}`,
      );
      console.log("waiting 15s then re-quoting (no private key in this example)...");
      await sleep(15_000);
    } catch (err) {
      if (isDeploymentInProgress(err) || isWalletAlreadyDeployed(err)) throw err;
      if (isRetryable(err)) {
        await sleep(2_000);
        continue;
      }
      throw err;
    }
  }
}

function strip(detail: Wallet): Wallet {
  return {
    walletId: detail.walletId,
    projectId: detail.projectId,
    externalAgentId: detail.externalAgentId,
    identityId: detail.identityId,
    chainId: detail.chainId,
    ownerAddress: detail.ownerAddress,
    accountAddress: detail.accountAddress,
    deploymentStatus: detail.deploymentStatus,
    deploymentGasPolicy: detail.deploymentGasPolicy,
    status: detail.status,
    deployTxHash: detail.deployTxHash,
    createdAt: detail.createdAt,
    updatedAt: detail.updatedAt,
  };
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
