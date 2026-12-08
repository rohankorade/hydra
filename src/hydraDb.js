import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DATA_DIR } from "./configLoader.js";
import { generateUuidV7, isValidChatUid } from "./uid.js";
import { broadcastRealtimeEvent } from "./realtimeBus.js";
import { logger } from "./debugLogger.js";

export const SQLITE_DB_PATH = path.join(DATA_DIR, "hydra.sqlite");

let dbInstance = null;

function safeJsonParse(raw, fallback) {
  if (!raw || typeof raw !== "string") return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function deriveTitleFromPrompt(promptText = "") {
  const cleaned = String(promptText || "")
    .replace(/```[\s\S]*?```/g, " [code] ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "New Conversation";
  if (cleaned.length <= 58) return cleaned;
  return `${cleaned.slice(0, 56).trim()}…`;
}

export function getDb() {
  if (dbInstance) return dbInstance;

  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }

  const db = new DatabaseSync(SQLITE_DB_PATH);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    PRAGMA temp_store = MEMORY;
    PRAGMA cache_size = -16000;

    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      pinned INTEGER NOT NULL DEFAULT 0,
      provider TEXT NOT NULL DEFAULT 'grok',
      model TEXT NOT NULL DEFAULT 'grok-4.7',
      thinking_level TEXT NOT NULL DEFAULT 'high',
      thinking_budget INTEGER,
      web_search INTEGER NOT NULL DEFAULT 0,
      system_prompt TEXT NOT NULL DEFAULT '',
      custom_compact_tokens INTEGER,
      active_checkpoint_id TEXT,
      anchored_context_tokens INTEGER NOT NULL DEFAULT 0,
      message_count INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      total_credits_spent REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_conversations_updated
      ON conversations(pinned DESC, updated_at DESC);

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      reasoning_text TEXT NOT NULL DEFAULT '',
      provider TEXT,
      model TEXT,
      wire_model TEXT,
      thinking_level TEXT,
      citations_json TEXT NOT NULL DEFAULT '[]',
      usage_json TEXT,
      request_payload_json TEXT,
      ttft_ms INTEGER,
      latency_ms INTEGER,
      attempts INTEGER NOT NULL DEFAULT 1,
      credits_spent REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'completed',
      error_message TEXT,
      trace_id TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_messages_conv_seq
      ON messages(conversation_id, seq ASC);

    CREATE TABLE IF NOT EXISTS checkpoints (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      covers_up_to_seq INTEGER NOT NULL,
      covers_up_to_msg_id TEXT NOT NULL,
      covered_count INTEGER NOT NULL,
      summary_text TEXT NOT NULL,
      summary_tokens INTEGER NOT NULL,
      before_tokens INTEGER NOT NULL,
      after_tokens INTEGER NOT NULL,
      compactor_provider TEXT,
      compactor_model TEXT,
      credits_spent REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_checkpoints_conv
      ON checkpoints(conversation_id, covers_up_to_seq DESC);

    CREATE TABLE IF NOT EXISTS workbench_runs (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL DEFAULT 'workbench',
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      wire_model TEXT NOT NULL,
      thinking_level TEXT,
      system_prompt TEXT NOT NULL DEFAULT '',
      prompt TEXT NOT NULL,
      output_text TEXT NOT NULL DEFAULT '',
      reasoning_text TEXT NOT NULL DEFAULT '',
      citations_json TEXT NOT NULL DEFAULT '[]',
      usage_json TEXT,
      request_payload_json TEXT,
      ttft_ms INTEGER,
      latency_ms INTEGER,
      attempts INTEGER NOT NULL DEFAULT 1,
      credits_spent REAL NOT NULL DEFAULT 0,
      trace_id TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_workbench_created
      ON workbench_runs(created_at DESC);

    CREATE TABLE IF NOT EXISTS credit_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      balance_credits REAL NOT NULL,
      raw_balance REAL NOT NULL,
      unit TEXT NOT NULL,
      delta_credits REAL NOT NULL DEFAULT 0,
      provider TEXT,
      model TEXT,
      trace_id TEXT,
      conversation_id TEXT,
      message_id TEXT,
      recorded_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_credit_ledger_time
      ON credit_ledger(recorded_at DESC);

    CREATE VIRTUAL TABLE IF NOT EXISTS chat_search_fts USING fts5(
      conversation_id UNINDEXED,
      entry_id UNINDEXED,
      entry_type UNINDEXED,
      text_body
    );
  `);

  // Recover any interrupted `streaming` messages from a prior sudden process kill
  db.exec(`
    UPDATE messages
    SET status = 'aborted', error_message = COALESCE(error_message, 'Interrupted by server restart')
    WHERE status = 'streaming';
  `);

  dbInstance = db;
  logger.info("DATABASE", `Initialized SQLite WAL + FTS5 database at ${SQLITE_DB_PATH}`);
  return dbInstance;
}

export function withTransaction(fn) {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn(db);
    db.exec("COMMIT");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore rollback failure
    }
    throw err;
  }
}

function hydrateConversationRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    title: row.title,
    pinned: Boolean(row.pinned),
    provider: row.provider,
    model: row.model,
    thinking_level: row.thinking_level,
    thinking_budget: row.thinking_budget ?? null,
    web_search: Boolean(row.web_search),
    system_prompt: row.system_prompt || "",
    custom_compact_tokens: row.custom_compact_tokens ?? null,
    active_checkpoint_id: row.active_checkpoint_id || null,
    anchored_context_tokens: Number(row.anchored_context_tokens) || 0,
    message_count: Number(row.message_count) || 0,
    total_tokens: Number(row.total_tokens) || 0,
    total_credits_spent: Number(row.total_credits_spent) || 0,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

function hydrateMessageRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    conversation_id: row.conversation_id,
    seq: Number(row.seq),
    role: row.role,
    content: row.content || "",
    reasoning_text: row.reasoning_text || "",
    provider: row.provider || null,
    model: row.model || null,
    wire_model: row.wire_model || null,
    thinking_level: row.thinking_level || null,
    citations: safeJsonParse(row.citations_json, []),
    usage: safeJsonParse(row.usage_json, null),
    request_payload: safeJsonParse(row.request_payload_json, null),
    ttft_ms: row.ttft_ms ?? null,
    latency_ms: row.latency_ms ?? null,
    attempts: Number(row.attempts) || 1,
    credits_spent: Number(row.credits_spent) || 0,
    status: row.status || "completed",
    error_message: row.error_message || null,
    trace_id: row.trace_id || null,
    created_at: row.created_at
  };
}

function hydrateCheckpointRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    conversation_id: row.conversation_id,
    covers_up_to_seq: Number(row.covers_up_to_seq),
    covers_up_to_msg_id: row.covers_up_to_msg_id,
    covered_count: Number(row.covered_count),
    summary_text: row.summary_text,
    summary_tokens: Number(row.summary_tokens),
    before_tokens: Number(row.before_tokens),
    after_tokens: Number(row.after_tokens),
    compactor_provider: row.compactor_provider,
    compactor_model: row.compactor_model,
    credits_spent: Number(row.credits_spent) || 0,
    created_at: row.created_at
  };
}

function sanitizeFtsQuery(rawQuery = "") {
  const tokens = String(rawQuery)
    .replace(/[^\p{L}\p{N}_-]+/gu, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 8);
  if (tokens.length === 0) return "";
  return tokens.map((t) => `"${t.replace(/"/g, "")}"*`).join(" AND ");
}

export function listConversations({ query = "", limit = 150 } = {}) {
  const db = getDb();
  const safeLimit = Math.max(1, Math.min(500, Number(limit) || 150));
  const trimmedQ = String(query || "").trim();

  if (!trimmedQ) {
    const rows = db
      .prepare(
        `SELECT * FROM conversations
         ORDER BY pinned DESC, updated_at DESC
         LIMIT ?`
      )
      .all(safeLimit);
    return rows.map(hydrateConversationRow);
  }

  const ftsExpr = sanitizeFtsQuery(trimmedQ);
  if (ftsExpr) {
    try {
      const rows = db
        .prepare(
          `SELECT c.*,
                  snippet(chat_search_fts, 3, '<mark>', '</mark>', '…', 14) AS match_snippet
           FROM conversations c
           INNER JOIN (
             SELECT conversation_id, MIN(rank) AS best_rank, MIN(rowid) AS sample_rowid
             FROM chat_search_fts
             WHERE chat_search_fts MATCH ?
             GROUP BY conversation_id
           ) m ON m.conversation_id = c.id
           INNER JOIN chat_search_fts ON chat_search_fts.rowid = m.sample_rowid
           ORDER BY c.pinned DESC, m.best_rank ASC, c.updated_at DESC
           LIMIT ?`
        )
        .all(ftsExpr, safeLimit);

      return rows.map((r) => ({
        ...hydrateConversationRow(r),
        match_snippet: r.match_snippet || null
      }));
    } catch {
      // fallback to LIKE query below
    }
  }

  const likePattern = `%${trimmedQ}%`;
  const rows = db
    .prepare(
      `SELECT DISTINCT c.*
       FROM conversations c
       LEFT JOIN messages m ON m.conversation_id = c.id
       WHERE c.title LIKE ? OR m.content LIKE ?
       ORDER BY c.pinned DESC, c.updated_at DESC
       LIMIT ?`
    )
    .all(likePattern, likePattern, safeLimit);
  return rows.map(hydrateConversationRow);
}

export function getConversationById(chatUid) {
  if (!chatUid) return null;
  const db = getDb();
  const convRow = db.prepare(`SELECT * FROM conversations WHERE id = ?`).get(chatUid);
  if (!convRow) return null;

  const msgRows = db
    .prepare(`SELECT * FROM messages WHERE conversation_id = ? ORDER BY seq ASC`)
    .all(chatUid);
  const cpRows = db
    .prepare(`SELECT * FROM checkpoints WHERE conversation_id = ? ORDER BY covers_up_to_seq ASC`)
    .all(chatUid);

  const conv = hydrateConversationRow(convRow);
  const checkpoints = cpRows.map(hydrateCheckpointRow);
  const activeCheckpoint =
    checkpoints.find((c) => c.id === conv.active_checkpoint_id) || null;

  return {
    ...conv,
    messages: msgRows.map(hydrateMessageRow),
    checkpoints,
    active_checkpoint: activeCheckpoint
  };
}

export function createConversation({
  id = null,
  title = "New Conversation",
  provider = "grok",
  model = "grok-4.7",
  thinking_level = "high",
  thinking_budget = null,
  web_search = false,
  system_prompt = "",
  custom_compact_tokens = null
} = {}) {
  const chatUid = id && isValidChatUid(id) ? id.toLowerCase() : generateUuidV7();
  const now = new Date().toISOString();

  const conv = withTransaction((db) => {
    const existing = db.prepare(`SELECT * FROM conversations WHERE id = ?`).get(chatUid);
    if (existing) return hydrateConversationRow(existing);

    db.prepare(
      `INSERT INTO conversations (
        id, title, pinned, provider, model, thinking_level, thinking_budget,
        web_search, system_prompt, custom_compact_tokens, created_at, updated_at
      ) VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      chatUid,
      String(title || "New Conversation").trim().slice(0, 160),
      provider,
      model,
      thinking_level || "high",
      thinking_budget != null ? Number(thinking_budget) : null,
      web_search ? 1 : 0,
      String(system_prompt || ""),
      custom_compact_tokens ? Number(custom_compact_tokens) : null,
      now,
      now
    );

    db.prepare(
      `INSERT INTO chat_search_fts (conversation_id, entry_id, entry_type, text_body)
       VALUES (?, ?, 'title', ?)`
    ).run(chatUid, chatUid, String(title || "New Conversation"));

    return hydrateConversationRow(
      db.prepare(`SELECT * FROM conversations WHERE id = ?`).get(chatUid)
    );
  });

  broadcastRealtimeEvent("chat_created", { conversation: conv });
  return conv;
}

export function updateConversationMeta(chatUid, patch = {}) {
  const updated = withTransaction((db) => {
    const existing = db.prepare(`SELECT * FROM conversations WHERE id = ?`).get(chatUid);
    if (!existing) return null;

    const nextTitle =
      typeof patch.title === "string" && patch.title.trim()
        ? patch.title.trim().slice(0, 160)
        : existing.title;
    const nextPinned =
      typeof patch.pinned === "boolean" ? (patch.pinned ? 1 : 0) : existing.pinned;
    const nextProvider = patch.provider || existing.provider;
    const nextModel = patch.model || existing.model;
    const nextThinking = patch.thinking_level ?? existing.thinking_level;
    const nextBudget =
      patch.thinking_budget !== undefined
        ? patch.thinking_budget !== null && patch.thinking_budget !== ""
          ? Number(patch.thinking_budget)
          : null
        : existing.thinking_budget;
    const nextWebSearch =
      typeof patch.web_search === "boolean"
        ? patch.web_search
          ? 1
          : 0
        : existing.web_search;
    const nextSystem =
      typeof patch.system_prompt === "string"
        ? patch.system_prompt
        : existing.system_prompt;
    const nextCustomCompact =
      patch.custom_compact_tokens !== undefined
        ? patch.custom_compact_tokens
          ? Number(patch.custom_compact_tokens)
          : null
        : existing.custom_compact_tokens;

    const systemChanged = nextSystem !== existing.system_prompt;
    const nextAnchored = systemChanged ? 0 : existing.anchored_context_tokens;
    const now = patch.touch_updated_at === false ? existing.updated_at : new Date().toISOString();

    db.prepare(
      `UPDATE conversations
       SET title = ?, pinned = ?, provider = ?, model = ?, thinking_level = ?,
           thinking_budget = ?, web_search = ?, system_prompt = ?,
           custom_compact_tokens = ?, anchored_context_tokens = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      nextTitle,
      nextPinned,
      nextProvider,
      nextModel,
      nextThinking,
      nextBudget,
      nextWebSearch,
      nextSystem,
      nextCustomCompact,
      nextAnchored,
      now,
      chatUid
    );

    if (nextTitle !== existing.title) {
      db.prepare(
        `DELETE FROM chat_search_fts WHERE conversation_id = ? AND entry_type = 'title'`
      ).run(chatUid);
      db.prepare(
        `INSERT INTO chat_search_fts (conversation_id, entry_id, entry_type, text_body)
         VALUES (?, ?, 'title', ?)`
      ).run(chatUid, chatUid, nextTitle);
    }

    return hydrateConversationRow(
      db.prepare(`SELECT * FROM conversations WHERE id = ?`).get(chatUid)
    );
  });

  if (updated) {
    broadcastRealtimeEvent("chat_updated", { conversation: updated });
  }
  return updated;
}

export function deleteConversation(chatUid) {
  const deleted = withTransaction((db) => {
    const existing = db.prepare(`SELECT id FROM conversations WHERE id = ?`).get(chatUid);
    if (!existing) return false;
    db.prepare(`DELETE FROM chat_search_fts WHERE conversation_id = ?`).run(chatUid);
    db.prepare(`DELETE FROM conversations WHERE id = ?`).run(chatUid);
    return true;
  });

  if (deleted) {
    broadcastRealtimeEvent("chat_deleted", { conversation_id: chatUid });
  }
  return deleted;
}

/**
 * Truncates messages in a conversation starting at `fromSeq` (used for Edit User Turn or Regenerate),
 * rolling back `active_checkpoint_id` automatically if the edit precedes the active checkpoint boundary.
 */
export function truncateConversationFromSeq(chatUid, fromSeq) {
  const result = withTransaction((db) => {
    const conv = db.prepare(`SELECT * FROM conversations WHERE id = ?`).get(chatUid);
    if (!conv) return null;

    const removedMsgs = db
      .prepare(`SELECT id FROM messages WHERE conversation_id = ? AND seq >= ?`)
      .all(chatUid, fromSeq);

    for (const m of removedMsgs) {
      db.prepare(`DELETE FROM chat_search_fts WHERE entry_id = ?`).run(m.id);
    }

    db.prepare(`DELETE FROM messages WHERE conversation_id = ? AND seq >= ?`).run(chatUid, fromSeq);
    db.prepare(`DELETE FROM checkpoints WHERE conversation_id = ? AND covers_up_to_seq >= ?`).run(
      chatUid,
      fromSeq
    );

    const latestValidCp = db
      .prepare(
        `SELECT id FROM checkpoints
         WHERE conversation_id = ? AND covers_up_to_seq < ?
         ORDER BY covers_up_to_seq DESC LIMIT 1`
      )
      .get(chatUid, fromSeq);

    const countRow = db
      .prepare(`SELECT COUNT(*) AS cnt FROM messages WHERE conversation_id = ?`)
      .get(chatUid);

    const now = new Date().toISOString();
    db.prepare(
      `UPDATE conversations
       SET active_checkpoint_id = ?, anchored_context_tokens = 0, message_count = ?, updated_at = ?
       WHERE id = ?`
    ).run(latestValidCp?.id || null, Number(countRow?.cnt) || 0, now, chatUid);

    return hydrateConversationRow(
      db.prepare(`SELECT * FROM conversations WHERE id = ?`).get(chatUid)
    );
  });

  if (result) {
    broadcastRealtimeEvent("chat_updated", { conversation: result, truncated_from_seq: fromSeq });
  }
  return result;
}

/**
 * Forks an existing conversation up to `upToSeq` into a brand-new UUIDv7 conversation.
 */
export function forkConversation(sourceChatUid, upToSeq = null) {
  const newChatUid = generateUuidV7();
  const now = new Date().toISOString();

  const forked = withTransaction((db) => {
    const src = db.prepare(`SELECT * FROM conversations WHERE id = ?`).get(sourceChatUid);
    if (!src) return null;

    const srcMsgs =
      upToSeq != null
        ? db
            .prepare(`SELECT * FROM messages WHERE conversation_id = ? AND seq <= ? ORDER BY seq ASC`)
            .all(sourceChatUid, Number(upToSeq))
        : db
            .prepare(`SELECT * FROM messages WHERE conversation_id = ? ORDER BY seq ASC`)
            .all(sourceChatUid);

    const forkTitle = `${src.title} (Fork)`.slice(0, 160);

    db.prepare(
      `INSERT INTO conversations (
        id, title, pinned, provider, model, thinking_level, thinking_budget,
        web_search, system_prompt, custom_compact_tokens, message_count,
        created_at, updated_at
      ) VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      newChatUid,
      forkTitle,
      src.provider,
      src.model,
      src.thinking_level,
      src.thinking_budget,
      src.web_search,
      src.system_prompt,
      src.custom_compact_tokens,
      srcMsgs.length,
      now,
      now
    );

    db.prepare(
      `INSERT INTO chat_search_fts (conversation_id, entry_id, entry_type, text_body)
       VALUES (?, ?, 'title', ?)`
    ).run(newChatUid, newChatUid, forkTitle);

    const insertMsg = db.prepare(
      `INSERT INTO messages (
        id, conversation_id, seq, role, content, reasoning_text, provider, model,
        wire_model, thinking_level, citations_json, usage_json, ttft_ms, latency_ms,
        attempts, credits_spent, status, trace_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'completed', ?, ?)`
    );
    const insertFts = db.prepare(
      `INSERT INTO chat_search_fts (conversation_id, entry_id, entry_type, text_body)
       VALUES (?, ?, 'message', ?)`
    );

    srcMsgs.forEach((m, index) => {
      const mId = generateUuidV7();
      const seq = index + 1;
      insertMsg.run(
        mId,
        newChatUid,
        seq,
        m.role,
        m.content,
        m.reasoning_text,
        m.provider,
        m.model,
        m.wire_model,
        m.thinking_level,
        m.citations_json,
        m.usage_json,
        m.ttft_ms,
        m.latency_ms,
        m.attempts,
        m.credits_spent,
        m.trace_id,
        m.created_at
      );
      if (m.content) {
        insertFts.run(newChatUid, mId, m.content);
      }
    });

    return hydrateConversationRow(
      db.prepare(`SELECT * FROM conversations WHERE id = ?`).get(newChatUid)
    );
  });

  if (forked) {
    broadcastRealtimeEvent("chat_created", { conversation: forked, forked_from: sourceChatUid });
  }
  return forked;
}

/**
 * Atomically appends the user turn + streaming assistant placeholder turn at the start of inference.
 */
export function beginConversationTurn({
  conversationId,
  userPrompt,
  skipUserInsert = false, // true when regenerating an existing final user message
  provider,
  model,
  wireModel,
  thinkingLevel,
  thinkingBudget = null,
  webSearch = false,
  systemPrompt = undefined,
  traceId = null
}) {
  const now = new Date().toISOString();

  const turnInfo = withTransaction((db) => {
    let conv = db.prepare(`SELECT * FROM conversations WHERE id = ?`).get(conversationId);
    if (!conv) {
      const autoTitle = deriveTitleFromPrompt(userPrompt);
      db.prepare(
        `INSERT INTO conversations (
          id, title, pinned, provider, model, thinking_level, thinking_budget,
          web_search, system_prompt, created_at, updated_at
        ) VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        conversationId,
        autoTitle,
        provider,
        model,
        thinkingLevel || "high",
        thinkingBudget != null ? Number(thinkingBudget) : null,
        webSearch ? 1 : 0,
        typeof systemPrompt === "string" ? systemPrompt : "",
        now,
        now
      );
      db.prepare(
        `INSERT INTO chat_search_fts (conversation_id, entry_id, entry_type, text_body)
         VALUES (?, ?, 'title', ?)`
      ).run(conversationId, conversationId, autoTitle);
      conv = db.prepare(`SELECT * FROM conversations WHERE id = ?`).get(conversationId);
    } else if (conv.message_count === 0 && conv.title === "New Conversation" && userPrompt) {
      const autoTitle = deriveTitleFromPrompt(userPrompt);
      db.prepare(`UPDATE conversations SET title = ? WHERE id = ?`).run(autoTitle, conversationId);
      db.prepare(
        `DELETE FROM chat_search_fts WHERE conversation_id = ? AND entry_type = 'title'`
      ).run(conversationId);
      db.prepare(
        `INSERT INTO chat_search_fts (conversation_id, entry_id, entry_type, text_body)
         VALUES (?, ?, 'title', ?)`
      ).run(conversationId, conversationId, autoTitle);
    }

    const maxSeqRow = db
      .prepare(`SELECT COALESCE(MAX(seq), 0) AS max_seq FROM messages WHERE conversation_id = ?`)
      .get(conversationId);
    let nextSeq = (Number(maxSeqRow?.max_seq) || 0) + 1;

    let userMsg = null;
    if (!skipUserInsert) {
      const userMsgId = generateUuidV7();
      db.prepare(
        `INSERT INTO messages (
          id, conversation_id, seq, role, content, status, trace_id, created_at
        ) VALUES (?, ?, ?, 'user', ?, 'completed', ?, ?)`
      ).run(userMsgId, conversationId, nextSeq, String(userPrompt || ""), traceId, now);

      if (userPrompt) {
        db.prepare(
          `INSERT INTO chat_search_fts (conversation_id, entry_id, entry_type, text_body)
           VALUES (?, ?, 'message', ?)`
        ).run(conversationId, userMsgId, String(userPrompt));
      }

      userMsg = hydrateMessageRow(db.prepare(`SELECT * FROM messages WHERE id = ?`).get(userMsgId));
      nextSeq += 1;
    }

    const assistantMsgId = generateUuidV7();
    db.prepare(
      `INSERT INTO messages (
        id, conversation_id, seq, role, content, reasoning_text, provider, model,
        wire_model, thinking_level, status, trace_id, created_at
      ) VALUES (?, ?, ?, 'assistant', '', '', ?, ?, ?, ?, 'streaming', ?, ?)`
    ).run(
      assistantMsgId,
      conversationId,
      nextSeq,
      provider,
      model,
      wireModel,
      thinkingLevel,
      traceId,
      now
    );

    const countRow = db
      .prepare(`SELECT COUNT(*) AS cnt FROM messages WHERE conversation_id = ?`)
      .get(conversationId);

    const nextSystem =
      typeof systemPrompt === "string" ? systemPrompt : conv.system_prompt;

    db.prepare(
      `UPDATE conversations
       SET provider = ?, model = ?, thinking_level = ?, thinking_budget = ?,
           web_search = ?, system_prompt = ?, message_count = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      provider,
      model,
      thinkingLevel || conv.thinking_level,
      thinkingBudget != null ? Number(thinkingBudget) : conv.thinking_budget,
      webSearch ? 1 : 0,
      nextSystem,
      Number(countRow?.cnt) || 0,
      now,
      conversationId
    );

    const updatedConv = hydrateConversationRow(
      db.prepare(`SELECT * FROM conversations WHERE id = ?`).get(conversationId)
    );
    const assistantMsg = hydrateMessageRow(
      db.prepare(`SELECT * FROM messages WHERE id = ?`).get(assistantMsgId)
    );

    return { conversation: updatedConv, userMsg, assistantMsg };
  });

  broadcastRealtimeEvent("chat_updated", {
    conversation: turnInfo.conversation,
    streaming_started: true,
    assistant_message_id: turnInfo.assistantMsg.id
  });

  return turnInfo;
}

/**
 * Periodic non-intrusive streaming checkpoint update so partial streamed text survives hard reloads.
 */
export function checkpointStreamingMessage(messageId, { content = "", reasoningText = "" } = {}) {
  const db = getDb();
  db.prepare(
    `UPDATE messages
     SET content = ?, reasoning_text = ?
     WHERE id = ? AND status = 'streaming'`
  ).run(String(content || ""), String(reasoningText || ""), messageId);
}

/**
 * Finalizes an assistant message turn (completed, aborted, or error) and updates
 * visible-token context anchoring (`input_tokens + visible_output_tokens`).
 */
export function finalizeAssistantTurn({
  conversationId,
  messageId,
  status = "completed",
  content = "",
  reasoningText = "",
  model = null,
  wireModel = null,
  citations = [],
  usage = null,
  requestPayload = null,
  ttftMs = null,
  latencyMs = null,
  attempts = 1,
  errorMessage = null
}) {
  const now = new Date().toISOString();

  const finalized = withTransaction((db) => {
    db.prepare(
      `UPDATE messages
       SET content = ?,
           reasoning_text = ?,
           model = COALESCE(?, model),
           wire_model = COALESCE(?, wire_model),
           citations_json = ?,
           usage_json = ?,
           request_payload_json = ?,
           ttft_ms = ?,
           latency_ms = ?,
           attempts = ?,
           status = ?,
           error_message = ?
       WHERE id = ?`
    ).run(
      String(content || ""),
      String(reasoningText || ""),
      model,
      wireModel,
      JSON.stringify(citations || []),
      usage ? JSON.stringify(usage) : null,
      requestPayload ? JSON.stringify(requestPayload) : null,
      ttftMs != null ? Math.round(ttftMs) : null,
      latencyMs != null ? Math.round(latencyMs) : null,
      Number(attempts) || 1,
      status,
      errorMessage || null,
      messageId
    );

    if (content && content.trim()) {
      db.prepare(`DELETE FROM chat_search_fts WHERE entry_id = ?`).run(messageId);
      db.prepare(
        `INSERT INTO chat_search_fts (conversation_id, entry_id, entry_type, text_body)
         VALUES (?, ?, 'message', ?)`
      ).run(conversationId, messageId, String(content));
    }

    // Anchor next-turn token estimate strictly to input_tokens + visible_output_tokens
    // (never including ephemeral reasoning_tokens that are not re-sent on next turn!)
    const conv = db.prepare(`SELECT * FROM conversations WHERE id = ?`).get(conversationId);
    if (conv) {
      const anchoredTokens =
        usage && usage.input_tokens > 0
          ? Number(usage.input_tokens) + Number(usage.visible_output_tokens ?? usage.output_tokens ?? 0)
          : conv.anchored_context_tokens;
      const addedTotalTokens = Number(usage?.total_tokens) || 0;

      db.prepare(
        `UPDATE conversations
         SET anchored_context_tokens = ?,
             total_tokens = total_tokens + ?,
             updated_at = ?
         WHERE id = ?`
      ).run(anchoredTokens, addedTotalTokens, now, conversationId);
    }

    const updatedConv = hydrateConversationRow(
      db.prepare(`SELECT * FROM conversations WHERE id = ?`).get(conversationId)
    );
    const updatedMsg = hydrateMessageRow(
      db.prepare(`SELECT * FROM messages WHERE id = ?`).get(messageId)
    );

    return { conversation: updatedConv, message: updatedMsg };
  });

  broadcastRealtimeEvent("message_saved", {
    conversation: finalized.conversation,
    message: finalized.message
  });

  return finalized;
}

export function saveCompactionCheckpoint({
  conversationId,
  coversUpToSeq,
  coversUpToMsgId,
  coveredCount,
  summaryText,
  summaryTokens,
  beforeTokens,
  afterTokens,
  compactorProvider,
  compactorModel,
  creditsSpent = 0
}) {
  const checkpointId = generateUuidV7();
  const now = new Date().toISOString();

  const saved = withTransaction((db) => {
    db.prepare(
      `INSERT INTO checkpoints (
        id, conversation_id, covers_up_to_seq, covers_up_to_msg_id, covered_count,
        summary_text, summary_tokens, before_tokens, after_tokens,
        compactor_provider, compactor_model, credits_spent, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      checkpointId,
      conversationId,
      Number(coversUpToSeq),
      coversUpToMsgId,
      Number(coveredCount),
      summaryText,
      Number(summaryTokens) || 0,
      Number(beforeTokens) || 0,
      Number(afterTokens) || 0,
      compactorProvider || null,
      compactorModel || null,
      Number(creditsSpent) || 0,
      now
    );

    db.prepare(
      `UPDATE conversations
       SET active_checkpoint_id = ?,
           anchored_context_tokens = ?,
           total_credits_spent = total_credits_spent + ?,
           updated_at = ?
       WHERE id = ?`
    ).run(checkpointId, Number(afterTokens) || 0, Number(creditsSpent) || 0, now, conversationId);

    const cp = hydrateCheckpointRow(
      db.prepare(`SELECT * FROM checkpoints WHERE id = ?`).get(checkpointId)
    );
    const conv = hydrateConversationRow(
      db.prepare(`SELECT * FROM conversations WHERE id = ?`).get(conversationId)
    );
    return { checkpoint: cp, conversation: conv };
  });

  broadcastRealtimeEvent("chat_compacted", saved);
  return saved;
}

export function saveWorkbenchRun(entry = {}) {
  const runId = entry.id && isValidChatUid(entry.id) ? entry.id : generateUuidV7();
  const now = new Date().toISOString();
  const db = getDb();

  db.prepare(
    `INSERT INTO workbench_runs (
      id, source, provider, model, wire_model, thinking_level, system_prompt,
      prompt, output_text, reasoning_text, citations_json, usage_json,
      request_payload_json, ttft_ms, latency_ms, attempts, credits_spent,
      trace_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    runId,
    entry.source || "workbench",
    entry.provider || "grok",
    entry.model || "unknown",
    entry.wire_model || entry.model || "unknown",
    entry.thinking_level || null,
    entry.system_prompt || "",
    String(entry.prompt || ""),
    String(entry.output_text || ""),
    String(entry.reasoning_text || ""),
    JSON.stringify(entry.citations || []),
    entry.usage ? JSON.stringify(entry.usage) : null,
    entry.request_payload ? JSON.stringify(entry.request_payload) : null,
    entry.ttft_ms != null ? Math.round(entry.ttft_ms) : null,
    entry.latency_ms != null ? Math.round(entry.latency_ms) : null,
    Number(entry.attempts) || 1,
    Number(entry.credits_spent) || 0,
    entry.trace_id || null,
    now
  );

  const saved = getWorkbenchRunById(runId);
  broadcastRealtimeEvent("workbench_run_saved", { run: saved });
  return saved;
}

export function getWorkbenchRunById(runId) {
  const db = getDb();
  const r = db.prepare(`SELECT * FROM workbench_runs WHERE id = ?`).get(runId);
  if (!r) return null;
  return {
    id: r.id,
    source: r.source,
    provider: r.provider,
    model: r.model,
    wire_model: r.wire_model,
    thinking_level: r.thinking_level,
    system_prompt: r.system_prompt,
    prompt: r.prompt,
    output_text: r.output_text,
    reasoning_text: r.reasoning_text,
    citations: safeJsonParse(r.citations_json, []),
    usage: safeJsonParse(r.usage_json, null),
    request_payload: safeJsonParse(r.request_payload_json, null),
    ttft_ms: r.ttft_ms,
    latency_ms: r.latency_ms,
    attempts: r.attempts,
    credits_spent: r.credits_spent,
    trace_id: r.trace_id,
    created_at: r.created_at
  };
}

export function listWorkbenchRuns(limit = 80) {
  const db = getDb();
  const cap = Math.max(1, Math.min(300, Number(limit) || 80));
  const rows = db
    .prepare(`SELECT * FROM workbench_runs ORDER BY created_at DESC LIMIT ?`)
    .all(cap);
  return rows.map((r) => ({
    id: r.id,
    source: r.source,
    provider: r.provider,
    model: r.model,
    wire_model: r.wire_model,
    thinking_level: r.thinking_level,
    system_prompt: r.system_prompt,
    prompt: r.prompt,
    output_text: r.output_text,
    reasoning_text: r.reasoning_text,
    citations: safeJsonParse(r.citations_json, []),
    usage: safeJsonParse(r.usage_json, null),
    ttft_ms: r.ttft_ms,
    latency_ms: r.latency_ms,
    attempts: r.attempts,
    credits_spent: r.credits_spent,
    trace_id: r.trace_id,
    created_at: r.created_at
  }));
}

export function clearWorkbenchRuns() {
  const db = getDb();
  db.exec(`DELETE FROM workbench_runs`);
  broadcastRealtimeEvent("workbench_runs_cleared", {});
}

/**
 * Patches exact post-turn credit deduction onto the message / conversation / workbench run
 * and appends an audit row to `credit_ledger`.
 */
export function recordTurnCreditSettlement({
  balanceCredits,
  rawBalance,
  unit = "USD",
  deltaCredits = 0,
  provider = null,
  model = null,
  traceId = null,
  conversationId = null,
  messageId = null,
  workbenchRunId = null
}) {
  const now = new Date().toISOString();

  withTransaction((db) => {
    db.prepare(
      `INSERT INTO credit_ledger (
        balance_credits, raw_balance, unit, delta_credits, provider, model,
        trace_id, conversation_id, message_id, recorded_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      Number(balanceCredits) || 0,
      Number(rawBalance) || 0,
      unit || "USD",
      Number(deltaCredits) || 0,
      provider,
      model,
      traceId,
      conversationId,
      messageId || workbenchRunId,
      now
    );

    if (deltaCredits > 0) {
      if (messageId) {
        db.prepare(`UPDATE messages SET credits_spent = credits_spent + ? WHERE id = ?`).run(
          deltaCredits,
          messageId
        );
      }
      if (conversationId) {
        db.prepare(
          `UPDATE conversations SET total_credits_spent = total_credits_spent + ? WHERE id = ?`
        ).run(deltaCredits, conversationId);
      }
      if (workbenchRunId) {
        db.prepare(`UPDATE workbench_runs SET credits_spent = credits_spent + ? WHERE id = ?`).run(
          deltaCredits,
          workbenchRunId
        );
      }
    }
  });
}

export function listRecentCreditLedger(limit = 60) {
  const db = getDb();
  const cap = Math.max(1, Math.min(250, Number(limit) || 60));
  return db.prepare(`SELECT * FROM credit_ledger ORDER BY id DESC LIMIT ?`).all(cap);
}

export function getLocalTodayCreditTotals() {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(delta_credits), 0) AS spent,
              COUNT(CASE WHEN delta_credits > 0 THEN 1 END) AS requests
       FROM credit_ledger
       WHERE date(recorded_at, 'localtime') = date('now', 'localtime')`
    )
    .get();
  return {
    spent_credits: Number(row?.spent) || 0,
    requests_count: Number(row?.requests) || 0
  };
}

export function getDatabaseStats() {
  getDb();
  const sizeBytes = fs.existsSync(SQLITE_DB_PATH) ? fs.statSync(SQLITE_DB_PATH).size : 0;
  const walPath = `${SQLITE_DB_PATH}-wal`;
  const walBytes = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
  const db = getDb();
  const convCnt = db.prepare(`SELECT COUNT(*) AS c FROM conversations`).get()?.c || 0;
  const msgCnt = db.prepare(`SELECT COUNT(*) AS c FROM messages`).get()?.c || 0;
  const runCnt = db.prepare(`SELECT COUNT(*) AS c FROM workbench_runs`).get()?.c || 0;

  return {
    engine: "SQLite 3.50 (WAL + FTS5)",
    path: SQLITE_DB_PATH,
    size_bytes: sizeBytes + walBytes,
    conversations_count: Number(convCnt),
    messages_count: Number(msgCnt),
    workbench_runs_count: Number(runCnt)
  };
}

export function closeDatabase() {
  if (!dbInstance) return;
  try {
    dbInstance.exec(`PRAGMA wal_checkpoint(TRUNCATE);`);
  } catch {
    // ignore
  }
  try {
    dbInstance.close();
  } catch {
    // ignore
  }
  dbInstance = null;
}
