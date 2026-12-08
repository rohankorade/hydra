import { loadConfig } from "./configLoader.js";
import { getCatalog, resolveExecutionTarget } from "./modelCatalog.js";
import { executeUnifiedTextInference } from "./providers/index.js";
import { saveCompactionCheckpoint } from "./hydraDb.js";
import { logger } from "./debugLogger.js";

/**
 * Code-, CJK-, and prose-aware heuristic token estimator for text strings.
 */
export function estimateTextTokens(text = "") {
  if (!text || typeof text !== "string") return 0;
  let cjkCount = 0;
  let symbolCount = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x2e80 && code <= 0x9fff) cjkCount++;
    else if (
      (code >= 33 && code <= 47) ||
      (code >= 58 && code <= 64) ||
      (code >= 91 && code <= 96) ||
      (code >= 123 && code <= 126)
    ) {
      symbolCount++;
    }
  }
  const regularChars = Math.max(0, text.length - cjkCount - symbolCount);
  // CJK ~ 0.65 tok/char, code punctuation ~ 0.45 tok/char, prose ~ 0.26 tok/char
  return Math.ceil(cjkCount * 0.65 + symbolCount * 0.45 + regularChars * 0.265);
}

export function estimateMessagesTokens(messages = [], systemPrompt = "") {
  let total = systemPrompt ? estimateTextTokens(systemPrompt) + 6 : 0;
  if (typeof messages === "string") {
    return total + estimateTextTokens(messages) + 4;
  }
  if (Array.isArray(messages)) {
    for (const m of messages) {
      if (!m) continue;
      const body =
        typeof m.content === "string"
          ? m.content
          : Array.isArray(m.content)
          ? m.content.map((b) => b?.text || "").join("\n")
          : "";
      total += estimateTextTokens(body) + 5;
    }
  }
  return total;
}

/**
 * Builds the active upstream prompt array for a persisted conversation, honoring
 * `active_checkpoint` (non-destructively replacing covered older messages with the checkpoint block).
 */
export function buildActiveContextMessages(conversation) {
  const allMessages = (conversation?.messages || []).filter(
    (m) => m.status === "completed" && m.content && m.content.trim().length > 0
  );
  const activeCp = conversation?.active_checkpoint || null;

  if (!activeCp) {
    return allMessages.map((m) => ({
      role: m.role === "assistant" ? "assistant" : "user",
      content: m.content
    }));
  }

  const postCheckpointMessages = allMessages.filter(
    (m) => m.seq > activeCp.covers_up_to_seq
  );

  return [
    {
      role: "user",
      content: `[Hydra Session Context Checkpoint — Summarizing ${activeCp.covered_count} earlier turns]\n${activeCp.summary_text}`
    },
    {
      role: "assistant",
      content: "Context checkpoint loaded. Ready to continue seamlessly."
    },
    ...postCheckpointMessages.map((m) => ({
      role: m.role === "assistant" ? "assistant" : "user",
      content: m.content
    }))
  ];
}

/**
 * Computes accurate active token usage for a conversation + optional unsent draft text,
 * anchoring to the actual `anchored_context_tokens` (`input_tokens + visible_output_tokens`)
 * from the most recent completed upstream response when valid.
 */
export function computeConversationContextMetrics({
  conversation = null,
  draftText = "",
  systemOverride = null,
  targetSpec,
  config = loadConfig()
}) {
  const contextWindow = Number(targetSpec?.context_window) || 256000;
  const thresholdPercent = config.session.auto_compact_threshold_percent || 80;
  const defaultThresholdTokens = Math.floor((contextWindow * thresholdPercent) / 100);

  const customLimit = Number(conversation?.custom_compact_tokens) || null;
  const effectiveCompactionLimit =
    customLimit && customLimit >= 2048
      ? Math.min(customLimit, Math.floor(contextWindow * 0.95))
      : defaultThresholdTokens;

  let baseTokens = 0;
  if (conversation) {
    const activeMsgs = buildActiveContextMessages(conversation);
    const sys = systemOverride !== null ? systemOverride : conversation.system_prompt || "";
    const heuristicTokens = estimateMessagesTokens(activeMsgs, sys);

    if (conversation.anchored_context_tokens > 0 && systemOverride === null) {
      baseTokens = conversation.anchored_context_tokens;
    } else {
      baseTokens = heuristicTokens;
    }
  } else if (systemOverride) {
    baseTokens = estimateTextTokens(systemOverride);
  }

  const draftTokens = draftText ? estimateTextTokens(draftText) + 5 : 0;
  const estimatedTokens = baseTokens + draftTokens;
  const usagePercent = Number(((estimatedTokens / contextWindow) * 100).toFixed(2));
  const limitPercent = Number(((effectiveCompactionLimit / contextWindow) * 100).toFixed(1));

  return {
    estimated_tokens: estimatedTokens,
    base_tokens: baseTokens,
    draft_tokens: draftTokens,
    context_window: contextWindow,
    compaction_limit_tokens: effectiveCompactionLimit,
    custom_compact_tokens: customLimit,
    threshold_percent: limitPercent,
    usage_percent: usagePercent,
    will_compact_on_send: estimatedTokens >= effectiveCompactionLimit
  };
}

/**
 * Selects a live compactor model capable of fitting `requiredTokens * 1.15`
 * (critical when downsizing mid-chat from a 1M-context model down to a 256K model!).
 */
function pickCompactorTarget(preferredTarget, requiredTokens, catalog) {
  const minWindow = Math.ceil(requiredTokens * 1.15) + 8192;

  // 1. Prefer same provider if its target or another live fast model fits
  const sameProviderBucket = catalog.providers[preferredTarget.provider];
  if (sameProviderBucket) {
    if (preferredTarget.context_window >= minWindow && preferredTarget.spec?.live_available !== false) {
      return {
        provider: preferredTarget.provider,
        model: preferredTarget.display_model_id,
        thinking_level: preferredTarget.spec?.thinking_levels?.includes("low")
          ? "low"
          : preferredTarget.thinking_level
      };
    }
    const fastSame = sameProviderBucket.models.find(
      (m) => m.live_available && m.context_window >= minWindow
    );
    if (fastSame) {
      return {
        provider: fastSame.provider,
        model: fastSame.id,
        thinking_level: fastSame.thinking_levels.includes("low") ? "low" : fastSame.default_thinking
      };
    }
  }

  // 2. Fallback across any live >=1M context model (e.g. GPT-6.2 Sol, Grok 4.7, Gemini 3.8 Flash)
  const crossLive = catalog.models
    .filter((m) => m.live_available && m.context_window >= minWindow && catalog.providers[m.provider]?.has_api_key)
    .sort((a, b) => b.context_window - a.context_window)[0];

  if (crossLive) {
    return {
      provider: crossLive.provider,
      model: crossLive.id,
      thinking_level: crossLive.thinking_levels.includes("low") ? "low" : crossLive.default_thinking
    };
  }

  return {
    provider: preferredTarget.provider,
    model: preferredTarget.display_model_id,
    thinking_level: "low"
  };
}

const COMPACTOR_SYSTEM_PROMPT = `You are Hydra's Lossless Context Compaction Engine.
Compress the provided conversation turns into a dense, well-structured technical checkpoint summary so the conversation can continue seamlessly without losing accuracy.

You MUST preserve:
1. User goals, preferences, constraints, and active instructions.
2. Key architectural decisions, schemas, file paths, function/variable identifiers, URLs, and exact numbers/formulas.
3. Latest working code snippets or exact diffs that remain relevant.
4. Any unresolved questions, bugs, or next action items.

Format cleanly using concise Markdown headings and bullet points. Do not add conversational filler.`;

/**
 * Performs non-destructive recursive checkpoint compaction on a persisted SQLite conversation
 * (or ad-hoc messages array for `/api/compact`).
 */
export async function maybeCompactConversation({
  conversation,
  incomingDraft = "",
  targetProvider = null,
  targetModel = null,
  force = false,
  signal = null,
  onStatus = null,
  traceId = null
}) {
  const config = loadConfig();
  const catalog = await getCatalog();
  const target = resolveExecutionTarget(
    {
      provider: targetProvider || conversation.provider,
      model: targetModel || conversation.model,
      thinking_level: conversation.thinking_level,
      thinking_budget: conversation.thinking_budget
    },
    catalog
  );

  const metrics = computeConversationContextMetrics({
    conversation,
    draftText: incomingDraft,
    targetSpec: target,
    config
  });

  const completedMessages = (conversation.messages || []).filter(
    (m) => m.status === "completed" && m.content && m.content.trim().length > 0
  );
  const activeCp = conversation.active_checkpoint || null;
  const uncompactedMessages = activeCp
    ? completedMessages.filter((m) => m.seq > activeCp.covers_up_to_seq)
    : completedMessages;

  const minTurnsForCompaction = force ? 2 : 4;
  if (
    uncompactedMessages.length < minTurnsForCompaction ||
    (!force && metrics.estimated_tokens < metrics.compaction_limit_tokens)
  ) {
    return {
      compacted: false,
      metrics
    };
  }

  const keepRecent = force
    ? Math.min(2, Math.max(1, uncompactedMessages.length - 1))
    : Math.min(config.session.keep_recent_turns || 4, Math.max(2, uncompactedMessages.length - 2));

  const turnsToSummarize = uncompactedMessages.slice(0, uncompactedMessages.length - keepRecent);
  if (turnsToSummarize.length === 0) {
    return { compacted: false, metrics };
  }

  const lastCoveredTurn = turnsToSummarize.at(-1);
  const totalCoveredCount = (activeCp?.covered_count || 0) + turnsToSummarize.length;

  const transcriptParts = [];
  if (activeCp?.summary_text) {
    transcriptParts.push(`[Existing Checkpoint Summary (${activeCp.covered_count} earlier turns)]:\n${activeCp.summary_text}`);
  }
  for (const m of turnsToSummarize) {
    transcriptParts.push(`[Turn #${m.seq} — ${m.role.toUpperCase()}]:\n${m.content}`);
  }
  const fullTranscript = transcriptParts.join("\n\n---\n\n");
  const transcriptTokens = estimateTextTokens(fullTranscript);

  const compactorChoice = pickCompactorTarget(target, transcriptTokens, catalog);
  onStatus?.({
    phase: "compacting",
    before_tokens: metrics.estimated_tokens,
    compactor_provider: compactorChoice.provider,
    compactor_model: compactorChoice.model
  });

  logger.info(
    "COMPACT",
    `Compacting conversation ${conversation.id} (${turnsToSummarize.length} turns, ~${metrics.estimated_tokens} tok) via ${compactorChoice.model}`,
    {
      conversation_id: conversation.id,
      before_tokens: metrics.estimated_tokens,
      limit_tokens: metrics.compaction_limit_tokens,
      compactor: compactorChoice
    },
    traceId
  );

  try {
    const summaryRes = await executeUnifiedTextInference(
      {
        provider: compactorChoice.provider,
        model: compactorChoice.model,
        thinking_level: compactorChoice.thinking_level,
        system: COMPACTOR_SYSTEM_PROMPT,
        input: `Create an updated, comprehensive context checkpoint summary of the following conversation history:\n\n${fullTranscript}`,
        max_output_tokens: 4096,
        stream: false
      },
      { signal, traceId }
    );

    const summaryText = (summaryRes.output_text || "").trim();
    if (!summaryText) {
      throw new Error("Compactor returned empty summary text");
    }

    const summaryTokens = estimateTextTokens(summaryText);
    const remainingMsgs = uncompactedMessages.slice(uncompactedMessages.length - keepRecent);
    const afterTokens =
      summaryTokens +
      estimateMessagesTokens(remainingMsgs, conversation.system_prompt || "") +
      24;

    const saved = saveCompactionCheckpoint({
      conversationId: conversation.id,
      coversUpToSeq: lastCoveredTurn.seq,
      coversUpToMsgId: lastCoveredTurn.id,
      coveredCount: totalCoveredCount,
      summaryText,
      summaryTokens,
      beforeTokens: metrics.base_tokens,
      afterTokens,
      compactorProvider: summaryRes.provider,
      compactorModel: summaryRes.model
    });

    logger.info(
      "COMPACT",
      `Checkpoint saved for ${conversation.id}: ${metrics.base_tokens} -> ${afterTokens} est. tokens`,
      {
        checkpoint_id: saved.checkpoint.id,
        before_tokens: metrics.base_tokens,
        after_tokens: afterTokens,
        covered_count: totalCoveredCount
      },
      traceId
    );

    return {
      compacted: true,
      checkpoint: saved.checkpoint,
      before_tokens: metrics.base_tokens,
      after_tokens: afterTokens,
      compactor_provider: summaryRes.provider,
      compactor_model: summaryRes.model
    };
  } catch (err) {
    if (signal?.aborted || err.name === "AbortError") {
      throw err;
    }
    // Graceful degradation if auto-compacting below 98% hard context window
    if (!force && metrics.usage_percent < 98) {
      logger.warn(
        "COMPACT",
        `Auto-compaction failed (${err.message}); continuing turn with uncompacted context (${metrics.usage_percent}%)`,
        { conversation_id: conversation.id },
        traceId
      );
      return {
        compacted: false,
        warning: `Auto-compaction skipped due to transient error: ${err.message}`,
        metrics
      };
    }
    throw err;
  }
}
