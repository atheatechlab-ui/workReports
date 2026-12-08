import axios from "axios";
import { env, isTestRuntime } from "../config/env.js";
import { sleep } from "../utils/rateLimiter.js";

const TERMINAL_RUN_STATUSES = new Set([
  "SUCCEEDED",
  "FAILED",
  "ABORTED",
  "TIMED-OUT",
]);

function normalizeTokenEntries(rawTokens = []) {
  const normalized = [];
  const seen = new Set();
  for (let i = 0; i < rawTokens.length; i += 1) {
    const raw = rawTokens[i];
    const token = String(raw?.token || "").trim();
    if (!token || seen.has(token)) continue;
    seen.add(token);
    const defaultLabel = i === 0 ? "primary" : i === 1 ? "secondary" : `token_${i + 1}`;
    normalized.push({
      label: String(raw?.label || defaultLabel).trim() || defaultLabel,
      envName: String(raw?.envName || "").trim() || defaultLabel.toUpperCase(),
      token,
    });
  }
  return normalized;
}

/**
 * Redacts raw Apify API tokens or Bearer secrets from any string so credentials
 * never leak into logs, database records, error responses, or UI payloads.
 */
export function sanitizeApifyText(raw = "", tokenEntries = []) {
  let out = String(raw || "");
  for (const entry of tokenEntries) {
    if (entry?.token) {
      out = out.replaceAll(entry.token, `[redacted:${entry.label}]`);
    }
  }
  out = out.replace(/apify_api_[A-Za-z0-9_-]+/g, "[redacted:apify_token]");
  out = out.replace(/([?&]token=)[^&\s]+/gi, "$1[redacted]");
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, "$1[redacted]");
  return out;
}

/**
 * Classifies Apify HTTP/account errors cleanly, distinguishing:
 * - invalid / expired tokens (401)
 * - quota / credit exhaustion (402, 403 limit, or quota error message)
 * - account/platform feature restrictions (403 platform-feature-disabled, etc.)
 * - transient HTTP 429 rate-limit throttling (retryable with backoff; NOT exhausted unless explicitly stated)
 */
export function classifyApifyError(err, tokenEntries = [], activeLabel = "primary") {
  const status = err?.response?.status ?? err?.status ?? null;
  const errorType = String(
    err?.response?.data?.error?.type || err?.errorType || ""
  )
    .trim()
    .toLowerCase();
  const rawMsg =
    err?.response?.data?.error?.message ||
    err?.response?.data?.message ||
    err?.message ||
    "Apify request failed.";
  const safeMessage = sanitizeApifyText(rawMsg, tokenEntries);
  const lower = `${errorType} ${safeMessage}`.toLowerCase();

  if (
    status === 401 ||
    errorType.includes("user-or-token-not-found") ||
    errorType.includes("token-expired") ||
    errorType.includes("invalid-token") ||
    /invalid.*token|token.*expired|authentication token.*not valid/i.test(lower)
  ) {
    return {
      kind: "invalid",
      code: "APIFY_TOKEN_INVALID",
      status,
      errorType,
      retryableOnSameToken: false,
      shouldRotateToken: true,
      message: `${activeLabel} token authentication failed (${status || "401"}): ${safeMessage}`,
    };
  }

  if (
    errorType.includes("platform-feature-disabled") ||
    /platform-feature-disabled|feature.*disabled/i.test(lower)
  ) {
    return {
      kind: "disabled",
      code: "APIFY_PLATFORM_FEATURE_DISABLED",
      status,
      errorType,
      retryableOnSameToken: false,
      shouldRotateToken: true,
      message: `${activeLabel} account restriction (platform-feature-disabled): ${safeMessage}`,
    };
  }

  if (
    status === 402 ||
    errorType.includes("usage-limit") ||
    errorType.includes("monthly-usage-limit-exceeded") ||
    errorType.includes("insufficient-credits") ||
    errorType.includes("not-enough-credits") ||
    /monthly.*usage.*limit|credit.*limit|insufficient.*credit|exceeded.*usage.*limit|out of.*credits|free plan.*limit|maxtotalchargeusd/i.test(
      lower
    )
  ) {
    return {
      kind: "exhausted",
      code: "APIFY_CREDITS_EXHAUSTED",
      status,
      errorType,
      retryableOnSameToken: false,
      shouldRotateToken: true,
      message: `${activeLabel} token credit/usage limit reached: ${safeMessage}`,
    };
  }

  if (status === 403) {
    return {
      kind: "disabled",
      code: "APIFY_ACCOUNT_RESTRICTED",
      status,
      errorType,
      retryableOnSameToken: false,
      shouldRotateToken: true,
      message: `${activeLabel} token HTTP 403 account restriction: ${safeMessage}`,
    };
  }

  if (status === 429 || errorType.includes("rate-limit") || errorType.includes("too-many-requests")) {
    const retryAfterSec = Number.parseFloat(err?.response?.headers?.["retry-after"] || "");
    const retryAfterMs =
      Number.isFinite(retryAfterSec) && retryAfterSec > 0
        ? Math.min(30000, Math.round(retryAfterSec * 1000))
        : null;
    return {
      kind: "rate_limited",
      code: "APIFY_RATE_LIMITED",
      status: 429,
      errorType,
      retryableOnSameToken: true,
      shouldRotateToken: false,
      retryAfterMs,
      message: `${activeLabel} token hit HTTP 429 rate limit: ${safeMessage}`,
    };
  }

  const isTransientNetwork =
    !status ||
    status >= 500 ||
    err?.code === "ECONNRESET" ||
    err?.code === "ETIMEDOUT" ||
    err?.code === "ECONNABORTED";

  return {
    kind: isTransientNetwork ? "transient" : "error",
    code: isTransientNetwork ? "APIFY_TRANSIENT_ERROR" : "APIFY_REQUEST_FAILED",
    status,
    errorType,
    retryableOnSameToken: isTransientNetwork,
    shouldRotateToken: false,
    message: safeMessage,
  };
}

/**
 * Shared singleton-capable Apify client & multi-token health/rotation manager.
 * Guarantees consistent primary->secondary fallback, rate-limit backoff, account
 * identity checks, recheck cooldowns, duplicate-job protection, and secret redaction.
 */
export class ApifyTokenManager {
  constructor(options = {}) {
    this.httpOverride = Boolean(options.httpClient);
    this.tokensOverride = Array.isArray(options.tokens)
      ? normalizeTokenEntries(options.tokens)
      : null;
    this.http =
      options.httpClient ||
      axios.create({
        baseURL: "https://api.apify.com/v2",
        timeout: 20000,
        headers: { Accept: "application/json" },
      });
    this.logger = options.logger || null;
    this.nowFn = options.nowFn || (() => Date.now());
    this.sleepFn = options.sleepFn || sleep;
    this.tokenStates = new Map();
    this.inFlightRuns = new Map();
  }

  getConfiguredTokens() {
    if (this.tokensOverride) return this.tokensOverride;
    return normalizeTokenEntries(env.apify?.tokens || []);
  }

  clearHealthState() {
    this.tokenStates.clear();
  }

  sanitize(text = "") {
    return sanitizeApifyText(text, this.getConfiguredTokens());
  }

  _getOrCreateState(entry) {
    let state = this.tokenStates.get(entry.label);
    if (!state) {
      state = {
        label: entry.label,
        envName: entry.envName,
        status: "healthy",
        errorCode: null,
        reason: "",
        unhealthyUntil: 0,
        rateLimitedUntil: 0,
        accountUserId: null,
        sharesAccountWith: null,
        quota: null,
        quotaCheckedAt: 0,
        lastCheckedAt: null,
      };
      this.tokenStates.set(entry.label, state);
    }
    return state;
  }

  _refreshExpiredCooldown(state) {
    const now = this.nowFn();
    if (
      state.status !== "healthy" &&
      state.unhealthyUntil > 0 &&
      now >= state.unhealthyUntil
    ) {
      state.status = "healthy";
      state.errorCode = null;
      state.reason = "";
      state.unhealthyUntil = 0;
      state.quota = null;
      state.quotaCheckedAt = 0;
    }
    if (state.rateLimitedUntil > 0 && now >= state.rateLimitedUntil) {
      state.rateLimitedUntil = 0;
    }
  }

  markTokenOutcome(entry, classification, customCooldownMs = null) {
    const state = this._getOrCreateState(entry);
    const now = this.nowFn();
    state.lastCheckedAt = new Date(now).toISOString();

    if (!classification || classification === "healthy") {
      state.status = "healthy";
      state.errorCode = null;
      state.reason = "";
      state.unhealthyUntil = 0;
      state.rateLimitedUntil = 0;
      return state;
    }

    const exhaustedMs =
      customCooldownMs ??
      (env.apify?.exhaustedCooldownMinutes ?? 30) * 60 * 1000;
    const invalidMs =
      customCooldownMs ??
      (env.apify?.invalidCooldownMinutes ?? 60) * 60 * 1000;

    if (classification.kind === "invalid") {
      state.status = "invalid";
      state.errorCode = classification.code;
      state.reason = classification.message;
      state.unhealthyUntil = now + invalidMs;
    } else if (
      classification.kind === "exhausted" ||
      classification.kind === "disabled"
    ) {
      state.status = classification.kind;
      state.errorCode = classification.code;
      state.reason = classification.message;
      state.unhealthyUntil = now + exhaustedMs;

      // Propagate exhaustion/feature-disabled state cleanly to any duplicate/shared-account token
      if (state.accountUserId) {
        for (const [, sibling] of this.tokenStates) {
          if (
            sibling.label !== state.label &&
            sibling.accountUserId === state.accountUserId
          ) {
            sibling.status = classification.kind;
            sibling.errorCode = classification.code;
            sibling.reason = `${sibling.label} shares the same Apify account (${state.accountUserId}) as ${state.label}: ${classification.message}`;
            sibling.unhealthyUntil = state.unhealthyUntil;
          }
        }
      }
    } else if (classification.kind === "rate_limited") {
      // Short backoff cooldown; do NOT mark permanently exhausted for normal 429 throttling
      state.rateLimitedUntil =
        now + Math.max(2000, classification.retryAfterMs || 5000);
    }

    return state;
  }

  /**
   * Checks live Apify user identity & monthly USD allowance for a token entry
   * with bounded 5-minute caching and secret redaction.
   */
  async inspectTokenQuota(entry, { forceRefresh = false, minRemainingUsd } = {}) {
    const tokens = this.getConfiguredTokens();
    const state = this._getOrCreateState(entry);
    this._refreshExpiredCooldown(state);

    const now = this.nowFn();
    const minReq = minRemainingUsd ?? env.apify?.minRemainingUsd ?? 0.15;

    if (!forceRefresh && state.status !== "healthy") {
      return {
        label: entry.label,
        envName: entry.envName,
        usable: false,
        status: state.status,
        errorCode: state.errorCode,
        accountUserId: state.accountUserId,
        sharesAccountWith: state.sharesAccountWith,
        remainingUsd: state.quota?.remainingUsd ?? null,
        maxMonthlyUsageUsd: state.quota?.maxMonthlyUsageUsd ?? null,
        currentUsageUsd: state.quota?.currentUsageUsd ?? null,
        unhealthyUntil: state.unhealthyUntil
          ? new Date(state.unhealthyUntil).toISOString()
          : null,
        reason: state.reason,
      };
    }

    if (
      !forceRefresh &&
      state.quota &&
      state.quotaCheckedAt > 0 &&
      now - state.quotaCheckedAt < 5 * 60 * 1000
    ) {
      const rem = state.quota.remainingUsd;
      const usable =
        state.status === "healthy" &&
        (rem === null || rem >= minReq) &&
        !this._sharedAccountExhausted(state);
      return {
        label: entry.label,
        envName: entry.envName,
        usable,
        status: state.status,
        errorCode: usable ? null : state.errorCode,
        accountUserId: state.accountUserId,
        sharesAccountWith: state.sharesAccountWith,
        ...state.quota,
        reason: usable ? "" : state.reason,
      };
    }

    for (let quotaAttempt = 0; quotaAttempt < 2; quotaAttempt += 1) {
      try {
        const [limitsRes, meRes] = await Promise.all([
          this.http.get("/users/me/limits", { params: { token: entry.token } }),
          this.http
            .get("/users/me", { params: { token: entry.token } })
            .catch(() => null),
        ]);

        const limits = limitsRes?.data?.data || limitsRes?.data || {};
        const maxMonthlyUsageUsd = Number(limits?.limits?.maxMonthlyUsageUsd ?? 5);
        const currentUsageUsd = Number(limits?.current?.monthlyUsageUsd ?? 0);
        const remainingUsd = Number(
          Math.max(0, maxMonthlyUsageUsd - currentUsageUsd).toFixed(4)
        );

        const userId = meRes?.data?.data?.id
          ? String(meRes.data.data.id)
          : state.accountUserId;
        if (userId) {
          state.accountUserId = userId;
          for (const [, other] of this.tokenStates) {
            if (other.label !== entry.label && other.accountUserId === userId) {
              state.sharesAccountWith = state.sharesAccountWith || other.label;
            }
          }
        }

        state.quota = {
          maxMonthlyUsageUsd,
          currentUsageUsd,
          remainingUsd,
          cycle: limits?.monthlyUsageCycle || null,
        };
        state.quotaCheckedAt = now;
        state.lastCheckedAt = new Date(now).toISOString();

        if (remainingUsd < minReq) {
          this.markTokenOutcome(entry, {
            kind: "exhausted",
            code: "APIFY_CREDITS_EXHAUSTED",
            message: `${entry.label} remaining budget ($${remainingUsd}) is below minimum threshold ($${minReq}).`,
          });
        } else {
          this.markTokenOutcome(entry, "healthy");
        }

        return {
          label: entry.label,
          envName: entry.envName,
          usable: state.status === "healthy",
          status: state.status,
          errorCode: state.errorCode,
          accountUserId: state.accountUserId,
          sharesAccountWith: state.sharesAccountWith,
          ...state.quota,
          reason: state.reason || "",
        };
      } catch (err) {
        const classified = classifyApifyError(err, tokens, entry.label);
        if (classified.kind === "rate_limited" && quotaAttempt === 0) {
          await this.sleepFn(classified.retryAfterMs || 1500);
          continue;
        }
        this.markTokenOutcome(entry, classified);
        return {
          label: entry.label,
          envName: entry.envName,
          usable: false,
          status: state.status,
          errorCode: classified.code,
          accountUserId: state.accountUserId,
          sharesAccountWith: state.sharesAccountWith,
          remainingUsd: state.quota?.remainingUsd ?? null,
          maxMonthlyUsageUsd: state.quota?.maxMonthlyUsageUsd ?? null,
          currentUsageUsd: state.quota?.currentUsageUsd ?? null,
          reason: classified.message,
        };
      }
    }
  }

  _sharedAccountExhausted(state) {
    if (!state.accountUserId) return false;
    for (const [, sibling] of this.tokenStates) {
      if (
        sibling.label !== state.label &&
        sibling.accountUserId === state.accountUserId &&
        (sibling.status === "exhausted" || sibling.status === "disabled") &&
        sibling.unhealthyUntil > this.nowFn()
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Selects configured Apify tokens in strict priority order (primary -> secondary),
   * skipping any token known to be exhausted, disabled, or invalid until its
   * recheck cooldown expires.
   */
  async selectAvailableToken(options = {}) {
    if (isTestRuntime() && !this.httpOverride && !this.tokensOverride) {
      return {
        token: "",
        label: "",
        envName: "",
        errorCode: "APIFY_DISABLED_IN_TEST",
        reason: "External Apify API requests are disabled in test runtime unless mocked.",
      };
    }

    const tokens = this.getConfiguredTokens();
    if (!tokens.length) {
      return {
        token: "",
        label: "",
        envName: "",
        errorCode: "APIFY_NOT_CONFIGURED",
        reason: "No Apify tokens configured (APIFY_TOKEN / APIFY_TOKEN_2).",
      };
    }

    const reasons = [];
    let lastErrorCode = "APIFY_CREDITS_EXHAUSTED";
    for (const entry of tokens) {
      const state = this._getOrCreateState(entry);
      this._refreshExpiredCooldown(state);

      if (state.status !== "healthy") {
        if (state.reason) reasons.push(state.reason);
        if (state.errorCode) lastErrorCode = state.errorCode;
        continue;
      }

      if (this._sharedAccountExhausted(state)) {
        reasons.push(
          `${entry.label} skipped because its Apify account shares exhausted quota with ${state.sharesAccountWith || "another token"}.`
        );
        continue;
      }

      const quota = await this.inspectTokenQuota(entry, options);
      if (quota.usable) {
        return {
          token: entry.token,
          label: entry.label,
          envName: entry.envName,
          remainingUsd: quota.remainingUsd,
          accountUserId: quota.accountUserId,
          sharesAccountWith: quota.sharesAccountWith,
          errorCode: null,
          reason: "",
        };
      }
      if (quota.reason) reasons.push(quota.reason);
      if (quota.errorCode) lastErrorCode = quota.errorCode;
    }

    return {
      token: "",
      label: "",
      envName: "",
      errorCode: lastErrorCode,
      reason:
        reasons.join(" | ") ||
        "All configured Apify tokens are currently unavailable or exhausted.",
    };
  }

  /**
   * Executes an Apify operation with automatic HTTP 429 exponential backoff
   * on the current token AND primary->secondary failover for credit/quota,
   * 403 platform-feature-disabled, or invalid-token failures.
   * Accepts an optional `canRotateOnError` predicate (e.g. prevents starting
   * duplicate Actor jobs once a runId has already been created).
   */
  async executeWithTokenFallback(operationFn, options = {}) {
    if (isTestRuntime() && !this.httpOverride && !this.tokensOverride) {
      const disabledErr = Object.assign(
        new Error("External Apify API requests are disabled in test runtime unless mocked."),
        { code: "APIFY_DISABLED_IN_TEST" }
      );
      throw disabledErr;
    }

    const tokens = this.getConfiguredTokens();
    if (!tokens.length) {
      const noTokErr = Object.assign(
        new Error("No Apify tokens configured (APIFY_TOKEN / APIFY_TOKEN_2)."),
        { code: "APIFY_NOT_CONFIGURED" }
      );
      throw noTokErr;
    }

    const maxRateLimitRetries = options.maxRateLimitRetries ?? 2;
    const baseRateLimitBackoffMs = options.rateLimitBackoffMs ?? 2000;
    const minRemainingUsd = options.minRemainingUsd ?? env.apify?.minRemainingUsd ?? 0.15;
    const skipQuotaPrecheck = Boolean(options.skipQuotaPrecheck);
    const canRotateOnError = options.canRotateOnError || (() => true);
    const failures = [];

    for (const entry of tokens) {
      const state = this._getOrCreateState(entry);
      this._refreshExpiredCooldown(state);

      if (state.status !== "healthy") {
        failures.push(state.reason || `${entry.label} currently marked ${state.status}.`);
        continue;
      }

      if (this._sharedAccountExhausted(state)) {
        failures.push(`${entry.label} skipped (shares exhausted account with ${state.sharesAccountWith || "primary"}).`);
        continue;
      }

      if (!skipQuotaPrecheck) {
        const quota = await this.inspectTokenQuota(entry, { minRemainingUsd });
        if (!quota.usable) {
          failures.push(quota.reason || `${entry.label} quota check failed.`);
          continue;
        }
      }

      let rateLimitAttempt = 0;
      while (true) {
        if (state.rateLimitedUntil > this.nowFn()) {
          const waitMs = Math.min(15000, state.rateLimitedUntil - this.nowFn());
          if (waitMs > 0) await this.sleepFn(waitMs);
        }

        try {
          const result = await operationFn(entry);
          this.markTokenOutcome(entry, "healthy");
          return { result, tokenEntry: entry };
        } catch (err) {
          const classified = classifyApifyError(err, tokens, entry.label);

          if (classified.retryableOnSameToken && rateLimitAttempt < maxRateLimitRetries) {
            rateLimitAttempt += 1;
            const backoffMs =
              classified.retryAfterMs ||
              Math.min(15000, baseRateLimitBackoffMs * 2 ** (rateLimitAttempt - 1));
            this.markTokenOutcome(entry, classified);
            await this.sleepFn(backoffMs);
            continue;
          }

          if (classified.kind !== "rate_limited") {
            this.markTokenOutcome(entry, classified);
          }
          failures.push(classified.message);

          if (!classified.shouldRotateToken || !canRotateOnError(classified, entry)) {
            const finalErr = Object.assign(new Error(classified.message), {
              code: classified.code,
              status: classified.status,
              tokenLabel: entry.label,
            });
            throw finalErr;
          }
          break;
        }
      }
    }

    const summaryReason =
      failures.join(" | ") ||
      "All configured Apify tokens are unavailable or exhausted.";
    const lastState = Array.from(this.tokenStates.values()).pop();
    const errorCode =
      lastState?.errorCode || "APIFY_CREDITS_EXHAUSTED";
    const aggregateErr = Object.assign(new Error(summaryReason), {
      code: errorCode,
    });
    throw aggregateErr;
  }

  /**
   * Executes one Apify Actor batch run with strict duplicate-job protection:
   * - Starting a run may rotate from primary -> secondary before any runId is created.
   * - Once a runId is created on an account, polling / dataset retrieval stays bound
   *   to that exact runId & owning token (with 429 backoff), never launching a duplicate run!
   */
  async runActorBatch({
    actorId = env.apify?.actorId || "patient_discovery~instagram-reel-analytics-by-url",
    input = {},
    queryParams = {},
    pollIntervalMs = 2500,
    timeoutMs = 120000,
    minRemainingUsd,
    rateLimitBackoffMs,
  } = {}) {
    let createdRun = null;
    let owningEntry = null;

    const { result: runData, tokenEntry } = await this.executeWithTokenFallback(
      async (entry) => {
        const res = await this.http.post(`/acts/${actorId}/runs`, input, {
          params: { ...queryParams, token: entry.token },
        });
        const run = res?.data?.data || res?.data || {};
        if (!run?.id || !run?.defaultDatasetId) {
          throw new Error("Apify did not return run ID and defaultDatasetId.");
        }
        createdRun = run;
        owningEntry = entry;
        return run;
      },
      {
        minRemainingUsd,
        rateLimitBackoffMs,
        canRotateOnError: () => !createdRun,
      }
    );

    const runId = runData.id;
    let status = runData.status;
    let datasetId = runData.defaultDatasetId;
    let finishedRun = runData;
    const startedAt = this.nowFn();
    const tokens = this.getConfiguredTokens();

    const fetchWithSameTokenBackoff = async (url, extraParams = {}) => {
      let attempt = 0;
      while (true) {
        try {
          return await this.http.get(url, {
            params: { ...extraParams, token: tokenEntry.token },
          });
        } catch (err) {
          const classified = classifyApifyError(err, tokens, tokenEntry.label);
          if (classified.retryableOnSameToken && attempt < 2) {
            attempt += 1;
            const waitMs =
              classified.retryAfterMs ||
              Math.min(15000, (rateLimitBackoffMs ?? 2000) * 2 ** (attempt - 1));
            await this.sleepFn(waitMs);
            continue;
          }
          if (classified.kind !== "rate_limited") {
            this.markTokenOutcome(tokenEntry, classified);
          }
          throw Object.assign(new Error(classified.message), {
            code: classified.code,
            status: classified.status,
            runId,
            datasetId,
            tokenLabel: tokenEntry.label,
          });
        }
      }
    };

    while (runId && !TERMINAL_RUN_STATUSES.has(status)) {
      if (this.nowFn() - startedAt > timeoutMs) {
        throw Object.assign(
          new Error(`Apify Actor run ${runId} timed out after ${Math.round(timeoutMs / 1000)}s.`),
          { code: "APIFY_RUN_TIMEOUT", runId, datasetId, tokenLabel: tokenEntry.label }
        );
      }
      if (pollIntervalMs > 0) {
        await this.sleepFn(pollIntervalMs);
      }
      const pollRes = await fetchWithSameTokenBackoff(`/actor-runs/${runId}`);
      finishedRun = pollRes?.data?.data || pollRes?.data || {};
      status = finishedRun.status;
      datasetId = finishedRun.defaultDatasetId || datasetId;
    }

    if (status !== "SUCCEEDED" || !datasetId) {
      throw Object.assign(
        new Error(
          `Apify Actor run ${runId || "unknown"} finished with status ${status || "UNKNOWN"}.`
        ),
        { code: "APIFY_RUN_FAILED", runId, datasetId, tokenLabel: tokenEntry.label }
      );
    }

    const itemsRes = await fetchWithSameTokenBackoff(`/datasets/${datasetId}/items`, {
      clean: true,
    });
    const items = Array.isArray(itemsRes?.data) ? itemsRes.data : [];

    // Clear quota cache for the token that executed the paid run so remaining budget updates soon
    const usedState = this._getOrCreateState(owningEntry || tokenEntry);
    usedState.quotaCheckedAt = 0;

    return {
      run: finishedRun,
      runId,
      datasetId,
      items,
      tokenLabel: tokenEntry.label,
      envName: tokenEntry.envName,
    };
  }

  /**
   * Returns sanitized token status for all configured tokens without leaking any secret.
   */
  async getDiagnostics({ forceRefresh = false } = {}) {
    const tokens = this.getConfiguredTokens();
    const accounts = [];
    for (const entry of tokens) {
      const info = await this.inspectTokenQuota(entry, { forceRefresh });
      accounts.push({
        label: info.label,
        envName: info.envName,
        usable: Boolean(info.usable),
        status: info.status,
        errorCode: info.errorCode || null,
        accountUserId: info.accountUserId || null,
        sharesAccountWith: info.sharesAccountWith || null,
        remainingUsd: info.remainingUsd ?? null,
        maxMonthlyUsageUsd: info.maxMonthlyUsageUsd ?? null,
        currentUsageUsd: info.currentUsageUsd ?? null,
        unhealthyUntil: info.unhealthyUntil || null,
        reason: info.reason || "",
      });
    }

    return {
      configuredCount: accounts.length,
      actorId: env.apify?.actorId || "",
      minRemainingUsd: env.apify?.minRemainingUsd ?? 0.15,
      accounts,
    };
  }
}

export const apifyTokenManager = new ApifyTokenManager();
