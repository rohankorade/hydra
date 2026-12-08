import crypto from "node:crypto";
import { executeUnifiedTextInference } from "./providers/index.js";
import { saveWorkbenchRun } from "./hydraDb.js";
import { settlePostTurnCredits } from "./creditService.js";

function resolveOptionalCallerOverrideKey(req) {
  // Prevent local SDK dummy tokens (e.g., "Bearer dummy" from Cursor/OpenCode) from overwriting server .env keys
  const optIn = req.headers["x-hydra-use-caller-key"];
  if (optIn !== "1" && optIn !== "true") return undefined;
  const auth = req.headers.authorization || "";
  return auth.startsWith("Bearer ") ? auth.slice(7).trim() || undefined : undefined;
}

/**
 * Cross-Provider `POST /v1/chat/completions` Compatibility Gateway on `127.0.0.1:3026`.
 * Accepts standard OpenAI Chat Completions requests for ANY Grok, Gemini, or GPT model
 * and translates them transparently through Hydra's unified adapter + backoff + credit engine.
 */
export async function handleChatCompletionsCompat(req, res) {
  const body = req.body || {};
  const rawMessages = Array.isArray(body.messages) ? body.messages : [];

  const systemParts = [];
  const turnMessages = [];

  for (const m of rawMessages) {
    if (!m) continue;
    if (m.role === "system" || m.role === "developer") {
      if (typeof m.content === "string") systemParts.push(m.content);
      else if (Array.isArray(m.content)) {
        systemParts.push(m.content.map((c) => c?.text || "").join("\n"));
      }
    } else {
      turnMessages.push(m);
    }
  }

  const inferenceOpts = {
    provider: body.provider || null,
    model: body.model,
    system: systemParts.join("\n\n"),
    input: turnMessages.length > 0 ? turnMessages : body.prompt || "",
    thinking_level: body.thinking_level || body.reasoning_effort || body.reasoning?.effort || null,
    thinking_budget: body.thinking_budget ?? null,
    web_search: Boolean(body.web_search),
    temperature: typeof body.temperature === "number" ? body.temperature : null,
    top_p: typeof body.top_p === "number" ? body.top_p : null,
    max_output_tokens: body.max_completion_tokens || body.max_tokens || null,
    stream: Boolean(body.stream),
    overrideApiKey: resolveOptionalCallerOverrideKey(req)
  };

  const completionId = `chatcmpl-${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const created = Math.floor(Date.now() / 1000);
  const includeStreamUsage = Boolean(body.stream_options?.include_usage);

  const promptPreview =
    turnMessages.length > 0
      ? typeof turnMessages.at(-1)?.content === "string"
        ? turnMessages.at(-1).content
        : JSON.stringify(turnMessages.at(-1)?.content || "")
      : String(body.prompt || "");

  if (!body.stream) {
    const result = await executeUnifiedTextInference(inferenceOpts, { traceId: req.traceId });
    const savedRun = saveWorkbenchRun({
      source: "v1_chat_completions",
      provider: result.provider,
      model: result.requested_model,
      wire_model: result.wire_model,
      thinking_level: result.thinking_level,
      system_prompt: inferenceOpts.system,
      prompt: promptPreview,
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
      id: result.id || completionId,
      object: "chat.completion",
      created,
      model: result.model || result.wire_model,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: result.output_text,
            ...(result.reasoning_text ? { reasoning_content: result.reasoning_text } : {})
          },
          finish_reason: "stop"
        }
      ],
      usage: result.usage
        ? {
            prompt_tokens: result.usage.input_tokens,
            completion_tokens: result.usage.output_tokens,
            total_tokens: result.usage.total_tokens,
            ...(result.usage.reasoning_tokens
              ? { completion_tokens_details: { reasoning_tokens: result.usage.reasoning_tokens } }
              : {})
          }
        : undefined
    });
  }

  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  const abortController = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) abortController.abort();
  });

  try {
    const finalResult = await executeUnifiedTextInference(inferenceOpts, {
      signal: abortController.signal,
      traceId: req.traceId,
      onEvent: (evtType, data) => {
        if (evtType === "reasoning_delta") {
          const chunk = {
            id: completionId,
            object: "chat.completion.chunk",
            created,
            model: body.model || "hydra",
            choices: [{ index: 0, delta: { reasoning_content: data.delta }, finish_reason: null }]
          };
          res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        } else if (evtType === "text_delta") {
          const chunk = {
            id: completionId,
            object: "chat.completion.chunk",
            created,
            model: body.model || "hydra",
            choices: [{ index: 0, delta: { content: data.delta }, finish_reason: null }]
          };
          res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        } else if (evtType === "done") {
          const stopChunk = {
            id: completionId,
            object: "chat.completion.chunk",
            created,
            model: data.model || body.model || "hydra",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
          };
          res.write(`data: ${JSON.stringify(stopChunk)}\n\n`);

          if (includeStreamUsage && data.usage) {
            const usageChunk = {
              id: completionId,
              object: "chat.completion.chunk",
              created,
              model: data.model || body.model || "hydra",
              choices: [],
              usage: {
                prompt_tokens: data.usage.input_tokens,
                completion_tokens: data.usage.output_tokens,
                total_tokens: data.usage.total_tokens
              }
            };
            res.write(`data: ${JSON.stringify(usageChunk)}\n\n`);
          }
          res.write("data: [DONE]\n\n");
        }
      }
    });

    const savedRun = saveWorkbenchRun({
      source: "v1_chat_completions",
      provider: finalResult.provider,
      model: finalResult.requested_model,
      wire_model: finalResult.wire_model,
      thinking_level: finalResult.thinking_level,
      system_prompt: inferenceOpts.system,
      prompt: promptPreview,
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

    res.end();
  } catch (err) {
    if (!res.headersSent) {
      res.status(err.status || 502).json({
        error: { message: err.message, type: err.errorType || "upstream_error" }
      });
    } else {
      res.write(`data: ${JSON.stringify({ error: { message: err.message } })}\n\n`);
      res.end();
    }
  }
}

/**
 * Cross-Provider `POST /v1/responses` Compatibility Gateway on `127.0.0.1:3026`.
 * Routes Grok, GPT, AND even Gemini models through a unified OpenAI Responses contract!
 */
export async function handleResponsesCompat(req, res) {
  const body = req.body || {};
  const hasWebSearchTool =
    Boolean(body.web_search) ||
    (Array.isArray(body.tools) && body.tools.some((t) => t?.type === "web_search"));

  const inferenceOpts = {
    provider: body.provider || null,
    model: body.model,
    system: body.instructions || body.system || "",
    input: body.input ?? "",
    thinking_level: body.thinking_level || body.reasoning?.effort || body.reasoning_effort || null,
    thinking_budget: body.thinking_budget ?? null,
    web_search: hasWebSearchTool,
    temperature: typeof body.temperature === "number" ? body.temperature : null,
    top_p: typeof body.top_p === "number" ? body.top_p : null,
    max_output_tokens: body.max_output_tokens || null,
    stream: Boolean(body.stream),
    overrideApiKey: resolveOptionalCallerOverrideKey(req)
  };

  const respId = `resp_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const msgId = `msg_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const createdAt = Math.floor(Date.now() / 1000);
  const promptPreview =
    typeof body.input === "string" ? body.input : JSON.stringify(body.input ?? "").slice(0, 1000);

  const buildCompletedEnvelope = (result) => ({
    id: result.id || respId,
    object: "response",
    created_at: createdAt,
    status: "completed",
    model: result.model || result.wire_model,
    output: [
      ...(result.reasoning_text
        ? [
            {
              type: "reasoning",
              id: `rs_${respId.slice(5)}`,
              summary: [{ type: "summary_text", text: result.reasoning_text }]
            }
          ]
        : []),
      {
        type: "message",
        id: msgId,
        role: "assistant",
        status: "completed",
        content: [
          {
            type: "output_text",
            text: result.output_text,
            annotations: result.citations || []
          }
        ]
      }
    ],
    output_text: result.output_text,
    usage: result.usage
      ? {
          input_tokens: result.usage.input_tokens,
          output_tokens: result.usage.output_tokens,
          total_tokens: result.usage.total_tokens,
          output_tokens_details: { reasoning_tokens: result.usage.reasoning_tokens || 0 },
          input_tokens_details: { cached_tokens: result.usage.cached_tokens || 0 }
        }
      : undefined
  });

  if (!body.stream) {
    const result = await executeUnifiedTextInference(inferenceOpts, { traceId: req.traceId });
    const savedRun = saveWorkbenchRun({
      source: "v1_responses",
      provider: result.provider,
      model: result.requested_model,
      wire_model: result.wire_model,
      thinking_level: result.thinking_level,
      system_prompt: inferenceOpts.system,
      prompt: promptPreview,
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

    return res.json(result.raw_response?.object === "response" ? result.raw_response : buildCompletedEnvelope(result));
  }

  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  const abortController = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) abortController.abort();
  });

  const writeSse = (obj) => {
    res.write(`event: ${obj.type}\ndata: ${JSON.stringify(obj)}\n\n`);
  };

  writeSse({
    type: "response.created",
    response: { id: respId, object: "response", created_at: createdAt, status: "in_progress", model: body.model }
  });

  try {
    const finalResult = await executeUnifiedTextInference(inferenceOpts, {
      signal: abortController.signal,
      traceId: req.traceId,
      onEvent: (evtType, data) => {
        if (evtType === "reasoning_delta") {
          writeSse({ type: "response.reasoning_summary_text.delta", delta: data.delta });
        } else if (evtType === "text_delta") {
          writeSse({ type: "response.output_text.delta", item_id: msgId, delta: data.delta });
        } else if (evtType === "done") {
          writeSse({ type: "response.completed", response: buildCompletedEnvelope(data) });
          res.write("data: [DONE]\n\n");
        }
      }
    });

    const savedRun = saveWorkbenchRun({
      source: "v1_responses",
      provider: finalResult.provider,
      model: finalResult.requested_model,
      wire_model: finalResult.wire_model,
      thinking_level: finalResult.thinking_level,
      system_prompt: inferenceOpts.system,
      prompt: promptPreview,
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

    res.end();
  } catch (err) {
    if (!res.headersSent) {
      res.status(err.status || 502).json({
        error: { message: err.message, type: err.errorType || "upstream_error" }
      });
    } else {
      writeSse({ type: "error", error: { message: err.message } });
      res.end();
    }
  }
}
