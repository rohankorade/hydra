import dns from "node:dns";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

// Prefer IPv4 first on Windows to avoid 10s IPv6 Happy-Eyeballs ConnectTimeoutError against o10.top
dns.setDefaultResultOrder("ipv4first");

import express from "express";
import {
  PROJECT_ROOT,
  CONFIG_TOML_PATH,
  loadConfig,
  saveRawToml,
  getProviderKeysStatus,
  saveProviderApiKeys
} from "./configLoader.js";
import { generateUuidV7, isValidChatUid, createTraceId } from "./uid.js";
import { getCatalog, resolveExecutionTarget } from "./modelCatalog.js";
import { getAllProvidersHealth } from "./retryEngine.js";
import { executeUnifiedTextInference } from "./providers/index.js";
import {
  subscribeRealtimeClient,
  broadcastRealtimeEvent,
  getRealtimeSubscriberCount,
  closeAllRealtimeSubscribers
} from "./realtimeBus.js";
import {
  getDb,
  closeDatabase,
  listConversations,
  getConversationById,
  createConversation,
  updateConversationMeta,
  deleteConversation,
  truncateConversationFromSeq,
  forkConversation,
  beginConversationTurn,
  checkpointStreamingMessage,
  finalizeAssistantTurn,
  saveWorkbenchRun,
  getWorkbenchRunById,
  listWorkbenchRuns,
  clearWorkbenchRuns,
  getDatabaseStats
} from "./hydraDb.js";
import {
  syncAllCredits,
  settlePostTurnCredits,
  getLatestCreditsSnapshot
} from "./creditService.js";
import {
  buildActiveContextMessages,
  computeConversationContextMetrics,
  maybeCompactConversation,
  estimateMessagesTokens
} from "./contextCompactor.js";
import {
  handleChatCompletionsCompat,
  handleResponsesCompat
} from "./sdkCompat.js";
import {
  startAutoUpdater,
  stopAutoUpdater,
  checkForUpdatesNow,
  getAutoUpdaterStatus
} from "./autoUpdater.js";
import {
  logger,
  flushLogsSync,
  getRecentLogs,
  readHydraLogTail,
  getLogFileStats,
  clearHydraLogs,
  printStartupBanner,
  HYDRA_LOG_PATH
} from "./debugLogger.js";

const FIXED_HOST = "127.0.0.1";
const FIXED_PORT = 3026;

const ALLOWED_LOOPBACK_IPS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const ALLOWED_HOSTS = new Set([
  `127.0.0.1:${FIXED_PORT}`,
  `localhost:${FIXED_PORT}`
]);
const ALLOWED_ORIGINS = new Set([
  `http://127.0.0.1:${FIXED_PORT}`,
  `http://localhost:${FIXED_PORT}`
]);
const ALLOWED_SEC_FETCH_SITES = new Set(["same-origin", "none"]);

// Crash & graceful shutdown log flushers
process.on("uncaughtException", (err) => {
  logger.error("PROCESS", `Uncaught Exception: ${err.message}`, { error: err });
});
process.on("unhandledRejection", (reason) => {
  logger.error("PROCESS", "Unhandled Promise Rejection", {
    reason: reason instanceof Error ? reason : String(reason)
  });
});
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    logger.info("PROCESS", `Received ${sig}; flushing background log streams and shutting down.`);
    flushLogsSync();
    process.exit(0);
  });
}

// Initialize SQLite WAL + FTS5 database at boot
getDb();

const app = express();
app.disable("x-powered-by");

// ============================================================================
// 1. Strict 4-Layer Localhost Security Guard + Hardened CSP Headers
// ============================================================================
app.use((req, res, next) => {
  req.traceId = createTraceId("req");
  req.startedAt = Date.now();
  res.setHeader("X-Trace-Id", req.traceId);

  // Security headers (100% CSP script-src 'self' with zero external CDN leaks)
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'"
  );
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");

  // Layer 1: Loopback socket address check
  const remoteIp = req.socket.remoteAddress || "";
  if (!ALLOWED_LOOPBACK_IPS.has(remoteIp)) {
    logger.error(
      "SECURITY",
      `Blocked non-loopback connection from ${remoteIp}`,
      { remote_ip: remoteIp, method: req.method, path: req.originalUrl },
      req.traceId
    );
    return res.status(403).json({
      ok: false,
      error: {
        message: `Forbidden: Hydra is strictly locked to localhost (127.0.0.1:${FIXED_PORT}).`,
        type: "loopback_only_restriction"
      }
    });
  }

  // Layer 2: Strict Host header port-locked allowlist (DNS rebinding guard)
  const hostHeader = (req.headers.host || "").toLowerCase().trim();
  if (!hostHeader || !ALLOWED_HOSTS.has(hostHeader)) {
    logger.error(
      "SECURITY",
      `Blocked invalid Host header "${hostHeader}"`,
      { host: hostHeader, method: req.method, path: req.originalUrl },
      req.traceId
    );
    return res.status(403).json({
      ok: false,
      error: {
        message: `Forbidden Host header "${hostHeader}". Access strictly via http://127.0.0.1:${FIXED_PORT} or http://localhost:${FIXED_PORT}.`,
        type: "invalid_host_header"
      }
    });
  }

  // Layer 3: Origin header allowlist
  const originHeader = (req.headers.origin || "").toLowerCase().trim();
  if (originHeader && !ALLOWED_ORIGINS.has(originHeader)) {
    logger.error(
      "SECURITY",
      `Blocked cross-origin request from "${originHeader}"`,
      { origin: originHeader, method: req.method, path: req.originalUrl },
      req.traceId
    );
    return res.status(403).json({
      ok: false,
      error: {
        message: `Forbidden Origin "${originHeader}". Localhost:${FIXED_PORT} origin required.`,
        type: "cross_origin_blocked"
      }
    });
  }

  // Layer 4: Browser Sec-Fetch-Site CSRF guard (blocks cross-tab browser probes even without Origin)
  const secFetchSite = (req.headers["sec-fetch-site"] || "").toLowerCase().trim();
  if (secFetchSite && !ALLOWED_SEC_FETCH_SITES.has(secFetchSite)) {
    logger.error(
      "SECURITY",
      `Blocked cross-site browser request (Sec-Fetch-Site="${secFetchSite}")`,
      { sec_fetch_site: secFetchSite, method: req.method, path: req.originalUrl },
      req.traceId
    );
    return res.status(403).json({
      ok: false,
      error: {
        message: `Forbidden cross-site browser request (Sec-Fetch-Site: ${secFetchSite}).`,
        type: "csrf_sec_fetch_blocked"
      }
    });
  }

  // Require application/json on mutating POST/PUT/PATCH routes carrying a body
  if (["POST", "PUT", "PATCH"].includes(req.method)) {
    const contentLen = Number(req.headers["content-length"] || 0);
    const ct = (req.headers["content-type"] || "").toLowerCase();
    if (contentLen > 0 && !ct.includes("application/json")) {
      return res.status(415).json({
        ok: false,
        error: {
          message: "Content-Type: application/json is required.",
          type: "unsupported_media_type"
        }
      });
    }
  }

  next();
});

// Pure text payload limit (8 MB accommodates large multi-file code/transcript pastes safely)
app.use(express.json({ limit: "8mb" }));

// ============================================================================
// 2. Concise Background HTTP Audit Middleware (No Duplicate Multi-MB Body Bloat)
// ============================================================================
app.use((req, res, next) => {
  const isApi = req.path.startsWith("/api/") || req.path.startsWith("/v1/");
  if (isApi) {
    res.setHeader("Cache-Control", "no-store");
  }
  const isNoisyPoll =
    (req.path === "/api/logs" && req.method === "GET") || req.path === "/api/events";

  if (isApi && !isNoisyPoll) {
    logger.info(
      "HTTP_IN",
      `${req.method} ${req.originalUrl}`,
      {
        remote_ip: req.socket.remoteAddress,
        query: Object.keys(req.query || {}).length ? req.query : undefined,
        body_summary:
          req.method !== "GET" && req.body && typeof req.body === "object"
            ? {
                provider: req.body.provider,
                model: req.body.model,
                thinking_level: req.body.thinking_level || req.body.reasoning_effort,
                stream: req.body.stream,
                prompt_chars:
                  typeof req.body.prompt === "string"
                    ? req.body.prompt.length
                    : typeof req.body.input === "string"
                    ? req.body.input.length
                    : undefined
              }
            : undefined
      },
      req.traceId
    );

    res.on("finish", () => {
      const durationMs = Date.now() - req.startedAt;
      const lvl = res.statusCode >= 500 ? "error" : res.statusCode >= 400 ? "warn" : "info";
      logger[lvl](
        "HTTP_OUT",
        `${req.method} ${req.originalUrl} -> HTTP ${res.statusCode} (${durationMs}ms)`,
        { status: res.statusCode, duration_ms: durationMs },
        req.traceId
      );
    });
  }
  next();
});

let activeWorkCount = 0;
let restartingForUpdate = false;
const UPDATE_RESTART_EXIT_CODE = 75;
const SERVER_FILE_PATH = fileURLToPath(import.meta.url);

app.use((req, res, next) => {
  const isActiveWork =
    req.method === "POST" &&
    (req.path.startsWith("/api/chats/") ||
      req.path === "/api/workbench/run" ||
      req.path === "/api/compact" ||
      req.path.startsWith("/v1/"));

  if (isActiveWork) {
    activeWorkCount += 1;
    let settled = false;
    const dec = () => {
      if (!settled) {
        settled = true;
        activeWorkCount = Math.max(0, activeWorkCount - 1);
      }
    };
    res.on("finish", dec);
    res.on("close", dec);
  }
  next();
});

const PUBLIC_DIR = path.join(PROJECT_ROOT, "public");
app.use(express.static(PUBLIC_DIR));

function sendStructuredError(res, err, traceId, category = "API_ERROR") {
  const status = Number(err.status) || 502;
  logger.error(
    category,
    `Request failed with HTTP ${status}: ${err.message}`,
    {
      status,
      provider: err.provider || undefined,
      error_type: err.errorType || "server_error",
      attempts: err.attempts || 1,
      retry_log: err.retryLog || [],
      raw_error: err.rawError || null
    },
    traceId
  );

  if (!res.headersSent) {
    res.status(status).json({
      ok: false,
      trace_id: traceId,
      error: {
        message: err.message || "Unexpected server error",
        type: err.errorType || "api_error",
        provider: err.provider || null,
        status,
        attempts: err.attempts || 1,
        retry_log: err.retryLog || []
      }
    });
  }
}

// ============================================================================
// 3. Real-Time SSE Event Bus (/api/events)
// ============================================================================
app.get("/api/events", (req, res) => {
  subscribeRealtimeClient(res, {
    keys_status: getProviderKeysStatus(),
    credits: getLatestCreditsSnapshot(),
    providers_health: getAllProvidersHealth(),
    database: getDatabaseStats(),
    updater: getAutoUpdaterStatus()
  });
});

// ============================================================================
// 4. Health, Config, Multi-Provider Catalog & Credits Endpoints
// ============================================================================
app.get("/api/health", (req, res) => {
  try {
    const cfg = loadConfig();
    res.json({
      ok: true,
      app: "Hydra",
      trace_id: req.traceId,
      binding: `${FIXED_HOST}:${FIXED_PORT}`,
      loopback_locked: true,
      config_path: CONFIG_TOML_PATH,
      keys_status: getProviderKeysStatus(cfg),
      providers: cfg.providers,
      providers_health: getAllProvidersHealth(),
      credits: getLatestCreditsSnapshot(),
      session: cfg.session,
      retry: cfg.retry,
      database: getDatabaseStats(),
      logs: getLogFileStats(),
      updater: getAutoUpdaterStatus(),
      realtime_subscribers: getRealtimeSubscriberCount(),
      warnings: cfg.warnings
    });
  } catch (err) {
    sendStructuredError(res, err, req.traceId, "HEALTH");
  }
});

app.get("/api/updater/status", (req, res) => {
  res.json({
    ok: true,
    trace_id: req.traceId,
    updater: getAutoUpdaterStatus()
  });
});

app.post("/api/updater/check", async (req, res) => {
  try {
    const result = await checkForUpdatesNow({ reason: "manual" });
    res.json({
      ...result,
      trace_id: req.traceId
    });
  } catch (err) {
    sendStructuredError(res, err, req.traceId, "UPDATER_CHECK");
  }
});

app.get("/api/keys/status", (req, res) => {
  try {
    res.json({
      ok: true,
      trace_id: req.traceId,
      ...getProviderKeysStatus()
    });
  } catch (err) {
    sendStructuredError(res, err, req.traceId, "KEYS_STATUS");
  }
});

app.put("/api/keys", async (req, res) => {
  try {
    const body = req.body || {};
    const keysStatus = saveProviderApiKeys({
      grok: body.grok_api_key,
      gemini: body.gemini_api_key,
      openai: body.openai_api_key,
      clearProviders: Array.isArray(body.clear_providers) ? body.clear_providers : []
    });

    logger.info(
      "CONFIG",
      `Updated provider API keys via Settings UI (${keysStatus.configured_count}/${keysStatus.total_providers} configured)`,
      {
        configured_count: keysStatus.configured_count,
        providers: Object.fromEntries(
          Object.entries(keysStatus.providers).map(([k, v]) => [k, v.masked_key])
        )
      },
      req.traceId
    );

    const [catalog, credits] = await Promise.all([
      getCatalog({ forceRefresh: true }),
      keysStatus.any_configured
        ? syncAllCredits({ broadcast: true })
        : Promise.resolve(getLatestCreditsSnapshot())
    ]);

    broadcastRealtimeEvent("keys_updated", { keys_status: keysStatus });
    broadcastRealtimeEvent("catalog_synced", { default_provider: catalog.default_provider });

    res.json({
      ok: true,
      trace_id: req.traceId,
      keys_status: keysStatus,
      catalog: {
        default_provider: catalog.default_provider,
        providers: catalog.providers,
        models: catalog.models
      },
      credits
    });
  } catch (err) {
    err.status = 400;
    sendStructuredError(res, err, req.traceId, "KEYS_UPDATE");
  }
});

app.get("/api/config", (req, res) => {
  try {
    const cfg = loadConfig();
    res.json({
      ok: true,
      trace_id: req.traceId,
      raw_toml: cfg.rawToml,
      parsed: {
        server: cfg.server,
        credits: cfg.credits,
        session: cfg.session,
        retry: cfg.retry,
        providers: cfg.providers,
        warnings: cfg.warnings
      }
    });
  } catch (err) {
    sendStructuredError(res, err, req.traceId, "CONFIG_READ");
  }
});

app.put("/api/config", async (req, res) => {
  try {
    const { raw_toml } = req.body || {};
    if (!raw_toml || typeof raw_toml !== "string") {
      return res.status(400).json({
        ok: false,
        error: { message: "raw_toml string is required." }
      });
    }
    const updated = saveRawToml(raw_toml);
    logger.info("CONFIG", "Updated config/hydra.toml from Studio UI", { warnings: updated.warnings }, req.traceId);
    const [catalog, credits] = await Promise.all([
      getCatalog({ forceRefresh: true }),
      syncAllCredits({ broadcast: true })
    ]);
    broadcastRealtimeEvent("catalog_synced", { default_provider: catalog.default_provider });
    res.json({
      ok: true,
      trace_id: req.traceId,
      config: {
        credits: updated.credits,
        session: updated.session,
        retry: updated.retry,
        providers: updated.providers,
        warnings: updated.warnings
      },
      catalog,
      credits
    });
  } catch (err) {
    err.status = 400;
    sendStructuredError(res, err, req.traceId, "CONFIG_WRITE");
  }
});

app.get("/api/models", async (req, res) => {
  try {
    const forceRefresh = req.query.refresh === "1";
    const catalog = await getCatalog({ forceRefresh });
    res.json({
      ok: true,
      trace_id: req.traceId,
      default_provider: catalog.default_provider,
      providers: catalog.providers,
      models: catalog.models
    });
  } catch (err) {
    sendStructuredError(res, err, req.traceId, "CATALOG");
  }
});

app.post("/api/models/refresh", async (req, res) => {
  try {
    const catalog = await getCatalog({ forceRefresh: true });
    broadcastRealtimeEvent("catalog_synced", { default_provider: catalog.default_provider });
    res.json({
      ok: true,
      trace_id: req.traceId,
      default_provider: catalog.default_provider,
      providers: catalog.providers,
      models: catalog.models
    });
  } catch (err) {
    sendStructuredError(res, err, req.traceId, "CATALOG_REFRESH");
  }
});

app.get("/api/credits", async (req, res) => {
  try {
    const shouldRefresh = req.query.refresh === "1" || !getLatestCreditsSnapshot().initialized;
    if (shouldRefresh) {
      await syncAllCredits({ broadcast: req.query.refresh === "1" });
    }
    res.json({
      ok: true,
      trace_id: req.traceId,
      ...getLatestCreditsSnapshot()
    });
  } catch (err) {
    sendStructuredError(res, err, req.traceId, "CREDITS");
  }
});

app.post("/api/credits/refresh", async (req, res) => {
  try {
    await syncAllCredits({ broadcast: true });
    res.json({
      ok: true,
      trace_id: req.traceId,
      ...getLatestCreditsSnapshot()
    });
  } catch (err) {
    sendStructuredError(res, err, req.traceId, "CREDITS_REFRESH");
  }
});

// ============================================================================
// 5. SQLite Conversations, Streaming Multi-Turn Chat & Context Compaction
// ============================================================================
app.get("/api/chats", (req, res) => {
  try {
    const items = listConversations({
      query: req.query.q || "",
      limit: req.query.limit || 150
    });
    res.json({ ok: true, items });
  } catch (err) {
    sendStructuredError(res, err, req.traceId, "CHATS_LIST");
  }
});

app.post("/api/chats", async (req, res) => {
  try {
    const body = req.body || {};
    const catalog = await getCatalog();
    const target = resolveExecutionTarget(
      {
        provider: body.provider,
        model: body.model,
        thinking_level: body.thinking_level,
        thinking_budget: body.thinking_budget
      },
      catalog
    );

    const conv = createConversation({
      id: body.id && isValidChatUid(body.id) ? body.id : generateUuidV7(),
      title: body.title || "New Conversation",
      provider: target.provider,
      model: target.display_model_id,
      thinking_level: target.thinking_level,
      thinking_budget: body.thinking_budget ?? null,
      web_search: Boolean(body.web_search),
      system_prompt: body.system_prompt || "",
      custom_compact_tokens: body.custom_compact_tokens || null
    });

    res.status(201).json({ ok: true, conversation: conv });
  } catch (err) {
    sendStructuredError(res, err, req.traceId, "CHAT_CREATE");
  }
});

app.get("/api/chats/:chatUid", async (req, res) => {
  try {
    const { chatUid } = req.params;
    const conv = getConversationById(chatUid);
    if (!conv) {
      return res.status(404).json({
        ok: false,
        error: { message: `Conversation "${chatUid}" not found.`, type: "not_found" }
      });
    }
    const catalog = await getCatalog();
    const target = resolveExecutionTarget(
      {
        provider: conv.provider,
        model: conv.model,
        thinking_level: conv.thinking_level,
        thinking_budget: conv.thinking_budget
      },
      catalog
    );
    const contextMetrics = computeConversationContextMetrics({
      conversation: conv,
      targetSpec: target
    });

    res.json({
      ok: true,
      conversation: conv,
      context_metrics: contextMetrics
    });
  } catch (err) {
    sendStructuredError(res, err, req.traceId, "CHAT_GET");
  }
});

app.patch("/api/chats/:chatUid", async (req, res) => {
  try {
    const { chatUid } = req.params;
    const updated = updateConversationMeta(chatUid, req.body || {});
    if (!updated) {
      return res.status(404).json({
        ok: false,
        error: { message: `Conversation "${chatUid}" not found.`, type: "not_found" }
      });
    }
    const full = getConversationById(chatUid);
    const catalog = await getCatalog();
    const target = resolveExecutionTarget(
      {
        provider: full.provider,
        model: full.model,
        thinking_level: full.thinking_level,
        thinking_budget: full.thinking_budget
      },
      catalog
    );
    const contextMetrics = computeConversationContextMetrics({
      conversation: full,
      targetSpec: target
    });

    res.json({ ok: true, conversation: updated, context_metrics: contextMetrics });
  } catch (err) {
    sendStructuredError(res, err, req.traceId, "CHAT_UPDATE");
  }
});

app.delete("/api/chats/:chatUid", (req, res) => {
  try {
    const ok = deleteConversation(req.params.chatUid);
    res.json({ ok, deleted: ok });
  } catch (err) {
    sendStructuredError(res, err, req.traceId, "CHAT_DELETE");
  }
});

app.post("/api/chats/:chatUid/fork", (req, res) => {
  try {
    const { up_to_seq = null } = req.body || {};
    const forked = forkConversation(req.params.chatUid, up_to_seq);
    if (!forked) {
      return res.status(404).json({
        ok: false,
        error: { message: "Source conversation not found.", type: "not_found" }
      });
    }
    logger.info("HISTORY", `Forked conversation ${req.params.chatUid} -> ${forked.id}`, {}, req.traceId);
    res.status(201).json({ ok: true, conversation: forked });
  } catch (err) {
    sendStructuredError(res, err, req.traceId, "CHAT_FORK");
  }
});

app.get("/api/chats/:chatUid/export", (req, res) => {
  try {
    const conv = getConversationById(req.params.chatUid);
    if (!conv) {
      return res.status(404).json({ ok: false, error: { message: "Conversation not found." } });
    }
    const fmt = String(req.query.format || "md").toLowerCase();
    const safeSlug = conv.id;

    if (fmt === "json") {
      res.setHeader("Content-Disposition", `attachment; filename="hydra-chat-${safeSlug}.json"`);
      return res.json(conv);
    }

    const lines = [
      `# ${conv.title}`,
      ``,
      `- **Chat UID**: \`${conv.id}\``,
      `- **Created**: ${conv.created_at}`,
      `- **Active Model**: ${conv.provider.toUpperCase()} / \`${conv.model}\` (thinking: \`${conv.thinking_level}\`)`,
      `- **Credits Spent**: ${conv.total_credits_spent.toFixed(4)} CR`,
      ``
    ];
    if (conv.system_prompt) {
      lines.push(`## System Instructions`, ``, conv.system_prompt, ``);
    }
    lines.push(`---`, ``);

    for (const m of conv.messages) {
      const headerTag =
        m.role === "assistant"
          ? `### Assistant (${m.provider || conv.provider} • \`${m.wire_model || m.model || conv.model}\`${m.thinking_level ? ` • ${m.thinking_level}` : ""})`
          : `### User`;
      lines.push(headerTag, ``);
      if (m.reasoning_text) {
        lines.push(`<details><summary>Thinking Trace</summary>\n\n${m.reasoning_text}\n\n</details>`, ``);
      }
      lines.push(m.content || "_(empty)_", ``);
    }

    res.setHeader("Content-Type", "text/markdown; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="hydra-chat-${safeSlug}.md"`);
    res.send(lines.join("\n"));
  } catch (err) {
    sendStructuredError(res, err, req.traceId, "CHAT_EXPORT");
  }
});

app.post("/api/context/estimate", async (req, res) => {
  try {
    const { conversation_id = null, draft = "", provider = null, model = null, system_prompt = null } =
      req.body || {};
    const conv = conversation_id ? getConversationById(conversation_id) : null;
    const catalog = await getCatalog();
    const target = resolveExecutionTarget(
      {
        provider: provider || conv?.provider,
        model: model || conv?.model
      },
      catalog
    );

    const metrics = computeConversationContextMetrics({
      conversation: conv,
      draftText: String(draft || ""),
      systemOverride: typeof system_prompt === "string" ? system_prompt : null,
      targetSpec: target
    });

    res.json({ ok: true, ...metrics });
  } catch (err) {
    sendStructuredError(res, err, req.traceId, "CONTEXT_ESTIMATE");
  }
});

app.post("/api/chats/:chatUid/compact", async (req, res) => {
  try {
    const { chatUid } = req.params;
    const conv = getConversationById(chatUid);
    if (!conv) {
      return res.status(404).json({ ok: false, error: { message: "Conversation not found." } });
    }

    const result = await maybeCompactConversation({
      conversation: conv,
      targetProvider: req.body?.provider || conv.provider,
      targetModel: req.body?.model || conv.model,
      force: req.body?.force !== false,
      traceId: req.traceId
    });

    if (result.compacted && result.compactor_provider) {
      settlePostTurnCredits({
        provider: result.compactor_provider,
        model: result.compactor_model,
        traceId: req.traceId,
        conversationId: chatUid
      }).catch(() => {});
    }

    const refreshed = getConversationById(chatUid);
    const catalog = await getCatalog();
    const target = resolveExecutionTarget(
      { provider: refreshed.provider, model: refreshed.model },
      catalog
    );
    const contextMetrics = computeConversationContextMetrics({
      conversation: refreshed,
      targetSpec: target
    });

    res.json({
      ok: true,
      trace_id: req.traceId,
      ...result,
      conversation: refreshed,
      context_metrics: contextMetrics
    });
  } catch (err) {
    sendStructuredError(res, err, req.traceId, "CHAT_COMPACT");
  }
});

/**
 * Primary Multi-Turn Streaming & Sync Conversation Turn Endpoint (`POST /api/chats/:chatUid/messages`).
 * Supports new turns, `edit_from_seq` (editing a prior user message), and `regenerate_from_seq`.
 */
app.post("/api/chats/:chatUid/messages", async (req, res) => {
  const { chatUid } = req.params;
  if (!isValidChatUid(chatUid)) {
    return res.status(400).json({
      ok: false,
      error: {
        message: `Invalid conversation UID "${chatUid}". Expected 36-char UUID format.`,
        type: "invalid_chat_uid"
      }
    });
  }

  const body = req.body || {};
  const stream = body.stream !== false;
  let promptText = typeof body.prompt === "string" ? body.prompt.trim() : "";

  try {
    const catalog = await getCatalog();
    let existingConv = getConversationById(chatUid);

    // Handle Edit User Turn or Regenerate Assistant Turn
    let skipUserInsert = false;
    if (existingConv && Number.isFinite(Number(body.edit_from_seq))) {
      truncateConversationFromSeq(chatUid, Number(body.edit_from_seq));
      existingConv = getConversationById(chatUid);
    } else if (existingConv && Number.isFinite(Number(body.regenerate_from_seq))) {
      const regenSeq = Number(body.regenerate_from_seq);
      truncateConversationFromSeq(chatUid, regenSeq);
      existingConv = getConversationById(chatUid);
      const lastRemaining = existingConv?.messages?.at(-1);
      if (lastRemaining?.role === "user") {
        skipUserInsert = true;
        promptText = lastRemaining.content;
      }
    }

    if (!promptText && !skipUserInsert) {
      return res.status(400).json({
        ok: false,
        error: { message: "Prompt text is required.", type: "empty_prompt" }
      });
    }

    const target = resolveExecutionTarget(
      {
        provider: body.provider || existingConv?.provider,
        model: body.model || existingConv?.model,
        thinking_level: body.thinking_level ?? existingConv?.thinking_level,
        thinking_budget:
          body.thinking_budget !== undefined ? body.thinking_budget : existingConv?.thinking_budget
      },
      catalog
    );

    const abortController = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) abortController.abort();
    });

    let heartbeatInterval = null;
    const sendSse = (event, payload) => {
      if (!res.writableEnded) {
        res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
      }
    };

    if (stream) {
      res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");
      res.flushHeaders?.();

      // 15s SSE keepalive comment frames prevent socket idle drops during deep xhigh/max thinking
      heartbeatInterval = setInterval(() => {
        if (!res.writableEnded) res.write(`: heartbeat ${Date.now()}\n\n`);
      }, 15_000);
    }

    try {
      // 1. Auto-compact active context if threshold exceeded prior to sending turn
      let compactionResult = null;
      if (existingConv && body.auto_compact !== false) {
        const compCheck = await maybeCompactConversation({
          conversation: existingConv,
          incomingDraft: skipUserInsert ? "" : promptText,
          targetProvider: target.provider,
          targetModel: target.display_model_id,
          force: false,
          signal: abortController.signal,
          onStatus: (st) => {
            if (stream) sendSse("status", st);
          },
          traceId: req.traceId
        });

        if (compCheck.compacted) {
          compactionResult = compCheck;
          existingConv = getConversationById(chatUid);
          if (stream) sendSse("compacted", compCheck);

          if (compCheck.compactor_provider) {
            settlePostTurnCredits({
              provider: compCheck.compactor_provider,
              model: compCheck.compactor_model,
              traceId: req.traceId,
              conversationId: chatUid
            }).catch(() => {});
          }
        }
      }

      // 2. Atomically persist user turn + streaming assistant placeholder in SQLite
      const turn = beginConversationTurn({
        conversationId: chatUid,
        userPrompt: promptText,
        skipUserInsert,
        provider: target.provider,
        model: target.display_model_id,
        wireModel: target.wire_model,
        thinkingLevel: target.thinking_level,
        thinkingBudget: target.thinking_budget,
        webSearch: Boolean(body.web_search ?? existingConv?.web_search),
        systemPrompt: typeof body.system_prompt === "string" ? body.system_prompt : undefined,
        traceId: req.traceId
      });

      const hydratedConv = getConversationById(chatUid);
      const upstreamMessages = buildActiveContextMessages(hydratedConv);

      if (stream) {
        sendSse("turn_started", {
          trace_id: req.traceId,
          conversation: turn.conversation,
          user_message: turn.userMsg,
          assistant_message: turn.assistantMsg
        });
      }

      // 3. Execute unified inference with periodic SQLite streaming checkpoints
      let accText = "";
      let accReasoning = "";
      let lastDbCheckpointAt = Date.now();

      const inferenceResult = await executeUnifiedTextInference(
        {
          provider: target.provider,
          model: target.display_model_id,
          thinking_level: target.thinking_level,
          thinking_budget: target.thinking_budget,
          system: hydratedConv.system_prompt || "",
          input: upstreamMessages,
          web_search: Boolean(body.web_search ?? hydratedConv.web_search),
          temperature: typeof body.temperature === "number" ? body.temperature : null,
          top_p: typeof body.top_p === "number" ? body.top_p : null,
          max_output_tokens: body.max_output_tokens || null,
          max_retries: typeof body.max_retries === "number" ? body.max_retries : undefined,
          stream
        },
        {
          signal: abortController.signal,
          traceId: req.traceId,
          onEvent: (evtName, evtPayload) => {
            if (evtName === "reasoning_delta") {
              accReasoning += evtPayload.delta || "";
            } else if (evtName === "text_delta") {
              accText += evtPayload.delta || "";
            }

            if (
              (evtName === "text_delta" || evtName === "reasoning_delta") &&
              Date.now() - lastDbCheckpointAt >= 1500
            ) {
              lastDbCheckpointAt = Date.now();
              checkpointStreamingMessage(turn.assistantMsg.id, {
                content: accText,
                reasoningText: accReasoning
              });
            }

            if (stream && evtName !== "done") {
              sendSse(evtName, evtPayload);
            }
          }
        }
      );

      // 4. Finalize message in SQLite & anchor visible context tokens
      const finalized = finalizeAssistantTurn({
        conversationId: chatUid,
        messageId: turn.assistantMsg.id,
        status: "completed",
        content: inferenceResult.output_text,
        reasoningText: inferenceResult.reasoning_text,
        model: target.display_model_id,
        wireModel: inferenceResult.wire_model,
        citations: inferenceResult.citations,
        usage: inferenceResult.usage,
        requestPayload: inferenceResult.request_payload,
        ttftMs: inferenceResult.ttft_ms,
        latencyMs: inferenceResult.latency_ms,
        attempts: inferenceResult.attempts
      });

      const refreshedConv = getConversationById(chatUid);
      const contextMetrics = computeConversationContextMetrics({
        conversation: refreshedConv,
        targetSpec: target
      });

      // 5. Trigger real-time credit settlement asynchronously (pushes exact turn cost via /api/events)
      settlePostTurnCredits({
        provider: inferenceResult.provider,
        model: inferenceResult.wire_model,
        traceId: req.traceId,
        conversationId: chatUid,
        messageId: turn.assistantMsg.id
      }).catch(() => {});

      const donePayload = {
        ...inferenceResult,
        trace_id: req.traceId,
        conversation: finalized.conversation,
        assistant_message: finalized.message,
        compaction: compactionResult,
        context_metrics: contextMetrics
      };

      if (stream) {
        sendSse("done", donePayload);
        res.end();
      } else {
        res.json(donePayload);
      }
    } catch (innerErr) {
      // Preserve any partial streamed response if user clicked Stop or upstream dropped mid-stream
      const latestConv = getConversationById(chatUid);
      const activeStreamingMsg = latestConv?.messages?.find((m) => m.status === "streaming");
      const isAbort = abortController.signal.aborted || innerErr.name === "AbortError";

      if (activeStreamingMsg) {
        finalizeAssistantTurn({
          conversationId: chatUid,
          messageId: activeStreamingMsg.id,
          status: isAbort ? "aborted" : "error",
          content: activeStreamingMsg.content || "",
          reasoningText: activeStreamingMsg.reasoning_text || "",
          errorMessage: isAbort ? "Stopped by user" : innerErr.message
        });
      }

      if (isAbort) {
        if (stream && !res.writableEnded) res.end();
        return;
      }
      throw innerErr;
    } finally {
      if (heartbeatInterval) clearInterval(heartbeatInterval);
    }
  } catch (err) {
    if (!stream || !res.headersSent) {
      return sendStructuredError(res, err, req.traceId, "CHAT_TURN");
    }
    logger.error("CHAT_STREAM", `SSE chat stream error: ${err.message}`, { error: err }, req.traceId);
    if (!res.writableEnded) {
      res.write(
        `event: error\ndata: ${JSON.stringify({
          trace_id: req.traceId,
          message: err.message,
          type: err.errorType || "stream_error",
          provider: err.provider || null,
          status: err.status || 502,
          attempts: err.attempts || 1,
          retry_log: err.retryLog || []
        })}\n\n`
      );
      res.end();
    }
  }
});

// ============================================================================
// 6. Single-Shot Prompt & API Workbench (/api/io & /api/workbench/runs)
// ============================================================================
app.post("/api/io", async (req, res) => {
  const body = req.body || {};
  const stream = Boolean(body.stream);
  const runUid = body.run_id && isValidChatUid(body.run_id) ? body.run_id : generateUuidV7();

  try {
    const inferenceOptions = {
      provider: body.provider || null,
      model: body.model || null,
      thinking_level: body.thinking_level ?? body.reasoning_effort ?? null,
      thinking_budget: body.thinking_budget ?? null,
      system: body.system || "",
      input: body.input ?? body.prompt ?? "",
      web_search: Boolean(body.web_search),
      temperature: typeof body.temperature === "number" ? body.temperature : null,
      top_p: typeof body.top_p === "number" ? body.top_p : null,
      max_output_tokens: body.max_output_tokens || null,
      max_retries: typeof body.max_retries === "number" ? body.max_retries : undefined,
      stream
    };

    const promptText =
      typeof inferenceOptions.input === "string"
        ? inferenceOptions.input
        : JSON.stringify(inferenceOptions.input);

    if (!stream) {
      const result = await executeUnifiedTextInference(inferenceOptions, { traceId: req.traceId });
      const savedRun = saveWorkbenchRun({
        id: runUid,
        source: "workbench",
        provider: result.provider,
        model: result.requested_model,
        wire_model: result.wire_model,
        thinking_level: result.thinking_level,
        system_prompt: inferenceOptions.system,
        prompt: promptText,
        output_text: result.output_text,
        reasoning_text: result.reasoning_text,
        citations: result.citations,
        usage: result.usage,
        request_payload: result.request_payload,
        ttft_ms: result.ttft_ms,
        latency_ms: result.latency_ms,
        attempts: result.attempts,
        trace_id: req.traceId
      });

      settlePostTurnCredits({
        provider: result.provider,
        model: result.wire_model,
        traceId: req.traceId,
        workbenchRunId: savedRun.id
      }).catch(() => {});

      return res.json({
        ...result,
        trace_id: req.traceId,
        run_id: savedRun.id
      });
    }

    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();

    const sendSse = (event, payload) => {
      if (!res.writableEnded) {
        res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
      }
    };

    sendSse("trace", { trace_id: req.traceId, run_id: runUid });

    const abortController = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) abortController.abort();
    });

    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(`: heartbeat ${Date.now()}\n\n`);
    }, 15_000);

    try {
      const finalResult = await executeUnifiedTextInference(inferenceOptions, {
        signal: abortController.signal,
        traceId: req.traceId,
        onEvent: (evtName, evtPayload) => {
          if (evtName !== "done") sendSse(evtName, evtPayload);
        }
      });

      const savedRun = saveWorkbenchRun({
        id: runUid,
        source: "workbench",
        provider: finalResult.provider,
        model: finalResult.requested_model,
        wire_model: finalResult.wire_model,
        thinking_level: finalResult.thinking_level,
        system_prompt: inferenceOptions.system,
        prompt: promptText,
        output_text: finalResult.output_text,
        reasoning_text: finalResult.reasoning_text,
        citations: finalResult.citations,
        usage: finalResult.usage,
        request_payload: finalResult.request_payload,
        ttft_ms: finalResult.ttft_ms,
        latency_ms: finalResult.latency_ms,
        attempts: finalResult.attempts,
        trace_id: req.traceId
      });

      settlePostTurnCredits({
        provider: finalResult.provider,
        model: finalResult.wire_model,
        traceId: req.traceId,
        workbenchRunId: savedRun.id
      }).catch(() => {});

      sendSse("done", {
        ...finalResult,
        trace_id: req.traceId,
        run_id: savedRun.id
      });
      res.end();
    } finally {
      clearInterval(heartbeat);
    }
  } catch (err) {
    if (err.name === "AbortError") {
      if (!res.writableEnded) res.end();
      return;
    }
    if (!stream || !res.headersSent) {
      return sendStructuredError(res, err, req.traceId, "WORKBENCH_IO");
    }
    if (!res.writableEnded) {
      res.write(
        `event: error\ndata: ${JSON.stringify({
          trace_id: req.traceId,
          message: err.message,
          type: err.errorType || "stream_error",
          status: err.status || 502,
          attempts: err.attempts || 1,
          retry_log: err.retryLog || []
        })}\n\n`
      );
      res.end();
    }
  }
});

app.get("/api/workbench/runs", (req, res) => {
  res.json({ ok: true, items: listWorkbenchRuns(req.query.limit || 80) });
});

app.get("/api/workbench/runs/:runId", (req, res) => {
  const run = getWorkbenchRunById(req.params.runId);
  if (!run) {
    return res.status(404).json({ ok: false, error: { message: "Workbench run not found." } });
  }
  res.json({ ok: true, run });
});

app.delete("/api/workbench/runs", (req, res) => {
  clearWorkbenchRuns();
  logger.info("HISTORY", "Cleared workbench run history", {}, req.traceId);
  res.json({ ok: true });
});

// ============================================================================
// 7. Background Detailed Log Inspector Endpoints (/api/logs/*)
// ============================================================================
let clientLogBucketCount = 0;
let clientLogWindowStart = Date.now();

app.get("/api/logs", (req, res) => {
  try {
    const events = getRecentLogs({
      limit: req.query.limit || 150,
      level: req.query.level || null,
      category: req.query.category || null,
      traceId: req.query.trace_id || null,
      query: req.query.q || null
    });
    const stats = getLogFileStats();
    const rawTail = req.query.include_raw === "1" ? readHydraLogTail(65536) : undefined;
    res.json({
      ok: true,
      stats,
      events,
      raw_tail: rawTail
    });
  } catch (err) {
    sendStructuredError(res, err, req.traceId, "LOGS_READ");
  }
});

app.get("/api/logs/download", (_req, res) => {
  res.download(HYDRA_LOG_PATH, "hydra-debug.log");
});

app.post("/api/logs/client", (req, res) => {
  const now = Date.now();
  if (now - clientLogWindowStart > 60_000) {
    clientLogWindowStart = now;
    clientLogBucketCount = 0;
  }
  clientLogBucketCount += 1;
  if (clientLogBucketCount > 60) {
    return res.status(429).json({ ok: false, error: { message: "Client log rate limit reached." } });
  }

  const rawSize = JSON.stringify(req.body || {}).length;
  if (rawSize > 16_384) {
    return res.status(413).json({ ok: false, error: { message: "Client log entry exceeds 16KB cap." } });
  }

  const { level = "ERROR", message = "Frontend UI event", details = {} } = req.body || {};
  const fn = level === "WARN" ? logger.warn : level === "INFO" ? logger.info : logger.error;
  fn("CLIENT_UI", String(message).slice(0, 1000), details, req.traceId);
  res.json({ ok: true, trace_id: req.traceId });
});

app.delete("/api/logs", (_req, res) => {
  clearHydraLogs();
  res.json({ ok: true });
});

// ============================================================================
// 8. Local Cross-Provider OpenAI-Compatible SDK Gateway (/v1/* on :3026)
// ============================================================================
app.get("/v1/models", async (req, res) => {
  try {
    const catalog = await getCatalog();
    const includeOffline = req.query.include_offline === "1";
    const items = [];
    const seen = new Set();

    for (const m of Object.values(catalog.wire_models_by_id)) {
      if (!includeOffline && !m.live_available) continue;
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      items.push({
        id: m.id,
        object: "model",
        owned_by: `hydra-${m.provider}`,
        provider: m.provider,
        display_name: m.name,
        context_window: m.context_window,
        max_output_tokens: m.max_output_tokens,
        thinking_levels: m.thinking_levels,
        default_thinking: m.default_thinking,
        live_available: m.live_available
      });
    }

    res.json({ object: "list", data: items });
  } catch (err) {
    sendStructuredError(res, err, req.traceId, "V1_MODELS");
  }
});

app.post("/v1/responses", async (req, res) => {
  try {
    await handleResponsesCompat(req, res);
  } catch (err) {
    sendStructuredError(res, err, req.traceId, "SDK_RESPONSES");
  }
});

app.post("/v1/chat/completions", async (req, res) => {
  try {
    await handleChatCompletionsCompat(req, res);
  } catch (err) {
    sendStructuredError(res, err, req.traceId, "SDK_CHAT_COMPLETIONS");
  }
});

// ============================================================================
// 9. API 404 Boundary & Client-Side SPA Routing Fallback
// ============================================================================
app.get("/favicon.ico", (_req, res) => {
  res.redirect(302, "/assets/hydra-logo.svg");
});

app.use(["/api", "/v1"], (req, res) => {
  res.status(404).json({
    ok: false,
    trace_id: req.traceId,
    error: {
      message: `API endpoint not found: ${req.method} ${req.originalUrl}`,
      type: "not_found",
      status: 404
    }
  });
});

const STATIC_EXT_RE =
  /\.(?:js|mjs|cjs|css|map|json|png|jpe?g|webp|gif|svg|ico|woff2?|ttf|eot|otf|txt|xml|pdf|zip)$/i;

app.get("*", (req, res) => {
  if (
    req.path.startsWith("/css/") ||
    req.path.startsWith("/js/") ||
    req.path.startsWith("/assets/") ||
    STATIC_EXT_RE.test(req.path)
  ) {
    return res.status(404).type("text/plain").send(`Static asset not found: ${req.path}`);
  }

  // Serve SPA shell for all client-side routes (/new, /c/:chatUid, /workbench, /models, /credits, /logs, /settings)
  res.setHeader("Cache-Control", "no-cache");
  res.sendFile(path.join(PUBLIC_DIR, "index.html"));
});

// ============================================================================
// 10. Fixed Port 3026 & Explicit 127.0.0.1 Socket Startup
// ============================================================================
const server = http.createServer(app);

function triggerGracefulUpdateRestart() {
  if (restartingForUpdate) return;
  restartingForUpdate = true;

  stopAutoUpdater();
  closeAllRealtimeSubscribers();

  let exited = false;
  const finishExit = () => {
    if (exited) return;
    exited = true;

    closeDatabase();
    flushLogsSync();

    if (process.env.HYDRA_SUPERVISED === "1") {
      process.exit(UPDATE_RESTART_EXIT_CODE);
      return;
    }

    // Unsupervised fallback: spawn detached replacement after socket is closed
    try {
      const child = spawn(process.execPath, ["--no-warnings", SERVER_FILE_PATH], {
        cwd: PROJECT_ROOT,
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env: process.env
      });
      child.unref();
    } catch (err) {
      logger.error("UPDATER", `Failed spawning unsupervised replacement: ${err.message}`);
    }
    process.exit(0);
  };

  const hardFallback = setTimeout(finishExit, 1800);
  hardFallback.unref?.();

  try {
    server.close(() => {
      clearTimeout(hardFallback);
      finishExit();
    });
    server.closeAllConnections?.();
  } catch {
    clearTimeout(hardFallback);
    finishExit();
  }
}

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    logger.error(
      "STARTUP",
      `FATAL: Fixed port ${FIXED_PORT} on ${FIXED_HOST} is already in use! Refusing to bind another port.`,
      { host: FIXED_HOST, port: FIXED_PORT, code: err.code }
    );
    console.error(
      `\n[FATAL] Port ${FIXED_PORT} on ${FIXED_HOST} is already in use. Stop the conflicting process first.\n`
    );
    flushLogsSync();
    process.exit(1);
  }
  logger.error("STARTUP", `Server socket error: ${err.message}`, { error: err });
  flushLogsSync();
  process.exit(1);
});

server.listen(FIXED_PORT, FIXED_HOST, async () => {
  const cfg = loadConfig();
  const logStats = getLogFileStats();
  const dbStats = getDatabaseStats();
  const providersList = Object.values(cfg.providers);

  logger.info(
    "STARTUP",
    `Hydra started strictly on http://${FIXED_HOST}:${FIXED_PORT}`,
    {
      node_version: process.version,
      pid: process.pid,
      platform: process.platform,
      host: FIXED_HOST,
      port: FIXED_PORT,
      providers: providersList.map((p) => ({
        id: p.id,
        base_url: p.base_url,
        has_api_key: p.has_api_key,
        masked_key: p.masked_key
      })),
      database: dbStats,
      hydra_log_path: logStats.hydra_log_path
    }
  );

  printStartupBanner({
    host: FIXED_HOST,
    port: FIXED_PORT,
    providers: providersList,
    logPath: logStats.hydra_log_path,
    bufferedEvents: logStats.buffered_events
  });

  // Pre-warm multi-provider catalog & initial Credit balance in parallel
  Promise.all([
    getCatalog({ forceRefresh: true }),
    syncAllCredits({ broadcast: true, recordInitialLedger: true })
  ]).catch((e) => {
    logger.warn("STARTUP", `Background startup warm-up warning: ${e.message}`);
  });

  // Start background Git auto-updater
  startAutoUpdater({
    getActiveWorkCount: () => activeWorkCount,
    onRestartRequested: () => triggerGracefulUpdateRestart()
  }).catch((e) => {
    logger.warn("UPDATER", `Failed starting background auto-updater: ${e.message}`);
  });
});
