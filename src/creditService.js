import { loadConfig, resolveProviderApiKey, PROVIDER_ORDER } from "./configLoader.js";
import {
  recordTurnCreditSettlement,
  listRecentCreditLedger,
  getLocalTodayCreditTotals
} from "./hydraDb.js";
import { broadcastRealtimeEvent } from "./realtimeBus.js";
import { logger } from "./debugLogger.js";

/**
 * Real-Time Hydra Credit Currency Service (`1 USD/CNY = 100 Credits`).
 * - Queries `GET https://o10.top/v1/usage` across configured provider keys.
 * - Establishes deterministic Wallet Group Topology so multiple keys sharing the same
 *   upstream wallet never double/triple-count during parallel fetch float skews.
 * - Computes exact monotonic per-turn credit spend from per-key `usage.total.actual_cost` deltas.
 */
// All 3 provider keys belong to a single shared o10.top account wallet
const perProviderLastState = new Map(); // pid -> { rawRemaining, unit, totalRequests, totalActualCost, rawPayload, syncedAt, syncedAtMs }

let latestBalanceSnapshot = {
  initialized: false,
  stale: false,
  balance_credits: null,
  raw_balance: null,
  unit: "USD",
  credits_per_unit: 100,
  currency_name: "Credits",
  currency_code: "CR",
  plan_name: null,
  mode: null,
  today_credits_spent: 0,
  today_requests: 0,
  today_tokens: 0,
  providers: {},
  model_stats: [],
  synced_at: null,
  error: null
};

let activeFullSyncPromise = null;

async function fetchSingleKeyUsage(usageUrl, apiKey) {
  const resp = await fetch(usageUrl, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/json"
    },
    signal: AbortSignal.timeout(4500)
  });

  const txt = await resp.text();
  let json = null;
  try {
    json = JSON.parse(txt);
  } catch {
    throw new Error(`Non-JSON response from ${usageUrl} (HTTP ${resp.status})`);
  }

  if (!resp.ok) {
    throw new Error(json?.error?.message || json?.message || `HTTP ${resp.status}`);
  }

  const rawRemaining =
    typeof json.remaining === "number"
      ? json.remaining
      : typeof json.balance === "number"
      ? json.balance
      : 0;

  return {
    rawRemaining,
    unit: json.unit || "USD",
    planName: json.planName || "Wallet",
    mode: json.mode || "unrestricted",
    isValid: json.isValid !== false,
    todayRequests: Number(json.usage?.today?.requests) || 0,
    todayTokens: Number(json.usage?.today?.total_tokens) || 0,
    todayActualCost: Number(json.usage?.today?.actual_cost ?? json.usage?.today?.cost) || 0,
    totalRequests: Number(json.usage?.total?.requests) || 0,
    totalActualCost: Number(json.usage?.total?.actual_cost ?? json.usage?.total?.cost) || 0,
    modelStats: Array.isArray(json.model_stats) ? json.model_stats : [],
    dailyUsage: Array.isArray(json.daily_usage) ? json.daily_usage : [],
    rawPayload: json,
    syncedAt: new Date().toISOString(),
    syncedAtMs: Date.now()
  };
}

function recomputeAggregatedSnapshot(config) {
  const mult = config.credits.credits_per_unit || 100;
  const validStates = [];
  const providersBreakdown = {};
  const mergedModelStats = [];

  for (const pid of PROVIDER_ORDER) {
    const st = perProviderLastState.get(pid);
    if (!st) continue;
    validStates.push({ pid, ...st });

    providersBreakdown[pid] = {
      provider: pid,
      provider_name: config.providers[pid]?.name || pid,
      unit: st.unit,
      raw_remaining: st.rawRemaining,
      remaining_credits: Number((st.rawRemaining * mult).toFixed(4)),
      today_requests: st.todayRequests,
      today_tokens: st.todayTokens,
      today_credits_spent: Number((st.todayActualCost * mult).toFixed(4)),
      total_requests: st.totalRequests,
      total_credits_spent: Number((st.totalActualCost * mult).toFixed(4)),
      synced_at: st.syncedAt
    };

    for (const ms of st.modelStats) {
      const actualCost = Number(ms.actual_cost ?? ms.cost) || 0;
      mergedModelStats.push({
        provider: pid,
        provider_name: config.providers[pid]?.name || pid,
        model: ms.model,
        requests: Number(ms.requests) || 0,
        input_tokens: Number(ms.input_tokens) || 0,
        output_tokens: Number(ms.output_tokens) || 0,
        cache_read_tokens: Number(ms.cache_read_tokens) || 0,
        total_tokens: Number(ms.total_tokens) || 0,
        credits_spent: Number((actualCost * mult).toFixed(4)),
        nominal_credits: Number(((Number(ms.cost) || 0) * mult).toFixed(4))
      });
    }
  }

  if (validStates.length === 0) return latestBalanceSnapshot;

  // All 3 keys share the same single o10.top account balance:
  // Pick the freshest reading (within 2.5s batch window, take min so post-deduction wins;
  // across time, freshest syncedAtMs wins so account top-ups/recharges also reflect immediately).
  const newestMs = Math.max(...validStates.map((s) => s.syncedAtMs || 0));
  const freshestBatch = validStates.filter((s) => newestMs - (s.syncedAtMs || 0) <= 2500);
  const authoritativeState = freshestBatch.reduce((best, cur) =>
    cur.rawRemaining < best.rawRemaining ? cur : best
  );

  const primaryUnit = authoritativeState.unit || "USD";
  const effectiveRawBalance = authoritativeState.rawRemaining;

  // Sync every provider's displayed shared wallet balance to the authoritative reading
  for (const pb of Object.values(providersBreakdown)) {
    pb.raw_remaining = effectiveRawBalance;
    pb.remaining_credits = Number((effectiveRawBalance * mult).toFixed(4));
  }

  const upstreamTodayCredits = validStates.reduce((acc, s) => acc + s.todayActualCost * mult, 0);
  const upstreamTodayRequests = validStates.reduce((acc, s) => acc + s.todayRequests, 0);
  const todayTokens = validStates.reduce((acc, s) => acc + s.todayTokens, 0);

  // Guard against UTC+8 midnight reset on o10.top zeroing out the user's local-day spend
  const localToday = getLocalTodayCreditTotals();
  const todayCreditsSpent = Math.max(upstreamTodayCredits, localToday.spent_credits);
  const todayRequests = Math.max(upstreamTodayRequests, localToday.requests_count);

  mergedModelStats.sort((a, b) => b.credits_spent - a.credits_spent);

  latestBalanceSnapshot = {
    initialized: true,
    stale: false,
    shared_wallet: true,
    balance_credits: Number((effectiveRawBalance * mult).toFixed(4)),
    balance_credits_display: Number((effectiveRawBalance * mult).toFixed(2)),
    raw_balance: Number(effectiveRawBalance.toFixed(6)),
    unit: primaryUnit,
    credits_per_unit: mult,
    currency_name: config.credits.currency_name,
    currency_code: config.credits.currency_code,
    plan_name: authoritativeState.planName,
    mode: authoritativeState.mode,
    today_credits_spent: Number(todayCreditsSpent.toFixed(4)),
    today_requests: todayRequests,
    today_tokens: todayTokens,
    providers: providersBreakdown,
    model_stats: mergedModelStats,
    synced_at: new Date().toISOString(),
    error: null
  };

  return latestBalanceSnapshot;
}

export async function syncAllCredits({ broadcast = true, recordInitialLedger = false } = {}) {
  if (activeFullSyncPromise) return activeFullSyncPromise;

  activeFullSyncPromise = (async () => {
    const config = loadConfig();
    const usageUrl = config.credits.usage_url;
    const seenKeys = new Map(); // rawKey -> promise

    let anySuccess = false;
    let lastErr = null;

    await Promise.all(
      PROVIDER_ORDER.map(async (pid) => {
        const apiKey = resolveProviderApiKey(pid, config);
        if (!apiKey) {
          perProviderLastState.delete(pid);
          return;
        }
        try {
          let p = seenKeys.get(apiKey);
          if (!p) {
            p = fetchSingleKeyUsage(usageUrl, apiKey);
            seenKeys.set(apiKey, p);
          }
          const st = await p;
          perProviderLastState.set(pid, st);
          anySuccess = true;
        } catch (err) {
          lastErr = err.message || String(err);
        }
      })
    );

    if (!anySuccess) {
      if (perProviderLastState.size === 0) {
        latestBalanceSnapshot = {
          ...latestBalanceSnapshot,
          initialized: false,
          stale: false,
          balance_credits: null,
          balance_credits_display: null,
          raw_balance: null,
          providers: {},
          model_stats: [],
          error: null
        };
        if (broadcast) {
          broadcastRealtimeEvent("credit_update", { credits: latestBalanceSnapshot, delta_credits: 0 });
        }
        return latestBalanceSnapshot;
      }
      latestBalanceSnapshot.stale = true;
      latestBalanceSnapshot.error = lastErr || "Failed reaching o10.top/v1/usage";
      logger.warn("CREDITS", `Credit balance sync failed: ${latestBalanceSnapshot.error}`);
      return latestBalanceSnapshot;
    }

    const hadInit = latestBalanceSnapshot.initialized;
    const snap = recomputeAggregatedSnapshot(config);

    if (recordInitialLedger && !hadInit && snap.balance_credits !== null) {
      recordTurnCreditSettlement({
        balanceCredits: snap.balance_credits,
        rawBalance: snap.raw_balance,
        unit: snap.unit,
        deltaCredits: 0,
        provider: "system",
        model: "startup_sync"
      });
    }

    if (broadcast) {
      broadcastRealtimeEvent("credit_update", {
        credits: snap,
        delta_credits: 0
      });
    }

    return snap;
  })().finally(() => {
    activeFullSyncPromise = null;
  });

  return activeFullSyncPromise;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Settles exact real-time credit spend immediately after an API call completes:
 * - Waits 120ms for upstream accounting to commit (with one 650ms re-poll if `totalRequests` hasn't ticked yet).
 * - Computes monotonic per-key `actual_cost` delta * `credits_per_unit`.
 * - Persists to SQLite (`messages` / `conversations` / `workbench_runs` + `credit_ledger`) and broadcasts over SSE.
 */
export async function settlePostTurnCredits({
  provider,
  model,
  traceId = null,
  conversationId = null,
  messageId = null,
  workbenchRunId = null,
  extraCreditsSpent = 0
} = {}) {
  const config = loadConfig();
  const apiKey = resolveProviderApiKey(provider, config);
  if (!apiKey) return null;

  const mult = config.credits.credits_per_unit || 100;
  const prevKeyState = perProviderLastState.get(provider) || null;
  const prevBalanceCredits = latestBalanceSnapshot.balance_credits;

  try {
    await sleep(120);
    let nextState = await fetchSingleKeyUsage(config.credits.usage_url, apiKey);

    if (prevKeyState && nextState.totalRequests <= prevKeyState.totalRequests) {
      await sleep(650);
      nextState = await fetchSingleKeyUsage(config.credits.usage_url, apiKey);
    }

    perProviderLastState.set(provider, nextState);
    const snap = recomputeAggregatedSnapshot(config);

    let turnCostCredits = 0;
    if (prevKeyState && nextState.totalActualCost >= prevKeyState.totalActualCost) {
      turnCostCredits = (nextState.totalActualCost - prevKeyState.totalActualCost) * mult;
    } else if (!prevKeyState && nextState.todayRequests === 1 && nextState.todayActualCost > 0) {
      turnCostCredits = nextState.todayActualCost * mult;
    }

    const totalTurnCredits = Number((Math.max(0, turnCostCredits) + (Number(extraCreditsSpent) || 0)).toFixed(6));

    recordTurnCreditSettlement({
      balanceCredits: snap.balance_credits,
      rawBalance: snap.raw_balance,
      unit: snap.unit,
      deltaCredits: totalTurnCredits,
      provider,
      model,
      traceId,
      conversationId,
      messageId,
      workbenchRunId
    });

    logger.info(
      "CREDITS",
      `Balance: ${snap.balance_credits.toFixed(2)} ${snap.currency_code} (${totalTurnCredits > 0 ? `-${totalTurnCredits.toFixed(4)} ${snap.currency_code}` : "synced"})`,
      {
        balance_credits: snap.balance_credits,
        turn_cost_credits: totalTurnCredits,
        raw_balance: snap.raw_balance,
        unit: snap.unit,
        provider,
        model
      },
      traceId
    );

    broadcastRealtimeEvent("credit_update", {
      credits: snap,
      delta_credits: totalTurnCredits,
      trace_id: traceId,
      conversation_id: conversationId,
      message_id: messageId,
      workbench_run_id: workbenchRunId
    });

    return {
      snapshot: snap,
      turn_cost_credits: totalTurnCredits
    };
  } catch (err) {
    latestBalanceSnapshot.stale = true;
    logger.warn(
      "CREDITS",
      `Post-turn credit sync failed (${provider}): ${err.message}`,
      { provider, model },
      traceId
    );
    return null;
  }
}

export function getLatestCreditsSnapshot() {
  return {
    ...latestBalanceSnapshot,
    recent_ledger: listRecentCreditLedger(40)
  };
}
