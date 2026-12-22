import assert from "node:assert/strict";
import { test } from "node:test";
import lumenyCustomization from "../extensions/lumeny-customization.ts";

for (const offlineFallback of [false, true]) {
  test(`provider preserves model limits with ${offlineFallback ? "offline fallback" : "configured model IDs"}`, async (t) => {
    const env = {
      LUMENY_OPENAI_BASE_URL: "https://invalid.example/v1",
      LUMENY_OPENAI_API_KEY: "offline-test-only",
      LUMENY_OPENAI_MODEL_IDS: offlineFallback ? "" : "gpt-6.1-sol,gpt-6-sol,gpt-6-luna,gpt-future-test,gpt-5.6-sol,gpt-6-astra,claude-opus-4-8,claude-future-test",
      PI_OFFLINE: "1",
    };
    const previous = new Map([...Object.keys(env), "OPENAI_API_KEY"].map((key) => [key, process.env[key]]));
    t.after(() => {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    t.mock.method(globalThis, "fetch", async () => assert.fail("Network forbidden in provider metadata test"));
    Object.assign(process.env, env);
    const providers = new Map();
    await lumenyCustomization({ registerProvider: (name, config) => providers.set(name, config) });

    const models = new Map(providers.get("lumeny-openai").models.map((model) => [model.id, model]));
    assert.equal(models.get("gpt-6.1-sol").contextWindow, 500000);
    assert.equal(models.get("gpt-6.1-sol").maxTokens, 32768);
    for (const id of ["gpt-6-sol", "gpt-6-luna", "gpt-5.6-sol", ...(offlineFallback ? [] : ["gpt-future-test"])]) {
      assert.equal(models.get(id).contextWindow, 256000, id);
      assert.equal(models.get(id).maxTokens, 32768);
    }
    assert.equal(models.get("gpt-6-astra").contextWindow, 260000);
    assert.deepEqual([...providers.keys()], ["lumeny-openai"]);
  });
}

function setEnvironment(t, overrides = {}) {
  const env = {
    LUMENY_OPENAI_BASE_URL: "https://cpa.example/v1",
    LUMENY_OPENAI_API_KEY: "cpa-test-key",
    LUMENY_OPENAI_MODEL_IDS: "",
    PI_OFFLINE: "",
    ...overrides,
  };
  const previous = new Map([...Object.keys(env), "OPENAI_API_KEY"].map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, env);
}

async function registeredProviders() {
  const providers = new Map();
  await lumenyCustomization({ registerProvider: (name, config) => providers.set(name, config) });
  return providers;
}

test("only Astra 6.2 and 6.3 opt in to explicit tool strictness", async (t) => {
  setEnvironment(t, { LUMENY_OPENAI_MODEL_IDS: "gpt-6-astra,gpt-6.2-astra,gpt-6.3-astra,gpt-6.1-sol", PI_OFFLINE: "1" });
  const { models } = (await registeredProviders()).get("lumeny-openai");
  assert.deepEqual(models.filter((m) => m.compat?.supportsStrictMode).map((m) => m.id).sort(), [
    "gpt-6.2-astra", "gpt-6.3-astra",
  ]);
});

const geminiId = "openrouter/google/gemini-test";
const neonId = "openrouter/google/gemini-4-neon";
const claudeId = "openrouter/anthropic/claude-test";

test("discovers CPA OpenAI and OpenRouter aliases with flex routing for gemini-4-neon", async (t) => {
  setEnvironment(t);
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push(url);
    if (url === "https://cpa.example/v1/models") {
      assert.equal(options.headers.Authorization, "Bearer cpa-test-key");
      return Response.json({ data: [
        "gpt-6.1-sol", "claude-opus-4-8", geminiId, neonId, claudeId,
        geminiId, "gpt-image-2", "unrelated-model",
      ].map((id) => ({ id })) });
    }
    assert.equal(url, "https://openrouter.ai/api/v1/models");
    assert.equal(options.headers, undefined);
    return Response.json({ data: [
      {
        id: "google/gemini-test", name: "Gemini Test", context_length: 1048576,
        top_provider: { max_completion_tokens: 65536 },
        architecture: { input_modalities: ["text", "image", "audio"] },
        supported_parameters: ["reasoning", "tools"],
        pricing: { prompt: "0.000002", completion: "0.00001", input_cache_read: "0.0000002" },
      },
      {
        id: "google/gemini-4-neon", name: "Gemini 4 Neon", context_length: 1048576,
        top_provider: { max_completion_tokens: 943718 },
        architecture: { input_modalities: ["text", "image"] },
        supported_parameters: ["reasoning", "tools"],
        pricing: { prompt: "0.000003", completion: "0.000015", input_cache_read: "0.00000015" },
      },
      {
        id: "anthropic/claude-test", context_length: 200000,
        top_provider: { max_completion_tokens: 32000 },
        architecture: { input_modalities: ["text"] },
        supported_parameters: ["tools"],
      },
      { id: "google/not-exposed-by-cpa", context_length: 1000000 },
    ] });
  });
  const providers = await registeredProviders();
  assert.deepEqual([...providers.keys()], ["lumeny-openai", "lumeny-openrouter"]);
  const openai = providers.get("lumeny-openai");
  assert.equal(openai.baseUrl, "https://cpa.example/v1");
  assert.equal(openai.apiKey, "cpa-test-key");
  assert.equal(openai.api, "openai-responses");
  assert.deepEqual(openai.models.map((m) => m.id), ["gpt-6.1-sol"]);
  const router = providers.get("lumeny-openrouter");
  assert.equal(router.baseUrl, "https://cpa.example/v1");
  assert.equal(router.apiKey, "cpa-test-key");
  assert.equal(router.api, "openai-completions");
  assert.deepEqual(router.models.map((m) => m.id), [geminiId, neonId, claudeId]);
  const [gemini, neon, claude] = router.models;
  assert.equal(gemini.name, "Gemini Test");
  assert.equal(gemini.contextWindow, 1048576);
  assert.equal(gemini.maxTokens, 65536);
  assert.equal(gemini.reasoning, true);
  assert.deepEqual(gemini.input, ["text", "image"]);
  assert.equal(gemini.cost.input, 2);
  assert.equal(gemini.cost.output, 10);
  assert.ok(Math.abs(gemini.cost.cacheRead - 0.2) < 1e-10);
  assert.equal(gemini.cost.cacheWrite, 2);
  assert.equal(gemini.compat.thinkingFormat, "openrouter");
  assert.equal(gemini.compat.maxTokensField, "max_tokens");
  assert.equal(gemini.compat.supportsStore, false);
  assert.equal(gemini.compat.supportsDeveloperRole, false);
  assert.equal(gemini.compat.cacheControlFormat, undefined);
  assert.equal(gemini.compat.openRouterRouting, undefined);
  assert.equal(neon.maxTokens, 65536);
  assert.equal(neon.contextWindow, 1048576);
  assert.deepEqual(neon.compat.openRouterRouting, { order: ["google-ai-studio/flex"] });
  assert.equal(claude.compat.cacheControlFormat, "anthropic");
  assert.equal(claude.compat.openRouterRouting, undefined);
  assert.deepEqual(claude.input, ["text"]);
  assert.equal(claude.reasoning, false);
  assert.equal(providers.get("lumeny-openai").api, "openai-responses");
  assert.equal(providers.has("google-antigravity"), false);
  assert.equal(calls.length, 2);
});

test("Antigravity uses Pi's original provider ID and upstream catalog limits across model families", async (t) => {
  setEnvironment(t);
  const ids = [
    "gemini-4-neon",
    "gemini-4-neon-xhigh",
    "gemini-3.1-flash-lite",
    "claude-opus-5-5-high",
    "claude-opus-4-6-thinking",
    "gpt-oss-120b-medium",
    "custom-unknown-model",
  ];
  t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(url, "https://cpa.example/v1/models");
    return Response.json({ data: [
      ...[...ids, ids[0]].map(id => ({ id, owned_by: "antigravity" })),
      { id: "gemini-other", owned_by: "google" },
    ] });
  });
  const providers = await registeredProviders();
  const agy = providers.get("google-antigravity");
  assert.deepEqual(agy.models.map(m => m.id), ids);
  assert.equal(agy.baseUrl, "https://cpa.example/v1");
  assert.equal(agy.apiKey, "cpa-test-key");
  assert.equal(agy.api, "openai-completions");

  const byId = new Map(agy.models.map((m) => [m.id, m]));
  for (const id of ["gemini-4-neon", "gemini-4-neon-xhigh"]) {
    assert.equal(byId.get(id).contextWindow, 1_048_576, id);
    assert.equal(byId.get(id).maxTokens, 65_536, id);
    assert.equal(byId.get(id).reasoning, true, id);
  }
  assert.equal(byId.get("gemini-3.1-flash-lite").contextWindow, 1_048_576);
  assert.equal(byId.get("gemini-3.1-flash-lite").maxTokens, 65_535);
  assert.equal(byId.get("gemini-3.1-flash-lite").reasoning, true);
  assert.equal(byId.get("claude-opus-5-5-high").contextWindow, 1_000_000);
  assert.equal(byId.get("claude-opus-5-5-high").maxTokens, 128_000);
  assert.equal(byId.get("claude-opus-5-5-high").reasoning, true);
  assert.equal(byId.get("claude-opus-4-6-thinking").contextWindow, 200_000);
  assert.equal(byId.get("claude-opus-4-6-thinking").maxTokens, 64_000);
  assert.equal(byId.get("claude-opus-4-6-thinking").reasoning, true);
  assert.equal(byId.get("gpt-oss-120b-medium").contextWindow, 114_000);
  assert.equal(byId.get("gpt-oss-120b-medium").maxTokens, 32_768);
  assert.equal(byId.get("gpt-oss-120b-medium").reasoning, false);
  assert.equal(byId.get("custom-unknown-model").contextWindow, 32_768);
  assert.equal(byId.get("custom-unknown-model").maxTokens, 4_096);
  assert.equal(byId.get("custom-unknown-model").reasoning, false);

  assert.deepEqual(providers.get("lumeny-openai").models, []);
  assert.equal(providers.has("lumeny-openrouter"), false);
});

test("MyThor aliases keep their CPA IDs and stay on the CPA chat endpoint", async (t) => {
  setEnvironment(t);
  const qwen = "mythor/qwen4-35b-a3b-fp8";
  const other = "mythor/test-model";
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    assert.equal(url, "https://cpa.example/v1/models");
    assert.equal(opts.headers.Authorization, "Bearer cpa-test-key");
    return Response.json({ data: [qwen, other, qwen].map(id => ({ id, owned_by: "mythor" })) });
  });
  const providers = await registeredProviders();
  const provider = providers.get("lumeny-mythor");
  assert.equal(provider.baseUrl, "https://cpa.example/v1");
  assert.equal(provider.apiKey, "cpa-test-key");
  assert.equal(provider.api, "openai-completions");
  assert.deepEqual(provider.models.map(m => m.id), [qwen, other]);
  assert.equal(provider.models[0].contextWindow, 262144);
  assert.deepEqual(provider.models[0].input, ["text", "image"]);
  assert.deepEqual(provider.models[1].input, ["text"]);
  assert.deepEqual(providers.get("lumeny-openai").models, []);
  assert.equal(providers.has("lumeny-openrouter"), false);
});

test("OpenRouter-only discovery does not inject fallback GPT or Claude models", async (t) => {
  setEnvironment(t);
  t.mock.method(globalThis, "fetch", async (url) => Response.json({ data:
    url.includes("cpa.example") ? [{ id: geminiId }] : [],
  }));
  const providers = await registeredProviders();
  assert.deepEqual([...providers.keys()], ["lumeny-openai", "lumeny-openrouter"]);
  assert.deepEqual(providers.get("lumeny-openai").models, []);
  assert.deepEqual(providers.get("lumeny-openrouter").models.map((m) => m.id), [geminiId]);
});

for (const mode of ["offline", "http-error", "malformed-catalog"]) {
  test(`configured OpenRouter models remain available with conservative metadata: ${mode}`, async (t) => {
    setEnvironment(t, { LUMENY_OPENAI_MODEL_IDS: `${geminiId},${geminiId}`, PI_OFFLINE: mode === "offline" ? "1" : "" });
    t.mock.method(console, "warn", () => {});
    t.mock.method(globalThis, "fetch", async (url) => {
      assert.notEqual(mode, "offline", "Offline mode must not access the network");
      assert.equal(url, "https://openrouter.ai/api/v1/models");
      return mode === "http-error" ? new Response(null, { status: 503 }) : Response.json({ data: {} });
    });
    const models = (await registeredProviders()).get("lumeny-openrouter").models;
    assert.equal(models.length, 1);
    assert.equal(models[0].contextWindow, 32768);
    assert.equal(models[0].maxTokens, 4096);
    assert.equal(models[0].reasoning, false);
    assert.deepEqual(models[0].input, ["text"]);
  });
}

test("malformed optional catalog fields do not prevent model registration", async (t) => {
  setEnvironment(t, { LUMENY_OPENAI_MODEL_IDS: geminiId });
  t.mock.method(globalThis, "fetch", async () => Response.json({ data: [
    null,
    { id: "google/gemini-test", name: {}, supported_parameters: {}, architecture: { input_modalities: 42 } },
  ] }));
  const [model] = (await registeredProviders()).get("lumeny-openrouter").models;
  assert.equal(model.id, geminiId);
  assert.equal(model.name, "google/gemini-test");
  assert.equal(model.reasoning, false);
  assert.deepEqual(model.input, ["text"]);
});

test("validates numeric catalog limits and prices without assuming GPT capabilities", async (t) => {
  setEnvironment(t, { LUMENY_OPENAI_MODEL_IDS: `${geminiId},${claudeId}` });
  t.mock.method(globalThis, "fetch", async () => Response.json({ data: [
    { id: "google/gemini-test", context_length: -1, top_provider: { max_completion_tokens: null }, pricing: { prompt: "bad", completion: "-1" } },
    { id: "anthropic/claude-test", context_length: 2048, top_provider: { max_completion_tokens: 4096 } },
  ] }));
  const [gemini, claude] = (await registeredProviders()).get("lumeny-openrouter").models;
  assert.equal(gemini.contextWindow, 32768);
  assert.equal(gemini.maxTokens, 4096);
  assert.equal(gemini.cost.input, 0);
  assert.equal(gemini.cost.output, 0);
  assert.equal(claude.maxTokens, 2048);
});

test("assigns reference OpenAI list prices on lumeny-openai so model-switch can pair strong and cheap models", async (t) => {
  setEnvironment(t, { LUMENY_OPENAI_MODEL_IDS: "gpt-6.3-astra,gpt-6.1-sol,gpt-6-luna,gpt-future-unknown", PI_OFFLINE: "1" });
  t.mock.method(globalThis, "fetch", async () => assert.fail("Network forbidden in offline pricing test"));
  const models = new Map((await registeredProviders()).get("lumeny-openai").models.map((m) => [m.id, m]));
  assert.ok(models.get("gpt-6-luna").cost.input > 0);
  assert.ok(models.get("gpt-6-luna").cost.input < models.get("gpt-6.1-sol").cost.input);
  assert.ok(models.get("gpt-6.1-sol").cost.input < models.get("gpt-6.3-astra").cost.input);
  assert.deepEqual(models.get("gpt-future-unknown").cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
});
