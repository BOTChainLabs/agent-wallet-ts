import {
  decodeApiError,
  ErrInsecureBaseUrl,
  ErrInvalidBaseUrl,
  ErrMissingApiKey,
  ErrMissingBaseUrl,
  ErrMissingIdempotencyKey,
  ErrMissingWalletId,
  ErrRedirectNotAllowed,
  ErrRequestTimeout,
  ErrWaitTimeout,
  ErrorCode,
  isRetryable,
  mapAccountFundedDeployment,
  mapDeploymentQuote,
  WalletApiError,
  WalletClientError,
} from "./errors.js";
import type {
  AccountFundedDeployment,
  AllowlistEntry,
  AllowlistInput,
  AuthModeView,
  BalanceSummary,
  ChainSnapshot,
  CreatePermit2ApprovalInput,
  CreatePermit2ApprovalResult,
  CreateResourceControlAssertionInput,
  CreateWalletExitAssertionInput,
  WalletExitAssertionResult,
  CreateWalletInput,
  ResourceControlAssertionResult,
  CreateWalletResult,
  DeploymentQuote,
  PaymentReadinessInput,
  PaymentReadinessResult,
  RequestOptions,
  SetAuthModeInput,
  TokenBalanceView,
  TransferInput,
  UserOp,
  WaitForDeploymentOptions,
  Wallet,
  WalletClientConfig,
  WalletDetail,
} from "./types.js";
import {
  DeploymentStatus,
  Permit2ApprovalPolicy,
  RequestSource,
  UserOpStatus,
} from "./types.js";

const DEFAULT_HTTP_TIMEOUT_MS = 30_000;
const DEFAULT_WAIT_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const MAX_RESPONSE_BYTES = 1 << 20;
const HEADER_API_KEY = "X-API-Key";
const HEADER_IDEMPOTENCY = "Idempotency-Key";

/**
 * HTTP client for Wallet Service (project API Key).
 * Does not construct UserOps, hold Owner keys, or expose sponsorship routes.
 */
export class WalletClient {
  readonly #baseUrl: string;
  readonly #apiKey: string;
  readonly #fetch: typeof fetch;
  readonly #defaultTimeoutMs: number;

  constructor(config: WalletClientConfig) {
    this.#baseUrl = normalizeBaseUrl(
      config.baseUrl,
      Boolean(config.allowHttpLocalhost),
    );
    const key = config.apiKey?.trim() ?? "";
    if (!key) throw ErrMissingApiKey;
    this.#apiKey = key;
    this.#fetch = config.fetch ?? globalThis.fetch.bind(globalThis);
    this.#defaultTimeoutMs =
      config.defaultTimeoutMs && config.defaultTimeoutMs > 0
        ? config.defaultTimeoutMs
        : DEFAULT_HTTP_TIMEOUT_MS;
  }

  /** Create a counterfactual Kernel wallet (202) or replay (200). */
  async createWallet(input: CreateWalletInput): Promise<CreateWalletResult> {
    requireId(input.idempotencyKey, ErrMissingIdempotencyKey);
    const externalAgentId = input.externalAgentId?.trim() ?? "";
    if (!externalAgentId) {
      throw new WalletClientError("wallet: external_agent_id is required");
    }
    if (!input.chainId) {
      throw new WalletClientError("wallet: chain_id is required");
    }
    const body: Record<string, unknown> = {
      external_agent_id: externalAgentId,
      chain_id: input.chainId,
    };
    const identityId = input.identityId?.trim();
    if (identityId) body.identity_id = identityId;

    const raw = await this.#doJson<Record<string, unknown>>(
      "POST",
      "/v1/wallets",
      { idempotencyKey: input.idempotencyKey, body, okStatuses: [200, 202] },
    );
    return mapCreateWalletResult(raw);
  }

  /** Wallet detail including chain snapshot and balance. */
  async getWallet(
    walletId: string,
    request?: RequestOptions,
  ): Promise<WalletDetail> {
    requireId(walletId, ErrMissingWalletId);
    const raw = await this.#doJson<Record<string, unknown>>(
      "GET",
      `/v1/wallets/${encodeURIComponent(walletId)}`,
      { okStatuses: [200], request },
    );
    return mapWalletDetail(raw);
  }

  /** Look up the base Wallet by business id. */
  async getWalletByExternalId(
    chainId: number,
    externalAgentId: string,
  ): Promise<Wallet> {
    if (!chainId) {
      throw new WalletClientError("wallet: chain_id is required");
    }
    const id = externalAgentId?.trim() ?? "";
    if (!id) {
      throw new WalletClientError("wallet: external_agent_id is required");
    }
    const raw = await this.#doJson<Record<string, unknown>>(
      "GET",
      `/v1/wallets/by-external-id/${chainId}/${encodeURIComponent(id)}`,
      { okStatuses: [200] },
    );
    return mapWallet(raw);
  }

  /** Quote self-funded deployment gas. */
  async getDeploymentQuote(walletId: string): Promise<DeploymentQuote> {
    requireId(walletId, ErrMissingWalletId);
    const raw = await this.#doJson<Record<string, unknown>>(
      "GET",
      `/v1/wallets/${encodeURIComponent(walletId)}/deployment-quote`,
      { okStatuses: [200] },
    );
    return mapDeploymentQuote(raw);
  }

  /**
   * Submit a self-funded deployment UserOp.
   * Idempotency is header-only; body is always `{}`.
   */
  async deployWallet(
    walletId: string,
    opts: { idempotencyKey: string },
  ): Promise<AccountFundedDeployment> {
    requireId(walletId, ErrMissingWalletId);
    requireId(opts.idempotencyKey, ErrMissingIdempotencyKey);
    const raw = await this.#doJson<Record<string, unknown>>(
      "POST",
      `/v1/wallets/${encodeURIComponent(walletId)}/deployments`,
      {
        idempotencyKey: opts.idempotencyKey,
        body: {},
        okStatuses: [200, 202],
      },
    );
    return mapAccountFundedDeployment(raw);
  }

  /**
   * Poll getWallet until DEPLOYED or timeout / abort.
   * When `userOpHash` is set, also observes getUserOperation; submission_unknown
   * continues waiting — never opens a new deploy.
   *
   * The wait deadline and caller `signal` are forwarded into each poll request
   * (aligned with Go `context.WithTimeout`).
   */
  async waitForDeployment(
    walletId: string,
    opts: WaitForDeploymentOptions = {},
  ): Promise<Wallet> {
    requireId(walletId, ErrMissingWalletId);
    const timeoutMs =
      opts.timeoutMs && opts.timeoutMs > 0
        ? opts.timeoutMs
        : DEFAULT_WAIT_TIMEOUT_MS;
    const intervalMs =
      opts.pollIntervalMs && opts.pollIntervalMs > 0
        ? opts.pollIntervalMs
        : DEFAULT_POLL_INTERVAL_MS;

    const deadline = Date.now() + timeoutMs;
    const parentSignal = opts.signal;
    const waitController = new AbortController();
    let waitTimedOut = false;

    const forwardParent = () => {
      if (!waitController.signal.aborted) {
        waitController.abort(parentSignal?.reason ?? abortError());
      }
    };
    if (parentSignal) {
      if (parentSignal.aborted) forwardParent();
      else parentSignal.addEventListener("abort", forwardParent, { once: true });
    }
    const deadlineTimer = setTimeout(() => {
      waitTimedOut = true;
      if (!waitController.signal.aborted) {
        waitController.abort();
      }
    }, timeoutMs);

    const checkWaitAbort = (): void => {
      if (parentSignal?.aborted) throw abortError(parentSignal.reason);
      if (waitTimedOut || Date.now() >= deadline) throw ErrWaitTimeout;
      throwIfAborted(waitController.signal);
    };

    try {
      for (;;) {
        checkWaitAbort();
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw ErrWaitTimeout;

        const reqOpts: RequestOptions = {
          signal: waitController.signal,
          timeoutMs: Math.min(this.#defaultTimeoutMs, remaining),
        };

        try {
          const detail = await this.getWallet(walletId, reqOpts);
          if (detail.deploymentStatus === DeploymentStatus.Deployed) {
            return stripDetail(detail);
          }
        } catch (err) {
          checkWaitAbort();
          if (isSentinelError(err, ErrWaitTimeout)) throw ErrWaitTimeout;
          if (!isRetryable(err)) throw err;
        }

        const hash = opts.userOpHash?.trim();
        if (hash) {
          const opRemaining = deadline - Date.now();
          if (opRemaining <= 0) throw ErrWaitTimeout;
          try {
            const op = await this.getUserOperation(hash, {
              signal: waitController.signal,
              timeoutMs: Math.min(this.#defaultTimeoutMs, opRemaining),
            });
            if (
              op.status === UserOpStatus.Failed ||
              op.status === UserOpStatus.Reverted
            ) {
              throw new WalletApiError({
                status: 200,
                errorCode: ErrorCode.DeploymentRejected,
                errorMessage: `deployment user operation ${hash} ended as ${op.status}`,
              });
            }
          } catch (err) {
            if (
              err instanceof WalletApiError &&
              err.errorCode === ErrorCode.DeploymentRejected
            ) {
              throw err;
            }
            checkWaitAbort();
            if (isSentinelError(err, ErrWaitTimeout)) throw ErrWaitTimeout;
            // Transient UserOp fetch — keep polling getWallet.
          }
        }

        const sleepMs = Math.min(intervalMs, Math.max(0, deadline - Date.now()));
        if (sleepMs <= 0) throw ErrWaitTimeout;
        await sleep(sleepMs, waitController.signal, deadline, parentSignal, () => waitTimedOut);
      }
    } finally {
      clearTimeout(deadlineTimer);
      parentSignal?.removeEventListener("abort", forwardParent);
    }
  }

  async listAllowlist(walletId: string): Promise<AllowlistEntry[]> {
    requireId(walletId, ErrMissingWalletId);
    const raw = await this.#doJson<Record<string, unknown>>(
      "GET",
      `/v1/wallets/${encodeURIComponent(walletId)}/allowlist`,
      { okStatuses: [200] },
    );
    const entries = raw.entries;
    if (!Array.isArray(entries)) return [];
    return entries.map((e) => mapAllowlistEntry(e as Record<string, unknown>));
  }

  async addAllowlist(
    walletId: string,
    input: AllowlistInput,
  ): Promise<AllowlistEntry> {
    requireId(walletId, ErrMissingWalletId);
    requireId(input.idempotencyKey, ErrMissingIdempotencyKey);
    const address = input.address?.trim() ?? "";
    const createdBy = input.createdBy?.trim() ?? "";
    if (!address || !createdBy) {
      throw new WalletClientError("wallet: address and created_by are required");
    }
    const body: Record<string, unknown> = {
      address,
      created_by: createdBy,
    };
    if (input.chainId) body.chain_id = input.chainId;
    const actions = input.allowedActions?.trim();
    if (actions) body.allowed_actions = actions;
    const label = input.label?.trim();
    if (label) body.label = label;

    const raw = await this.#doJson<Record<string, unknown>>(
      "POST",
      `/v1/wallets/${encodeURIComponent(walletId)}/allowlist`,
      {
        idempotencyKey: input.idempotencyKey,
        body,
        okStatuses: [200],
      },
    );
    return mapAllowlistEntry(raw);
  }

  /** Revoke an allowlist entry (idempotent 200 when already revoked). */
  async removeAllowlist(walletId: string, entryId: string): Promise<void> {
    requireId(walletId, ErrMissingWalletId);
    if (!entryId?.trim()) {
      throw new WalletClientError("wallet: entry id is required");
    }
    await this.#doJson<Record<string, unknown>>(
      "DELETE",
      `/v1/wallets/${encodeURIComponent(walletId)}/allowlist/${encodeURIComponent(entryId.trim())}`,
      { okStatuses: [200] },
    );
  }

  async transfer(walletId: string, input: TransferInput): Promise<UserOp> {
    requireId(walletId, ErrMissingWalletId);
    requireId(input.idempotencyKey, ErrMissingIdempotencyKey);
    const receiver = input.receiver?.trim() ?? "";
    const tokenAddress = input.tokenAddress?.trim() ?? "";
    const amount = input.amount?.trim() ?? "";
    if (!receiver || !tokenAddress || !amount) {
      throw new WalletClientError(
        "wallet: receiver, token_address, and amount are required",
      );
    }
    const src = input.requestSource?.trim() || RequestSource.API;
    const raw = await this.#doJson<Record<string, unknown>>(
      "POST",
      `/v1/wallets/${encodeURIComponent(walletId)}/transfers`,
      {
        idempotencyKey: input.idempotencyKey,
        body: {
          receiver,
          token_address: tokenAddress,
          amount,
          request_source: src,
        },
        okStatuses: [202],
      },
    );
    return mapUserOp(raw);
  }

  /** Fetch a UserOperation by hash (not a plain tx hash). */
  async getUserOperation(
    userOpHash: string,
    request?: RequestOptions,
  ): Promise<UserOp> {
    const hash = userOpHash?.trim() ?? "";
    if (!hash) {
      throw new WalletClientError("wallet: user_op_hash is required");
    }
    const raw = await this.#doJson<Record<string, unknown>>(
      "GET",
      `/v1/user-operations/${encodeURIComponent(hash)}`,
      { okStatuses: [200], request },
    );
    return mapUserOp(raw);
  }

  /** Wallet protection mode (LEGACY / AGENT_AUTH_REQUIRED). */
  async getAuthMode(walletId: string): Promise<AuthModeView> {
    requireId(walletId, ErrMissingWalletId);
    const raw = await this.#doJson<Record<string, unknown>>(
      "GET",
      `/v1/wallets/${encodeURIComponent(walletId)}/auth-mode`,
      { okStatuses: [200] },
    );
    return mapAuthModeView(raw);
  }

  /**
   * Update wallet protection mode. Always expects HTTP 200.
   * `idempotencyKey` is required; SDK never invents one.
   * Setting LEGACY requires `confirmation: "DISABLE_AGENT_AUTH"` (server-enforced).
   * This is pre-binding wallet admin state — not Auth SwitchToAuthPaymentMode.
   */
  async setAuthMode(input: SetAuthModeInput): Promise<AuthModeView> {
    requireId(input.walletId, ErrMissingWalletId);
    requireId(input.idempotencyKey, ErrMissingIdempotencyKey);
    const authMode = input.authMode?.trim() ?? "";
    if (!authMode) {
      throw new WalletClientError("wallet: auth_mode is required");
    }
    const body: Record<string, unknown> = {
      auth_mode: authMode,
      reason: input.reason?.trim() ?? "",
    };
    const confirmation = input.confirmation?.trim();
    if (confirmation) body.confirmation = confirmation;

    const raw = await this.#doJson<Record<string, unknown>>(
      "PUT",
      `/v1/wallets/${encodeURIComponent(input.walletId)}/auth-mode`,
      {
        idempotencyKey: input.idempotencyKey,
        body,
        okStatuses: [200],
      },
    );
    return mapAuthModeView(raw);
  }

  /**
   * Issue a resource-control assertion for Auth CreateBinding.
   * Path is global `/v1/auth-resource-control-assertions` (not under `/wallets/{id}`).
   * Expects 201 on first success and 200 on idempotent replay.
   * Uses project X-API-Key only — never Controller Key or Runtime signing headers.
   */
  async createResourceControlAssertion(
    input: CreateResourceControlAssertionInput,
  ): Promise<ResourceControlAssertionResult> {
    requireId(input.idempotencyKey, ErrMissingIdempotencyKey);
    const challengeToken = input.challengeToken?.trim() ?? "";
    if (!challengeToken) {
      throw new WalletClientError("wallet: challenge_token is required");
    }
    const raw = await this.#doJson<Record<string, unknown>>(
      "POST",
      "/v1/auth-resource-control-assertions",
      {
        idempotencyKey: input.idempotencyKey,
        body: {
          challenge_token: challengeToken,
          resource: input.resource,
          grant: input.grant,
          grant_limits: input.grantLimits,
        },
        okStatuses: [200, 201],
      },
    );
    return mapResourceControlAssertion(raw);
  }

  /**
   * Issue a purpose-limited exit authorization for Auth pre-bind
   * DisablePaymentProtection (`WALLET_DIRECT`). Path is global
   * `/v1/auth-wallet-exit-assertions`. Expects 201 on first success and 200 on replay.
   * Uses project X-API-Key only — never Controller Key.
   */
  async createWalletExitAssertion(
    input: CreateWalletExitAssertionInput,
  ): Promise<WalletExitAssertionResult> {
    requireId(input.idempotencyKey, ErrMissingIdempotencyKey);
    const walletId = input.walletId?.trim() ?? "";
    const authProjectId = input.authProjectId?.trim() ?? "";
    if (!walletId) {
      throw new WalletClientError("wallet: wallet_id is required");
    }
    if (!authProjectId) {
      throw new WalletClientError("wallet: auth_project_id is required");
    }
    const raw = await this.#doJson<Record<string, unknown>>(
      "POST",
      "/v1/auth-wallet-exit-assertions",
      {
        idempotencyKey: input.idempotencyKey,
        body: {
          wallet_id: walletId,
          auth_project_id: authProjectId,
        },
        okStatuses: [200, 201],
      },
    );
    return mapWalletExitAssertion(raw);
  }

  /**
   * Check DEPLOYED + payment allowlist + Permit2 allowance (may submit Approve).
   * Prefer calling before `setAuthMode("AGENT_AUTH_REQUIRED")`.
   * READY → 200; SETUP_IN_PROGRESS → 202 (both are success responses here).
   * `idempotencyKey` must be `canonicalPaymentReadyKey(...)`; SDK never invents one.
   */
  async ensurePaymentReadiness(
    input: PaymentReadinessInput,
  ): Promise<PaymentReadinessResult> {
    requireId(input.walletId, ErrMissingWalletId);
    requireId(input.idempotencyKey, ErrMissingIdempotencyKey);
    if (!input.chainId) {
      throw new WalletClientError("wallet: chain_id is required");
    }
    const asset = input.asset?.trim() ?? "";
    const receiver = input.receiver?.trim() ?? "";
    if (!asset || !receiver) {
      throw new WalletClientError("wallet: asset and receiver are required");
    }
    const raw = await this.#doJson<Record<string, unknown>>(
      "POST",
      `/v1/wallets/${encodeURIComponent(input.walletId)}/payment-readiness`,
      {
        idempotencyKey: input.idempotencyKey,
        body: {
          chain_id: input.chainId,
          asset,
          receiver,
        },
        okStatuses: [200, 202],
      },
    );
    return mapPaymentReadiness(raw);
  }

  /**
   * Submit a Permit2 Approve UserOp for the configured USDT allowance.
   * Prefer `ensurePaymentReadiness` when you only need readiness; use this when
   * you need the UserOp explicitly.
   * First success → 202; idempotent replay → 200.
   * `idempotencyKey` must be `canonicalPermit2SetupKey(...)`.
   * Do this before `setAuthMode("AGENT_AUTH_REQUIRED")` when performing explicit setup.
   */
  async createPermit2Approval(
    input: CreatePermit2ApprovalInput,
  ): Promise<CreatePermit2ApprovalResult> {
    requireId(input.walletId, ErrMissingWalletId);
    requireId(input.idempotencyKey, ErrMissingIdempotencyKey);
    if (!input.chainId) {
      throw new WalletClientError("wallet: chain_id is required");
    }
    const payerProjectId = input.payerProjectId?.trim() ?? "";
    const asset = input.asset?.trim() ?? "";
    const approvalId = input.approvalId?.trim() ?? "";
    if (!payerProjectId || !asset || !approvalId) {
      throw new WalletClientError(
        "wallet: payer_project_id, asset, and approval_id are required",
      );
    }
    const approvalPolicy =
      input.approvalPolicy?.trim() || Permit2ApprovalPolicy;
    const raw = await this.#doJson<Record<string, unknown>>(
      "POST",
      `/v1/wallets/${encodeURIComponent(input.walletId)}/payment-setup/permit2-approval`,
      {
        idempotencyKey: input.idempotencyKey,
        body: {
          payer_project_id: payerProjectId,
          chain_id: input.chainId,
          asset,
          approval_policy: approvalPolicy,
          approval_id: approvalId,
        },
        okStatuses: [200, 202],
      },
    );
    return mapPermit2ApprovalResult(raw);
  }

  async #doJson<T>(
    method: string,
    path: string,
    opts: {
      idempotencyKey?: string;
      body?: unknown;
      okStatuses: number[];
      request?: RequestOptions;
    },
  ): Promise<T> {
    const headers: Record<string, string> = {
      Accept: "application/json",
      [HEADER_API_KEY]: this.#apiKey,
    };
    let bodyText: string | undefined;
    if (opts.body !== undefined) {
      bodyText = JSON.stringify(opts.body);
      headers["Content-Type"] = "application/json";
    }
    const key = opts.idempotencyKey?.trim();
    if (key) headers[HEADER_IDEMPOTENCY] = key;

    const parent = opts.request?.signal;
    const timeoutMs =
      opts.request?.timeoutMs && opts.request.timeoutMs > 0
        ? opts.request.timeoutMs
        : this.#defaultTimeoutMs;

    throwIfAborted(parent);

    const controller = new AbortController();
    let httpTimedOut = false;
    let headersReceived = false;
    let cancelBody: (() => void) | undefined;

    const forwardParent = () => {
      if (!controller.signal.aborted) {
        controller.abort(parent?.reason ?? abortError());
      }
      cancelBody?.();
    };
    if (parent) {
      if (parent.aborted) forwardParent();
      else parent.addEventListener("abort", forwardParent, { once: true });
    }

    // Before headers: abort the fetch signal.
    // After headers: cancel the body stream only — aborting the request signal
    // post-response can surface as an undici unhandled AbortError.
    const timer = setTimeout(() => {
      httpTimedOut = true;
      if (!headersReceived) {
        if (!controller.signal.aborted) controller.abort();
      } else {
        cancelBody?.();
      }
    }, timeoutMs);

    const mapErr = (err: unknown): Error =>
      mapTransportAbort(err, {
        httpTimedOut,
        parent,
        signal: controller.signal,
      });

    try {
      let res: Response;
      try {
        res = await this.#fetch(`${this.#baseUrl}${path}`, {
          method,
          headers,
          body: bodyText,
          signal: controller.signal,
          // Refuse redirects so X-API-Key is never forwarded to a next hop.
          redirect: "error",
        });
      } catch (err) {
        throw mapRedirectOrTransport(err, mapErr);
      }
      headersReceived = true;

      // Custom fetch may ignore AbortSignal and resolve after the HTTP deadline.
      // Dispose the body before locking a reader so we never leave a rejected
      // read promise unhandled.
      if (httpTimedOut) {
        void res.body?.cancel().catch(() => undefined);
        throw ErrRequestTimeout;
      }

      let buf: string;
      try {
        const reading = startReadLimited(res);
        cancelBody = () => {
          // Must cancel via the locked reader — res.body.cancel() fails while locked.
          reading.cancel(ErrRequestTimeout);
        };
        // Timeout may fire between the check above and getReader(); cancel and
        // drain the promise so rejection cannot become unhandledRejection.
        if (httpTimedOut) {
          cancelBody();
          await reading.promise.then(
            () => undefined,
            () => undefined,
          );
          throw ErrRequestTimeout;
        }
        buf = await reading.promise;
      } catch (err) {
        throw mapErr(err);
      } finally {
        cancelBody = undefined;
      }

      if (opts.okStatuses.includes(res.status)) {
        if (!buf) return undefined as T;
        try {
          return JSON.parse(buf) as T;
        } catch (err) {
          throw new WalletClientError(
            `wallet: decode response: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      throw decodeApiError(res.status, buf);
    } finally {
      clearTimeout(timer);
      parent?.removeEventListener("abort", forwardParent);
    }
  }
}

function requireId(v: string | undefined, sentinel: WalletClientError): void {
  if (!v?.trim()) throw sentinel;
}

/** Absolute https URL, or http on loopback when allowHttpLocalhost is set. */
function normalizeBaseUrl(
  raw: string | undefined,
  allowHttpLocalhost: boolean,
): string {
  const base = raw?.trim() ?? "";
  if (!base) throw ErrMissingBaseUrl;
  // Reject query strings before URL normalization: requests join baseUrl+path,
  // so ?env=prod/v1/wallets would keep pathname /gateway. Check the raw string
  // because URL() drops a trailing empty "?".
  if (base.includes("?")) {
    throw ErrInvalidBaseUrl;
  }
  let u: URL;
  try {
    u = new URL(base);
  } catch {
    throw ErrInvalidBaseUrl;
  }
  if (!u.protocol || !u.host || u.username || u.password) {
    throw ErrInvalidBaseUrl;
  }
  const protocol = u.protocol.toLowerCase();
  if (protocol === "https:") {
    // ok
  } else if (protocol === "http:") {
    if (!allowHttpLocalhost || !isLoopbackHost(u.hostname)) {
      throw ErrInsecureBaseUrl;
    }
  } else {
    throw ErrInvalidBaseUrl;
  }
  u.hash = "";
  return u.toString().replace(/\/+$/, "");
}

function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  if (!h) return false;
  if (h === "localhost") return true;
  // Strip IPv6 brackets if present (URL.hostname usually already does).
  const bare = h.startsWith("[") && h.endsWith("]") ? h.slice(1, -1) : h;
  if (bare === "::1") return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(bare);
  if (!m) return false;
  const octets = m.slice(1).map(Number);
  if (octets.some((n) => n > 255)) return false;
  return octets[0] === 127;
}

function mapRedirectOrTransport(
  err: unknown,
  mapErr: (err: unknown) => Error,
): Error {
  if (isRedirectFetchError(err)) return ErrRedirectNotAllowed;
  return mapErr(err);
}

/**
 * Node undici wraps redirect:"error" as TypeError("fetch failed") with
 * cause.message "unexpected redirect". Browsers may put "redirect" on the
 * top-level TypeError message.
 */
function isRedirectFetchError(err: unknown): boolean {
  let cur: unknown = err;
  for (let i = 0; i < 4 && cur != null; i++) {
    if (cur instanceof Error) {
      const msg = cur.message.toLowerCase();
      if (
        msg.includes("redirect") ||
        msg.includes("redirect mode is set to error")
      ) {
        return true;
      }
      cur = (cur as Error & { cause?: unknown }).cause;
      continue;
    }
    break;
  }
  return false;
}

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof Error && err.name === "AbortError") ||
    (typeof DOMException !== "undefined" &&
      err instanceof DOMException &&
      err.name === "AbortError")
  );
}

function abortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  const err = new Error("This operation was aborted");
  err.name = "AbortError";
  return err;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal.reason);
}

function isSentinelError(err: unknown, sentinel: WalletClientError): boolean {
  return (
    err === sentinel ||
    (err instanceof WalletClientError && err.message === sentinel.message)
  );
}

function mapTransportAbort(
  err: unknown,
  opts: {
    httpTimedOut: boolean;
    parent?: AbortSignal;
    signal: AbortSignal;
  },
): Error {
  if (opts.parent?.aborted) {
    const reason = opts.parent.reason;
    if (isSentinelError(reason, ErrWaitTimeout)) return ErrWaitTimeout;
    return abortError(reason);
  }
  if (opts.httpTimedOut) return ErrRequestTimeout;
  if (opts.signal.aborted) {
    const reason = opts.signal.reason;
    if (isSentinelError(reason, ErrWaitTimeout)) return ErrWaitTimeout;
    if (isSentinelError(reason, ErrRequestTimeout)) return ErrRequestTimeout;
    if (reason instanceof Error) return reason;
  }
  if (isAbortError(err) || isSentinelError(err, ErrRequestTimeout)) {
    return ErrRequestTimeout;
  }
  if (err instanceof WalletClientError || err instanceof WalletApiError) {
    return err;
  }
  return new WalletClientError(
    `wallet: transport: ${err instanceof Error ? err.message : String(err)}`,
  );
}

function sleep(
  ms: number,
  waitSignal: AbortSignal,
  deadline: number,
  parentSignal: AbortSignal | undefined,
  isWaitTimedOut: () => boolean,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (parentSignal?.aborted) {
      reject(abortError(parentSignal.reason));
      return;
    }
    if (isWaitTimedOut() || Date.now() >= deadline) {
      reject(ErrWaitTimeout);
      return;
    }
    const remaining = deadline - Date.now();
    const wait = Math.min(ms, remaining);
    const timer = setTimeout(() => {
      cleanup();
      if (isWaitTimedOut() || Date.now() >= deadline) reject(ErrWaitTimeout);
      else resolve();
    }, wait);
    const onAbort = () => {
      cleanup();
      if (parentSignal?.aborted) reject(abortError(parentSignal.reason));
      else reject(ErrWaitTimeout);
    };
    const cleanup = () => {
      clearTimeout(timer);
      waitSignal.removeEventListener("abort", onAbort);
    };
    waitSignal.addEventListener("abort", onAbort, { once: true });
  });
}

type BodyReadHandle = {
  promise: Promise<string>;
  /** Cancel via the locked reader (res.body.cancel() fails while locked). */
  cancel: (reason?: unknown) => void;
};

/**
 * Read up to MAX_RESPONSE_BYTES. getReader() locks the stream, so callers must
 * cancel via the returned handle — not `res.body.cancel()` — to stop the source
 * and release the lock.
 */
function startReadLimited(res: Response): BodyReadHandle {
  const stream = res.body;
  if (!stream) {
    return {
      promise: Promise.resolve(""),
      cancel: () => undefined,
    };
  }

  const reader = stream.getReader();
  let cancelled = false;

  const cancel = (reason?: unknown) => {
    cancelled = true;
    void reader.cancel(reason ?? ErrRequestTimeout).catch(() => undefined);
  };

  const promise = (async () => {
    try {
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > MAX_RESPONSE_BYTES) {
          // Do not await cancel — a hanging custom cancel() must not stall the
          // caller. Fire-and-forget, then releaseLock in finally.
          void reader
            .cancel("wallet: response exceeds size limit")
            .catch(() => undefined);
          throw new WalletClientError(
            `wallet: response exceeds ${MAX_RESPONSE_BYTES} bytes`,
          );
        }
        chunks.push(value);
      }
      if (cancelled) throw ErrRequestTimeout;
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const c of chunks) {
        merged.set(c, offset);
        offset += c.byteLength;
      }
      return new TextDecoder().decode(merged);
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Lock already released after cancel() / close.
      }
    }
  })();

  return { promise, cancel };
}

function mapCreateWalletResult(raw: Record<string, unknown>): CreateWalletResult {
  const walletRaw = (raw.wallet ?? {}) as Record<string, unknown>;
  const result: CreateWalletResult = {
    wallet: mapWallet(walletRaw),
    replayed: Boolean(raw.replayed),
  };
  const next = raw.next_action;
  if (next && typeof next === "object") {
    const n = next as Record<string, unknown>;
    result.nextAction = {
      method: str(n.method),
      path: str(n.path),
    };
  }
  return result;
}

function mapWallet(raw: Record<string, unknown>): Wallet {
  const w: Wallet = {
    walletId: str(raw.wallet_id),
    projectId: str(raw.project_id),
    externalAgentId: str(raw.external_agent_id),
    chainId: num(raw.chain_id),
    ownerAddress: str(raw.owner_address),
    accountAddress: str(raw.account_address),
    deploymentStatus: str(raw.deployment_status),
    status: str(raw.status),
    createdAt: str(raw.created_at),
    updatedAt: str(raw.updated_at),
  };
  if ("identity_id" in raw) {
    w.identityId = raw.identity_id == null ? null : str(raw.identity_id);
  }
  if (raw.deployment_gas_policy != null) {
    w.deploymentGasPolicy = str(raw.deployment_gas_policy);
  }
  if ("deploy_tx_hash" in raw) {
    w.deployTxHash = raw.deploy_tx_hash == null ? null : str(raw.deploy_tx_hash);
  }
  return w;
}

function mapWalletDetail(raw: Record<string, unknown>): WalletDetail {
  const base = mapWallet(raw);
  const chainRaw = (raw.chain ?? {}) as Record<string, unknown>;
  const balanceRaw = (raw.balance ?? {}) as Record<string, unknown>;
  const detail: WalletDetail = {
    ...base,
    chain: mapChainSnapshot(chainRaw),
    balance: mapBalance(balanceRaw),
  };
  if ("gas_funding_tx_hash" in raw) {
    detail.gasFundingTxHash =
      raw.gas_funding_tx_hash == null ? null : str(raw.gas_funding_tx_hash);
  }
  if ("deployed_at" in raw) {
    detail.deployedAt = raw.deployed_at == null ? null : str(raw.deployed_at);
  }
  if (raw.latest_user_op && typeof raw.latest_user_op === "object") {
    detail.latestUserOp = mapUserOp(raw.latest_user_op as Record<string, unknown>);
  } else if ("latest_user_op" in raw) {
    detail.latestUserOp = null;
  }
  return detail;
}

function stripDetail(detail: WalletDetail): Wallet {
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

function mapChainSnapshot(raw: Record<string, unknown>): ChainSnapshot {
  return {
    chainId: num(raw.chain_id),
    accountImpl: str(raw.account_impl),
    accountFactory: str(raw.account_factory),
    entryPoint: str(raw.entry_point),
    kernelVersion: str(raw.kernel_version),
    validatorAddress: str(raw.validator_address),
    salt: str(raw.salt),
  };
}

function mapBalance(raw: Record<string, unknown>): BalanceSummary {
  const out: BalanceSummary = {};
  if ("native" in raw) out.native = raw.native == null ? null : str(raw.native);
  if ("native_spendable" in raw) {
    out.nativeSpendable =
      raw.native_spendable == null ? null : str(raw.native_spendable);
  }
  if ("gas_reserve" in raw) {
    out.gasReserve = raw.gas_reserve == null ? null : str(raw.gas_reserve);
  }
  if ("fetched_at" in raw) {
    out.fetchedAt = raw.fetched_at == null ? null : str(raw.fetched_at);
  }
  if (typeof raw.unavailable === "string") out.unavailable = raw.unavailable;
  if (Array.isArray(raw.tokens)) {
    out.tokens = raw.tokens.map((t) => {
      const row = t as Record<string, unknown>;
      const token: TokenBalanceView = {
        tokenAddress: str(row.token_address),
      };
      if (row.symbol != null) token.symbol = str(row.symbol);
      if ("decimals" in row) {
        token.decimals = row.decimals == null ? null : num(row.decimals);
      }
      if (row.balance != null) token.balance = str(row.balance);
      if (row.spendable != null) token.spendable = str(row.spendable);
      if (typeof row.unavailable === "string") token.unavailable = row.unavailable;
      return token;
    });
  }
  return out;
}

function mapAllowlistEntry(raw: Record<string, unknown>): AllowlistEntry {
  const e: AllowlistEntry = {
    entryId: str(raw.entry_id),
    walletId: str(raw.wallet_id),
    chainId: num(raw.chain_id),
    address: str(raw.address),
    allowedActions: str(raw.allowed_actions),
    status: str(raw.status),
    createdBy: str(raw.created_by),
    createdAt: str(raw.created_at),
    updatedAt: str(raw.updated_at),
  };
  if ("label" in raw) e.label = raw.label == null ? null : str(raw.label);
  return e;
}

function mapUserOp(raw: Record<string, unknown>): UserOp {
  const op: UserOp = {
    userOpHash: str(raw.user_op_hash),
    walletId: str(raw.wallet_id),
    chainId: num(raw.chain_id),
    opType: str(raw.op_type),
    status: str(raw.status),
    sender: str(raw.sender),
    attempt: num(raw.attempt) || 0,
    createdAt: str(raw.created_at),
    updatedAt: str(raw.updated_at),
  };
  if ("nonce" in raw) op.nonce = raw.nonce == null ? null : str(raw.nonce);
  if ("receiver" in raw)
    op.receiver = raw.receiver == null ? null : str(raw.receiver);
  if ("token_address" in raw) {
    op.tokenAddress = raw.token_address == null ? null : str(raw.token_address);
  }
  if ("amount" in raw) op.amount = raw.amount == null ? null : str(raw.amount);
  if ("bundler_ref" in raw) {
    op.bundlerRef = raw.bundler_ref == null ? null : str(raw.bundler_ref);
  }
  if ("tx_hash" in raw) op.txHash = raw.tx_hash == null ? null : str(raw.tx_hash);
  if ("block_number" in raw) {
    op.blockNumber = raw.block_number == null ? null : num(raw.block_number);
  }
  if ("gas_cost" in raw)
    op.gasCost = raw.gas_cost == null ? null : str(raw.gas_cost);
  if ("last_error" in raw) {
    op.lastError = raw.last_error == null ? null : str(raw.last_error);
  }
  if (raw.submission_unknown === true) op.submissionUnknown = true;
  return op;
}

function mapAuthModeView(raw: Record<string, unknown>): AuthModeView {
  return {
    walletId: str(raw.wallet_id),
    authMode: str(raw.auth_mode),
    authModeSource: str(raw.auth_mode_source),
    updatedAt: raw.updated_at == null ? null : str(raw.updated_at),
    replayed: Boolean(raw.replayed),
  };
}

function mapResourceControlAssertion(
  raw: Record<string, unknown>,
): ResourceControlAssertionResult {
  return {
    resourceControlAssertion: str(raw.resource_control_assertion),
    resource: asRecord(raw.resource),
    grant: asRecord(raw.grant),
    grantLimits: asRecord(raw.grant_limits),
    expiresAt: str(raw.expires_at),
    replayed: Boolean(raw.replayed),
  };
}

function mapWalletExitAssertion(
  raw: Record<string, unknown>,
): WalletExitAssertionResult {
  return {
    walletExitAssertion: str(raw.wallet_exit_assertion),
    walletId: str(raw.wallet_id),
    walletProjectId: str(raw.wallet_project_id),
    authProjectId: str(raw.auth_project_id),
    purpose: str(raw.purpose),
    expiresAt: str(raw.expires_at),
    replayed: Boolean(raw.replayed),
  };
}

function mapPaymentReadiness(
  raw: Record<string, unknown>,
): PaymentReadinessResult {
  const out: PaymentReadinessResult = {
    status: str(raw.status),
  };
  if (raw.user_op_hash != null && str(raw.user_op_hash) !== "") {
    out.userOpHash = str(raw.user_op_hash);
  }
  if (raw.replayed === true) out.replayed = true;
  return out;
}

function mapPermit2ApprovalResult(
  raw: Record<string, unknown>,
): CreatePermit2ApprovalResult {
  const opRaw =
    raw.user_operation && typeof raw.user_operation === "object"
      ? (raw.user_operation as Record<string, unknown>)
      : {};
  return {
    userOperation: mapUserOp(opRaw),
    replayed: Boolean(raw.replayed),
  };
}

function asRecord(v: unknown): Record<string, unknown> {
  if (v != null && typeof v === "object" && !Array.isArray(v)) {
    return v as Record<string, unknown>;
  }
  return {};
}

function str(v: unknown): string {
  return v == null ? "" : String(v);
}

function num(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v === "string" && v !== "") return Number(v);
  return 0;
}
