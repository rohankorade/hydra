import { consumeSseStream } from "../sseParser.js";
import { fetchWithAdaptiveBackoff } from "../retryEngine.js";
import { markRuntimeModelSamplingUnsupported } from "../modelCatalog.js";
import { logger } from "../debugLogger.js";

/**
 * Sanitizes multi-turn input into pure text Responses API message items.
 * When `statelessStoreFalse` is true (OpenAI `store: false`), drops any stateful
 * `item_reference` or `rs_...` reasoning items so upstream never returns 400/404.
 */
export function sanitizeMessagesForResponses(input, { statelessStoreFalse = false } = {}) {
  if (typeof input === "string") {
    return input;
  }

  if (Array.isArray(input)) {
    const out = [];
    for (const msg of input) {
      if (!msg || typeof msg !== "object") continue;

      if (msg.type === "reasoning") {
        if (statelessStoreFalse || msg.content == null || msg.summary == null) continue;
      }
      if (msg.type === "item_reference" && statelessStoreFalse) {
        continue;
      }
      if (msg.type && msg.type !== "message" && !msg.role) {
        if (!statelessStoreFalse) out.push(msg);
        continue;
      }

      const role =
        msg.role === "assistant" || msg.role === "model"
          ? "assistant"
          : msg.role === "developer" || msg.role === "system"
          ? "developer"
          : "user";

      const textType = role === "assistant" ? "output_text" : "input_text";

      if (typeof msg.content === "string") {
        if (!msg.content.trim() && role === "assistant") continue;
        out.push({
          role,
          content: [{ type: textType, text: msg.content }]
        });
      } else if (Array.isArray(msg.content)) {
        const textBlocks = msg.content
          .filter((b) => b && typeof b === "object" && typeof b.text === "string" && b.text.length > 0)
          .map((b) => ({ type: textType, text: b.text }));
        if (textBlocks.length > 0) {
          out.push({ role, content: textBlocks });
        }
      }
    }
    return out;
  }

  return String(input ?? "");
}

export function buildResponsesPayload({
  target,
  system = "",
  input,
  web_search = false,
  temperature = null,
  top_p = null,
  max_output_tokens = null,
  stream = false,
  forceOmitSampling = false
}) {
  const statelessStoreFalse = target.store === false;
  const payload = {
    model: target.wire_model,
    input: sanitizeMessagesForResponses(input, { statelessStoreFalse }),
    stream: Boolean(stream)
  };

  if (statelessStoreFalse) {
    payload.store = false;
  }

  if (system && typeof system === "string" && system.trim()) {
    payload.instructions = system.trim();
  }

  if (web_search && target.supports_web_search) {
    payload.tools = [{ type: "web_search" }];
  }

  const lvl = target.thinking_level;
  if (lvl && lvl !== "none" && lvl !== "off" && lvl !== "auto") {
    payload.reasoning =
      target.provider === "openai"
        ? { effort: lvl, summary: "auto" }
        : { effort: lvl };
  }

  if (target.sampling_allowed && !forceOmitSampling) {
    if (typeof temperature === "number" && !Number.isNaN(temperature)) {
      payload.temperature = temperature;
    }
    if (typeof top_p === "number" && !Number.isNaN(top_p)) {
      payload.top_p = top_p;
    }
  }

  const reqMax = Number(max_output_tokens);
  if (Number.isFinite(reqMax) && reqMax > 0) {
    payload.max_output_tokens = Math.min(reqMax, target.max_output_tokens || 128000);
  }

  return payload;
}

export function normalizeResponsesJson(raw) {
  if (!raw || typeof raw !== "object") {
    return {
      id: null,
      model: null,
      output_text: "",
      reasoning_text: "",
      citations: [],
      web_searches: [],
      usage: null
    };
  }

  const textParts = [];
  const reasoningParts = [];
  const citationsMap = new Map();
  const webSearches = [];

  if (Array.isArray(raw.output)) {
    for (const item of raw.output) {
      if (!item || typeof item !== "object") continue;

      if (item.type === "message" && Array.isArray(item.content)) {
        for (const block of item.content) {
          if ((block.type === "output_text" || block.type === "text") && typeof block.text === "string") {
            textParts.push(block.text);
          }
          if (Array.isArray(block.annotations)) {
            for (const ann of block.annotations) {
              const url = ann.url || ann.url_citation?.url;
              const title = ann.title || ann.url_citation?.title || url;
              if (url && !citationsMap.has(url)) {
                citationsMap.set(url, { url, title });
              }
            }
          }
        }
      } else if (item.type === "reasoning") {
        if (Array.isArray(item.summary)) {
          for (const s of item.summary) {
            if (s?.text) reasoningParts.push(s.text);
          }
        }
        if (Array.isArray(item.content)) {
          for (const c of item.content) {
            if (c?.text) reasoningParts.push(c.text);
          }
        }
      } else if (item.type === "web_search_call") {
        webSearches.push({
          id: item.id,
          status: item.status || "completed",
          action: item.action || null
        });
      }
    }
  }

  let outputText = textParts.join("");
  if (!outputText && typeof raw.output_text === "string") {
    outputText = raw.output_text;
  }
  if (!outputText && raw.choices?.[0]?.message?.content) {
    outputText = raw.choices[0].message.content;
  }

  let reasoningText = reasoningParts.join("\n").trim();
  if (!reasoningText && raw.choices?.[0]?.message?.reasoning_content) {
    reasoningText = raw.choices[0].message.reasoning_content;
  }

  let usage = null;
  if (raw.usage) {
    const inputTokens = raw.usage.input_tokens ?? raw.usage.prompt_tokens ?? 0;
    const rawOutputTokens = raw.usage.output_tokens ?? raw.usage.completion_tokens ?? 0;
    const reasoningTokens =
      raw.usage.output_tokens_details?.reasoning_tokens ??
      raw.usage.completion_tokens_details?.reasoning_tokens ??
      0;
    const cachedTokens =
      raw.usage.input_tokens_details?.cached_tokens ??
      raw.usage.prompt_tokens_details?.cached_tokens ??
      0;
    const visibleOutputTokens =
      rawOutputTokens >= reasoningTokens && reasoningTokens > 0
        ? rawOutputTokens - reasoningTokens
        : rawOutputTokens;

    usage = {
      input_tokens: inputTokens,
      output_tokens: rawOutputTokens,
      visible_output_tokens: visibleOutputTokens,
      reasoning_tokens: reasoningTokens,
      cached_tokens: cachedTokens,
      total_tokens: raw.usage.total_tokens ?? inputTokens + rawOutputTokens
    };
  }

  return {
    id: raw.id || null,
    model: raw.model || null,
    output_text: outputText,
    reasoning_text: reasoningText,
    citations: Array.from(citationsMap.values()),
    web_searches: webSearches,
    usage
  };
}

function isUnsupportedSampling400(err) {
  if (err?.status !== 400) return false;
  return /temperature|top_p|unsupported parameter/i.test(String(err.message || ""));
}

export async function executeResponsesAdapter(
  {
    target,
    catalog,
    apiKey,
    system,
    input,
    web_search = false,
    temperature = null,
    top_p = null,
    max_output_tokens = null,
    max_retries = 4,
    stream = false
  },
  { signal = null, onEvent = () => {}, traceId = null } = {}
) {
  const startedAt = Date.now();
  const endpointUrl = `${target.base_url}/responses`;
  const category = `${target.provider.toUpperCase()}_RESPONSES`;

  let requestPayload = buildResponsesPayload({
    target,
    system,
    input,
    web_search,
    temperature,
    top_p,
    max_output_tokens,
    stream
  });

  onEvent("request_meta", {
    provider: target.provider,
    protocol: "responses",
    endpoint: endpointUrl,
    model: target.wire_model,
    thinking_level: target.thinking_level,
    request_payload: requestPayload
  });

  let fetchResult;
  try {
    fetchResult = await fetchWithAdaptiveBackoff({
      provider: target.provider,
      url: endpointUrl,
      headers: { Authorization: `Bearer ${apiKey}` },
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
    // Self-healing fallback if an upstream reasoning model rejects temperature/top_p with HTTP 400
    if (
      isUnsupportedSampling400(err) &&
      (requestPayload.temperature !== undefined || requestPayload.top_p !== undefined)
    ) {
      markRuntimeModelSamplingUnsupported(catalog, target.wire_model);
      logger.warn(
        category,
        `Model "${target.wire_model}" rejected sampling params; stripping temperature/top_p and retrying immediately`,
        { model: target.wire_model },
        traceId
      );
      requestPayload = buildResponsesPayload({
        target,
        system,
        input,
        web_search,
        temperature: null,
        top_p: null,
        max_output_tokens,
        stream,
        forceOmitSampling: true
      });
      onEvent("request_meta", {
        provider: target.provider,
        protocol: "responses",
        endpoint: endpointUrl,
        model: target.wire_model,
        thinking_level: target.thinking_level,
        request_payload: requestPayload
      });
      fetchResult = await fetchWithAdaptiveBackoff({
        provider: target.provider,
        url: endpointUrl,
        headers: { Authorization: `Bearer ${apiKey}` },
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
    const normalized = normalizeResponsesJson(rawJson);
    const latencyMs = Date.now() - startedAt;

    if (stream) {
      if (normalized.reasoning_text) onEvent("reasoning_delta", { delta: normalized.reasoning_text });
      if (normalized.output_text) onEvent("text_delta", { delta: normalized.output_text });
    }

    const result = {
      ok: true,
      provider: target.provider,
      protocol: "responses",
      endpoint: endpointUrl,
      requested_model: target.display_model_id,
      wire_model: target.wire_model,
      thinking_level: target.thinking_level,
      ...normalized,
      model: normalized.model || target.wire_model,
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
        provider: target.provider,
        model: result.model,
        output_chars: result.output_text.length,
        reasoning_chars: result.reasoning_text.length,
        usage: result.usage,
        ttft_ms: latencyMs,
        latency_ms: latencyMs,
        attempts
      },
      traceId
    );

    if (stream) onEvent("done", result);
    return result;
  }

  // Spec-compliant SSE stream consumption with 90s sliding idle-chunk watchdog
  let fullText = "";
  let fullReasoning = "";
  let ttftMs = null;
  let completedResponseObj = null;
  const citationsMap = new Map();
  const webSearches = [];
  let streamErrorObj = null;

  const markFirstToken = () => {
    if (ttftMs === null) ttftMs = Date.now() - startedAt;
  };

  await consumeSseStream(resp.body, {
    signal,
    idleTimeoutMs: 90_000,
    onFrame: ({ data }) => {
      const trimmed = data.trim();
      if (!trimmed || trimmed === "[DONE]") return;

      let evt = null;
      try {
        evt = JSON.parse(trimmed);
      } catch {
        return;
      }

      const evtType = evt.type || "";

      if (evtType === "response.output_text.delta" && typeof evt.delta === "string") {
        markFirstToken();
        fullText += evt.delta;
        onEvent("text_delta", { delta: evt.delta });
      } else if (
        (evtType === "response.reasoning_summary_text.delta" ||
          evtType === "response.reasoning_text.delta" ||
          evtType === "response.reasoning.delta") &&
        typeof evt.delta === "string"
      ) {
        markFirstToken();
        fullReasoning += evt.delta;
        onEvent("reasoning_delta", { delta: evt.delta });
      } else if (evtType.startsWith("response.web_search_call")) {
        webSearches.push({ type: evtType, item_id: evt.item_id || null });
        onEvent("tool_status", { tool: "web_search", status: evtType });
      } else if (evtType === "response.output_text.annotation.added" && evt.annotation) {
        const url = evt.annotation.url || evt.annotation.url_citation?.url;
        const title = evt.annotation.title || evt.annotation.url_citation?.title || url;
        if (url && !citationsMap.has(url)) {
          citationsMap.set(url, { url, title });
        }
      } else if (evtType === "response.completed" || evtType === "response.done") {
        completedResponseObj = evt.response || evt;
      } else if (evtType === "response.failed" || evtType === "error" || evt.error) {
        const msg =
          evt.error?.message ||
          evt.response?.error?.message ||
          evt.message ||
          "Upstream SSE stream error";
        streamErrorObj = { message: msg, raw: evt };
      } else if (evt.choices?.[0]?.delta) {
        const d = evt.choices[0].delta;
        if (typeof d.reasoning_content === "string" && d.reasoning_content) {
          markFirstToken();
          fullReasoning += d.reasoning_content;
          onEvent("reasoning_delta", { delta: d.reasoning_content });
        }
        if (typeof d.content === "string" && d.content) {
          markFirstToken();
          fullText += d.content;
          onEvent("text_delta", { delta: d.content });
        }
      }
    }
  });

  if (streamErrorObj && !fullText) {
    const err = new Error(streamErrorObj.message);
    err.status = 502;
    err.errorType = "upstream_stream_error";
    err.rawError = streamErrorObj.raw;
    throw err;
  }

  const normalizedCompleted = completedResponseObj
    ? normalizeResponsesJson(completedResponseObj)
    : null;

  // If upstream only delivered summary reasoning inside response.completed rather than deltas, emit it once
  if (!fullReasoning && normalizedCompleted?.reasoning_text) {
    fullReasoning = normalizedCompleted.reasoning_text;
    onEvent("reasoning_delta", { delta: fullReasoning });
  }
  if (!fullText && normalizedCompleted?.output_text) {
    fullText = normalizedCompleted.output_text;
    onEvent("text_delta", { delta: fullText });
  }

  const mergedCitations =
    citationsMap.size > 0
      ? Array.from(citationsMap.values())
      : normalizedCompleted?.citations || [];

  const latencyMs = Date.now() - startedAt;
  const finalResult = {
    ok: true,
    provider: target.provider,
    protocol: "responses",
    endpoint: endpointUrl,
    requested_model: target.display_model_id,
    wire_model: target.wire_model,
    thinking_level: target.thinking_level,
    id: normalizedCompleted?.id || null,
    model: normalizedCompleted?.model || target.wire_model,
    output_text: fullText,
    reasoning_text: fullReasoning,
    citations: mergedCitations,
    web_searches:
      normalizedCompleted?.web_searches?.length > 0
        ? normalizedCompleted.web_searches
        : webSearches,
    usage: normalizedCompleted?.usage || null,
    ttft_ms: ttftMs ?? latencyMs,
    latency_ms: latencyMs,
    attempts,
    retry_log: retryLog,
    request_payload: requestPayload,
    raw_response: completedResponseObj
  };

  logger.info(
    category,
    `Completed SSE ${finalResult.model} in ${latencyMs}ms`,
    {
      inference_complete: true,
      provider: target.provider,
      model: finalResult.model,
      output_chars: fullText.length,
      reasoning_chars: fullReasoning.length,
      usage: finalResult.usage,
      ttft_ms: finalResult.ttft_ms,
      latency_ms: latencyMs,
      attempts
    },
    traceId
  );

  onEvent("done", finalResult);
  return finalResult;
}
