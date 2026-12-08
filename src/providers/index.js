import { loadConfig, resolveProviderApiKey } from "../configLoader.js";
import { getCatalog, resolveExecutionTarget } from "../modelCatalog.js";
import { executeResponsesAdapter } from "./responsesAdapter.js";
import { executeGeminiAdapter } from "./geminiAdapter.js";

export async function executeUnifiedTextInference(
  options = {},
  { signal = null, onEvent = () => {}, traceId = null } = {}
) {
  const config = loadConfig();
  const catalog = await getCatalog();

  const target = resolveExecutionTarget(
    {
      provider: options.provider,
      model: options.model,
      thinking_level: options.thinking_level ?? options.reasoning_effort,
      thinking_budget: options.thinking_budget
    },
    catalog
  );

  const apiKey = options.overrideApiKey || resolveProviderApiKey(target.provider, config);
  if (!apiKey) {
    const envName = config.providers[target.provider]?.env_key || "API_KEY";
    const err = new Error(`Missing ${envName} in server .env for provider "${target.provider_name}".`);
    err.status = 401;
    err.errorType = "missing_api_key";
    throw err;
  }

  const maxRetries =
    typeof options.max_retries === "number"
      ? Math.max(0, Math.min(8, options.max_retries))
      : config.retry.max_retries;

  const adapterArgs = {
    target,
    catalog,
    apiKey,
    system: options.system || "",
    input: options.input,
    web_search: Boolean(options.web_search),
    temperature: typeof options.temperature === "number" ? options.temperature : null,
    top_p: typeof options.top_p === "number" ? options.top_p : null,
    max_output_tokens: options.max_output_tokens || null,
    max_retries: maxRetries,
    stream: Boolean(options.stream)
  };

  if (target.protocol === "gemini_v1beta") {
    return executeGeminiAdapter(adapterArgs, { signal, onEvent, traceId });
  }

  return executeResponsesAdapter(adapterArgs, { signal, onEvent, traceId });
}
