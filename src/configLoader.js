import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { parse as parseToml } from "smol-toml";
import { maskSecretValue, registerSecretForScrubbing } from "./debugLogger.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PROJECT_ROOT = path.resolve(__dirname, "..");
export const CONFIG_TOML_PATH = path.join(PROJECT_ROOT, "config", "hydra.toml");
export const ENV_PATH = path.join(PROJECT_ROOT, ".env");
export const DATA_DIR = path.join(PROJECT_ROOT, "data");

dotenv.config({ path: ENV_PATH });

export function stripTrailingSlash(url) {
  return typeof url === "string" ? url.trim().replace(/\/+$/, "") : "";
}

export function loadRawToml() {
  if (!fs.existsSync(CONFIG_TOML_PATH)) {
    throw new Error(`Missing Hydra configuration file at ${CONFIG_TOML_PATH}`);
  }
  return fs.readFileSync(CONFIG_TOML_PATH, "utf8");
}

function registerEnvSecrets() {
  for (const envName of ["GROK_API_KEY", "GEMINI_API_KEY", "OPENAI_API_KEY", "XAI_API_KEY"]) {
    const val = process.env[envName];
    if (val && val.trim()) {
      registerSecretForScrubbing(val.trim());
    }
  }
}

registerEnvSecrets();

export const PROVIDER_ORDER = ["grok", "gemini", "openai"];

export function loadConfig() {
  dotenv.config({ path: ENV_PATH, override: false });
  registerEnvSecrets();

  const rawToml = loadRawToml();
  const parsed = parseToml(rawToml);

  const serverSec = parsed.server || {};
  const creditsSec = parsed.credits || {};
  const sessionSec = parsed.session || {};
  const retrySec = parsed.retry || {};
  const updaterSec = parsed.updater || {};
  const providersSec = parsed.providers || {};
  const modelsSec = parsed.models || {};

  const warnings = [];
  const providers = {};

  const defaultsByProvider = {
    grok: {
      name: "Grok",
      vendor: "xAI",
      protocol: "responses",
      base_url: "https://o10.top/v1",
      models_url: "https://o10.top/v1/models",
      env_key: "GROK_API_KEY",
      default_model: "grok-4.7",
      default_thinking: "high",
      supports_web_search: true,
      store: undefined
    },
    gemini: {
      name: "Gemini",
      vendor: "Google",
      protocol: "gemini_v1beta",
      base_url: "https://o10.top/v1beta",
      models_url: "https://o10.top/v1beta/models",
      env_key: "GEMINI_API_KEY",
      default_model: "gemini-4-carbon",
      default_thinking: "high",
      default_thinking_budget: 24576,
      supports_web_search: false,
      store: undefined
    },
    openai: {
      name: "GPT",
      vendor: "OpenAI",
      protocol: "responses",
      base_url: "https://o10.top/v1",
      models_url: "https://o10.top/v1/models",
      env_key: "OPENAI_API_KEY",
      default_model: "gpt-6.2-sol",
      default_thinking: "high",
      supports_web_search: false,
      store: false
    }
  };

  for (const pid of PROVIDER_ORDER) {
    const rawP = providersSec[pid] || {};
    const defP = defaultsByProvider[pid];
    const envKey = rawP.env_key || defP.env_key;
    const rawKey = (process.env[envKey] || "").trim();
    if (rawKey) registerSecretForScrubbing(rawKey);
    if (!rawKey) {
      warnings.push(`Missing ${envKey} in .env for provider "${defP.name}".`);
    }

    const baseUrl = stripTrailingSlash(rawP.base_url || defP.base_url);
    const modelsUrl = stripTrailingSlash(rawP.models_url || `${baseUrl}/models`);

    providers[pid] = {
      id: pid,
      name: rawP.name || defP.name,
      vendor: rawP.vendor || defP.vendor,
      protocol: rawP.protocol || defP.protocol,
      base_url: baseUrl,
      models_url: modelsUrl,
      env_key: envKey,
      has_api_key: Boolean(rawKey),
      masked_key: maskSecretValue(rawKey),
      default_model: rawP.default_model || defP.default_model,
      default_thinking: rawP.default_thinking || defP.default_thinking,
      default_thinking_budget:
        Number(rawP.default_thinking_budget) || defP.default_thinking_budget || null,
      store: typeof rawP.store === "boolean" ? rawP.store : defP.store,
      supports_web_search:
        typeof rawP.supports_web_search === "boolean"
          ? rawP.supports_web_search
          : defP.supports_web_search,
      remote_fetch: rawP.remote_fetch !== false
    };
  }

  const configuredModels = {
    grok: {},
    gemini: {},
    openai: {}
  };

  for (const pid of PROVIDER_ORDER) {
    const table = modelsSec[pid] || {};
    for (const [modelId, entry] of Object.entries(table)) {
      if (!entry || typeof entry !== "object") continue;
      configuredModels[pid][modelId] = {
        id: modelId,
        provider: pid,
        name: entry.name || modelId,
        family: entry.family || providers[pid].name,
        description: entry.description || `${entry.name || modelId} (${providers[pid].vendor})`,
        context_window: Number(entry.context) || 256000,
        max_output_tokens: Number(entry.output) || 65536,
        thinking_levels: Array.isArray(entry.thinking_levels)
          ? entry.thinking_levels.map((x) => String(x).toLowerCase())
          : [],
        tier_models:
          entry.tier_models && typeof entry.tier_models === "object"
            ? { ...entry.tier_models }
            : null,
        default_thinking: entry.default_thinking
          ? String(entry.default_thinking).toLowerCase()
          : providers[pid].default_thinking || "auto",
        thinking_budget: Number(entry.thinking_budget) || null,
        store:
          typeof entry.store === "boolean"
            ? entry.store
            : providers[pid].store,
        supports_web_search:
          typeof entry.supports_web_search === "boolean"
            ? entry.supports_web_search
            : providers[pid].supports_web_search,
        supports_sampling:
          typeof entry.supports_sampling === "boolean" ? entry.supports_sampling : true,
        source: "toml"
      };
    }
  }

  return {
    rawToml,
    server: {
      host: "127.0.0.1", // Strictly locked regardless of external override
      port: 3026
    },
    credits: {
      usage_url: stripTrailingSlash(creditsSec.usage_url || "https://o10.top/v1/usage"),
      credits_per_unit: Math.max(1, Number(creditsSec.credits_per_unit) || 100),
      currency_name: creditsSec.currency_name || "Credits",
      currency_code: creditsSec.currency_code || "CR"
    },
    session: {
      auto_compact_threshold_percent: Math.max(
        30,
        Math.min(95, Number(sessionSec.auto_compact_threshold_percent) || 80)
      ),
      keep_recent_turns: Math.max(2, Math.min(16, Number(sessionSec.keep_recent_turns) || 4))
    },
    retry: {
      max_retries:
        typeof retrySec.max_retries === "number"
          ? Math.max(0, Math.min(8, retrySec.max_retries))
          : 4
    },
    updater: {
      enabled:
        process.env.HYDRA_AUTO_UPDATE === "0"
          ? false
          : updaterSec.enabled !== false,
      repo_owner: String(updaterSec.repo_owner || "rohankorade").trim(),
      repo_name: String(updaterSec.repo_name || "hydra").trim(),
      branch: String(updaterSec.branch || "main").trim(),
      remote: String(updaterSec.remote || "origin").trim(),
      check_interval_seconds: Math.max(
        30,
        Math.min(86400, Number(updaterSec.check_interval_seconds) || 180)
      ),
      auto_restart: updaterSec.auto_restart !== false
    },
    providers,
    configuredModels,
    warnings
  };
}

export function resolveProviderApiKey(providerId, config = loadConfig()) {
  const p = config.providers[providerId];
  if (!p) return "";
  const val = (process.env[p.env_key] || "").trim();
  if (val) registerSecretForScrubbing(val);
  return val;
}

function assertNoRawSecretsInToml(obj, pathPrefix = "") {
  if (!obj || typeof obj !== "object") return;
  for (const [k, v] of Object.entries(obj)) {
    const currentPath = pathPrefix ? `${pathPrefix}.${k}` : k;
    if (/^(api_key|apikey|secret|token)$/i.test(k) && typeof v === "string" && v.trim()) {
      throw new Error(
        `Security policy: do not put raw secrets ("${currentPath}") inside hydra.toml. Store API keys in .env using env_key references.`
      );
    }
    if (typeof v === "string" && /^(sk-[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{20,})$/.test(v.trim())) {
      throw new Error(
        `Security policy: detected raw API key literal at "${currentPath}". Store secrets exclusively in .env.`
      );
    }
    if (v && typeof v === "object" && !Array.isArray(v)) {
      assertNoRawSecretsInToml(v, currentPath);
    }
  }
}

export function saveRawToml(newTomlContent) {
  const parsed = parseToml(newTomlContent);
  if (!parsed || typeof parsed !== "object") {
    throw new Error("Invalid TOML structure.");
  }
  assertNoRawSecretsInToml(parsed);
  fs.writeFileSync(CONFIG_TOML_PATH, newTomlContent, "utf8");
  return loadConfig();
}

export function getProviderKeysStatus(config = loadConfig()) {
  const providersStatus = {};
  let configuredCount = 0;

  for (const pid of PROVIDER_ORDER) {
    const p = config.providers[pid];
    const keyVal = resolveProviderApiKey(pid, config);
    const hasKey = Boolean(keyVal);
    if (hasKey) configuredCount += 1;

    providersStatus[pid] = {
      id: pid,
      name: p.name,
      vendor: p.vendor,
      env_key: p.env_key,
      has_api_key: hasKey,
      masked_key: maskSecretValue(keyVal)
    };
  }

  return {
    any_configured: configuredCount > 0,
    all_configured: configuredCount === PROVIDER_ORDER.length,
    configured_count: configuredCount,
    total_providers: PROVIDER_ORDER.length,
    providers: providersStatus
  };
}

/**
 * Updates provider API keys in memory and atomically persists them to `.env` (gitignored).
 * Passing `undefined` or `null` for a provider preserves its existing key; passing `""`
 * when listed in `clearProviders` clears that provider's key.
 */
export function saveProviderApiKeys({
  grok = undefined,
  gemini = undefined,
  openai = undefined,
  clearProviders = []
} = {}) {
  const config = loadConfig();
  const clearSet = new Set(Array.isArray(clearProviders) ? clearProviders : []);

  const currentKeys = {
    grok: resolveProviderApiKey("grok", config),
    gemini: resolveProviderApiKey("gemini", config),
    openai: resolveProviderApiKey("openai", config)
  };

  const incoming = { grok, gemini, openai };
  for (const pid of PROVIDER_ORDER) {
    if (clearSet.has(pid)) {
      currentKeys[pid] = "";
    } else if (typeof incoming[pid] === "string" && incoming[pid].trim().length > 0) {
      const cleaned = incoming[pid].replace(/^Bearer\s+/i, "").trim();
      if (/[\r\n]/.test(cleaned)) {
        throw new Error(`Invalid characters in ${pid.toUpperCase()} API key.`);
      }
      currentKeys[pid] = cleaned;
      registerSecretForScrubbing(cleaned);
    }
  }

  // Update live process.env immediately
  process.env[config.providers.grok.env_key] = currentKeys.grok;
  process.env[config.providers.gemini.env_key] = currentKeys.gemini;
  process.env[config.providers.openai.env_key] = currentKeys.openai;

  // Preserve any custom non-provider lines in .env while rewriting the 3 provider key lines atomically
  const managedEnvVars = new Set([
    config.providers.grok.env_key,
    config.providers.gemini.env_key,
    config.providers.openai.env_key
  ]);

  const preservedLines = [];
  if (fs.existsSync(ENV_PATH)) {
    const existingRaw = fs.readFileSync(ENV_PATH, "utf8");
    for (const line of existingRaw.split(/\r?\n/)) {
      const eqIdx = line.indexOf("=");
      if (eqIdx !== -1) {
        const varName = line.slice(0, eqIdx).trim();
        if (managedEnvVars.has(varName)) continue;
      }
      if (line.trim() || preservedLines.length > 0) {
        preservedLines.push(line);
      }
    }
  }

  const outLines = [
    ...(preservedLines.length > 0
      ? preservedLines
      : [
          "# Hydra Local Provider API Keys Vault (Managed via Settings -> Provider API Keys UI)",
          "# Never committed to git (.gitignore)"
        ]),
    `${config.providers.grok.env_key}=${currentKeys.grok}`,
    `${config.providers.gemini.env_key}=${currentKeys.gemini}`,
    `${config.providers.openai.env_key}=${currentKeys.openai}`,
    ""
  ];

  const tmpPath = `${ENV_PATH}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, outLines.join("\n"), "utf8");
  fs.renameSync(tmpPath, ENV_PATH);

  return getProviderKeysStatus(loadConfig());
}
