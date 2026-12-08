import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..");

export const LOGS_DIR = path.join(PROJECT_ROOT, "logs");
export const HYDRA_LOG_PATH = path.join(LOGS_DIR, "hydra.log");
export const EVENTS_JSONL_PATH = path.join(LOGS_DIR, "events.jsonl");

const MAX_LOG_BYTES = 25 * 1024 * 1024; // 25 MB x 3 rotation
const MAX_ROTATED_BACKUPS = 3;
const IN_MEMORY_RING_SIZE = 350;

const recentEventsRing = [];
const registeredSecrets = new Map(); // rawSecret -> maskedFingerprint
const recentConsoleErrorTraces = new Map();

let hydraStream = null;
let eventsStream = null;
let hydraBytes = 0;
let eventsBytes = 0;
let rotatingHydra = false;
let rotatingEvents = false;

const SECRET_KEY_NAME_RE = /(?:api[-_]?key|authorization|x-goog-api-key|secret|token|password|credential)/i;
const INLINE_TOKEN_RE = /\b(Bearer\s+)?(sk-[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{20,})\b/g;

const USE_COLOR =
  process.env.NO_COLOR === undefined &&
  process.env.FORCE_COLOR !== "0" &&
  process.env.TERM !== "dumb";

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[90m",
  white: "\x1b[97m",
  slate: "\x1b[38;5;248m",
  cyan: "\x1b[96m",
  sky: "\x1b[38;5;117m",
  blue: "\x1b[94m",
  indigo: "\x1b[38;5;141m",
  teal: "\x1b[38;5;49m",
  emerald: "\x1b[92m",
  magenta: "\x1b[95m",
  violet: "\x1b[38;5;183m",
  trace: "\x1b[38;5;103m",
  amber: "\x1b[93m",
  gold: "\x1b[38;5;221m",
  red: "\x1b[91m"
};

function paint(colorCode, text) {
  if (!USE_COLOR || !colorCode) return String(text);
  return `${colorCode}${text}${ANSI.reset}`;
}

export function maskSecretValue(secret) {
  if (!secret || typeof secret !== "string") return "(missing)";
  const clean = secret.replace(/^Bearer\s+/i, "").trim();
  if (!clean) return "(missing)";
  if (clean.length <= 10) return "****";
  return `${clean.slice(0, 7)}...${clean.slice(-4)}`;
}

/**
 * Registers runtime API keys at boot so any exact substring appearance anywhere
 * in URLs, headers, error payloads, or logs is scrubbed before hitting disk or RAM.
 */
export function registerSecretForScrubbing(secret) {
  if (!secret || typeof secret !== "string") return;
  const trimmed = secret.trim();
  if (trimmed.length < 8) return;
  registeredSecrets.set(trimmed, maskSecretValue(trimmed));
}

function scrubStringSecrets(rawStr) {
  let str = rawStr;
  for (const [secret, masked] of registeredSecrets.entries()) {
    if (str.includes(secret)) {
      str = str.split(secret).join(masked);
    }
  }
  str = str.replace(INLINE_TOKEN_RE, (_full, bearerPrefix, tok) => {
    return `${bearerPrefix || ""}${maskSecretValue(tok)}`;
  });
  return str;
}

export function sanitizeForLog(value, depth = 0) {
  if (depth > 8) return "[MaxDepth]";
  if (value === null || value === undefined) return value;

  if (typeof value === "string") {
    const scrubbed = scrubStringSecrets(value);
    if (scrubbed.length > 14000) {
      return `${scrubbed.slice(0, 14000)}... [truncated ${scrubbed.length - 14000} chars]`;
    }
    return scrubbed;
  }

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeForLog(item, depth + 1));
  }

  if (typeof value === "object") {
    if (value instanceof Error) {
      return {
        name: value.name,
        message: scrubStringSecrets(value.message || ""),
        status: value.status,
        errorType: value.errorType,
        cause: value.cause ? scrubStringSecrets(String(value.cause)) : undefined,
        stack: value.stack ? scrubStringSecrets(value.stack) : undefined
      };
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEY_NAME_RE.test(k) && typeof v === "string") {
        const hasBearer = /^Bearer\s+/i.test(v.trim());
        out[k] = `${hasBearer ? "Bearer " : ""}${maskSecretValue(v)}`;
      } else {
        out[k] = sanitizeForLog(v, depth + 1);
      }
    }
    return out;
  }

  return value;
}

export function extractInterestingHeaders(headers) {
  if (!headers) return {};
  const interesting = [
    "content-type",
    "content-length",
    "server",
    "cf-ray",
    "x-request-id",
    "x-ratelimit-remaining",
    "x-ratelimit-reset",
    "retry-after",
    "date"
  ];
  const out = {};
  if (typeof headers.get === "function") {
    for (const key of interesting) {
      const val = headers.get(key);
      if (val) out[key] = scrubStringSecrets(val);
    }
  } else if (typeof headers === "object") {
    for (const [k, v] of Object.entries(headers)) {
      if (interesting.includes(k.toLowerCase()) && v != null) {
        out[k.toLowerCase()] = scrubStringSecrets(String(v));
      }
    }
  }
  return out;
}

function ensureLogsDir() {
  if (!fs.existsSync(LOGS_DIR)) {
    fs.mkdirSync(LOGS_DIR, { recursive: true });
  }
}

function initStreamsIfNeeded() {
  ensureLogsDir();
  if (!hydraStream) {
    hydraBytes = fs.existsSync(HYDRA_LOG_PATH) ? fs.statSync(HYDRA_LOG_PATH).size : 0;
    hydraStream = fs.createWriteStream(HYDRA_LOG_PATH, { flags: "a", encoding: "utf8" });
    hydraStream.on("error", (e) => console.error("[Hydra Logger Stream Error]:", e.message));
  }
  if (!eventsStream) {
    eventsBytes = fs.existsSync(EVENTS_JSONL_PATH) ? fs.statSync(EVENTS_JSONL_PATH).size : 0;
    eventsStream = fs.createWriteStream(EVENTS_JSONL_PATH, { flags: "a", encoding: "utf8" });
    eventsStream.on("error", (e) => console.error("[Hydra Events Stream Error]:", e.message));
  }
}

function rotateStreamFile(filePath, type) {
  if (type === "hydra" && rotatingHydra) return;
  if (type === "events" && rotatingEvents) return;

  if (type === "hydra") rotatingHydra = true;
  else rotatingEvents = true;

  const activeStream = type === "hydra" ? hydraStream : eventsStream;
  if (type === "hydra") hydraStream = null;
  else eventsStream = null;

  const finishRotate = () => {
    try {
      for (let i = MAX_ROTATED_BACKUPS; i >= 1; i--) {
        const src = i === 1 ? filePath : `${filePath}.${i - 1}`;
        const dst = `${filePath}.${i}`;
        if (fs.existsSync(src)) {
          if (fs.existsSync(dst)) fs.unlinkSync(dst);
          fs.renameSync(src, dst);
        }
      }
    } catch {
      // ignore non-fatal rotation error
    } finally {
      if (type === "hydra") {
        hydraBytes = 0;
        rotatingHydra = false;
      } else {
        eventsBytes = 0;
        rotatingEvents = false;
      }
      initStreamsIfNeeded();
    }
  };

  if (activeStream) {
    activeStream.end(finishRotate);
  } else {
    finishRotate();
  }
}

function hydrateRecentEventsFromDisk(maxReadBytes = 512 * 1024) {
  try {
    if (!fs.existsSync(EVENTS_JSONL_PATH)) return;
    const stats = fs.statSync(EVENTS_JSONL_PATH);
    if (stats.size === 0) return;

    const readSize = Math.min(stats.size, maxReadBytes);
    const startOffset = Math.max(0, stats.size - readSize);
    const fd = fs.openSync(EVENTS_JSONL_PATH, "r");
    let rawChunk = "";
    try {
      const buf = Buffer.alloc(readSize);
      fs.readSync(fd, buf, 0, readSize, startOffset);
      rawChunk = buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }

    if (startOffset > 0) {
      const firstNl = rawChunk.indexOf("\n");
      rawChunk = firstNl !== -1 ? rawChunk.slice(firstNl + 1) : "";
    }

    const lines = rawChunk.split(/\r?\n/).filter(Boolean);
    const parsed = [];
    for (const line of lines) {
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj === "object" && obj.timestamp && obj.level) {
          parsed.push(obj);
        }
      } catch {
        // skip partial line
      }
    }
    recentEventsRing.length = 0;
    recentEventsRing.push(...parsed.slice(-IN_MEMORY_RING_SIZE));
  } catch {
    // ignore startup hydration error
  }
}

hydrateRecentEventsFromDisk();

function formatTimeHMS(isoStr) {
  const d = isoStr ? new Date(isoStr) : new Date();
  return [d.getHours(), d.getMinutes(), d.getSeconds()]
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
}

function formatDurationHuman(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return "";
  if (n >= 1000) return `${(n / 1000).toFixed(2)}s`;
  return `${Math.round(n)}ms`;
}

function shortTrace(traceId) {
  if (!traceId || typeof traceId !== "string") return paint(ANSI.dim, "  ----  ");
  const tail = traceId.split("_").at(-1) || traceId;
  return paint(ANSI.trace, `#${tail.slice(-6).padEnd(6)}`);
}

function getBadgeStyle(category) {
  const cat = String(category || "APP").toUpperCase();
  if (cat === "STARTUP" || cat === "PROCESS") return { label: "HYDRA", color: `${ANSI.bold}${ANSI.emerald}` };
  if (cat.startsWith("CATALOG")) return { label: "CATALOG", color: ANSI.blue };
  if (cat.includes("GEMINI")) return { label: "GEMINI", color: ANSI.indigo };
  if (cat.includes("OPENAI") || cat.includes("GPT")) return { label: "OPENAI", color: ANSI.emerald };
  if (cat.includes("GROK")) return { label: "GROK", color: ANSI.cyan };
  if (cat.includes("SDK")) return { label: "SDK-V1", color: ANSI.violet };
  if (cat.includes("CREDIT")) return { label: "CREDITS", color: ANSI.gold };
  if (cat.includes("COMPACT")) return { label: "COMPACT", color: ANSI.teal };
  if (cat.includes("CHAT") || cat.includes("HISTORY")) return { label: "HISTORY", color: ANSI.sky };
  if (cat === "SECURITY") return { label: "SECURITY", color: `${ANSI.bold}${ANSI.red}` };
  if (cat === "CLIENT_UI") return { label: "UI-LOG", color: ANSI.magenta };
  if (cat.startsWith("HTTP")) return { label: "HTTP", color: ANSI.amber };
  return { label: cat.slice(0, 8), color: ANSI.slate };
}

function rememberErrorTrace(traceId) {
  if (!traceId) return;
  recentConsoleErrorTraces.set(traceId, Date.now());
  if (recentConsoleErrorTraces.size > 100) {
    recentConsoleErrorTraces.delete(recentConsoleErrorTraces.keys().next().value);
  }
}

function hasRecentErrorTrace(traceId) {
  if (!traceId || !recentConsoleErrorTraces.has(traceId)) return false;
  return Date.now() - recentConsoleErrorTraces.get(traceId) < 15_000;
}

function formatConsoleLine(entry) {
  const { category, level, message, details = {}, trace_id: traceId } = entry;
  const timeCol = paint(ANSI.dim, formatTimeHMS(entry.timestamp));
  const { label, color } = getBadgeStyle(category);
  const badgeCol = paint(`${ANSI.bold}${color}`, label.padEnd(8));
  const traceCol = shortTrace(traceId);
  const dot = paint(ANSI.dim, " • ");

  if (category === "HTTP_IN") return null;
  if (category === "HTTP_OUT") {
    const st = Number(details.status) || 200;
    if (st < 400 || hasRecentErrorTrace(traceId)) return null;
    const stColor = st >= 500 ? ANSI.red : ANSI.amber;
    return `${timeCol}  ${paint(stColor, "⚠")} ${badgeCol}  ${traceCol}  ${paint(stColor, message)}`;
  }
  if (category === "STARTUP" && level === "INFO") return null;

  if (level === "DEBUG") {
    if (details.outbound_start) {
      const mdl = paint(`${ANSI.bold}${ANSI.white}`, details.model || "model");
      const mode = paint(ANSI.cyan, details.stream ? "SSE" : "sync");
      const thk = details.thinking ? `${dot}${paint(ANSI.violet, `think=${details.thinking}`)}` : "";
      return `${timeCol}  ${paint(ANSI.blue, "▶")} ${badgeCol}  ${traceCol}  ${mdl}${dot}${mode}${thk}`;
    }
    return null;
  }

  if (level === "INFO" && details.inference_complete) {
    const mdl = paint(`${ANSI.bold}${ANSI.white}`, details.model || "model");
    const parts = [mdl];
    if (typeof details.output_chars === "number") {
      const rStr = details.reasoning_chars ? ` (+${details.reasoning_chars} think)` : "";
      parts.push(paint(ANSI.slate, `${details.output_chars.toLocaleString()} chars${rStr}`));
    }
    if (details.usage?.total_tokens) {
      parts.push(paint(ANSI.cyan, `${details.usage.total_tokens.toLocaleString()} tok`));
    }
    if (details.ttft_ms) {
      parts.push(paint(ANSI.dim, `TTFT ${formatDurationHuman(details.ttft_ms)}`));
    }
    parts.push(paint(ANSI.dim, formatDurationHuman(details.latency_ms)));
    return `${timeCol}  ${paint(ANSI.emerald, "✔")} ${badgeCol}  ${traceCol}  ${parts.join(dot)}`;
  }

  if (level === "WARN") {
    if (details.will_retry && details.next_delay_ms) {
      const waitSec = (details.next_delay_ms / 1000).toFixed(1);
      const code = details.status ? `HTTP ${details.status} ` : "";
      const shortMsg = String(details.error_message || message).slice(0, 88);
      return `${timeCol}  ${paint(ANSI.amber, "↻")} ${badgeCol}  ${traceCol}  ${paint(ANSI.amber, `${code}${details.error_type || "retry"}`)}: ${paint(ANSI.slate, shortMsg)} → ${paint(`${ANSI.bold}${ANSI.amber}`, `retry in ${waitSec}s`)}`;
    }
    return `${timeCol}  ${paint(ANSI.amber, "⚠")} ${badgeCol}  ${traceCol}  ${paint(ANSI.amber, message)}`;
  }

  if (level === "ERROR") {
    if (message.startsWith("Request failed with HTTP ") && hasRecentErrorTrace(traceId)) {
      return null;
    }
    rememberErrorTrace(traceId);
    const code = details.status ? `HTTP ${details.status} ` : "";
    return `${timeCol}  ${paint(ANSI.red, "✖")} ${badgeCol}  ${traceCol}  ${paint(`${ANSI.bold}${ANSI.red}`, code)}${paint(ANSI.red, details.error_message || message)}`;
  }

  if (level === "INFO") {
    return `${timeCol}  ${paint(ANSI.emerald, "✔")} ${badgeCol}  ${traceCol}  ${paint(ANSI.slate, message)}`;
  }

  return null;
}

export function writeLog(level, category, message, meta = {}, traceId = null) {
  initStreamsIfNeeded();
  const timestamp = new Date().toISOString();
  const safeMessage = scrubStringSecrets(String(message || ""));
  const safeMeta = sanitizeForLog(meta);

  const entry = {
    timestamp,
    level: String(level || "INFO").toUpperCase(),
    category: String(category || "APP"),
    trace_id: traceId || safeMeta?.traceId || null,
    message: safeMessage,
    ...(safeMeta && Object.keys(safeMeta).length > 0 ? { details: safeMeta } : {})
  };

  recentEventsRing.push(entry);
  if (recentEventsRing.length > IN_MEMORY_RING_SIZE) {
    recentEventsRing.shift();
  }

  const traceTag = entry.trace_id ? ` [${entry.trace_id}]` : "";
  let humanBlock = `[${timestamp}] [${entry.level.padEnd(5)}] [${entry.category}]${traceTag} ${entry.message}`;
  if (entry.details) {
    try {
      humanBlock += `\n  DETAILS: ${JSON.stringify(entry.details, null, 2).replace(/\n/g, "\n  ")}`;
    } catch {
      humanBlock += `\n  DETAILS: [Unserializable]`;
    }
  }
  humanBlock += "\n";

  const jsonLine = `${JSON.stringify(entry)}\n`;

  if (hydraStream && !rotatingHydra) {
    hydraBytes += Buffer.byteLength(humanBlock, "utf8");
    hydraStream.write(humanBlock);
    if (hydraBytes >= MAX_LOG_BYTES) {
      rotateStreamFile(HYDRA_LOG_PATH, "hydra");
    }
  }

  if (eventsStream && !rotatingEvents) {
    eventsBytes += Buffer.byteLength(jsonLine, "utf8");
    eventsStream.write(jsonLine);
    if (eventsBytes >= MAX_LOG_BYTES) {
      rotateStreamFile(EVENTS_JSONL_PATH, "events");
    }
  }

  const consoleLine = formatConsoleLine(entry);
  if (consoleLine) {
    if (entry.level === "ERROR") console.error(consoleLine);
    else if (entry.level === "WARN") console.warn(consoleLine);
    else console.log(consoleLine);
  }

  return entry;
}

export const logger = {
  debug: (cat, msg, meta = {}, traceId = null) => writeLog("DEBUG", cat, msg, meta, traceId),
  info: (cat, msg, meta = {}, traceId = null) => writeLog("INFO", cat, msg, meta, traceId),
  warn: (cat, msg, meta = {}, traceId = null) => writeLog("WARN", cat, msg, meta, traceId),
  error: (cat, msg, meta = {}, traceId = null) => writeLog("ERROR", cat, msg, meta, traceId)
};

export function flushLogsSync() {
  try {
    if (hydraStream) hydraStream.end();
    if (eventsStream) eventsStream.end();
  } catch {
    // ignore
  }
}

export function getRecentLogs({
  limit = 150,
  level = null,
  category = null,
  traceId = null,
  query = null
} = {}) {
  let list = [...recentEventsRing];
  if (level && level.toUpperCase() !== "ALL") {
    const targetLvl = level.toUpperCase();
    list = list.filter((e) => e.level === targetLvl);
  }
  if (category && category.toUpperCase() !== "ALL") {
    const catNeedle = category.toLowerCase();
    list = list.filter((e) => (e.category || "").toLowerCase().includes(catNeedle));
  }
  if (traceId && String(traceId).trim()) {
    const tNeedle = String(traceId).trim().toLowerCase();
    list = list.filter((e) => (e.trace_id || "").toLowerCase().includes(tNeedle));
  }
  if (query && String(query).trim()) {
    const q = String(query).trim().toLowerCase();
    list = list.filter(
      (e) =>
        (e.trace_id && e.trace_id.toLowerCase().includes(q)) ||
        (e.category && e.category.toLowerCase().includes(q)) ||
        (e.message && e.message.toLowerCase().includes(q)) ||
        (e.details && JSON.stringify(e.details).toLowerCase().includes(q))
    );
  }
  const cap = Math.max(1, Math.min(IN_MEMORY_RING_SIZE, Number(limit) || 150));
  return list.slice(-cap).reverse();
}

export function readHydraLogTail(maxBytes = 65536) {
  ensureLogsDir();
  if (!fs.existsSync(HYDRA_LOG_PATH)) return "";
  const stats = fs.statSync(HYDRA_LOG_PATH);
  const readSize = Math.min(stats.size, maxBytes);
  const startOffset = Math.max(0, stats.size - readSize);
  const fd = fs.openSync(HYDRA_LOG_PATH, "r");
  try {
    const buf = Buffer.alloc(readSize);
    fs.readSync(fd, buf, 0, readSize, startOffset);
    return scrubStringSecrets(buf.toString("utf8"));
  } finally {
    fs.closeSync(fd);
  }
}

export function getLogFileStats() {
  ensureLogsDir();
  const hSize = fs.existsSync(HYDRA_LOG_PATH) ? fs.statSync(HYDRA_LOG_PATH).size : 0;
  const eSize = fs.existsSync(EVENTS_JSONL_PATH) ? fs.statSync(EVENTS_JSONL_PATH).size : 0;
  return {
    hydra_log_path: HYDRA_LOG_PATH,
    events_jsonl_path: EVENTS_JSONL_PATH,
    hydra_log_bytes: hSize,
    events_jsonl_bytes: eSize,
    buffered_events: recentEventsRing.length
  };
}

export function clearHydraLogs() {
  ensureLogsDir();
  recentEventsRing.length = 0;
  if (hydraStream) {
    hydraStream.end();
    hydraStream = null;
  }
  if (eventsStream) {
    eventsStream.end();
    eventsStream = null;
  }
  fs.writeFileSync(HYDRA_LOG_PATH, "", "utf8");
  fs.writeFileSync(EVENTS_JSONL_PATH, "", "utf8");
  hydraBytes = 0;
  eventsBytes = 0;
  initStreamsIfNeeded();
  logger.info("LOGGER", "Hydra background log files cleared by user action.");
}

export function printStartupBanner({ host, port, providers, logPath, bufferedEvents }) {
  const border = paint(ANSI.dim, "─".repeat(72));
  const title = `${paint(`${ANSI.bold}${ANSI.cyan}`, "HYDRA")} ${paint(ANSI.slate, "Multi-Head Text AI Studio")} ${paint(ANSI.dim, "•")} ${paint(`${ANSI.bold}${ANSI.emerald}`, `http://${host}:${port}`)}`;
  const providerSummary = providers
    .map((p) => {
      const kColor = p.has_api_key ? ANSI.emerald : ANSI.red;
      return `${paint(ANSI.white, p.name)} ${paint(kColor, `(${p.masked_key})`)}`;
    })
    .join(paint(ANSI.dim, "  •  "));

  console.log(
    [
      border,
      `  ${title}`,
      `  ${paint(ANSI.dim, "Security  :")} ${paint(ANSI.emerald, "Strict Loopback 127.0.0.1 Only")} ${paint(ANSI.dim, "(Host + Origin + Sec-Fetch-Site + CSP)")}`,
      `  ${paint(ANSI.dim, "Providers :")} ${providerSummary}`,
      `  ${paint(ANSI.dim, "Logs      :")} ${paint(ANSI.slate, logPath)} ${paint(ANSI.dim, `(${bufferedEvents} events hydrated)`)}`,
      border
    ].join("\n")
  );
}
