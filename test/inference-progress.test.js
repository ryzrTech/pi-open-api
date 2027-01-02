import assert from "node:assert/strict";
import test from "node:test";
import {
  registerProgressModels,
  setupInferenceProgress,
  supportsInferenceProgress,
} from "../src/inference-progress.js";

for (const modelId of ["Qwen4 XS", "Qwen4 R XS", "Qwen4-35B-A3B XS"]) {
  test(`reports per-call progress and clears it for ${modelId}`, () => {
    const handlers = new Map();
    const states = [];
    const ctx = {
      model: { provider: "OpenAPI", id: modelId },
      ui: { setStatus: (_key, text) => states.push(text && JSON.parse(text)) },
    };
    setupInferenceProgress({ on: (event, handler) => handlers.set(event, handler) }, "OpenAPI");
    const frame = (data) => handlers.get("provider_stream_event")({
      provider: ctx.model.provider, model: ctx.model.id, data,
    }, ctx);

    assert.deepEqual(handlers.get("before_provider_request")({ payload: { stream: true } }, ctx), {
      stream: true, return_progress: true,
    });
    frame({ orca_inference_progress: { phase: "queued" } });
    frame({ orca_inference_progress: { phase: "queued", ahead: 2 } });
    frame({ prompt_progress: { processed: 96000, total: 140000, cache: 92000 } });
    frame({ prompt_progress: { processed: 120000, total: 140000, cache: 92000 } });
    frame({ choices: [{ delta: { reasoning_content: "Checking" } }] });
    frame({ choices: [{ delta: { content: "Ready" } }] });
    handlers.get("message_end")({ message: { role: "assistant" } }, ctx);
    assert.deepEqual(states, [
      { phase: "waiting" },
      { phase: "queued", label: "In queue(1)" },
      { phase: "queued", ahead: 2, label: "In queue(2)" },
      { phase: "reading", processed: 96000, total: 140000, cache: 92000 },
      { phase: "reading", processed: 120000, total: 140000, cache: 92000 },
      { phase: "thinking" },
      { phase: "responding" },
      undefined,
    ]);
  });
}

test("supports dynamically advertised progress models and ignores unrelated ones on request", () => {
  registerProgressModels(["Gateway Progress Model"], { replace: true });
  assert.equal(supportsInferenceProgress("Gateway Progress Model"), true);
  assert.equal(supportsInferenceProgress("Unrelated Model"), false);

  const handlers = new Map();
  const states = [];
  const ctx = {
    model: { provider: "OpenAPI", id: "Unrelated Model" },
    ui: { setStatus: (_key, text) => states.push(text && JSON.parse(text)) },
  };
  setupInferenceProgress({ on: (event, handler) => handlers.set(event, handler) }, "OpenAPI");

  // Does not inject return_progress for unrelated models.
  assert.equal(handlers.get("before_provider_request")({ payload: { stream: true } }, ctx), undefined);

  // Still surfaces server-emitted prompt_progress frames if received.
  handlers.get("provider_stream_event")({
    provider: "OpenAPI",
    model: "Unrelated Model",
    data: { prompt_progress: { processed: 5000, total: 10000 } },
  }, ctx);
  handlers.get("provider_stream_event")({
    provider: "OpenAPI",
    model: "Unrelated Model",
    data: { choices: [{ delta: { content: "Hi" } }] },
  }, ctx);
  handlers.get("agent_end")({}, ctx);
  assert.deepEqual(states, [
    { phase: "reading", processed: 5000, total: 10000, cache: 0 },
    { phase: "responding" },
    undefined,
  ]);
});
