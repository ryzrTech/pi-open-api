const DEFAULT_PROGRESS_MODELS = new Set([
  "Qwen4 XS",
  "Qwen4 R XS",
  "Qwen4-35B-A3B XS",
]);
const STATUS_KEY = "orca-inference-progress";
const discoveredProgressModels = new Set();

export function registerProgressModels(modelIds, { replace = false } = {}) {
  if (replace) discoveredProgressModels.clear();
  for (const id of modelIds ?? []) {
    if (typeof id === "string" && id.trim()) {
      discoveredProgressModels.add(id.trim());
    }
  }
}

export function supportsInferenceProgress(modelId) {
  if (typeof modelId !== "string") return false;
  const normalized = modelId.trim();
  if (!normalized) return false;
  return DEFAULT_PROGRESS_MODELS.has(normalized) || discoveredProgressModels.has(normalized);
}

export function setupInferenceProgress(pi, providerId, options = {}) {
  const isProgressModel = options.isProgressModel ?? supportsInferenceProgress;
  let phase;
  let lastStatus;
  const publish = (ctx, status) => {
    const value = status ? JSON.stringify(status) : undefined;
    if (value === lastStatus) return;
    lastStatus = value;
    ctx.ui.setStatus(STATUS_KEY, value);
  };
  const isTarget = (provider, model) => provider === providerId && isProgressModel(model);

  pi.on("before_provider_request", ({ payload }, ctx) => {
    if (!isTarget(ctx.model?.provider, ctx.model?.id) || payload?.stream !== true) return;
    phase = "waiting";
    publish(ctx, { phase });
    return { ...payload, return_progress: true };
  });

  pi.on("provider_stream_event", ({ provider, model, data }, ctx) => {
    if (provider !== providerId) return;
    const hasProgressFrame = Boolean(data?.orca_inference_progress || data?.prompt_progress);
    if (!phase) {
      if (!hasProgressFrame) return;
      phase = "waiting";
    } else if (!isTarget(provider, model) && !hasProgressFrame) {
      // Allow thinking/responding transitions if this stream already entered a progress phase.
      if (phase !== "queued" && phase !== "reading" && phase !== "thinking" && phase !== "responding") return;
    }
    if (data?.orca_inference_progress?.phase === "queued" && (phase === "waiting" || phase === "queued")) {
      phase = "queued";
      const ahead = data.orca_inference_progress.ahead;
      const label = typeof data.orca_inference_progress.label === "string"
        ? data.orca_inference_progress.label
        : Number.isSafeInteger(ahead) && ahead > 0
          ? `In queue(${ahead})`
          : "In queue(1)";
      publish(ctx, { phase, ...(Number.isSafeInteger(ahead) && ahead > 0 ? { ahead } : {}), label });
      return;
    }
    const progress = data?.prompt_progress;
    if (progress && phase !== "thinking" && phase !== "responding") {
      const processed = progress.processed;
      const total = progress.total;
      const cache = progress.cache ?? 0;
      if ([processed, total, cache].every(Number.isSafeInteger) && 0 <= cache && cache <= processed && processed <= total && total > 0) {
        phase = "reading";
        publish(ctx, { phase, processed, total, cache });
      }
      return;
    }
    const delta = data?.choices?.[0]?.delta;
    if (delta?.content || delta?.tool_calls?.length) {
      phase = "responding";
      publish(ctx, { phase });
    } else if (phase !== "responding" && (delta?.reasoning_content || delta?.reasoning || delta?.reasoning_text)) {
      phase = "thinking";
      publish(ctx, { phase });
    }
  });

  const clear = (_event, ctx) => {
    phase = undefined;
    publish(ctx, undefined);
  };
  for (const event of ["message_end", "agent_end", "session_shutdown"]) {
    pi.on(event, (detail, ctx) => {
      if (event !== "message_end" || detail.message.role === "assistant") clear(detail, ctx);
    });
  }
}
