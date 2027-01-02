import { registerProgressModels } from "./inference-progress.js";

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_CONTEXT_WINDOW = 128_000;
const DEFAULT_MAX_TOKENS = 16_384;
const PROGRESS_PROFILE_IDS = new Set(["qwen4", "qwen4r"]);

export function normalizeBaseUrl(value) {
  return String(value ?? "")
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/v1$/i, "");
}

function finitePositive(...values) {
  for (const value of values) {
    const number = Number(value);
    if (Number.isFinite(number) && number > 0) return number;
  }
  return undefined;
}

function perMillion(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number * 1_000_000 : 0;
}

function booleanValue(...values) {
  return values.some((value) => value === true || value === "true" || value === 1);
}

function explicitBoolean(...values) {
  for (const value of values) {
    if (value === true || value === "true") return true;
    if (value === false || value === "false") return false;
  }
  return undefined;
}

function isSingleSystemMessageModel(id, row, entry, info) {
  const engineAdapter = String(
    row?.engine_adapter ??
    info?.engine_adapter ??
    entry?.engine_adapter ??
    info?.remote_host_profile?.engine ??
    "",
  ).trim().toLowerCase();
  if (engineAdapter === "ternary") return true;
  return /\b(?:bonsai|ternary)\b/i.test(id);
}

function advertisesProgress(row, entry, info) {
  if (booleanValue(
    row?.supports_prompt_progress,
    info?.supports_prompt_progress,
    entry?.supports_prompt_progress,
    row?.supports_inference_progress,
    info?.supports_inference_progress,
    entry?.supports_inference_progress,
  )) {
    return true;
  }
  const profileId = String(info?.remote_host_profile?.profile_id ?? "").trim().toLowerCase();
  return PROGRESS_PROFILE_IDS.has(profileId);
}

function metadataFor(id, metadata) {
  const entry = metadata.get(id) ?? {};
  const info = entry.model_info ?? {};
  return { entry, info };
}

export function mapModels(modelsPayload, modelInfoPayload, providerId, requestBaseUrl, options = {}) {
  const metadata = new Map();
  for (const entry of modelInfoPayload?.data ?? []) {
    const id = entry?.model_name ?? entry?.id;
    if (typeof id === "string" && id) metadata.set(id, entry);
  }

  const seen = new Set();
  const models = [];
  const progressModelIds = [];
  for (const row of modelsPayload?.data ?? []) {
    const id = typeof row?.id === "string" ? row.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const { entry, info } = metadataFor(id, metadata);
    const supportsVision = booleanValue(
      info.supports_vision,
      info.supports_image_input,
      entry.supports_vision,
    );
    const supportsReasoning = booleanValue(
      row.supports_reasoning_effort,
      info.supports_reasoning,
      info.supports_reasoning_effort,
      entry.supports_reasoning,
    );
    const supportsReasoningEffort = row.supports_reasoning_effort === true;
    const explicitMidConvoSystem = explicitBoolean(
      row.supports_mid_convo_system_messages,
      info.supports_mid_convo_system_messages,
      entry.supports_mid_convo_system_messages,
    );
    const supportsMidConvoSystemMessages =
      explicitMidConvoSystem ?? !isSingleSystemMessageModel(id, row, entry, info);
    if (advertisesProgress(row, entry, info)) {
      progressModelIds.push(id);
    }

    const contextWindow = finitePositive(info.context_window, info.max_input_tokens,
      info.max_tokens, entry.context_window, row.context_window) ?? DEFAULT_CONTEXT_WINDOW;
    const requestedOutput = finitePositive(info.max_output_tokens, info.max_completion_tokens,
      entry.max_output_tokens, row.max_output_tokens) ?? DEFAULT_MAX_TOKENS;
    // Reserve enough input space even for models with a small native context.
    const maxTokens = Math.min(requestedOutput, Math.max(1, Math.floor(contextWindow / 4)));

    models.push({
      id,
      name: typeof info.display_name === "string" ? info.display_name : id,
      provider: providerId,
      api: "openai-completions",
      baseUrl: requestBaseUrl,
      reasoning: supportsReasoning,
      ...(supportsReasoningEffort && row.reasoning_effort_off === "off" ? {
        thinkingLevelMap: { off: "off", minimal: "low", medium: "high", max: "xhigh" },
      } : {}),
      input: supportsVision ? ["text", "image"] : ["text"],
      cost: {
        input: perMillion(info.input_cost_per_token),
        output: perMillion(info.output_cost_per_token),
        cacheRead: perMillion(info.cache_read_input_token_cost),
        cacheWrite: perMillion(info.cache_creation_input_token_cost),
      },
      contextWindow,
      maxTokens,
      compat: {
        sendSessionAffinityHeaders: true,
        sessionAffinityFormat: "openrouter",
        supportsStore: false,
        supportsDeveloperRole: false,
        supportsReasoningEffort,
        supportsMidConvoSystemMessages,
        maxTokensField: "max_tokens",
      },
    });
  }

  registerProgressModels(progressModelIds, { replace: options.replaceProgressModels === true });
  return models;
}

async function fetchJson(url, apiKey, { fetchImpl, signal, timeoutMs }) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const response = await fetchImpl(url, {
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    signal: requestSignal,
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    const suffix = body ? `: ${body.slice(0, 300)}` : "";
    throw new Error(`${url} returned HTTP ${response.status}${suffix}`);
  }

  return response.json();
}

export async function discoverModels(baseUrl, apiKey, options = {}) {
  const base = normalizeBaseUrl(baseUrl);
  if (!base) throw new Error("OPENAPI base URL is required");
  if (!apiKey) throw new Error("OPENAPI key is required");

  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const modelsPayload = await fetchJson(`${base}/v1/models`, apiKey, {
    fetchImpl,
    signal: options.signal,
    timeoutMs,
  });

  let modelInfoPayload;
  try {
    modelInfoPayload = await fetchJson(`${base}/model/info`, apiKey, {
      fetchImpl,
      signal: options.signal,
      timeoutMs,
    });
  } catch (error) {
    if (options.signal?.aborted) throw options.signal.reason;
    options.onWarning?.(
      `Model metadata was unavailable; using safe defaults (${error instanceof Error ? error.message : String(error)})`,
    );
  }

  const models = mapModels(modelsPayload, modelInfoPayload, options.providerId, `${base}/v1`, {
    replaceProgressModels: true,
  });
  if (models.length === 0) throw new Error("OPENAPI returned no models from /v1/models");
  return models;
}
