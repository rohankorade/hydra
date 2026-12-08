import { loadConfig, resolveProviderApiKey, PROVIDER_ORDER } from "./configLoader.js";
import { logger, extractInterestingHeaders } from "./debugLogger.js";

const THINKING_LABELS = {
  auto: "Auto",
  none: "None / Off",
  off: "Off (0 tok)",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "xHigh",
  max: "Max",
  sonar: "Sonar"
};

export const GEMINI_BUDGET_BY_LEVEL = {
  off: 0,
  none: 0,
  low: 4096,
  medium: 12288,
  high: 24576,
  max: 32768
};

const NON_TEXT_MODEL_RE =
  /(?:imagine|image|imagen|video|veo|sora|dall-e|embedding|embed|tts|whisper|audio|realtime|moderation|transcribe)/i;

const GEMINI_TIER_SUFFIX_RE = /^(.+)-(low|medium|high|xhigh|sonar)$/i;

let cachedUpstreamByProvider = {
  grok: null,
  gemini: null,
  openai: null
};
let lastSyncByProvider = {
  grok: null,
  gemini: null,
  openai: null
};
let syncErrorByProvider = {
  grok: null,
  gemini: null,
  openai: null
};

export function isNonTextModelId(id = "") {
  return NON_TEXT_MODEL_RE.test(String(id));
}

export function inferProviderFromModelId(modelId = "") {
  const m = String(modelId || "").trim().toLowerCase();
  if (!m) return null;
  if (m.startsWith("gemini-") || m.startsWith("models/gemini-")) return "gemini";
  if (
    m.startsWith("gpt-") ||
    m.startsWith("codex-") ||
    m.startsWith("o1") ||
    m.startsWith("o3") ||
    m.startsWith("o4") ||
    m.startsWith("chatgpt-")
  ) {
    return "openai";
  }
  if (m.startsWith("grok-")) return "grok";
  return null;
}

function buildThinkingOptions(levels = [], tierModels = null, liveIdsSet = null) {
  const out = [];
  for (const lvl of levels) {
    const clean = String(lvl).toLowerCase();
    if (tierModels && tierModels[clean]) {
      const targetWireId = tierModels[clean];
      const isTierLive = !liveIdsSet || liveIdsSet.size === 0 || liveIdsSet.has(targetWireId);
      out.push({
        id: clean,
        label: THINKING_LABELS[clean] || clean.toUpperCase(),
        wire_model: targetWireId,
        live_available: isTierLive
      });
    } else {
      out.push({
        id: clean,
        label: THINKING_LABELS[clean] || clean.toUpperCase(),
        budget_tokens: GEMINI_BUDGET_BY_LEVEL[clean] ?? undefined,
        live_available: true
      });
    }
  }
  return out;
}

async function fetchProviderModelsLive(providerCfg, apiKey) {
  if (!providerCfg.remote_fetch) {
    return { items: [], skipped: true };
  }
  if (!apiKey) {
    throw new Error(`Missing ${providerCfg.env_key} in .env`);
  }

  const startedAt = Date.now();
  const isGeminiV1Beta = providerCfg.protocol === "gemini_v1beta";

  if (isGeminiV1Beta) {
    const collected = [];
    let pageToken = null;
    let guard = 0;

    while (guard < 5) {
      guard++;
      const urlObj = new URL(providerCfg.models_url);
      if (!urlObj.searchParams.has("pageSize")) {
        urlObj.searchParams.set("pageSize", "200");
      }
      if (pageToken) {
        urlObj.searchParams.set("pageToken", pageToken);
      }

      const resp = await fetch(urlObj.toString(), {
        method: "GET",
        headers: {
          "x-goog-api-key": apiKey,
          Accept: "application/json"
        },
        signal: AbortSignal.timeout(12000)
      });

      const rawText = await resp.text();
      let json = null;
      try {
        json = JSON.parse(rawText);
      } catch {
        throw new Error(`Non-JSON response from ${urlObj.pathname} (HTTP ${resp.status})`);
      }

      if (!resp.ok) {
        const msg = json?.error?.message || `HTTP ${resp.status} from ${providerCfg.models_url}`;
        throw new Error(msg);
      }

      const list = Array.isArray(json?.models)
        ? json.models
        : Array.isArray(json?.data)
        ? json.data
        : [];

      for (const item of list) {
        const rawName = item?.name || item?.id || "";
        const cleanId = String(rawName).replace(/^models\//i, "").trim();
        if (!cleanId) continue;
        if (
          Array.isArray(item.supportedGenerationMethods) &&
          item.supportedGenerationMethods.length > 0 &&
          !item.supportedGenerationMethods.includes("generateContent")
        ) {
          continue;
        }
        collected.push({
          id: cleanId,
          display_name: item.displayName || item.display_name || cleanId,
          context_window: Number(item.inputTokenLimit) || null,
          max_output_tokens: Number(item.outputTokenLimit) || null,
          raw: item
        });
      }

      if (json?.nextPageToken) {
        pageToken = json.nextPageToken;
      } else {
        break;
      }
    }

    logger.info("CATALOG", `Synced ${collected.length} live Gemini models in ${Date.now() - startedAt}ms`, {
      provider: providerCfg.id,
      duration_ms: Date.now() - startedAt,
      count: collected.length,
      model_ids: collected.map((m) => m.id)
    });

    return { items: collected, skipped: false };
  }

  // OpenAI / Grok /v1/models format
  const resp = await fetch(providerCfg.models_url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/json"
    },
    signal: AbortSignal.timeout(12000)
  });

  const rawText = await resp.text();
  const headersMeta = extractInterestingHeaders(resp.headers);
  let json = null;
  try {
    json = JSON.parse(rawText);
  } catch {
    throw new Error(`Non-JSON response from ${providerCfg.models_url} (HTTP ${resp.status})`);
  }

  if (!resp.ok) {
    throw new Error(json?.error?.message || `HTTP ${resp.status} from ${providerCfg.models_url}`);
  }

  const rawItems = Array.isArray(json?.data) ? json.data : [];
  const normalized = rawItems
    .filter((item) => item && item.id)
    .map((item) => ({
      id: String(item.id).trim(),
      display_name: item.display_name || item.id,
      supportsReasoningEffort: Boolean(item.supportsReasoningEffort),
      defaultReasoningEffort: item.reasoningEffort || null,
      reasoningEfforts: Array.isArray(item.reasoningEfforts)
        ? item.reasoningEfforts.map((r) => String(r.value || r).toLowerCase())
        : null,
      raw: item
    }));

  logger.info("CATALOG", `Synced ${normalized.length} live ${providerCfg.name} models in ${Date.now() - startedAt}ms`, {
    provider: providerCfg.id,
    duration_ms: Date.now() - startedAt,
    count: normalized.length,
    model_ids: normalized.map((m) => m.id),
    headers: headersMeta
  });

  return { items: normalized, skipped: false };
}

function prettifyModelName(id, providerId) {
  if (providerId === "gemini") {
    return id
      .split("-")
      .map((w) => (w.toLowerCase() === "xhigh" ? "xHigh" : w.charAt(0).toUpperCase() + w.slice(1)))
      .join(" ");
  }
  if (providerId === "openai") {
    return id
      .replace(/^gpt-/i, "GPT-")
      .replace(/^codex-/i, "Codex ")
      .replace(/-/g, " ")
      .replace(/\b(sol|astra|terra|luna|mini|spark|auto|review)\b/gi, (m) => m.charAt(0).toUpperCase() + m.slice(1));
  }
  return id
    .replace(/^grok-/i, "Grok ")
    .replace(/-/g, " ")
    .replace(/\b(build|fast)\b/gi, (m) => m.charAt(0).toUpperCase() + m.slice(1));
}

function inferLiveModelDefaults(providerId, liveItem) {
  const id = liveItem.id;
  const lower = id.toLowerCase();

  if (providerId === "gemini") {
    const isFlash = lower.includes("flash");
    return {
      family: lower.startsWith("gemini-4-carbon")
        ? "Gemini 4 Carbon"
        : lower.startsWith("gemini-4-hydrogen")
        ? "Gemini 4 Hydrogen"
        : lower.startsWith("gemini-4-neon")
        ? "Gemini 4 Neon"
        : lower.startsWith("gemini-3.8")
        ? "Gemini 3.8"
        : "Gemini",
      context_window: liveItem.context_window || 1048576,
      max_output_tokens: liveItem.max_output_tokens || 65536,
      thinking_levels: isFlash ? ["auto", "off", "low", "medium", "high"] : ["auto"],
      default_thinking: "auto",
      thinking_budget: isFlash ? 12288 : 24576,
      supports_sampling: true,
      supports_web_search: false
    };
  }

  if (providerId === "openai") {
    const isCodex = lower.includes("codex");
    return {
      family: isCodex ? "Codex" : lower.startsWith("gpt-6.2") ? "GPT-6.2" : lower.startsWith("gpt-6") ? "GPT-6" : "GPT",
      context_window: isCodex ? 400000 : 1050000,
      max_output_tokens: 128000,
      thinking_levels: isCodex ? ["low", "medium", "high", "xhigh"] : ["low", "medium", "high", "xhigh", "max"],
      default_thinking: "high",
      store: false,
      supports_sampling: !isCodex,
      supports_web_search: false
    };
  }

  // Grok
  const liveEfforts =
    liveItem.reasoningEfforts && liveItem.reasoningEfforts.length > 0
      ? ["none", ...liveItem.reasoningEfforts]
      : liveItem.supportsReasoningEffort
      ? ["none", "low", "medium", "high"]
      : ["none"];

  return {
    family: lower.includes("build") ? "Grok Build" : "Grok 4",
    context_window: lower.includes("build") ? 256000 : 1000000,
    max_output_tokens: lower.includes("build") ? 32768 : 65536,
    thinking_levels: Array.from(new Set(liveEfforts)),
    default_thinking:
      liveItem.defaultReasoningEffort || (liveEfforts.includes("high") ? "high" : "none"),
    supports_sampling: true,
    supports_web_search: true
  };
}

function buildMergedCatalog(config) {
  const providersOut = {};
  const allPrimaryModels = [];
  const allWireModelsById = {};

  for (const pid of PROVIDER_ORDER) {
    const pCfg = config.providers[pid];
    const upstreamItems = (cachedUpstreamByProvider[pid] || []).filter(
      (item) => !isNonTextModelId(item.id)
    );
    const upstreamMap = new Map(upstreamItems.map((i) => [i.id, i]));
    const liveIdsSet = new Set(upstreamItems.map((i) => i.id));

    const tomlTable = config.configuredModels[pid] || {};
    const consumedLiveIds = new Set();
    const providerModels = [];

    // 1. Induct all configured models for this provider
    for (const entry of Object.values(tomlTable)) {
      const liveDirect = upstreamMap.get(entry.id);
      if (liveDirect) consumedLiveIds.add(entry.id);

      let tierLiveCount = 0;
      if (entry.tier_models) {
        for (const wireId of Object.values(entry.tier_models)) {
          if (liveIdsSet.has(wireId)) {
            tierLiveCount++;
            consumedLiveIds.add(wireId);
          }
        }
      }

      // Merge live reasoning efforts for Grok if upstream provides richer levels (e.g. xhigh)
      let mergedLevels = [...entry.thinking_levels];
      if (liveDirect?.reasoningEfforts?.length) {
        const combined = new Set(["none", ...mergedLevels, ...liveDirect.reasoningEfforts]);
        mergedLevels = Array.from(combined);
      }
      if (mergedLevels.length === 0) {
        mergedLevels = ["auto"];
      }

      const isLive = Boolean(liveDirect) || tierLiveCount > 0;
      const thinkingOptions = buildThinkingOptions(mergedLevels, entry.tier_models, liveIdsSet);

      // Ensure default_thinking resolves to an available live tier when possible
      let defaultThinking = entry.default_thinking || "auto";
      if (entry.tier_models && isLive) {
        const preferredOpt = thinkingOptions.find(
          (o) => o.id === defaultThinking && o.live_available
        );
        if (!preferredOpt) {
          const firstLiveOpt = thinkingOptions.find((o) => o.live_available);
          if (firstLiveOpt) defaultThinking = firstLiveOpt.id;
        }
      }

      const modelSpec = {
        id: entry.id,
        provider: pid,
        provider_name: pCfg.name,
        protocol: pCfg.protocol,
        base_url: pCfg.base_url,
        name: entry.name,
        family: entry.family,
        description: entry.description,
        context_window: liveDirect?.context_window || entry.context_window,
        max_output_tokens: liveDirect?.max_output_tokens || entry.max_output_tokens,
        thinking_levels: mergedLevels,
        thinking_options: thinkingOptions,
        tier_models: entry.tier_models || null,
        default_thinking: defaultThinking,
        thinking_budget: entry.thinking_budget || null,
        supports_custom_budget:
          pid === "gemini" && !GEMINI_TIER_SUFFIX_RE.test(entry.id) && mergedLevels.some((l) => l !== "none"),
        store: entry.store,
        supports_web_search: Boolean(entry.supports_web_search),
        supports_sampling: entry.supports_sampling !== false,
        live_available: isLive,
        source: isLive ? "config+live" : "config"
      };

      providerModels.push(modelSpec);
      allWireModelsById[modelSpec.id] = modelSpec;

      // Also register every tier wire ID in allWireModelsById for direct API calls (/v1/* or /api/io)
      if (entry.tier_models) {
        for (const [tierKey, wireId] of Object.entries(entry.tier_models)) {
          if (!allWireModelsById[wireId]) {
            allWireModelsById[wireId] = {
              ...modelSpec,
              id: wireId,
              parent_family_id: entry.id,
              locked_tier: tierKey,
              name: `${entry.name} (${THINKING_LABELS[tierKey] || tierKey})`,
              thinking_levels: [tierKey],
              thinking_options: [
                {
                  id: tierKey,
                  label: THINKING_LABELS[tierKey] || tierKey,
                  wire_model: wireId,
                  live_available: liveIdsSet.has(wireId)
                }
              ],
              tier_models: null,
              default_thinking: tierKey,
              supports_custom_budget: tierKey === "auto",
              live_available: liveIdsSet.has(wireId),
              source: liveIdsSet.has(wireId) ? "live-tier" : "config-tier"
            };
          }
        }
      }
    }

    // 2. Induct any brand-new live models returned by upstream that were not in hydra.toml!
    for (const liveItem of upstreamItems) {
      if (consumedLiveIds.has(liveItem.id)) continue;

      // Check if it's a Gemini tier suffix of a brand-new family not in hydra.toml
      const inferred = inferLiveModelDefaults(pid, liveItem);
      const dispName =
        liveItem.display_name && liveItem.display_name !== liveItem.id
          ? liveItem.display_name
          : prettifyModelName(liveItem.id, pid);

      const dynamicSpec = {
        id: liveItem.id,
        provider: pid,
        provider_name: pCfg.name,
        protocol: pCfg.protocol,
        base_url: pCfg.base_url,
        name: dispName,
        family: inferred.family,
        description: `${dispName} (Live ${pCfg.name} Gateway)`,
        context_window: inferred.context_window,
        max_output_tokens: inferred.max_output_tokens,
        thinking_levels: inferred.thinking_levels,
        thinking_options: buildThinkingOptions(inferred.thinking_levels, null, liveIdsSet),
        tier_models: null,
        default_thinking: inferred.default_thinking,
        thinking_budget: inferred.thinking_budget || null,
        supports_custom_budget:
          pid === "gemini" && !GEMINI_TIER_SUFFIX_RE.test(liveItem.id),
        store: inferred.store ?? pCfg.store,
        supports_web_search: inferred.supports_web_search,
        supports_sampling: inferred.supports_sampling,
        live_available: true,
        source: "live"
      };

      providerModels.push(dynamicSpec);
      allWireModelsById[dynamicSpec.id] = dynamicSpec;
    }

    // Sort live models ahead of offline config models while keeping family order
    providerModels.sort((a, b) => {
      if (a.live_available !== b.live_available) return a.live_available ? -1 : 1;
      return 0;
    });

    // Pick verified live default model for this provider
    const configuredDef = providerModels.find(
      (m) => m.id === pCfg.default_model && m.live_available
    );
    const firstLive = providerModels.find((m) => m.live_available);
    const effectiveDefaultModel =
      configuredDef?.id || firstLive?.id || providerModels[0]?.id || pCfg.default_model;

    providersOut[pid] = {
      id: pid,
      name: pCfg.name,
      vendor: pCfg.vendor,
      protocol: pCfg.protocol,
      base_url: pCfg.base_url,
      has_api_key: pCfg.has_api_key,
      masked_key: pCfg.masked_key,
      default_model: effectiveDefaultModel,
      default_thinking: pCfg.default_thinking,
      supports_web_search: pCfg.supports_web_search,
      synced_at: lastSyncByProvider[pid],
      sync_error: syncErrorByProvider[pid],
      live_count: providerModels.filter((m) => m.live_available).length,
      total_count: providerModels.length,
      raw_live_wire_count: liveIdsSet.size,
      models: providerModels
    };

    allPrimaryModels.push(...providerModels);
  }

  const defaultProvider =
    PROVIDER_ORDER.find((pid) => providersOut[pid]?.has_api_key && providersOut[pid]?.live_count > 0) ||
    "grok";

  return {
    default_provider: defaultProvider,
    providers: providersOut,
    models: allPrimaryModels,
    wire_models_by_id: allWireModelsById
  };
}

export async function getCatalog({ forceRefresh = false } = {}) {
  const config = loadConfig();
  const needsFetch = PROVIDER_ORDER.some(
    (pid) => forceRefresh || cachedUpstreamByProvider[pid] === null
  );

  if (needsFetch) {
    await Promise.all(
      PROVIDER_ORDER.map(async (pid) => {
        if (!forceRefresh && cachedUpstreamByProvider[pid] !== null) return;
        const pCfg = config.providers[pid];
        const apiKey = resolveProviderApiKey(pid, config);
        try {
          const res = await fetchProviderModelsLive(pCfg, apiKey);
          cachedUpstreamByProvider[pid] = res.items;
          lastSyncByProvider[pid] = new Date().toISOString();
          syncErrorByProvider[pid] = null;
        } catch (err) {
          syncErrorByProvider[pid] = err.message || String(err);
          logger.warn("CATALOG", `Failed syncing live catalog for ${pCfg.name}: ${syncErrorByProvider[pid]}`, {
            provider: pid
          });
          if (!cachedUpstreamByProvider[pid]) {
            cachedUpstreamByProvider[pid] = [];
          }
        }
      })
    );
  }

  return buildMergedCatalog(config);
}

/**
 * Resolves any requested { provider, model, thinking_level, thinking_budget } combination
 * into an authoritative, validated execution descriptor with the exact upstream wire model ID.
 */
export function resolveExecutionTarget(
  { provider = null, model = null, thinking_level = null, thinking_budget = null } = {},
  catalog
) {
  const cleanModelReq = typeof model === "string" ? model.replace(/^models\//i, "").trim() : "";

  // 1. Locate model in wire_models_by_id or infer provider
  let spec = cleanModelReq ? catalog.wire_models_by_id[cleanModelReq] : null;
  let resolvedProviderId =
    spec?.provider ||
    (provider && catalog.providers[provider] ? provider : null) ||
    inferProviderFromModelId(cleanModelReq) ||
    catalog.default_provider ||
    "grok";

  const providerBucket = catalog.providers[resolvedProviderId] || catalog.providers.grok;

  if (!spec) {
    if (!cleanModelReq) {
      const defId = providerBucket.default_model;
      spec = catalog.wire_models_by_id[defId] || providerBucket.models[0];
    } else {
      // Ad-hoc / newly-released model ID not yet in cached catalog
      const inferred = inferLiveModelDefaults(resolvedProviderId, { id: cleanModelReq });
      spec = {
        id: cleanModelReq,
        provider: resolvedProviderId,
        provider_name: providerBucket.name,
        protocol: providerBucket.protocol,
        base_url: providerBucket.base_url,
        name: cleanModelReq,
        family: inferred.family,
        context_window: inferred.context_window,
        max_output_tokens: inferred.max_output_tokens,
        thinking_levels: inferred.thinking_levels,
        tier_models: null,
        default_thinking: inferred.default_thinking,
        thinking_budget: inferred.thinking_budget || null,
        store: inferred.store,
        supports_web_search: inferred.supports_web_search,
        supports_sampling: inferred.supports_sampling,
        live_available: true,
        source: "adhoc"
      };
    }
  }

  const reqThinking =
    thinking_level && String(thinking_level).trim()
      ? String(thinking_level).trim().toLowerCase()
      : null;

  let effectiveThinking =
    reqThinking && reqThinking !== "default"
      ? reqThinking
      : spec.default_thinking || "auto";

  // Resolve Gemini 4 tier-routed wire model ID if applicable
  let wireModelId = spec.id;
  let isPreTieredGemini = Boolean(spec.locked_tier) || GEMINI_TIER_SUFFIX_RE.test(wireModelId);

  if (spec.tier_models) {
    // If user specified an explicit custom numeric thinking_budget without picking a tier suffix, use base model
    const hasCustomBudget =
      thinking_budget !== null &&
      thinking_budget !== undefined &&
      String(thinking_budget).trim() !== "" &&
      Number.isFinite(Number(thinking_budget));

    if (hasCustomBudget && (!reqThinking || reqThinking === "auto" || reqThinking === "custom")) {
      wireModelId = spec.tier_models.auto || spec.id;
      isPreTieredGemini = false;
    } else if (spec.tier_models[effectiveThinking]) {
      wireModelId = spec.tier_models[effectiveThinking];
      isPreTieredGemini = effectiveThinking !== "auto";
    } else if (spec.tier_models[spec.default_thinking]) {
      effectiveThinking = spec.default_thinking;
      wireModelId = spec.tier_models[effectiveThinking];
      isPreTieredGemini = effectiveThinking !== "auto";
    }
  }

  // Compute effective Gemini thinking budget when not locked to a pre-tiered suffix
  let effectiveThinkingBudget = null;
  if (resolvedProviderId === "gemini" && !isPreTieredGemini) {
    if (
      thinking_budget !== null &&
      thinking_budget !== undefined &&
      String(thinking_budget).trim() !== "" &&
      Number.isFinite(Number(thinking_budget))
    ) {
      effectiveThinkingBudget = Math.max(0, Math.floor(Number(thinking_budget)));
    } else if (effectiveThinking in GEMINI_BUDGET_BY_LEVEL) {
      effectiveThinkingBudget = GEMINI_BUDGET_BY_LEVEL[effectiveThinking];
    } else if (effectiveThinking !== "auto" && spec.thinking_budget != null) {
      effectiveThinkingBudget = spec.thinking_budget;
    }
  }

  // Determine whether temperature/top_p sampling parameters are permitted
  let samplingAllowed = spec.supports_sampling !== false;
  if (resolvedProviderId === "openai") {
    if (wireModelId.toLowerCase().includes("codex")) {
      samplingAllowed = false;
    } else if (effectiveThinking && effectiveThinking !== "none" && effectiveThinking !== "off") {
      samplingAllowed = false;
    }
  }

  return {
    provider: resolvedProviderId,
    provider_name: providerBucket.name,
    protocol: providerBucket.protocol,
    base_url: spec.base_url || providerBucket.base_url,
    display_model_id: spec.id,
    wire_model: wireModelId,
    model_name: spec.name,
    context_window: Number(spec.context_window) || 256000,
    max_output_tokens: Number(spec.max_output_tokens) || 65536,
    thinking_level: effectiveThinking,
    thinking_budget: effectiveThinkingBudget,
    is_pre_tiered_gemini: isPreTieredGemini,
    store: spec.store,
    supports_web_search: Boolean(spec.supports_web_search),
    sampling_allowed: samplingAllowed,
    spec
  };
}

export function markRuntimeModelSamplingUnsupported(catalog, modelId) {
  if (!catalog?.wire_models_by_id?.[modelId]) return;
  catalog.wire_models_by_id[modelId].supports_sampling = false;
}
