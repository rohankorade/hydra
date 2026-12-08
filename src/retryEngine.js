import dns from "node:dns";
import { PROVIDER_ORDER } from "./configLoader.js";
import { logger, extractInterestingHeaders } from "./debugLogger.js";

dns.setDefaultResultOrder("ipv4first");

export const RETRYABLE_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);
const MAX_SINGLE_RETRY_SLEEP_MS = 60_000;

const providerHealthMap = new Map(
  PROVIDER_ORDER.map((pid) => [
    pid,
    {
      consecutiveFailures: 0,
      lastStatus: null,
      lastError: null,
      lastFailureAt: 0,
      lastSuccessAt: 0,
      cooldownUntilMs: 0,
      recentLatencies: [],
      totalRequests: 0,
      totalRetries: 0
    }
  ])
);

function getHealthBucket(providerId) {
  if (!providerHealthMap.has(providerId)) {
    providerHealthMap.set(providerId, {
      consecutiveFailures: 0,
      lastStatus: null,
      lastError: null,
      lastFailureAt: 0,
      lastSuccessAt: 0,
      cooldownUntilMs: 0,
      recentLatencies: [],
      totalRequests: 0,
      totalRetries: 0
    });
  }
  return providerHealthMap.get(providerId);
}

export function recordProviderSuccess(providerId, latencyMs) {
  const b = getHealthBucket(providerId);
  b.consecutiveFailures = 0;
  b.lastStatus = 200;
  b.lastError = null;
  b.lastSuccessAt = Date.now();
  b.cooldownUntilMs = 0;
  if (Number.isFinite(latencyMs) && latencyMs > 0) {
    b.recentLatencies.push(latencyMs);
    if (b.recentLatencies.length > 20) b.recentLatencies.shift();
  }
}

export function recordProviderFailure(providerId, status, errMsg, delayMs = 0) {
  const b = getHealthBucket(providerId);
  b.consecutiveFailures += 1;
  b.lastStatus = status;
  b.lastError = String(errMsg || "").slice(0, 180);
  b.lastFailureAt = Date.now();
  if (status === 429 || status === 503) {
    b.cooldownUntilMs = Math.max(b.cooldownUntilMs, Date.now() + Math.min(30_000, delayMs || 8_000));
  }
}

export function getAllProvidersHealth(nowMs = Date.now()) {
  const out = {};
  for (const [pid, b] of providerHealthMap.entries()) {
    const inCooldown = b.cooldownUntilMs > nowMs;
    const avgLatency =
      b.recentLatencies.length > 0
        ? Math.round(b.recentLatencies.reduce((acc, v) => acc + v, 0) / b.recentLatencies.length)
        : null;

    let status = "healthy";
    if (inCooldown && b.lastStatus === 429) status = "rate_limited";
    else if (b.consecutiveFailures >= 2 || inCooldown) status = "degraded";

    out[pid] = {
      status,
      consecutive_failures: b.consecutiveFailures,
      last_http_status: b.lastStatus,
      last_error: b.lastError,
      cooldown_remaining_sec: inCooldown ? Math.ceil((b.cooldownUntilMs - nowMs) / 1000) : 0,
      avg_latency_ms: avgLatency,
      total_requests: b.totalRequests,
      total_retries: b.totalRetries,
      last_success_at: b.lastSuccessAt ? new Date(b.lastSuccessAt).toISOString() : null
    };
  }
  return out;
}

function readHeaderCI(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === "function") {
    return headers.get(name) ?? headers.get(name.toLowerCase()) ?? null;
  }
  if (typeof headers === "object") {
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === lower && v != null) return String(v);
    }
  }
  return null;
}

/**
 * Parses HTTP `Retry-After`, `x-ratelimit-reset(-after)`, and Google `v1beta` `RetryInfo` details.
 */
export function parseRetryAfterMs(headers, errJson = null, nowMs = Date.now()) {
  const rawRetryAfter = readHeaderCI(headers, "retry-after");
  if (rawRetryAfter) {
    const trimmed = String(rawRetryAfter).trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const ms = Math.ceil(Number.parseFloat(trimmed) * 1000);
      return { retryAfterMs: ms, exceedsMaxWait: ms > MAX_SINGLE_RETRY_SLEEP_MS };
    }
    const parsedDate = Date.parse(trimmed);
    if (!Number.isNaN(parsedDate)) {
      const ms = Math.max(0, parsedDate - nowMs);
      return { retryAfterMs: ms, exceedsMaxWait: ms > MAX_SINGLE_RETRY_SLEEP_MS };
    }
  }

  const rawReset =
    readHeaderCI(headers, "x-ratelimit-reset-after") ??
    readHeaderCI(headers, "x-ratelimit-reset");
  if (rawReset) {
    const trimmed = String(rawReset).trim().replace(/s$/i, "");
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const num = Number.parseFloat(trimmed);
      const ms =
        num > 1_000_000_000 ? Math.max(0, Math.ceil(num * 1000 - nowMs)) : Math.ceil(num * 1000);
      return { retryAfterMs: ms, exceedsMaxWait: ms > MAX_SINGLE_RETRY_SLEEP_MS };
    }
  }

  // Google v1beta error.details RetryInfo (e.g. { "@type": "...RetryInfo", "retryDelay": "8s" })
  const detailsArr = errJson?.error?.details;
  if (Array.isArray(detailsArr)) {
    for (const d of detailsArr) {
      if (typeof d?.retryDelay === "string") {
        const m = d.retryDelay.trim().match(/^(\d+(?:\.\d+)?)s$/i);
        if (m) {
          const ms = Math.ceil(Number.parseFloat(m[1]) * 1000);
          return { retryAfterMs: ms, exceedsMaxWait: ms > MAX_SINGLE_RETRY_SLEEP_MS };
        }
      }
    }
  }

  return { retryAfterMs: null, exceedsMaxWait: false };
}

/**
 * Scales pre-first-byte timeout according to reasoning / thinking depth so `xhigh`/`max`
 * reasoning runs never prematurely time out.
 */
export function computePreByteTimeoutMs(thinkingLevel = "auto") {
  const lvl = String(thinkingLevel || "auto").toLowerCase();
  if (lvl === "xhigh" || lvl === "max") return 360_000; // 6 min
  if (lvl === "high" || lvl === "medium" || lvl === "auto" || lvl === "sonar") return 180_000; // 3 min
  return 75_000; // 75s for none/off/low
}

export function computeBackoffDelayMs({
  attempt = 1,
  status = 503,
  retryAfterMs = null,
  randomFn = Math.random
} = {}) {
  const safeAttempt = Math.max(1, Number(attempt) || 1);
  let jitteredMs;

  if (status === 429) {
    // Spaced exponential backoff for RESOURCE_EXHAUSTED / rate-limit recovery
    const base = Math.min(40_000, 3_200 * Math.pow(2.05, safeAttempt - 1));
    jitteredMs = base * (0.85 + 0.35 * randomFn());
  } else if (status === 502 || status === 503 || status === 504) {
    const base = Math.min(24_000, 1_400 * Math.pow(2.0, safeAttempt - 1));
    jitteredMs = base * (0.8 + 0.4 * randomFn());
  } else {
    const base = Math.min(18_000, 1_250 * Math.pow(1.9, safeAttempt - 1));
    jitteredMs = base * (0.8 + 0.4 * randomFn());
  }

  let finalMs = Math.round(jitteredMs);
  if (typeof retryAfterMs === "number" && retryAfterMs > 0) {
    finalMs = Math.max(finalMs, Math.round(retryAfterMs + 250 * randomFn()));
  }
  return Math.min(MAX_SINGLE_RETRY_SLEEP_MS, Math.max(450, finalMs));
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const e = new Error("Request aborted by client");
      e.name = "AbortError";
      reject(e);
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      const e = new Error("Request aborted by client");
      e.name = "AbortError";
      reject(e);
    }
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function extractUpstreamError(respStatus, rawText) {
  let errJson = null;
  try {
    errJson = JSON.parse(rawText);
  } catch {
    // non-json error body
  }
  // Handle array-wrapped Gemini SSE errors `[{ "error": { ... } }]`
  const errRoot = Array.isArray(errJson) ? errJson[0]?.error : errJson?.error;
  const errMsg =
    errRoot?.message ||
    errJson?.message ||
    (typeof rawText === "string" && rawText.trim() ? rawText.trim().slice(0, 500) : `HTTP ${respStatus}`);
  const errType =
    errRoot?.type ||
    errRoot?.status ||
    errRoot?.code ||
    `http_${respStatus}`;

  return {
    errJson,
    errMsg: String(errMsg),
    errType: String(errType)
  };
}

export async function fetchWithAdaptiveBackoff({
  provider,
  url,
  headers,
  bodyObj,
  stream = false,
  thinkingLevel = "auto",
  maxRetries = 4,
  signal = null,
  onRetry = null,
  traceId = null,
  category = "UPSTREAM"
}) {
  const healthBucket = getHealthBucket(provider);
  healthBucket.totalRequests += 1;

  const preByteTimeoutMs = computePreByteTimeoutMs(thinkingLevel);
  const maxWallBudgetMs = preByteTimeoutMs + 95_000;
  const callStartedAt = Date.now();

  let attempt = 0;
  const totalAllowedAttempts = Math.max(1, Number(maxRetries) + 1);
  const retryLog = [];

  while (attempt < totalAllowedAttempts) {
    attempt += 1;
    if (attempt > 1) healthBucket.totalRetries += 1;

    const attemptStart = Date.now();
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), preByteTimeoutMs);

    const onClientAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timeoutId);
        const abortErr = new Error("Request aborted by client");
        abortErr.name = "AbortError";
        throw abortErr;
      }
      signal.addEventListener("abort", onClientAbort, { once: true });
    }

    logger.debug(
      category,
      `Outbound POST ${url} (attempt ${attempt}/${totalAllowedAttempts})`,
      {
        outbound_start: attempt === 1,
        provider,
        model: bodyObj?.model || url.split("/models/")[1]?.split(":")[0] || provider,
        stream,
        thinking: thinkingLevel,
        attempt,
        max_attempts: totalAllowedAttempts,
        timeout_ms: preByteTimeoutMs,
        headers,
        payload: attempt === 1 ? bodyObj : undefined
      },
      traceId
    );

    try {
      const resp = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: stream ? "text/event-stream" : "application/json",
          ...headers
        },
        body: JSON.stringify(bodyObj),
        signal: controller.signal
      });

      clearTimeout(timeoutId);
      if (signal) signal.removeEventListener("abort", onClientAbort);

      const respHeaders = extractInterestingHeaders(resp.headers);
      const elapsedMs = Date.now() - attemptStart;

      if (resp.ok) {
        recordProviderSuccess(provider, elapsedMs);
        return { resp, attempts: attempt, retryLog };
      }

      const rawErrText = await resp.text();
      const { errJson, errMsg, errType } = extractUpstreamError(resp.status, rawErrText);
      const { retryAfterMs, exceedsMaxWait } = parseRetryAfterMs(resp.headers, errJson);
      const delayMs = computeBackoffDelayMs({
        attempt,
        status: resp.status,
        retryAfterMs
      });

      recordProviderFailure(provider, resp.status, errMsg, delayMs);

      const withinWallBudget = Date.now() - callStartedAt + delayMs <= maxWallBudgetMs;
      const canRetry =
        RETRYABLE_STATUSES.has(resp.status) &&
        attempt < totalAllowedAttempts &&
        !exceedsMaxWait &&
        withinWallBudget;

      retryLog.push({
        attempt,
        status: resp.status,
        error_type: errType,
        message: errMsg,
        duration_ms: elapsedMs,
        retry_after_ms: retryAfterMs || undefined,
        next_delay_ms: canRetry ? delayMs : undefined,
        headers: respHeaders
      });

      logger[canRetry ? "warn" : "error"](
        category,
        `Upstream HTTP ${resp.status} (${errType}) on attempt ${attempt}/${totalAllowedAttempts}: ${errMsg}`,
        {
          provider,
          url,
          status: resp.status,
          error_type: errType,
          error_message: errMsg,
          will_retry: canRetry,
          next_delay_ms: canRetry ? delayMs : undefined,
          elapsed_ms: elapsedMs,
          response_headers: respHeaders,
          raw_error: errJson || rawErrText
        },
        traceId
      );

      if (!canRetry) {
        let finalMsg = errMsg;
        if (
          resp.status === 502 ||
          resp.status === 503 ||
          /temporarily unavailable|accounts exhausted|rate limit/i.test(errMsg)
        ) {
          const provLabel =
            provider === "gemini" ? "Gemini" : provider === "openai" ? "GPT" : "Grok";
          finalMsg = `${provLabel} is temporarily at capacity right now (${errMsg}). Please try again in a moment, or switch to another provider above.`;
        } else if (exceedsMaxWait && retryAfterMs) {
          finalMsg = `${errMsg} (Upstream requested Retry-After of ${Math.ceil(retryAfterMs / 1000)}s; stopped rather than waiting).`;
        }
        const terminalErr = new Error(finalMsg);
        terminalErr.status = resp.status;
        terminalErr.errorType = errType;
        terminalErr.rawError = errJson || rawErrText;
        terminalErr.attempts = attempt;
        terminalErr.retryLog = retryLog;
        terminalErr.provider = provider;
        throw terminalErr;
      }

      const nextRetryAt = Date.now() + delayMs;
      onRetry?.({
        provider,
        attempt,
        maxAttempts: totalAllowedAttempts,
        status: resp.status,
        errorType: errType,
        message: errMsg,
        delayMs,
        nextRetryAt
      });

      await sleepAbortable(delayMs, signal);
    } catch (err) {
      clearTimeout(timeoutId);
      if (signal) signal.removeEventListener("abort", onClientAbort);

      if (signal?.aborted || err.name === "AbortError") {
        const abortErr = new Error("Request aborted by client");
        abortErr.name = "AbortError";
        throw abortErr;
      }

      if (err.status && (!RETRYABLE_STATUSES.has(err.status) || err.retryLog)) {
        throw err;
      }

      const elapsedMs = Date.now() - attemptStart;
      const delayMs = computeBackoffDelayMs({ attempt, status: 0 });
      recordProviderFailure(provider, 0, err.message, delayMs);

      const withinWallBudget = Date.now() - callStartedAt + delayMs <= maxWallBudgetMs;
      const canRetryNet = attempt < totalAllowedAttempts && withinWallBudget;

      retryLog.push({
        attempt,
        status: 0,
        error_type: "network_timeout",
        message: err.message,
        duration_ms: elapsedMs,
        next_delay_ms: canRetryNet ? delayMs : undefined
      });

      logger[canRetryNet ? "warn" : "error"](
        category,
        `Network/timeout error on attempt ${attempt}/${totalAllowedAttempts}: ${err.message}`,
        {
          provider,
          url,
          attempt,
          error_type: "network_timeout",
          error_message: err.message,
          will_retry: canRetryNet,
          next_delay_ms: canRetryNet ? delayMs : undefined,
          elapsed_ms: elapsedMs
        },
        traceId
      );

      if (!canRetryNet) {
        err.status = err.status || 504;
        err.errorType = "network_timeout";
        err.attempts = attempt;
        err.retryLog = retryLog;
        err.provider = provider;
        throw err;
      }

      onRetry?.({
        provider,
        attempt,
        maxAttempts: totalAllowedAttempts,
        status: 0,
        errorType: "network_timeout",
        message: err.message,
        delayMs,
        nextRetryAt: Date.now() + delayMs
      });

      await sleepAbortable(delayMs, signal);
    }
  }

  throw new Error("Exhausted all upstream retry attempts.");
}
