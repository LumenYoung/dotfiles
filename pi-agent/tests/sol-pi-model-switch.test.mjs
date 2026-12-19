import assert from "node:assert/strict";
import { test } from "node:test";
import solPiModelSwitch, {
  MODEL_SWITCH_STATUS_KEY,
  MODEL_SWITCH_TOGGLE_ENTRY_TYPE,
  resolveModelSwitchState,
} from "../extensions/sol-pi-model-switch.ts";
import { SUPERVISOR_ROLE_ENTRY_TYPE } from "../extensions/supervisor-role.ts";

function makeHarness() {
  const entries = [];
  const handlers = new Map();
  const commands = new Map();
  const statuses = new Map();
  const notifications = [];
  const setModelCalls = [];
  const upstreamCalls = [];

  const strongModel = { provider: "lumeny-openai", id: "gpt-6.3-astra", name: "GPT-6.3-Astra", api: "openai-responses" };
  const cheapModel = { provider: "lumeny-openai", id: "gpt-6-luna", name: "GPT-6-Luna", api: "openai-responses" };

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
        return [strongModel, cheapModel].find((m) => m.provider === provider && m.id === id) ?? null;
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
    for (const ev of ["session_start", "session_tree", "model_select", "before_agent_start", "turn_end", "context", "before_provider_request", "session_before_compact", "agent_end", "tool_result"]) {
      wrappedPi.on(ev, async (_event, eventCtx) => {
        upstreamCalls.push(ev);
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
    strongModel,
    cheapModel,
    fakeInstaller,
    emit,
  };
}

test("model-switch is enabled by default and toggles cleanly via /ms and /model-switch", async () => {
  const h = makeHarness();
  await solPiModelSwitch(h.pi, { install: h.fakeInstaller });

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
  await solPiModelSwitch(h.pi, { install: h.fakeInstaller });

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
  await solPiModelSwitch(h.pi, { install: h.fakeInstaller });

  // Enable supervisor role in session entries
  h.entries.push({
    id: "sup1",
    type: "custom",
    customType: SUPERVISOR_ROLE_ENTRY_TYPE,
    data: { active: true },
  });

  // Also simulate mid-stint on cheap model when supervisor role activates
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

  // Explicit /ms on warns and stays suppressed while Supervisor is active
  await h.commands.get("ms").handler("on", h.ctx);
  assert.deepEqual(resolveModelSwitchState(h.ctx), {
    enabled: false,
    preference: true,
    suppressedBySupervisor: true,
  });
  assert.equal(h.statuses.get(MODEL_SWITCH_STATUS_KEY), undefined);
  assert.match(h.notifications.at(-1).msg, /stays disabled while Supervisor role is active/);

  // Unassign supervisor -> model-switch automatically resumes
  h.entries.push({
    id: "sup2",
    type: "custom",
    customType: SUPERVISOR_ROLE_ENTRY_TYPE,
    data: { active: false },
  });
  assert.equal(resolveModelSwitchState(h.ctx).enabled, true);
  assert.deepEqual(await h.emit("context", { messages: [] }), { messages: ["modified"] });
});
