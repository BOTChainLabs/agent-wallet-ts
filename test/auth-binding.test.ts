import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  AuthMode,
  AuthModeDowngradeConfirm,
  AuthModeSource,
  ErrorCode,
  ErrMissingIdempotencyKey,
  PaymentReadinessStatus,
  Permit2ApprovalPolicy,
  WalletApiError,
  WalletClient,
  canonicalPaymentReadyKey,
  canonicalPermit2SetupKey,
  isFundRequired,
  isLegacyPaymentForbidden,
  isRetryable,
} from "../src/index.js";

type Handler = (
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
) => void | Promise<void>;

async function withServer(handler: Handler): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    Promise.resolve(handler(req, res, url)).catch((err) => {
      res.statusCode = 500;
      res.end(String(err));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no address");
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(body));
}

/** SDK must never send Auth Controller / Runtime envelopes. */
function assertNoAuthCredentialHeaders(req: IncomingMessage): void {
  for (const name of Object.keys(req.headers)) {
    const lower = name.toLowerCase();
    if (
      lower.includes("controller") ||
      lower.includes("runtime") ||
      lower.startsWith("x-agentauth") ||
      (lower.includes("signature") && lower !== "x-api-key")
    ) {
      throw new Error(`forbidden header ${name}`);
    }
  }
  if (!req.headers["x-api-key"]) {
    throw new Error("missing X-API-Key");
  }
}

const closes: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closes.length) {
    const c = closes.pop();
    if (c) await c();
  }
});

function localClient(baseUrl: string, apiKey = "test-key"): WalletClient {
  return new WalletClient({
    baseUrl,
    apiKey,
    allowHttpLocalhost: true,
  });
}

describe("canonical keys", () => {
  it("builds payment-ready and permit2-setup keys", () => {
    const asset = "0x75edC9335175Fc0552D51D48439F229c10420fe3";
    expect(canonicalPaymentReadyKey("wlt_1", 968, asset)).toBe(
      `payment-ready:wlt_1:968:${asset.toLowerCase()}`,
    );
    expect(canonicalPermit2SetupKey("wlt_1", 968, asset)).toBe(
      `permit2-setup:wlt_1:968:${asset.toLowerCase()}`,
    );
  });
});

describe("auth-mode", () => {
  it("getAuthMode maps fields and omits Idempotency-Key", async () => {
    const srv = await withServer((req, res, url) => {
      expect(req.method).toBe("GET");
      expect(url.pathname).toBe("/v1/wallets/wlt_1/auth-mode");
      expect(req.headers["x-api-key"]).toBe("test-key");
      expect(req.headers["idempotency-key"]).toBeUndefined();
      assertNoAuthCredentialHeaders(req);
      json(res, 200, {
        wallet_id: "wlt_1",
        auth_mode: "LEGACY",
        auth_mode_source: "MIGRATION",
        updated_at: null,
        replayed: false,
      });
    });
    closes.push(srv.close);

    const view = await localClient(srv.baseUrl).getAuthMode("wlt_1");
    expect(view).toEqual({
      walletId: "wlt_1",
      authMode: AuthMode.Legacy,
      authModeSource: AuthModeSource.Migration,
      updatedAt: null,
      replayed: false,
    });
  });

  it("setAuthMode upgrades and replays", async () => {
    let hits = 0;
    const srv = await withServer(async (req, res, url) => {
      expect(req.method).toBe("PUT");
      expect(url.pathname).toBe("/v1/wallets/wlt_1/auth-mode");
      expect(req.headers["idempotency-key"]).toBe("idem-auth-1");
      assertNoAuthCredentialHeaders(req);
      const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      expect(body).toEqual({
        auth_mode: "AGENT_AUTH_REQUIRED",
        reason: "enable for auth binding",
      });
      hits += 1;
      json(res, 200, {
        wallet_id: "wlt_1",
        auth_mode: "AGENT_AUTH_REQUIRED",
        auth_mode_source: "MANUAL",
        updated_at: "2026-03-15T10:00:00Z",
        replayed: hits > 1,
      });
    });
    closes.push(srv.close);

    const c = localClient(srv.baseUrl);
    const input = {
      walletId: "wlt_1",
      authMode: AuthMode.AgentAuthRequired,
      reason: "enable for auth binding",
      idempotencyKey: "idem-auth-1",
    };
    const first = await c.setAuthMode(input);
    expect(first.replayed).toBe(false);
    expect(first.authMode).toBe(AuthMode.AgentAuthRequired);
    expect(first.authModeSource).toBe(AuthModeSource.Manual);
    expect(first.updatedAt).toBe("2026-03-15T10:00:00Z");

    const second = await c.setAuthMode(input);
    expect(second.replayed).toBe(true);
  });

  it("setAuthMode downgrade includes confirmation", async () => {
    const srv = await withServer(async (req, res) => {
      const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      expect(body).toEqual({
        auth_mode: "LEGACY",
        reason: "exit agent auth",
        confirmation: AuthModeDowngradeConfirm,
      });
      json(res, 200, {
        wallet_id: "wlt_1",
        auth_mode: "LEGACY",
        auth_mode_source: "MANUAL",
        updated_at: "2026-03-15T11:00:00Z",
        replayed: false,
      });
    });
    closes.push(srv.close);

    const view = await localClient(srv.baseUrl).setAuthMode({
      walletId: "wlt_1",
      authMode: AuthMode.Legacy,
      reason: "exit agent auth",
      confirmation: AuthModeDowngradeConfirm,
      idempotencyKey: "idem-down",
    });
    expect(view.authMode).toBe(AuthMode.Legacy);
  });

  it("setAuthMode requires idempotency key locally", async () => {
    let hits = 0;
    const srv = await withServer((_req, res) => {
      hits += 1;
      json(res, 200, {});
    });
    closes.push(srv.close);

    await expect(
      localClient(srv.baseUrl).setAuthMode({
        walletId: "wlt_1",
        authMode: AuthMode.AgentAuthRequired,
        reason: "x",
        idempotencyKey: "",
      }),
    ).rejects.toBe(ErrMissingIdempotencyKey);
    expect(hits).toBe(0);
  });

  it("maps 401 / 404 / 409 into WalletApiError", async () => {
    const cases = [
      { status: 401, code: ErrorCode.ProjectAuthRequired },
      { status: 404, code: ErrorCode.NotFound },
      { status: 409, code: "AUTH_MODE_DOWNGRADE_BLOCKED" },
    ];
    for (const tc of cases) {
      const srv = await withServer((_req, res) => {
        json(res, tc.status, {
          error_code: tc.code,
          error_message: tc.code,
        });
      });
      closes.push(srv.close);
      try {
        await localClient(srv.baseUrl).setAuthMode({
          walletId: "wlt_1",
          authMode: AuthMode.AgentAuthRequired,
          reason: "x",
          idempotencyKey: "idem",
        });
        expect.unreachable("should throw");
      } catch (err) {
        expect(err).toBeInstanceOf(WalletApiError);
        const api = err as WalletApiError;
        expect(api.status).toBe(tc.status);
        expect(api.errorCode).toBe(tc.code);
        expect(isRetryable(api)).toBe(false);
      }
    }
  });
});

describe("resource-control assertion", () => {
  // asset must be a lowercase 0x-prefixed 20-byte address (wallet-service NormalizeChallengeResource).
  const asset = "0x75edc9335175fc0552d51d48439f229c10420fe3";
  const resource = {
    resource_type: "WALLET_ACCOUNT",
    network: "eip155:968",
    asset,
    wallet_id: "wlt_1",
  };
  const grant = {
    action_type: "X402_PAYMENT",
    services: [{ service_id: "svc", config_version: 1 }],
  };
  const grantLimits = {
    per_action_limit: "100",
    daily_limit: "1000",
    lifetime_limit: "10000",
    max_inflight_units: "50",
    max_inflight_count: 3,
  };
  const assertion = "eyJhbGciOiJFUzI1NiJ9.assertion.sig";

  it("creates and replays assertion", async () => {
    let hits = 0;
    const srv = await withServer(async (req, res, url) => {
      expect(req.method).toBe("POST");
      expect(url.pathname).toBe("/v1/auth-resource-control-assertions");
      expect(req.headers["x-api-key"]).toBe("test-key");
      expect(req.headers["idempotency-key"]).toBe("idem-assert-1");
      assertNoAuthCredentialHeaders(req);
      const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual([
        "challenge_token",
        "grant",
        "grant_limits",
        "resource",
      ]);
      expect(body.challenge_token).toBe("chal_token");
      const resBody = body.resource as Record<string, unknown>;
      expect(resBody.asset).toBe(asset);
      expect(resBody.resource_type).toBe("WALLET_ACCOUNT");
      expect(resBody.wallet_id).toBe("wlt_1");
      expect(resBody.payer).toBeUndefined();
      hits += 1;
      json(res, hits === 1 ? 201 : 200, {
        resource_control_assertion: assertion,
        resource,
        grant,
        grant_limits: grantLimits,
        expires_at: "2026-03-15T12:00:00Z",
        replayed: hits > 1,
      });
    });
    closes.push(srv.close);

    const c = localClient(srv.baseUrl);
    const input = {
      challengeToken: "chal_token",
      resource,
      grant,
      grantLimits,
      idempotencyKey: "idem-assert-1",
    };
    const first = await c.createResourceControlAssertion(input);
    expect(first.resourceControlAssertion).toBe(assertion);
    expect(first.replayed).toBe(false);
    expect(first.expiresAt).toBe("2026-03-15T12:00:00Z");

    const second = await c.createResourceControlAssertion(input);
    expect(second.resourceControlAssertion).toBe(assertion);
    expect(second.replayed).toBe(true);
  });

  it("creates and replays wallet exit assertion", async () => {
    const exitAssertion = "eyJhbGciOiJFZERTQSJ9.exit.sig";
    let hits = 0;
    const srv = await withServer(async (req, res, url) => {
      expect(req.method).toBe("POST");
      expect(url.pathname).toBe("/v1/auth-wallet-exit-assertions");
      expect(req.headers["idempotency-key"]).toBe("idem-exit-1");
      assertNoAuthCredentialHeaders(req);
      const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      expect(body.wallet_id).toBe("wlt_1");
      expect(body.auth_project_id).toBe("aprj_1");
      hits += 1;
      json(res, hits === 1 ? 201 : 200, {
        wallet_exit_assertion: exitAssertion,
        wallet_id: "wlt_1",
        wallet_project_id: "wprj_1",
        auth_project_id: "aprj_1",
        purpose: "DISABLE_AGENT_AUTH",
        expires_at: "2026-03-17T12:05:00Z",
        replayed: hits > 1,
      });
    });
    closes.push(srv.close);

    const c = localClient(srv.baseUrl);
    const input = {
      walletId: "wlt_1",
      authProjectId: "aprj_1",
      idempotencyKey: "idem-exit-1",
    };
    const first = await c.createWalletExitAssertion(input);
    expect(first.walletExitAssertion).toBe(exitAssertion);
    expect(first.replayed).toBe(false);
    expect(first.purpose).toBe("DISABLE_AGENT_AUTH");

    const second = await c.createWalletExitAssertion(input);
    expect(second.walletExitAssertion).toBe(exitAssertion);
    expect(second.replayed).toBe(true);
  });

  it("surfaces idempotency key conflicts", async () => {
    const srv = await withServer((_req, res) => {
      json(res, 409, {
        error_code: ErrorCode.IdempotencyKeyConflicts,
        error_message: "same key different body",
      });
    });
    closes.push(srv.close);

    await expect(
      localClient(srv.baseUrl).createResourceControlAssertion({
        challengeToken: "chal",
        resource: {},
        grant: {},
        grantLimits: {},
        idempotencyKey: "idem-conflict",
      }),
    ).rejects.toMatchObject({
      status: 409,
      errorCode: ErrorCode.IdempotencyKeyConflicts,
    });
  });

  it("requires idempotency key locally", async () => {
    let hits = 0;
    const srv = await withServer((_req, res) => {
      hits += 1;
      json(res, 201, {});
    });
    closes.push(srv.close);

    await expect(
      localClient(srv.baseUrl).createResourceControlAssertion({
        challengeToken: "chal",
        resource: {},
        grant: {},
        grantLimits: {},
        idempotencyKey: "",
      }),
    ).rejects.toBe(ErrMissingIdempotencyKey);
    expect(hits).toBe(0);
  });
});

describe("payment readiness / permit2", () => {
  const asset = "0x75edC9335175Fc0552D51D48439F229c10420fe3";
  const receiver = "0x1111111111111111111111111111111111111111";

  it("ensurePaymentReadiness handles 202 then 200", async () => {
    const wantKey = canonicalPaymentReadyKey("wlt_1", 968, asset);
    let hits = 0;
    const srv = await withServer(async (req, res, url) => {
      expect(url.pathname).toBe("/v1/wallets/wlt_1/payment-readiness");
      expect(req.headers["idempotency-key"]).toBe(wantKey);
      assertNoAuthCredentialHeaders(req);
      const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      expect(body).toEqual({
        chain_id: 968,
        asset,
        receiver,
      });
      hits += 1;
      if (hits === 1) {
        json(res, 202, {
          status: "SETUP_IN_PROGRESS",
          user_op_hash: "0xapprove1",
        });
        return;
      }
      json(res, 200, { status: "READY" });
    });
    closes.push(srv.close);

    const c = localClient(srv.baseUrl);
    const input = {
      walletId: "wlt_1",
      chainId: 968,
      asset,
      receiver,
      idempotencyKey: wantKey,
    };
    const first = await c.ensurePaymentReadiness(input);
    expect(first.status).toBe(PaymentReadinessStatus.SetupInProgress);
    expect(first.userOpHash).toBe("0xapprove1");

    const second = await c.ensurePaymentReadiness(input);
    expect(second.status).toBe(PaymentReadinessStatus.Ready);
    expect(second.userOpHash).toBeUndefined();
  });

  it("ensurePaymentReadiness maps FUND_REQUIRED", async () => {
    const srv = await withServer((_req, res) => {
      json(res, 422, {
        error_code: ErrorCode.FundRequired,
        error_message: "need USDT or BOT",
      });
    });
    closes.push(srv.close);

    try {
      await localClient(srv.baseUrl).ensurePaymentReadiness({
        walletId: "wlt_1",
        chainId: 968,
        asset,
        receiver,
        idempotencyKey: canonicalPaymentReadyKey("wlt_1", 968, asset),
      });
      expect.unreachable("should throw");
    } catch (err) {
      expect(isFundRequired(err)).toBe(true);
      expect(isRetryable(err)).toBe(false);
    }
  });

  it("createPermit2Approval creates and replays", async () => {
    const wantKey = canonicalPermit2SetupKey("wlt_1", 968, asset);
    let hits = 0;
    const srv = await withServer(async (req, res, url) => {
      expect(url.pathname).toBe(
        "/v1/wallets/wlt_1/payment-setup/permit2-approval",
      );
      expect(req.headers["idempotency-key"]).toBe(wantKey);
      assertNoAuthCredentialHeaders(req);
      const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      for (const forbidden of [
        "target",
        "spender",
        "amount",
        "calldata",
        "paymaster",
      ]) {
        expect(body[forbidden]).toBeUndefined();
      }
      expect(body).toEqual({
        payer_project_id: "prj_1",
        chain_id: 968,
        asset,
        approval_policy: Permit2ApprovalPolicy,
        approval_id: wantKey,
      });
      hits += 1;
      json(res, hits === 1 ? 202 : 200, {
        user_operation: {
          user_op_hash: "0xpermit2",
          wallet_id: "wlt_1",
          chain_id: 968,
          op_type: "PERMIT2_APPROVE",
          status: "SUBMITTED",
          sender: "0x2",
          attempt: 1,
          created_at: "2026-03-15T00:00:00Z",
          updated_at: "2026-03-15T00:00:00Z",
        },
        replayed: hits > 1,
      });
    });
    closes.push(srv.close);

    const c = localClient(srv.baseUrl);
    const input = {
      walletId: "wlt_1",
      payerProjectId: "prj_1",
      chainId: 968,
      asset,
      approvalId: wantKey,
      idempotencyKey: wantKey,
    };
    const first = await c.createPermit2Approval(input);
    expect(first.replayed).toBe(false);
    expect(first.userOperation.userOpHash).toBe("0xpermit2");

    const second = await c.createPermit2Approval(input);
    expect(second.replayed).toBe(true);
  });

  it("createPermit2Approval maps LEGACY_PAYMENT_FORBIDDEN", async () => {
    const srv = await withServer((_req, res) => {
      json(res, 403, {
        error_code: ErrorCode.LegacyPaymentForbidden,
        error_message: "protected",
      });
    });
    closes.push(srv.close);

    const key = canonicalPermit2SetupKey("wlt_1", 968, asset);
    try {
      await localClient(srv.baseUrl).createPermit2Approval({
        walletId: "wlt_1",
        payerProjectId: "prj",
        chainId: 968,
        asset,
        approvalId: key,
        idempotencyKey: key,
      });
      expect.unreachable("should throw");
    } catch (err) {
      expect(isLegacyPaymentForbidden(err)).toBe(true);
      expect(isRetryable(err)).toBe(false);
    }
  });

  it("createPermit2Approval requires idempotency key locally", async () => {
    let hits = 0;
    const srv = await withServer((_req, res) => {
      hits += 1;
      json(res, 202, {});
    });
    closes.push(srv.close);

    await expect(
      localClient(srv.baseUrl).createPermit2Approval({
        walletId: "wlt_1",
        payerProjectId: "prj",
        chainId: 968,
        asset,
        approvalId: "id",
        idempotencyKey: "",
      }),
    ).rejects.toBe(ErrMissingIdempotencyKey);
    expect(hits).toBe(0);
  });
});
