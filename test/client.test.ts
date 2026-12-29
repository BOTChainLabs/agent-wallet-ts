import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  ErrorCode,
  ErrMissingApiKey,
  ErrMissingBaseUrl,
  ErrInvalidBaseUrl,
  ErrInsecureBaseUrl,
  ErrRedirectNotAllowed,
  ErrMissingIdempotencyKey,
  ErrRequestTimeout,
  ErrWaitTimeout,
  WalletApiError,
  WalletClient,
  DeploymentStatus,
  TokenBOTNative,
  RequestSource,
  UserOpStatus,
  generateIdempotencyKey,
  isRetryable,
  isInsufficientGasBalance,
  isDeploymentInProgress,
  isWalletAlreadyDeployed,
  isSubmissionUnknown,
} from "../src/index.js";

type Handler = (req: IncomingMessage, res: ServerResponse, url: URL) => void | Promise<void>;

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
        // Force-drop keep-alives / hung body streams so afterEach cannot stall.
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

const walletBase = {
  wallet_id: "wlt_1",
  project_id: "prj_1",
  external_agent_id: "agent_1",
  chain_id: 968,
  owner_address: "0xOwner",
  account_address: "0xAccount",
  deployment_status: "PREDICTED",
  deployment_gas_policy: "ACCOUNT_FUNDED",
  status: "ACTIVE",
  created_at: "2026-11-27T00:00:00Z",
  updated_at: "2026-11-27T00:00:00Z",
};

const chainSnap = {
  chain_id: 968,
  account_impl: "0ximpl",
  account_factory: "0xf",
  entry_point: "0xe",
  kernel_version: "0.3.1",
  validator_address: "0xv",
  salt: "0x0",
};

const closes: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closes.length) {
    const c = closes.pop();
    if (c) await c();
  }
});

function localClient(
  baseUrl: string,
  opts: { apiKey?: string; defaultTimeoutMs?: number } = {},
): WalletClient {
  return new WalletClient({
    baseUrl,
    apiKey: opts.apiKey ?? "k",
    allowHttpLocalhost: true,
    defaultTimeoutMs: opts.defaultTimeoutMs,
  });
}

describe("WalletClient config", () => {
  it("requires baseUrl and apiKey", () => {
    expect(() => new WalletClient({ baseUrl: "", apiKey: "k" })).toThrow(
      ErrMissingBaseUrl,
    );
    expect(() => new WalletClient({ baseUrl: "https://example.com", apiKey: "" })).toThrow(
      ErrMissingApiKey,
    );
  });

  it("requires absolute https unless allowHttpLocalhost on loopback", () => {
    expect(() => new WalletClient({ baseUrl: "not-a-url", apiKey: "k" })).toThrow(
      ErrInvalidBaseUrl,
    );
    expect(
      () =>
        new WalletClient({
          baseUrl: "https://wallet.example/gateway?env=prod",
          apiKey: "k",
        }),
    ).toThrow(ErrInvalidBaseUrl);
    expect(
      () =>
        new WalletClient({
          baseUrl: "https://wallet.example/gateway?",
          apiKey: "k",
        }),
    ).toThrow(ErrInvalidBaseUrl);
    expect(
      () => new WalletClient({ baseUrl: "http://wallet.example", apiKey: "k" }),
    ).toThrow(ErrInsecureBaseUrl);
    expect(
      () => new WalletClient({ baseUrl: "http://127.0.0.1:8085", apiKey: "k" }),
    ).toThrow(ErrInsecureBaseUrl);
    expect(
      () =>
        new WalletClient({
          baseUrl: "http://127.0.0.1:8085",
          apiKey: "k",
          allowHttpLocalhost: true,
        }),
    ).not.toThrow();
    expect(
      () =>
        new WalletClient({
          baseUrl: "http://localhost:8085",
          apiKey: "k",
          allowHttpLocalhost: true,
        }),
    ).not.toThrow();
    expect(
      () => new WalletClient({ baseUrl: "https://wallet-api.example", apiKey: "k" }),
    ).not.toThrow();
  });
});

describe("createWallet", () => {
  it("creates then replays with same idempotency key", async () => {
    const sawKeys: string[] = [];
    const srv = await withServer(async (req, res, url) => {
      expect(url.pathname).toBe("/v1/wallets");
      expect(req.method).toBe("POST");
      expect(req.headers["x-api-key"]).toBe("test-key");
      sawKeys.push(String(req.headers["idempotency-key"] ?? ""));
      const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      expect(body.external_agent_id).toBe("agent_1");
      expect(body.chain_id).toBe(968);
      expect(body).not.toHaveProperty("callback_url");
      const replayed = sawKeys.length > 1;
      json(res, replayed ? 200 : 202, {
        wallet: walletBase,
        replayed,
        next_action: {
          method: "GET",
          path: "/v1/wallets/wlt_1/deployment-quote",
        },
      });
    });
    closes.push(srv.close);

    const c = localClient(srv.baseUrl, { apiKey: "test-key" });
    const input = {
      externalAgentId: "agent_1",
      chainId: 968,
      idempotencyKey: "idem-create-1",
    };
    const first = await c.createWallet(input);
    expect(first.replayed).toBe(false);
    expect(first.wallet.walletId).toBe("wlt_1");
    expect(first.nextAction?.path).toContain("deployment-quote");

    const second = await c.createWallet(input);
    expect(second.replayed).toBe(true);
    expect(second.wallet.walletId).toBe("wlt_1");
    expect(sawKeys).toEqual(["idem-create-1", "idem-create-1"]);
  });

  it("requires idempotencyKey locally", async () => {
    const c = new WalletClient({ baseUrl: "https://example.com", apiKey: "k" });
    await expect(
      c.createWallet({
        externalAgentId: "a",
        chainId: 968,
        idempotencyKey: "",
      }),
    ).rejects.toThrow(ErrMissingIdempotencyKey);
  });
});

describe("transport redirects", () => {
  it("blocks redirects before the next hop receives X-API-Key", async () => {
    let hop2Hits = 0;
    const hop2 = await withServer((req, res) => {
      hop2Hits += 1;
      expect(req.headers["x-api-key"]).toBeUndefined();
      json(res, 200, walletBase);
    });
    closes.push(hop2.close);

    const hop1 = await withServer((_req, res) => {
      res.statusCode = 302;
      res.setHeader("Location", `${hop2.baseUrl}/v1/wallets/wlt_1`);
      res.end();
    });
    closes.push(hop1.close);

    const c = localClient(hop1.baseUrl, { apiKey: "secret-key" });
    await expect(c.getWallet("wlt_1")).rejects.toThrow(ErrRedirectNotAllowed);
    expect(hop2Hits).toBe(0);
  });
});

describe("getWallet / quote / byExternalId", () => {
  it("maps detail, quote funding_required, and by-external-id", async () => {
    const srv = await withServer(async (req, res, url) => {
      if (url.pathname === "/v1/wallets/wlt_1" && req.method === "GET") {
        json(res, 200, {
          ...walletBase,
          chain: chainSnap,
          balance: { native: "0", unavailable: "" },
        });
        return;
      }
      if (url.pathname === "/v1/wallets/wlt_1/deployment-quote") {
        json(res, 200, {
          chain_id: 968,
          account_address: "0x2",
          current_balance: "0",
          required_balance: "120000000000000",
          recommended_deposit: "138000000000000",
          funding_required: true,
          expires_at: "2026-11-27T15:22:00Z",
        });
        return;
      }
      if (url.pathname === "/v1/wallets/by-external-id/968/agent_1") {
        json(res, 200, walletBase);
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    closes.push(srv.close);

    const c = localClient(srv.baseUrl);
    const detail = await c.getWallet("wlt_1");
    expect(detail.walletId).toBe("wlt_1");
    expect(detail.chain.entryPoint).toBe("0xe");

    const quote = await c.getDeploymentQuote("wlt_1");
    expect(quote.fundingRequired).toBe(true);
    expect(quote.recommendedDeposit).toBe("138000000000000");
    expect(quote.expiresAt).toBe("2026-11-27T15:22:00Z");

    const w = await c.getWalletByExternalId(968, "agent_1");
    expect(w.walletId).toBe("wlt_1");
  });
});

describe("deployWallet", () => {
  it("parses INSUFFICIENT_GAS_BALANCE quote on details", async () => {
    const srv = await withServer(async (req, res) => {
      expect(req.headers["idempotency-key"]).toBe("idem-deploy");
      const body = (await readBody(req)).trim();
      expect(body).toBe("{}");
      json(res, 422, {
        error_code: "INSUFFICIENT_GAS_BALANCE",
        error_message: "underfunded",
        details: {
          chain_id: 968,
          account_address: "0xabc",
          current_balance: "0",
          required_balance: "100",
          recommended_deposit: "115",
          funding_required: true,
          expires_at: "2026-11-27T15:22:00Z",
        },
      });
    });
    closes.push(srv.close);

    const c = localClient(srv.baseUrl);
    const err = await c
      .deployWallet("wlt_1", { idempotencyKey: "idem-deploy" })
      .then(
        () => null,
        (e) => e,
      );
    expect(isInsufficientGasBalance(err)).toBe(true);
    expect(err).toBeInstanceOf(WalletApiError);
    expect((err as WalletApiError).quote?.recommendedDeposit).toBe("115");
    expect(isRetryable(err)).toBe(false);
  });

  it("replays same user_op_hash with same key", async () => {
    const srv = await withServer((_req, res) => {
      json(res, 202, {
        wallet_id: "wlt_1",
        chain_id: 968,
        user_op_hash: "0xdead",
        status: "SUBMITTED",
        deployment_status: "DEPLOYING",
      });
    });
    closes.push(srv.close);
    const c = localClient(srv.baseUrl);
    const first = await c.deployWallet("wlt_1", { idempotencyKey: "same-key" });
    const second = await c.deployWallet("wlt_1", { idempotencyKey: "same-key" });
    expect(first.userOpHash).toBe(second.userOpHash);
  });

  it("HTTP timeout is retryable; same key recovers same user_op_hash", async () => {
    let n = 0;
    const srv = await withServer((_req, res) => {
      n += 1;
      if (n === 1) {
        // Hang until client HTTP timeout (headers never arrive).
        void res;
        return;
      }
      json(res, 202, {
        wallet_id: "wlt_1",
        chain_id: 968,
        user_op_hash: "0xrecovered",
        status: "SUBMITTED",
        deployment_status: "DEPLOYING",
      });
    });
    closes.push(srv.close);

    const c = localClient(srv.baseUrl, { defaultTimeoutMs: 40 });
    const firstErr = await c
      .deployWallet("wlt_1", { idempotencyKey: "idem-timeout-recover" })
      .then(
        () => null,
        (e) => e,
      );
    expect(firstErr).toBe(ErrRequestTimeout);
    expect(isRetryable(firstErr)).toBe(true);

    const second = await c.deployWallet("wlt_1", {
      idempotencyKey: "idem-timeout-recover",
    });
    expect(second.userOpHash).toBe("0xrecovered");
  });

  it("times out when response body hangs after headers and cancels the locked reader", async () => {
    let streamCancelCount = 0;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"wallet_id":'));
        // Never close — holds the connection until reader.cancel().
      },
      cancel() {
        streamCancelCount += 1;
      },
    });

    const c = new WalletClient({
      baseUrl: "https://wallet.test",
      apiKey: "k",
      defaultTimeoutMs: 40,
      fetch: async () =>
        new Response(body, {
          status: 202,
          headers: { "Content-Type": "application/json" },
        }),
    });

    await expect(
      c.deployWallet("wlt_1", { idempotencyKey: "idem-body-hang" }),
    ).rejects.toThrow(ErrRequestTimeout);

    // Allow cancel() to settle on the stream source.
    await new Promise((r) => setTimeout(r, 20));
    expect(streamCancelCount).toBeGreaterThan(0);
    // Lock released: a second getReader must succeed.
    expect(() => body.getReader()).not.toThrow();
  });

  it("oversized body returns promptly even when stream cancel() never settles", async () => {
    const chunk = new Uint8Array(256 * 1024); // 256 KiB
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls <= 5) {
          // 5 * 256 KiB > 1 MiB limit
          controller.enqueue(chunk);
        }
        // Never close; keep the source "alive".
      },
      cancel() {
        // Hang forever — previously this stalled await reader.cancel().
        return new Promise(() => undefined);
      },
    });

    const c = new WalletClient({
      baseUrl: "https://wallet.test",
      apiKey: "k",
      defaultTimeoutMs: 5_000,
      fetch: async () =>
        new Response(body, {
          status: 202,
          headers: { "Content-Type": "application/json" },
        }),
    });

    const start = Date.now();
    await expect(
      c.deployWallet("wlt_1", { idempotencyKey: "idem-too-large" }),
    ).rejects.toThrow(/response exceeds/);
    expect(Date.now() - start).toBeLessThan(200);
  });

  it("late custom fetch after timeout does not leave unhandledRejection", async () => {
    let bodyCancelCount = 0;
    const rejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      rejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const c = new WalletClient({
        baseUrl: "https://wallet.test",
        apiKey: "k",
        defaultTimeoutMs: 30,
        // Ignores AbortSignal; resolves after the client deadline.
        fetch: async () => {
          await new Promise((r) => setTimeout(r, 80));
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  JSON.stringify({
                    wallet_id: "wlt_1",
                    chain_id: 968,
                    user_op_hash: "0xlate",
                    status: "SUBMITTED",
                    deployment_status: "DEPLOYING",
                  }),
                ),
              );
              controller.close();
            },
            cancel() {
              bodyCancelCount += 1;
            },
          });
          return new Response(body, {
            status: 202,
            headers: { "Content-Type": "application/json" },
          });
        },
      });

      await expect(
        c.deployWallet("wlt_1", { idempotencyKey: "idem-late-fetch" }),
      ).rejects.toThrow(ErrRequestTimeout);

      // Give any orphaned read rejection a turn to surface.
      await new Promise((r) => setTimeout(r, 50));
      expect(rejections).toEqual([]);
      expect(bodyCancelCount).toBeGreaterThan(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("marks submission_unknown as retryable", async () => {
    const srv = await withServer((_req, res) => {
      json(res, 503, {
        error_code: "DEPLOYMENT_SUBMISSION_UNAVAILABLE",
        error_message: "unknown",
        details: {
          wallet_id: "wlt_1",
          chain_id: 968,
          user_op_hash: "0xabc",
          status: "SIGNED",
          deployment_status: "PREDICTED",
          submission_unknown: true,
        },
      });
    });
    closes.push(srv.close);
    const c = localClient(srv.baseUrl);
    const err = await c
      .deployWallet("wlt_1", { idempotencyKey: "k1" })
      .then(
        () => null,
        (e) => e,
      );
    expect(isRetryable(err)).toBe(true);
    expect(isSubmissionUnknown(err)).toBe(true);
  });

  it("DEPLOYMENT_REJECTED is not same-key recoverable", async () => {
    const srv = await withServer((_req, res) => {
      json(res, 422, {
        error_code: "DEPLOYMENT_REJECTED",
        error_message: "bundler rejected",
      });
    });
    closes.push(srv.close);
    const c = localClient(srv.baseUrl);
    const err = await c
      .deployWallet("wlt_1", { idempotencyKey: "k1" })
      .then(
        () => null,
        (e) => e,
      );
    expect(err).toBeInstanceOf(WalletApiError);
    expect((err as WalletApiError).errorCode).toBe(ErrorCode.DeploymentRejected);
    expect(isRetryable(err)).toBe(false);
  });
});

describe("waitForDeployment", () => {
  it("forwards wait deadline into in-flight getWallet", async () => {
    const srv = await withServer((_req, res) => {
      // Slower than timeoutMs — must not return success after wait deadline.
      setTimeout(() => {
        json(res, 200, {
          ...walletBase,
          deployment_status: "DEPLOYED",
          chain: chainSnap,
          balance: {},
        });
      }, 80);
    });
    closes.push(srv.close);

    const c = localClient(srv.baseUrl);
    const start = Date.now();
    await expect(
      c.waitForDeployment("wlt_1", {
        timeoutMs: 25,
        pollIntervalMs: 5,
      }),
    ).rejects.toThrow(ErrWaitTimeout);
    expect(Date.now() - start).toBeLessThan(200);
  });

  it("forwards caller abort into in-flight getWallet", async () => {
    const srv = await withServer((_req, res) => {
      setTimeout(() => {
        json(res, 200, {
          ...walletBase,
          deployment_status: "DEPLOYED",
          chain: chainSnap,
          balance: {},
        });
      }, 200);
    });
    closes.push(srv.close);

    const ac = new AbortController();
    const c = localClient(srv.baseUrl);
    const pending = c.waitForDeployment("wlt_1", {
      timeoutMs: 5_000,
      pollIntervalMs: 5,
      signal: ac.signal,
    });
    setTimeout(() => ac.abort(), 20);
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  it("polls until DEPLOYED and tolerates submission_unknown UserOp", async () => {
    let n = 0;
    const srv = await withServer((req, res, url) => {
      if (url.pathname === "/v1/wallets/wlt_1") {
        n += 1;
        json(res, 200, {
          ...walletBase,
          deployment_status: n >= 2 ? "DEPLOYED" : "DEPLOYING",
          chain: chainSnap,
          balance: {},
        });
        return;
      }
      if (url.pathname === "/v1/user-operations/0xop") {
        json(res, 200, {
          user_op_hash: "0xop",
          wallet_id: "wlt_1",
          chain_id: 968,
          op_type: "DEPLOY",
          status: "SUBMITTED",
          sender: "0x2",
          attempt: 1,
          submission_unknown: true,
          created_at: "2026-11-27T00:00:00Z",
          updated_at: "2026-11-27T00:00:00Z",
        });
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    closes.push(srv.close);

    const c = localClient(srv.baseUrl);
    const got = await c.waitForDeployment("wlt_1", {
      userOpHash: "0xop",
      pollIntervalMs: 10,
      timeoutMs: 1000,
    });
    expect(got.deploymentStatus).toBe(DeploymentStatus.Deployed);
  });

  it("timeout bounds poll interval", async () => {
    const srv = await withServer((_req, res) => {
      json(res, 200, {
        ...walletBase,
        deployment_status: "DEPLOYING",
        chain: chainSnap,
        balance: {},
      });
    });
    closes.push(srv.close);

    const c = localClient(srv.baseUrl);
    const start = Date.now();
    await expect(
      c.waitForDeployment("wlt_1", {
        timeoutMs: 100,
        pollIntervalMs: 30_000,
      }),
    ).rejects.toThrow(ErrWaitTimeout);
    expect(Date.now() - start).toBeLessThan(2000);
  });

  it("honors AbortSignal", async () => {
    const srv = await withServer((_req, res) => {
      json(res, 200, {
        ...walletBase,
        deployment_status: "DEPLOYING",
        chain: chainSnap,
        balance: {},
      });
    });
    closes.push(srv.close);

    const ac = new AbortController();
    ac.abort();
    const c = localClient(srv.baseUrl);
    await expect(
      c.waitForDeployment("wlt_1", {
        timeoutMs: 60_000,
        pollIntervalMs: 1,
        signal: ac.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("allowlist / transfer / getUserOperation", () => {
  it("covers list/add/remove/transfer/get", async () => {
    const srv = await withServer(async (req, res, url) => {
      if (url.pathname === "/v1/wallets/wlt_1/allowlist") {
        if (req.method === "GET") {
          json(res, 200, {
            entries: [
              {
                entry_id: "al_1",
                wallet_id: "wlt_1",
                chain_id: 968,
                address: "0xReceiver00000000000000000000000000000001",
                allowed_actions: "TRANSFER",
                status: "ACTIVE",
                created_by: "demo",
                created_at: "2026-11-27T00:00:00Z",
                updated_at: "2026-11-27T00:00:00Z",
              },
            ],
          });
          return;
        }
        if (req.method === "POST") {
          expect(req.headers["idempotency-key"]).toBeTruthy();
          json(res, 200, {
            entry_id: "al_1",
            wallet_id: "wlt_1",
            chain_id: 968,
            address: "0xReceiver00000000000000000000000000000001",
            allowed_actions: "TRANSFER",
            status: "ACTIVE",
            created_by: "demo",
            created_at: "2026-11-27T00:00:00Z",
            updated_at: "2026-11-27T00:00:00Z",
          });
          return;
        }
      }
      if (url.pathname === "/v1/wallets/wlt_1/allowlist/al_1" && req.method === "DELETE") {
        json(res, 200, {
          entry_id: "al_1",
          wallet_id: "wlt_1",
          chain_id: 968,
          address: "0xReceiver00000000000000000000000000000001",
          allowed_actions: "TRANSFER",
          status: "REVOKED",
          created_by: "demo",
          created_at: "2026-11-27T00:00:00Z",
          updated_at: "2026-11-27T00:00:00Z",
        });
        return;
      }
      if (url.pathname === "/v1/wallets/wlt_1/transfers" && req.method === "POST") {
        json(res, 202, {
          user_op_hash: "0xtransfer",
          wallet_id: "wlt_1",
          chain_id: 968,
          op_type: "TRANSFER",
          status: "SUBMITTED",
          sender: "0x2",
          attempt: 1,
          created_at: "2026-11-27T00:00:00Z",
          updated_at: "2026-11-27T00:00:00Z",
        });
        return;
      }
      if (url.pathname === "/v1/user-operations/0xtransfer") {
        json(res, 200, {
          user_op_hash: "0xtransfer",
          wallet_id: "wlt_1",
          chain_id: 968,
          op_type: "TRANSFER",
          status: "SUCCEEDED",
          sender: "0x2",
          attempt: 1,
          created_at: "2026-11-27T00:00:00Z",
          updated_at: "2026-11-27T00:00:00Z",
        });
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    closes.push(srv.close);

    const c = localClient(srv.baseUrl);
    const entry = await c.addAllowlist("wlt_1", {
      address: "0xReceiver00000000000000000000000000000001",
      createdBy: "demo",
      allowedActions: "TRANSFER",
      idempotencyKey: "idem-al",
    });
    expect(entry.entryId).toBe("al_1");

    const list = await c.listAllowlist("wlt_1");
    expect(list).toHaveLength(1);

    const op = await c.transfer("wlt_1", {
      receiver: "0xReceiver00000000000000000000000000000001",
      tokenAddress: TokenBOTNative,
      amount: "1000",
      requestSource: RequestSource.API,
      idempotencyKey: "idem-tx",
    });
    expect(op.userOpHash).toBe("0xtransfer");

    const got = await c.getUserOperation("0xtransfer");
    expect(got.status).toBe(UserOpStatus.Succeeded);

    await c.removeAllowlist("wlt_1", "al_1");
  });
});

describe("helpers", () => {
  it("generateIdempotencyKey is unique and ≤128", () => {
    const a = generateIdempotencyKey();
    const b = generateIdempotencyKey();
    expect(a).not.toBe(b);
    expect(a.length).toBeLessThanOrEqual(128);
    expect(a.startsWith("idem_")).toBe(true);
  });

  it("classifies deployment-in-progress / already-deployed", () => {
    const inProgress = new WalletApiError({
      status: 409,
      errorCode: ErrorCode.DeploymentInProgress,
      errorMessage: "in progress",
    });
    expect(isDeploymentInProgress(inProgress)).toBe(true);
    expect(isRetryable(inProgress)).toBe(false);

    const deployed = new WalletApiError({
      status: 409,
      errorCode: ErrorCode.WalletAlreadyDeployed,
      errorMessage: "deployed",
    });
    expect(isWalletAlreadyDeployed(deployed)).toBe(true);
    expect(isRetryable(deployed)).toBe(false);
  });

  it("isRetryable matches Go table", () => {
    const cases: Array<{ status: number; code: string; want: boolean }> = [
      { status: 503, code: ErrorCode.DeploymentEstimateUnavailable, want: true },
      { status: 503, code: ErrorCode.DeploymentSubmissionUnavailable, want: true },
      { status: 500, code: ErrorCode.InternalError, want: true },
      { status: 404, code: ErrorCode.NotFound, want: false },
      { status: 422, code: ErrorCode.DeploymentRejected, want: false },
      { status: 422, code: ErrorCode.InsufficientGasBalance, want: false },
      { status: 401, code: ErrorCode.ProjectAuthRequired, want: false },
    ];
    for (const tc of cases) {
      const err = new WalletApiError({
        status: tc.status,
        errorCode: tc.code,
        errorMessage: "x",
      });
      expect(isRetryable(err), tc.code).toBe(tc.want);
    }
    expect(
      isRetryable(new WalletApiError({ status: 502, errorMessage: "bad gateway" })),
    ).toBe(true);
    expect(isRetryable(ErrWaitTimeout)).toBe(true);
    expect(isRetryable(ErrRequestTimeout)).toBe(true);
    const aborted = new Error("This operation was aborted");
    aborted.name = "AbortError";
    expect(isRetryable(aborted)).toBe(false);
  });

  it("has no sponsorship or Auth payment-signing methods on WalletClient", () => {
    const proto = WalletClient.prototype as unknown as Record<string, unknown>;
    expect(proto.provision).toBeUndefined();
    expect(proto.sponsoredDeploy).toBeUndefined();
    expect(proto.signAuthPayment).toBeUndefined();
    expect(proto.createX402Authorization).toBeUndefined();
    expect(proto.switchToAuthPaymentMode).toBeUndefined();
  });
});
