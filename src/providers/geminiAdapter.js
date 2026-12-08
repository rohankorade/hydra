import { consumeSseStream } from "../sseParser.js";
import { fetchWithAdaptiveBackoff } from "../retryEngine.js";
import { logger } from "../debugLogger.js";

const runtimeModelsRejectingThinkingConfig = new Set();

/**
 * Normalizes multi-turn conversation input into Google `v1beta` `contents`:
 * - Strips empty text parts
 * - Maps `assistant` -> `model`, `user` -> `user`
 * - Merges consecutive turns of the same role so Gemini's strict role alternation never fails
 * - Guarantees `contents[0].role === "user"` and `contents.at(-1).role === "user"`
 */
export function buildGeminiContents(input) {
  const extractedSystem = [];
  const rawTurns = [];

  if (typeof input === "string") {
    const text = input.trim() || " ";
    return {
      extraSystem: "",
      contents: [{ role: "user", parts: [{ text }] }]
    };
  }

  if (Array.isArray(input)) {
    for (const msg of input) {
      if (!msg || typeof msg !== "object") continue;
      let text = "";
      if (typeof msg.content === "string") {
        text = msg.content;
      } else if (Array.isArray(msg.content)) {
        text = msg.content
          .filter((b) => b && typeof b.text === "string" && b.text.trim())
          .map((b) => b.text)
          .join("\n");
      } else if (Array.isArray(msg.parts)) {
        text = msg.parts
          .filter((p) => p && typeof p.text === "string" && p.text.trim())
          .map((p) => p.text)
          .join("\n");
      }

      if (!text || !text.trim()) continue;

      if (msg.role === "system" || msg.role === "developer") {
        extractedSystem.push(text.trim());
        continue;
      }

      const role = msg.role === "assistant" || msg.role === "model" ? "model" : "user";
      if (rawTurns.length > 0 && rawTurns.at(-1).role === role) {
        rawTurns.at(-1).parts[0].text += `\n\n${text}`;
      } else {
        rawTurns.push({ role, parts: [{ text }] });
      }
    }
  }

  // Gemini requires first turn to be "user"
  if (rawTurns.length === 0) {
    rawTurns.push({ role: "user", parts: [{ text: "Hello" }] });
  } else if (rawTurns[0].role === "model") {
    rawTurns.unshift({ role: "user", parts: [{ text: "[Context start]" }] });
  }

  // Gemini generateContent requires final turn to be "user"
  if (rawTurns.at(-1).role === "model") {
    rawTurns.push({ role: "user", parts: [{ text: "Please continue." }] });
  }

  return {
    extraSystem: extractedSystem.join("\n\n"),
    contents: rawTurns
  };
}

export function buildGeminiPayload({
  target,
  system = "",
  input,
  temperature = null,
  top_p = null,
  max_output_tokens = null,
  omitThinkingConfig = false
}) {
  const { extraSystem, contents } = buildGeminiContents(input);
  const fullSystem = [system, extraSystem]
    .map((s) => (typeof s === "string" ? s.trim() : ""))
    .filter(Boolean)
    .join("\n\n");

  const payload = { contents };

  if (fullSystem) {
    payload.systemInstruction = {
      parts: [{ text: fullSystem }]
    };
  }

  const catalogMaxOut = Number(target.max_output_tokens) || 65536;
  const requestedMax = Number(max_output_tokens);
  const effectiveMaxOutput =
    Number.isFinite(requestedMax) && requestedMax > 0
      ? Math.min(requestedMax, catalogMaxOut)
      : catalogMaxOut;

  const generationConfig = {
    maxOutputTokens: effectiveMaxOutput
  };

  if (typeof temperature === "number" && !Number.isNaN(temperature)) {
    generationConfig.temperature = temperature;
  }
  if (typeof top_p === "number" && !Number.isNaN(top_p)) {
    generationConfig.topP = top_p;
  }

  const shouldOmitThinking =
    omitThinkingConfig ||
    runtimeModelsRejectingThinkingConfig.has(target.wire_model) ||
    target.thinking_level === "none";

  if (!shouldOmitThinking) {
    if (target.is_pre_tiered_gemini) {
      // Pre-tiered IDs (-low/-medium/-high/-xhigh/-sonar) lock thinking tier server-side; only ask for thought parts
      generationConfig.thinkingConfig = {
        includeThoughts: true
      };
    } else if (target.thinking_budget === 0 || target.thinking_level === "off") {
      generationConfig.thinkingConfig = {
        thinkingBudget: 0
      };
    } else if (typeof target.thinking_budget === "number" && target.thinking_budget > 0) {
      // Clamp thinkingBudget <= 80% of maxOutputTokens so thoughts never starve visible output
      const maxSafeBudget = Math.max(1024, Math.floor(effectiveMaxOutput * 0.8));
      const clampedBudget = Math.min(target.thinking_budget, maxSafeBudget);
      generationConfig.thinkingConfig = {
        includeThoughts: true,
        thinkingBudget: clampedBudget
      };
    } else {
      generationConfig.thinkingConfig = {
        includeThoughts: true
      };
    }
  }

  payload.generationConfig = generationConfig;
  return payload;
}

function extractGeminiCitations(candidate) {
  const citationsMap = new Map();
  const chunks = candidate?.groundingMetadata?.groundingChunks;
  if (Array.isArray(chunks)) {
    for (const ch of chunks) {
      const url = ch?.web?.uri;
      const title = ch?.web?.title || url;
      if (url && !citationsMap.has(url)) {
        citationsMap.set(url, { url, title });
      }
    }
  }
  return Array.from(citationsMap.values());
}

function normalizeGeminiUsage(usageMeta) {
  if (!usageMeta || typeof usageMeta !== "object") return null;
  const inputTokens = usageMeta.promptTokenCount ?? 0;
  const visibleOutputTokens = usageMeta.candidatesTokenCount ?? 0;
  const reasoningTokens = usageMeta.thoughtsTokenCount ?? 0;
  const cachedTokens = usageMeta.cachedContentTokenCount ?? 0;
  const totalTokens =
    usageMeta.totalTokenCount ?? inputTokens + visibleOutputTokens + reasoningTokens;

  return {
    input_tokens: inputTokens,
    output_tokens: visibleOutputTokens + reasoningTokens,
    visible_output_tokens: visibleOutputTokens,
    reasoning_tokens: reasoningTokens,
    cached_tokens: cachedTokens,
    total_tokens: totalTokens
  };
}

function checkGeminiBlockError(rawObj, hasAnyText) {
  if (!rawObj || typeof rawObj !== "object" || hasAnyText) return null;
  const blockReason = rawObj.promptFeedback?.blockReason;
  if (blockReason) {
    return `Gemini blocked prompt (${blockReason})`;
  }
  const finishReason = rawObj.candidates?.[0]?.finishReason;
  if (
    finishReason &&
    ["SAFETY", "RECITATION", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII"].includes(finishReason)
  ) {
    return `Gemini stopped due to content policy (${finishReason})`;
  }
  if (finishReason === "MAX_TOKENS") {
    return `Gemini hit MAX_TOKENS during thinking before emitting visible text. Increase Max Output Tokens or lower Thinking Budget.`;
  }
  return null;
}

function isUnsupportedThinkingConfig400(err) {
  if (err?.status !== 400) return false;
  return /thinking|thinkingConfig|thinking_config|thinkingBudget|includeThoughts|Invalid JSON payload/i.test(
    String(err.message || "")
  );
}

export async function executeGeminiAdapter(
  {
    target,
    apiKey,
    system,
    input,
    temperature = null,
    top_p = null,
    max_output_tokens = null,
    max_retries = 4,
    stream = false
  },
  { signal = null, onEvent = () => {}, traceId = null } = {}
) {
  const startedAt = Date.now();
  const action = stream ? "streamGenerateContent?alt=sse" : "generateContent";
  const endpointUrl = `${target.base_url}/models/${encodeURIComponent(target.wire_model)}:${action}`;
  const category = "GEMINI_V1BETA";

  let requestPayload = buildGeminiPayload({
    target,
    system,
    input,
    temperature,
    top_p,
    max_output_tokens,
    omitThinkingConfig: false
  });

  onEvent("request_meta", {
    provider: "gemini",
    protocol: "gemini_v1beta",
    endpoint: endpointUrl,
    model: target.wire_model,
    thinking_level: target.thinking_level,
    thinking_budget: target.thinking_budget,
    request_payload: requestPayload
  });

  let fetchResult;
  try {
    fetchResult = await fetchWithAdaptiveBackoff({
      provider: "gemini",
      url: endpointUrl,
      headers: { "x-goog-api-key": apiKey },
      bodyObj: requestPayload,
      stream,
      thinkingLevel: target.thinking_level,
      maxRetries: max_retries,
      signal,
      onRetry: (info) => onEvent("retry", info),
      traceId,
      category
    });
  } catch (err) {
    // Self-healing fallback if an upstream Gemini model tier rejects thinkingConfig
    if (isUnsupportedThinkingConfig400(err) && requestPayload.generationConfig?.thinkingConfig) {
      runtimeModelsRejectingThinkingConfig.add(target.wire_model);
      logger.warn(
        category,
        `Model "${target.wire_model}" rejected thinkingConfig; stripping thinkingConfig and retrying immediately`,
        { model: target.wire_model },
        traceId
      );
      requestPayload = buildGeminiPayload({
        target,
        system,
        input,
        temperature,
        top_p,
        max_output_tokens,
        omitThinkingConfig: true
      });
      onEvent("request_meta", {
        provider: "gemini",
        protocol: "gemini_v1beta",
        endpoint: endpointUrl,
        model: target.wire_model,
        thinking_level: target.thinking_level,
        request_payload: requestPayload
      });
      fetchResult = await fetchWithAdaptiveBackoff({
        provider: "gemini",
        url: endpointUrl,
        headers: { "x-goog-api-key": apiKey },
        bodyObj: requestPayload,
        stream,
        thinkingLevel: target.thinking_level,
        maxRetries: max_retries,
        signal,
        onRetry: (info) => onEvent("retry", info),
        traceId,
        category
      });
    } else {
      throw err;
    }
  }

  const { resp, attempts, retryLog } = fetchResult;
  const contentType = resp.headers.get("content-type") || "";

  if (!stream || !contentType.includes("text/event-stream")) {
    const rawJson = await resp.json();
    const candidate = rawJson?.candidates?.[0];
    const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];

    const textChunks = [];
    const thoughtChunks = [];
    for (const part of parts) {
      if (!part || typeof part.text !== "string") continue;
      if (part.thought === true) {
        thoughtChunks.push(part.text);
      } else {
        textChunks.push(part.text);
      }
    }

    const outputText = textChunks.join("");
    const reasoningText = thoughtChunks.join("");
    const blockErr = checkGeminiBlockError(rawJson, Boolean(outputText));
    if (blockErr) {
      const err = new Error(blockErr);
      err.status = 422;
      err.errorType = "gemini_blocked_or_truncated";
      err.rawError = rawJson;
      throw err;
    }

    if (stream) {
      if (reasoningText) onEvent("reasoning_delta", { delta: reasoningText });
      if (outputText) onEvent("text_delta", { delta: outputText });
    }

    const usage = normalizeGeminiUsage(rawJson?.usageMetadata);
    const citations = extractGeminiCitations(candidate);
    const latencyMs = Date.now() - startedAt;

    const result = {
      ok: true,
      provider: "gemini",
      protocol: "gemini_v1beta",
      endpoint: endpointUrl,
      requested_model: target.display_model_id,
      wire_model: target.wire_model,
      thinking_level: target.thinking_level,
      id: rawJson?.responseId || null,
      model: rawJson?.modelVersion || target.wire_model,
      output_text: outputText,
      reasoning_text: reasoningText,
      citations,
      web_searches: [],
      usage,
      ttft_ms: latencyMs,
      latency_ms: latencyMs,
      attempts,
      retry_log: retryLog,
      request_payload: requestPayload,
      raw_response: rawJson
    };

    logger.info(
      category,
      `Completed ${target.wire_model} in ${latencyMs}ms`,
      {
        inference_complete: true,
        provider: "gemini",
        model: result.model,
        output_chars: outputText.length,
        reasoning_chars: reasoningText.length,
        usage,
        ttft_ms: latencyMs,
        latency_ms: latencyMs,
        attempts
      },
      traceId
    );

    if (stream) onEvent("done", result);
    return result;
  }

  // SSE streamGenerateContent?alt=sse consumption
  let fullText = "";
  let fullReasoning = "";
  let ttftMs = null;
  let latestChunkObj = null;
  let latestUsage = null;
  const citationsMap = new Map();
  let streamErrorMsg = null;

  const markFirstToken = () => {
    if (ttftMs === null) ttftMs = Date.now() - startedAt;
  };

  await consumeSseStream(resp.body, {
    signal,
    idleTimeoutMs: 90_000,
    onFrame: ({ data }) => {
      const trimmed = data.trim();
      if (!trimmed || trimmed === "[DONE]") return;

      let chunk = null;
      try {
        chunk = JSON.parse(trimmed);
      } catch {
        return;
      }

      if (chunk?.error) {
        streamErrorMsg = chunk.error.message || "Gemini SSE stream error";
        return;
      }

      latestChunkObj = chunk;
      if (chunk?.usageMetadata) {
        latestUsage = normalizeGeminiUsage(chunk.usageMetadata);
      }

      const candidate = chunk?.candidates?.[0];
      const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
      for (const part of parts) {
        if (!part || typeof part.text !== "string" || part.text.length === 0) continue;
        markFirstToken();
        if (part.thought === true) {
          fullReasoning += part.text;
          onEvent("reasoning_delta", { delta: part.text });
        } else {
          fullText += part.text;
          onEvent("text_delta", { delta: part.text });
        }
      }

      for (const cit of extractGeminiCitations(candidate)) {
        if (!citationsMap.has(cit.url)) {
          citationsMap.set(cit.url, cit);
        }
      }
    }
  });

  if (streamErrorMsg && !fullText) {
    const err = new Error(streamErrorMsg);
    err.status = 502;
    err.errorType = "gemini_stream_error";
    throw err;
  }

  const blockErr = checkGeminiBlockError(latestChunkObj, Boolean(fullText));
  if (blockErr) {
    const err = new Error(blockErr);
    err.status = 422;
    err.errorType = "gemini_blocked_or_truncated";
    err.rawError = latestChunkObj;
    throw err;
  }

  const latencyMs = Date.now() - startedAt;
  const finalResult = {
    ok: true,
    provider: "gemini",
    protocol: "gemini_v1beta",
    endpoint: endpointUrl,
    requested_model: target.display_model_id,
    wire_model: target.wire_model,
    thinking_level: target.thinking_level,
    id: latestChunkObj?.responseId || null,
    model: latestChunkObj?.modelVersion || target.wire_model,
    output_text: fullText,
    reasoning_text: fullReasoning,
    citations: Array.from(citationsMap.values()),
    web_searches: [],
    usage: latestUsage,
    ttft_ms: ttftMs ?? latencyMs,
    latency_ms: latencyMs,
    attempts,
    retry_log: retryLog,
    request_payload: requestPayload,
    raw_response: latestChunkObj
  };

  logger.info(
    category,
    `Completed SSE ${finalResult.model} in ${latencyMs}ms`,
    {
      inference_complete: true,
      provider: "gemini",
      model: finalResult.model,
      output_chars: fullText.length,
      reasoning_chars: fullReasoning.length,
      usage: latestUsage,
      ttft_ms: finalResult.ttft_ms,
      latency_ms: latencyMs,
      attempts
    },
    traceId
  );

  onEvent("done", finalResult);
  return finalResult;
}
