import assert from "node:assert/strict";
import test from "node:test";
import { discoverModels, mapModels, normalizeBaseUrl } from "../src/discovery.js";
import { supportsInferenceProgress } from "../src/inference-progress.js";

test("normalizes gateway URLs", () => {
  assert.equal(normalizeBaseUrl("https://ai.example.com/v1/"), "https://ai.example.com");
});

test("enables native effort and explicit Off for advertised Qwen4 profiles", () => {
  const [qwen, other] = mapModels({ data: [
    { id: "Qwen4 XS", supports_reasoning_effort: true, reasoning_effort_off: "off" },
    { id: "another-model" },
  ] }, undefined, "openapi", "http://gateway/v1");
  assert.equal(qwen.reasoning, true);
  assert.equal(qwen.compat.supportsReasoningEffort, true);
  assert.equal(qwen.compat.supportsMidConvoSystemMessages, true);
  assert.deepEqual(qwen.thinkingLevelMap, { off: "off", minimal: "low", medium: "high", max: "xhigh" });
  assert.equal(other.compat.supportsReasoningEffort, false);
  assert.equal(other.compat.supportsMidConvoSystemMessages, true);
});

test("enables mid-conversation system messages except for single-system-message models", () => {
  const models = mapModels(
    {
      data: [
        { id: "Qwen4 XS", supports_reasoning_effort: true, reasoning_effort_off: "off" },
        { id: "Qwen4 XL", supports_reasoning_effort: true, reasoning_effort_off: "off" },
        { id: "Qwen4 R XS", supports_reasoning_effort: true, reasoning_effort_off: "off" },
        { id: "Qwen4 R XL", supports_reasoning_effort: true, reasoning_effort_off: "off" },
        { id: "Retina:35B" },
        { id: "Inkling 2 Mini" },
        { id: "ornith-1.5:35b" },
        { id: "Bonsai 2 27B" },
        { id: "custom-ternary-model" },
        { id: "explicit-disabled", supports_mid_convo_system_messages: false },
        { id: "Bonsai-Override", supports_mid_convo_system_messages: true },
        { id: "Custom Progress Model", supports_prompt_progress: true },
      ],
    },
    {
      data: [
        { model_name: "custom-ternary-model", model_info: { engine_adapter: "ternary" } },
        { model_name: "Qwen4 R XS", model_info: { remote_host_profile: { profile_id: "qwen4r", engine: "chroma" } } },
      ],
    },
    "OpenAPI",
    "https://api.example.com/v1",
  );
  const byId = new Map(models.map((m) => [m.id, m]));

  for (const id of ["Qwen4 XS", "Qwen4 XL", "Qwen4 R XS", "Qwen4 R XL", "Retina:35B", "Inkling 2 Mini", "ornith-1.5:35b", "Bonsai-Override"]) {
    assert.equal(byId.get(id).compat.supportsMidConvoSystemMessages, true, id);
  }
  for (const id of ["Bonsai 2 27B", "custom-ternary-model", "explicit-disabled"]) {
    assert.equal(byId.get(id).compat.supportsMidConvoSystemMessages, false, id);
  }
  assert.equal(supportsInferenceProgress("Custom Progress Model"), true);
});

test("deduplicates /v1/models and enriches model metadata", () => {
  const models = mapModels(
    { data: [{ id: "example-model" }, { id: "example-model" }] },
    {
      data: [
        {
          model_name: "example-model",
          model_info: {
            context_window: 262144,
            max_output_tokens: 8192,
            input_cost_per_token: 0.00000001,
            output_cost_per_token: 0.00000038,
          },
        },
      ],
    },
    "openapi",
    "https://ai.example.com/v1",
  );

  assert.equal(models.length, 1);
  assert.equal(models[0].id, "example-model");
  assert.equal(models[0].compat.sendSessionAffinityHeaders, true);
  assert.equal(models[0].compat.sessionAffinityFormat, "openrouter");
  assert.equal(models[0].contextWindow, 262144);
  assert.equal(models[0].maxTokens, 8192);
  assert.equal(models[0].cost.input, 0.01);
  assert.equal(models[0].cost.output, 0.38);
});

test("uses the published output allowance instead of the 16K fallback", () => {
  const [model] = mapModels(
    { data: [{ id: "example-model", context_window: 262144 }] },
    { data: [{ model_name: "example-model", model_info: {
      max_input_tokens: 262144,
      max_output_tokens: 65536,
    } }] },
    "openapi",
    "https://api.example.com/v1",
  );
  assert.equal(model.contextWindow, 262144);
  assert.equal(model.maxTokens, 65536);
});

test("uses /v1/models as the authority when optional metadata is unavailable", async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.endsWith("/model/info")) return new Response("missing", { status: 404 });
    return Response.json({ data: [{ id: "gemma4:12B" }] });
  };

  const warnings = [];
  const models = await discoverModels("https://ai.example.com", "example-token", {
    providerId: "openapi",
    fetchImpl,
    onWarning: (message) => warnings.push(message),
  });

  assert.deepEqual(calls, [
    "https://ai.example.com/v1/models",
    "https://ai.example.com/model/info",
  ]);
  assert.equal(models[0].id, "gemma4:12B");
  assert.equal(models[0].contextWindow, 128000);
  assert.equal(warnings.length, 1);
});

 test("keeps native context and reserves input space when output defaults are larger", () => {
  const [small, medium] = mapModels({ data: [
    { id: "small", context_window: 2048 }, { id: "medium", context_window: 16384 },
  ] }, undefined, "openapi", "http://gateway/v1");
  assert.equal(small.contextWindow, 2048);
  assert.equal(small.maxTokens, 512);
  assert.equal(medium.contextWindow, 16384);
  assert.equal(medium.maxTokens, 4096);
});
