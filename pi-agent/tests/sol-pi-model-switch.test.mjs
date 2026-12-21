import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import solPiModelSwitch, {
  MODEL_SWITCH_STATUS_KEY,
  MODEL_SWITCH_TOGGLE_ENTRY_TYPE,
  loadLocalModelSwitchConfig,
  resolveModelSwitchPlan,
  resolveModelSwitchState,
} from "../extensions/sol-pi-model-switch.ts";
import { SUPERVISOR_ROLE_ENTRY_TYPE } from "../extensions/supervisor-role.ts";

function makeHarness(extraModels = []) {
  const entries = [];
  const handlers = new Map();
  const commands = new Map();
  const statuses = new Map();
  const notifications = [];
  const setModelCalls = [];
  const upstreamCalls = [];
  const observedEnv = [];

  const strongModel = {
    provider: "lumeny-openai",
    id: "gpt-6.3-astra",
    name: "GPT-6.3-Astra",
    api: "openai-responses",
    cost: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
  };
  const solModel = {
    provider: "lumeny-openai",
    id: "gpt-6.1-sol",
    name: "GPT-6.1-Sol",
    api: "openai-responses",
    cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  };
  const terraModel = {
    provider: "lumeny-openai",
    id: "gpt-6.1-terra",
    name: "GPT-6.1-Terra",
    api: "openai-responses",
    cost: { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25 },
  };
  const cheapModel = {
    provider: "lumeny-openai",
    id: "gpt-6-luna",
    name: "GPT-6-Luna",
    api: "openai-responses",
    cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  };
  const deepseekModel = {
    provider: "sudo",
    id: "t9s/deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash",
    api: "openai-responses",
    cost: { input: 0.025, output: 0.24, cacheRead: 0.009, cacheWrite: 0.025 },
  };
  const diffusionModel = {
    provider: "sudo",
    id: "t9s/diffusiongemma-26b-a4b",
    name: "DiffusionGemma",
    api: "openai-responses",
    cost: { input: 0.0164, output: 0.0603, cacheRead: 0.0046, cacheWrite: 0.0164 },
  };
  const opusModel = {
    provider: "versine",
    id: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    api: "anthropic-messages",
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const haikuModel = {
    provider: "versine",
    id: "claude-haiku-5-5",
    name: "Claude Haiku 5.5",
    api: "anthropic-messages",
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };

  const allModels = [
    strongModel,
    solModel,
    terraModel,
    cheapModel,
    deepseekModel,
    diffusionModel,
    opusModel,
    haikuModel,
    ...extraModels,
  ];

  let currentModel = strongModel;

  const pi = {
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(fn);
    },
    registerCommand(name, def) {
      commands.set(name, def);
    },
    appendEntry(customType, data) {
      entries.push({ id: `e${entries.length + 1}`, type: "custom", customType, data });
    },
    async setModel(model) {
      setModelCalls.push(model);
      currentModel = model;
      for (const fn of handlers.get("model_select") ?? []) {
        await fn({ source: "set", model }, ctx);
      }
      return true;
    },
  };

  const ctx = {
    mode: "tui",
    hasUI: true,
    get model() {
      return currentModel;
    },
    set model(value) {
      currentModel = value;
    },
    modelRegistry: {
      find(provider, id) {
        return allModels.find((m) => m.provider === provider && m.id === id) ?? null;
      },
      getAvailable() {
        return allModels;
      },
      hasConfiguredAuth() {
        return true;
      },
    },
    sessionManager: {
      getBranch: () => entries,
      getEntries: () => entries,
    },
    ui: {
      setStatus(key, text) {
        statuses.set(key, text);
      },
      notify(msg, level) {
        notifications.push({ msg, level });
      },
    },
  };

  const fakeInstaller = async (wrappedPi) => {
    for (const ev of [
      "session_start",
      "session_tree",
      "model_select",
      "before_agent_start",
      "turn_end",
      "context",
      "before_provider_request",
      "session_before_compact",
      "agent_end",
      "tool_result",
    ]) {
      wrappedPi.on(ev, async (_event, eventCtx) => {
        upstreamCalls.push(ev);
        observedEnv.push({
          ev,
          handoff: process.env.SOLPI_HANDOFF_MODEL,
          judge: process.env.SOLPI_JUDGE_MODEL,
          summary: process.env.SOLPI_SUMMARY_MODEL,
        });
        if (ev === "session_start" || ev === "turn_end") {
          eventCtx?.ui?.setStatus?.(MODEL_SWITCH_STATUS_KEY, "⚡ SoL-Pi · active");
        }
        return ev === "context" ? { messages: ["modified"] } : undefined;
      });
    }
  };

  async function emit(event, payload = {}, overrideCtx = ctx) {
    let last;
    for (const fn of handlers.get(event) ?? []) {
      last = await fn(payload, overrideCtx);
    }
    return last;
  }

  return {
    pi,
    ctx,
    entries,
    commands,
    statuses,
    notifications,
    setModelCalls,
    upstreamCalls,
    observedEnv,
    strongModel,
    solModel,
    terraModel,
    cheapModel,
    deepseekModel,
    diffusionModel,
    opusModel,
    haikuModel,
    fakeInstaller,
    emit,
  };
}

test("model-switch is enabled by default and toggles cleanly via /ms and /model-switch", async () => {
  const h = makeHarness();
  await solPiModelSwitch(h.pi, { install: h.fakeInstaller, localConfig: null, env: {} });

  assert.ok(h.commands.has("ms"));
  assert.ok(h.commands.has("model-switch"));
  assert.deepEqual(resolveModelSwitchState(h.ctx), {
    enabled: true,
    preference: true,
    suppressedBySupervisor: false,
  });

  await h.emit("session_start");
  assert.equal(h.statuses.get(MODEL_SWITCH_STATUS_KEY), "⚡ SoL-Pi · active");

  const ctxResOn = await h.emit("context", { messages: [] });
  assert.deepEqual(ctxResOn, { messages: ["modified"] });
  await h.emit("turn_end");
  assert.ok(h.upstreamCalls.includes("turn_end"));

  // Verify portable default for gpt-6.3-astra -> gpt-6.1-terra (judge/summary -> gpt-6-luna)
  const turnEnv = h.observedEnv.find((r) => r.ev === "turn_end");
  assert.deepEqual(turnEnv, {
    ev: "turn_end",
    handoff: "lumeny-openai/gpt-6.1-terra",
    judge: "lumeny-openai/gpt-6-luna",
    summary: "lumeny-openai/gpt-6-luna",
  });
  // Process env must be restored cleanly after handler completes
  assert.equal(process.env.SOLPI_HANDOFF_MODEL, undefined);

  // Turn off via /ms off
  h.upstreamCalls.length = 0;
  await h.commands.get("ms").handler("off", h.ctx);
  assert.equal(resolveModelSwitchState(h.ctx).enabled, false);
  assert.equal(h.statuses.get(MODEL_SWITCH_STATUS_KEY), "⚡ SoL-Pi · off");

  assert.equal(await h.emit("context", { messages: [] }), undefined);
  await h.emit("turn_end");
  await h.emit("before_agent_start");
  await h.emit("before_provider_request", {}, undefined);
  assert.deepEqual(h.upstreamCalls, []);

  // Toggle back on with bare /model-switch
  await h.commands.get("model-switch").handler("", h.ctx);
  assert.equal(resolveModelSwitchState(h.ctx).enabled, true);
  assert.deepEqual(await h.emit("context", { messages: [] }), { messages: ["modified"] });
});

test("/ms off restores the strong model if currently mid-stint on the cheap model", async () => {
  const h = makeHarness();
  await solPiModelSwitch(h.pi, { install: h.fakeInstaller, localConfig: null, env: {} });

  h.entries.push({
    id: "h1",
    type: "custom",
    customType: "sol-pi-v2",
    data: {
      mechanism: "momentum-switch",
      reason: "handoff",
      strong: { provider: "lumeny-openai", id: "gpt-6.3-astra" },
      cheap: { provider: "lumeny-openai", id: "gpt-6-luna" },
    },
  });
  h.ctx.model = h.cheapModel;

  await h.commands.get("ms").handler("off", h.ctx);
  assert.equal(h.setModelCalls.length, 1);
  assert.equal(h.setModelCalls[0].id, "gpt-6.3-astra");
  assert.equal(h.ctx.model.id, "gpt-6.3-astra");
  assert.ok(h.entries.some((e) => e.customType === MODEL_SWITCH_TOGGLE_ENTRY_TYPE && e.data.enabled === false));
});

test("model-switch stays disabled while Supervisor role is active and resumes after unassign", async () => {
  const h = makeHarness();
  await solPiModelSwitch(h.pi, { install: h.fakeInstaller, localConfig: null, env: {} });

  h.entries.push({
    id: "sup1",
    type: "custom",
    customType: SUPERVISOR_ROLE_ENTRY_TYPE,
    data: { active: true },
  });

  h.entries.push({
    id: "h2",
    type: "custom",
    customType: "sol-pi-v2",
    data: {
      mechanism: "momentum-switch",
      reason: "handoff",
      strong: { provider: "lumeny-openai", id: "gpt-6.3-astra" },
      cheap: { provider: "lumeny-openai", id: "gpt-6-luna" },
    },
  });
  h.ctx.model = h.cheapModel;

  await h.emit("session_start");
  assert.equal(h.statuses.get(MODEL_SWITCH_STATUS_KEY), undefined);

  h.upstreamCalls.length = 0;
  await h.emit("before_agent_start");
  assert.equal(h.ctx.model.id, "gpt-6.3-astra");
  assert.equal(await h.emit("context", { messages: [] }), undefined);
  await h.emit("turn_end");
  assert.deepEqual(h.upstreamCalls, ["model_select"]);

  await h.commands.get("ms").handler("on", h.ctx);
  assert.deepEqual(resolveModelSwitchState(h.ctx), {
    enabled: false,
    preference: true,
    suppressedBySupervisor: true,
  });
  assert.equal(h.statuses.get(MODEL_SWITCH_STATUS_KEY), undefined);
  assert.match(h.notifications.at(-1).msg, /stays disabled while Supervisor role is active/);

  h.entries.push({
    id: "sup2",
    type: "custom",
    customType: SUPERVISOR_ROLE_ENTRY_TYPE,
    data: { active: false },
  });
  assert.equal(resolveModelSwitchState(h.ctx).enabled, true);
  assert.deepEqual(await h.emit("context", { messages: [] }), { messages: ["modified"] });
});

test("portable defaults map astra->terra, sol->luna, opus->haiku and block arbitrary cheap fallbacks", () => {
  const h = makeHarness();

  // gpt-6.3-astra -> gpt-6.1-terra (judge/summary -> gpt-6-luna)
  h.ctx.model = h.strongModel;
  const astraPlan = resolveModelSwitchPlan(h.ctx, { localConfig: null, env: {} });
  assert.equal(astraPlan.handoff?.id, "gpt-6.1-terra");
  assert.equal(astraPlan.judge?.id, "gpt-6-luna");
  assert.equal(astraPlan.summary?.id, "gpt-6-luna");
  assert.equal(astraPlan.source, "default");

  // gpt-6.1-sol -> gpt-6-luna
  h.ctx.model = h.solModel;
  const solPlan = resolveModelSwitchPlan(h.ctx, { localConfig: null, env: {} });
  assert.equal(solPlan.handoff?.id, "gpt-6-luna");
  assert.equal(solPlan.judge?.id, "gpt-6-luna");
  assert.equal(solPlan.source, "default");

  // versine/claude-opus-5-5 -> versine/claude-haiku-5-5 (even when unpriced)
  h.ctx.model = h.opusModel;
  const opusPlan = resolveModelSwitchPlan(h.ctx, { localConfig: null, env: {} });
  assert.equal(opusPlan.handoff?.id, "claude-haiku-5-5");
  assert.equal(opusPlan.source, "default");

  // sudo/t9s/deepseek-v4.1-flash MUST NOT fall back to cheaper diffusiongemma
  h.ctx.model = h.deepseekModel;
  const deepseekPlan = resolveModelSwitchPlan(h.ctx, { localConfig: null, env: {} });
  assert.equal(deepseekPlan.handoff, null);
  assert.equal(deepseekPlan.source, "none");

  // gpt-6.1-terra or gpt-6-luna are not strong-tier handoff origins
  h.ctx.model = h.terraModel;
  assert.equal(resolveModelSwitchPlan(h.ctx, { localConfig: null, env: {} }).handoff, null);
  h.ctx.model = h.cheapModel;
  assert.equal(resolveModelSwitchPlan(h.ctx, { localConfig: null, env: {} }).handoff, null);
});

test("host-local config enables astra->deepseek cross-provider, blocks upward switch, and stands down on deepseek itself", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "solpi-ms-test-"));
  const localPath = path.join(tmpDir, "local.json");
  fs.writeFileSync(
    localPath,
    JSON.stringify({
      handoff: "sudo/t9s/deepseek-v4.1-flash",
      judge: "sudo/t9s/deepseek-v4.1-flash",
      summary: "sudo/t9s/deepseek-v4.1-flash",
    }),
  );

  try {
    const loaded = loadLocalModelSwitchConfig(localPath);
    assert.equal(loaded?.handoff, "sudo/t9s/deepseek-v4.1-flash");

    const h = makeHarness();
    await solPiModelSwitch(h.pi, { install: h.fakeInstaller, localConfigPath: localPath, env: {} });

    // On gpt-6.3-astra: local config routes handoff/judge/summary to sudo/t9s/deepseek-v4.1-flash
    h.ctx.model = h.strongModel;
    await h.emit("turn_end");
    const astraEnv = h.observedEnv.at(-1);
    assert.deepEqual(astraEnv, {
      ev: "turn_end",
      handoff: "sudo/t9s/deepseek-v4.1-flash",
      judge: "sudo/t9s/deepseek-v4.1-flash",
      summary: "sudo/t9s/deepseek-v4.1-flash",
    });

    // On sudo/t9s/deepseek-v4.1-flash directly: stands down completely (never switches to diffusiongemma!)
    h.ctx.model = h.deepseekModel;
    h.upstreamCalls.length = 0;
    await h.emit("session_start");
    assert.equal(h.statuses.get(MODEL_SWITCH_STATUS_KEY), undefined);
    h.upstreamCalls.length = 0;
    await h.emit("turn_end");
    assert.equal(await h.emit("context", { messages: [] }), undefined);
    assert.deepEqual(h.upstreamCalls, []);

    await h.commands.get("ms").handler("status", h.ctx);
    assert.match(h.notifications.at(-1).msg, /standby — no allowlisted cheaper handoff target/);

    // Mid-stint on deepseek (handed off from astra): MUST remain active so handback can run!
    h.entries.push({
      id: "h-ds",
      type: "custom",
      customType: "sol-pi-v2",
      data: {
        mechanism: "momentum-switch",
        reason: "handoff",
        strong: { provider: "lumeny-openai", id: "gpt-6.3-astra" },
        cheap: { provider: "sudo", id: "t9s/deepseek-v4.1-flash" },
      },
    });
    h.upstreamCalls.length = 0;
    await h.emit("turn_end");
    assert.deepEqual(h.upstreamCalls, ["turn_end"]);

    // Never switches upward: explicit SOLPI_HANDOFF_MODEL=terra must NOT fire on cheaper luna
    h.entries.length = 0;
    h.ctx.model = h.cheapModel;
    const upwardPlan = resolveModelSwitchPlan(h.ctx, {
      localConfig: null,
      env: { SOLPI_HANDOFF_MODEL: "lumeny-openai/gpt-6.1-terra" },
    });
    assert.equal(upwardPlan.handoff, null);

    // Cross-API safety: OpenAI/DeepSeek local override still lets Anthropic opus->haiku work
    h.ctx.model = h.opusModel;
    const crossApiPlan = resolveModelSwitchPlan(h.ctx, { localConfig: loaded, env: {} });
    assert.equal(crossApiPlan.handoff?.id, "claude-haiku-5-5");
    assert.equal(crossApiPlan.source, "default");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
