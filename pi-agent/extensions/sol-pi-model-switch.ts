import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import installModelSwitch, { piPackage } from "../vendor/SoL-Pi/src/model-switch/pi/extension.js";
import { handoffsOf, sameModel } from "../vendor/SoL-Pi/src/model-switch/pi/lib/session.js";
import { isSupervisorRoleActiveInSession } from "./supervisor-role.ts";

export const MODEL_SWITCH_TOGGLE_ENTRY_TYPE = "sol-pi-model-switch-toggle";
export const MODEL_SWITCH_STATUS_KEY = "sol-pi-savings";

interface ToggleEntryData {
  enabled?: unknown;
}

export interface ModelLike {
  provider?: string;
  id?: string;
  api?: string;
  name?: string;
  type?: string;
  cost?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
  };
}

export interface LocalModelSwitchConfig {
  handoff?: string;
  judge?: string;
  summary?: string;
  byApi?: Record<string, { handoff?: string; judge?: string; summary?: string }>;
}

type SessionLikeContext = {
  mode?: string;
  hasUI?: boolean;
  model?: ModelLike;
  modelRegistry?: {
    find?: (provider: string, id: string) => ModelLike | null | undefined;
    getAvailable?: () => ModelLike[];
    hasConfiguredAuth?: (model: ModelLike) => boolean;
  };
  ui?: {
    setStatus?: (key: string, text: string | undefined) => void;
    notify?: (message: string, level?: "info" | "warning" | "error") => void;
  };
  sessionManager?: {
    getBranch?: () => Array<{ type?: string; customType?: string; data?: ToggleEntryData }>;
    getEntries?: () => Array<{ type?: string; customType?: string; data?: ToggleEntryData }>;
  };
};

export interface ModelSwitchRoutePlan {
  strongModel: ModelLike | null;
  midStint: boolean;
  handoff: ModelLike | null;
  judge: ModelLike | null;
  summary: ModelLike | null;
  source: "env" | "local" | "default" | "none";
}

// Portable allowlist of strong-model families and their approved cheaper targets
// within the same provider. Unlisted models never fall back to arbitrary cheapest
// candidates (e.g. uncached experimental models).
interface PortableTierRule {
  handoff: string[];
  judge: string[];
  summary: string[];
}

const PORTABLE_TIER_RULES: Record<string, PortableTierRule> = {
  // Astra tier (8x savings to Terra with high execution quality; Luna for judge/summary)
  "gpt-6.3-astra": {
    handoff: ["gpt-6.1-terra", "gpt-6-luna"],
    judge: ["gpt-6-luna", "gpt-6.1-terra"],
    summary: ["gpt-6-luna", "gpt-6.1-terra"],
  },
  "gpt-6.2-astra": {
    handoff: ["gpt-6.1-terra", "gpt-6-luna"],
    judge: ["gpt-6-luna", "gpt-6.1-terra"],
    summary: ["gpt-6-luna", "gpt-6.1-terra"],
  },
  "gpt-6-astra": {
    handoff: ["gpt-6.1-terra", "gpt-6-luna"],
    judge: ["gpt-6-luna", "gpt-6.1-terra"],
    summary: ["gpt-6-luna", "gpt-6.1-terra"],
  },
  // Sol tier (20x savings to Luna)
  "gpt-6.2-sol": {
    handoff: ["gpt-6-luna"],
    judge: ["gpt-6-luna"],
    summary: ["gpt-6-luna"],
  },
  "gpt-6.1-sol": {
    handoff: ["gpt-6-luna"],
    judge: ["gpt-6-luna"],
    summary: ["gpt-6-luna"],
  },
  "gpt-6-sol": {
    handoff: ["gpt-6-luna"],
    judge: ["gpt-6-luna"],
    summary: ["gpt-6-luna"],
  },
  "gpt-5.6-sol": {
    handoff: ["gpt-6-luna", "gpt-5.6-luna"],
    judge: ["gpt-6-luna", "gpt-5.6-luna"],
    summary: ["gpt-6-luna", "gpt-5.6-luna"],
  },
  // Anthropic Opus tier
  "claude-opus-5-5": {
    handoff: ["claude-haiku-5-5", "claude-haiku-4-5"],
    judge: ["claude-haiku-5-5", "claude-haiku-4-5"],
    summary: ["claude-haiku-5-5", "claude-haiku-4-5"],
  },
  "claude-opus-5": {
    handoff: ["claude-haiku-5-5", "claude-haiku-4-5"],
    judge: ["claude-haiku-5-5", "claude-haiku-4-5"],
    summary: ["claude-haiku-5-5", "claude-haiku-4-5"],
  },
  "claude-opus-4-8": {
    handoff: ["claude-haiku-4-5", "claude-haiku-5-5"],
    judge: ["claude-haiku-4-5", "claude-haiku-5-5"],
    summary: ["claude-haiku-4-5", "claude-haiku-5-5"],
  },
  "claude-opus-4-7": {
    handoff: ["claude-haiku-4-5", "claude-haiku-5-5"],
    judge: ["claude-haiku-4-5", "claude-haiku-5-5"],
    summary: ["claude-haiku-4-5", "claude-haiku-5-5"],
  },
  "claude-opus-4-6": {
    handoff: ["claude-haiku-4-5", "claude-haiku-5-5"],
    judge: ["claude-haiku-4-5", "claude-haiku-5-5"],
    summary: ["claude-haiku-4-5", "claude-haiku-5-5"],
  },
};

export function defaultLocalConfigPath(env: Record<string, string | undefined> = process.env): string {
  const explicit = env.SOLPI_MODEL_SWITCH_CONFIG?.trim();
  if (explicit) return explicit;
  const xdg = env.XDG_CONFIG_HOME?.trim();
  const base = xdg || path.join(os.homedir(), ".config");
  return path.join(base, "sol-pi-model-switch", "local.json");
}

export function loadLocalModelSwitchConfig(configPath = defaultLocalConfigPath()): LocalModelSwitchConfig | null {
  try {
    const raw = fs.readFileSync(configPath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as LocalModelSwitchConfig;
  } catch {
    return null;
  }
}

function modelRefString(model: ModelLike | null | undefined): string | null {
  if (!model?.provider || !model?.id) return null;
  return `${model.provider}/${model.id}`;
}

function modelBaseName(id: string | undefined): string {
  return (id ?? "").split("/").at(-1) ?? "";
}

function listPrice(model: ModelLike | null | undefined): number {
  const input = Number(model?.cost?.input) || 0;
  const output = Number(model?.cost?.output) || 0;
  return input + output;
}

function lookupSpec(reg: SessionLikeContext["modelRegistry"], spec: string | undefined): ModelLike | null {
  const trimmed = (spec ?? "").trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || !reg?.find) return null;
  return reg.find(trimmed.slice(0, slash), trimmed.slice(slash + 1)) ?? null;
}

function isModelUsable(reg: SessionLikeContext["modelRegistry"], candidate: ModelLike | null): candidate is ModelLike {
  if (!candidate?.provider || !candidate?.id) return false;
  if (candidate.type && candidate.type !== "chat") return false;
  if (typeof reg?.getAvailable === "function") {
    const available = reg.getAvailable() ?? [];
    if (!available.some((m) => m.provider === candidate.provider && m.id === candidate.id)) {
      return false;
    }
  }
  if (typeof reg?.hasConfiguredAuth === "function" && reg.hasConfiguredAuth(candidate) !== true) {
    return false;
  }
  return true;
}

function isValidTarget(
  reg: SessionLikeContext["modelRegistry"],
  strong: ModelLike,
  candidate: ModelLike | null,
  opts: { requireSameApi: boolean; allowSameModel?: boolean; allowUnpricedPair?: boolean },
): candidate is ModelLike {
  if (!isModelUsable(reg, candidate)) return false;
  if (opts.requireSameApi && candidate.api !== strong.api) return false;
  const isSame = candidate.provider === strong.provider && candidate.id === strong.id;
  if (!opts.allowSameModel && isSame) return false;

  const strongPrice = listPrice(strong);
  const candPrice = listPrice(candidate);
  // Never switch from a free/unpriced model to a paid model.
  if (strongPrice <= 0 && candPrice > 0) return false;
  // When both models carry positive prices, strictly prevent upward/equal-price handoffs.
  if (strongPrice > 0 && candPrice > 0 && candPrice >= strongPrice) return false;
  // When both are unpriced (e.g. subscription/custom providers with cost=0), only permit
  // explicitly allowlisted strong->cheap pairs (never arbitrary models).
  if (strongPrice <= 0 && candPrice <= 0 && !opts.allowUnpricedPair) return false;
  return true;
}

function findPortableCandidate(
  reg: SessionLikeContext["modelRegistry"],
  strong: ModelLike,
  names: string[],
  opts: { requireSameApi: boolean },
): ModelLike | null {
  if (!strong.provider) return null;
  for (const name of names) {
    // Support both bare IDs ("gpt-6.1-terra") and prefixed provider IDs ("codex/gpt-5.6-luna").
    const prefix = strong.id?.includes("/") ? `${strong.id.slice(0, strong.id.lastIndexOf("/") + 1)}` : "";
    const candidateIds = prefix ? [`${prefix}${name}`, name] : [name];
    for (const id of candidateIds) {
      const found = reg?.find?.(strong.provider, id) ?? null;
      if (isValidTarget(reg, strong, found, { requireSameApi: opts.requireSameApi, allowUnpricedPair: true })) {
        return found;
      }
    }
  }
  return null;
}

export function resolveModelSwitchPlan(
  ctx: unknown,
  options: {
    localConfig?: LocalModelSwitchConfig | null;
    env?: Record<string, string | undefined>;
  } = {},
): ModelSwitchRoutePlan {
  const sessionCtx = ctx as SessionLikeContext | undefined;
  const reg = sessionCtx?.modelRegistry;
  const current = sessionCtx?.model ?? null;
  if (!current || !reg) {
    return { strongModel: null, midStint: false, handoff: null, judge: null, summary: null, source: "none" };
  }

  const entries = sessionCtx?.sessionManager?.getBranch?.() ?? sessionCtx?.sessionManager?.getEntries?.() ?? [];
  const { active } = handoffsOf(entries);
  const midStint = Boolean(active && sameModel(current, active.cheap));
  const strong = midStint && active ? (reg.find?.(active.strong.provider, active.strong.id) ?? active.strong) : current;
  const env = options.env ?? process.env;
  const local = options.localConfig === undefined ? loadLocalModelSwitchConfig() : options.localConfig;
  const localForApi = strong.api ? local?.byApi?.[strong.api] : undefined;
  const tierRule = PORTABLE_TIER_RULES[modelBaseName(strong.id)];

  const envHandoffSpec = env.SOLPI_HANDOFF_MODEL?.trim() || undefined;
  const localHandoffSpec = (localForApi?.handoff ?? local?.handoff)?.trim() || undefined;

  let handoff: ModelLike | null = null;
  let source: ModelSwitchRoutePlan["source"] = "none";

  // 1. Explicit env override
  if (envHandoffSpec) {
    const candidate = lookupSpec(reg, envHandoffSpec);
    if (isValidTarget(reg, strong, candidate, { requireSameApi: true, allowUnpricedPair: Boolean(tierRule) })) {
      handoff = candidate;
      source = "env";
    }
  }

  // 2. Host-local override (e.g. ~/.config/sol-pi-model-switch/local.json)
  if (!handoff && localHandoffSpec) {
    const candidate = lookupSpec(reg, localHandoffSpec);
    if (isValidTarget(reg, strong, candidate, { requireSameApi: true, allowUnpricedPair: Boolean(tierRule) })) {
      handoff = candidate;
      source = "local";
    }
  }

  // 3. Portable strong-tier allowlist (never falls back to arbitrary cheapest candidates)
  if (!handoff && tierRule) {
    const candidate = findPortableCandidate(reg, strong, tierRule.handoff, { requireSameApi: true });
    if (candidate) {
      handoff = candidate;
      source = "default";
    }
  }

  if (!handoff) {
    return { strongModel: strong, midStint, handoff: null, judge: null, summary: null, source: "none" };
  }

  const resolveAux = (
    envSpec: string | undefined,
    localSpec: string | undefined,
    defaultNames: string[] | undefined,
    requireSameApi: boolean,
  ): ModelLike | null => {
    if (envSpec) {
      const c = lookupSpec(reg, envSpec);
      if (isValidTarget(reg, strong, c, { requireSameApi, allowUnpricedPair: Boolean(tierRule) })) return c;
    }
    if (localSpec) {
      const c = lookupSpec(reg, localSpec);
      if (isValidTarget(reg, strong, c, { requireSameApi, allowUnpricedPair: Boolean(tierRule) })) return c;
    }
    if (defaultNames) {
      const c = findPortableCandidate(reg, strong, defaultNames, { requireSameApi });
      if (c) return c;
    }
    return handoff;
  };

  const judge = resolveAux(
    env.SOLPI_JUDGE_MODEL?.trim() || undefined,
    (localForApi?.judge ?? local?.judge)?.trim() || undefined,
    tierRule?.judge,
    false,
  );
  const summary = resolveAux(
    env.SOLPI_SUMMARY_MODEL?.trim() || undefined,
    (localForApi?.summary ?? local?.summary)?.trim() || undefined,
    tierRule?.summary,
    true,
  );

  return { strongModel: strong, midStint, handoff, judge, summary, source };
}

export function getStoredModelSwitchPreference(ctx: unknown): boolean {
  const sm = (ctx as SessionLikeContext | undefined)?.sessionManager;
  const entries = sm?.getBranch?.() ?? sm?.getEntries?.() ?? [];
  let enabled = true;
  for (const entry of entries) {
    if (entry?.type === "custom" && entry.customType === MODEL_SWITCH_TOGGLE_ENTRY_TYPE) {
      if (typeof entry.data?.enabled === "boolean") {
        enabled = entry.data.enabled;
      }
    }
  }
  return enabled;
}

export function resolveModelSwitchState(ctx: unknown): {
  enabled: boolean;
  preference: boolean;
  suppressedBySupervisor: boolean;
} {
  const preference = getStoredModelSwitchPreference(ctx);
  const suppressedBySupervisor = isSupervisorRoleActiveInSession(ctx);
  return {
    enabled: preference && !suppressedBySupervisor,
    preference,
    suppressedBySupervisor,
  };
}

async function restoreStrongModelIfMidStint(pi: ExtensionAPI, ctx: SessionLikeContext | undefined): Promise<boolean> {
  if (!ctx?.model || !ctx.modelRegistry?.find || typeof pi.setModel !== "function") return false;
  const entries = ctx.sessionManager?.getBranch?.() ?? ctx.sessionManager?.getEntries?.() ?? [];
  const { active } = handoffsOf(entries);
  if (!active || !sameModel(ctx.model, active.cheap)) return false;
  const strong = ctx.modelRegistry.find(active.strong.provider, active.strong.id);
  if (!strong) return false;
  try {
    return (await Promise.resolve(pi.setModel(strong as Parameters<ExtensionAPI["setModel"]>[0]))) !== false;
  } catch {
    return false;
  }
}

const GATED_EVENTS = new Set([
  "turn_end",
  "agent_end",
  "before_provider_request",
  "context",
  "session_before_compact",
  "before_agent_start",
  "tool_result",
]);

const ENV_KEYS = ["SOLPI_HANDOFF_MODEL", "SOLPI_JUDGE_MODEL", "SOLPI_SUMMARY_MODEL"] as const;

export default async function solPiModelSwitch(
  pi: ExtensionAPI,
  options: {
    install?: typeof installModelSwitch;
    lookup?: () => Promise<unknown>;
    localConfig?: LocalModelSwitchConfig | null;
    localConfigPath?: string;
    env?: Record<string, string | undefined>;
  } = {},
) {
  // Snapshot user-provided env overrides once before this wrapper manages them.
  const baseEnv: Record<string, string | undefined> = options.env
    ? { ...options.env }
    : {
        SOLPI_HANDOFF_MODEL: process.env.SOLPI_HANDOFF_MODEL,
        SOLPI_JUDGE_MODEL: process.env.SOLPI_JUDGE_MODEL,
        SOLPI_SUMMARY_MODEL: process.env.SOLPI_SUMMARY_MODEL,
        SOLPI_MODEL_SWITCH_CONFIG: process.env.SOLPI_MODEL_SWITCH_CONFIG,
        XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      };

  const getLocalConfig = (): LocalModelSwitchConfig | null => {
    if (options.localConfig !== undefined) return options.localConfig;
    return loadLocalModelSwitchConfig(options.localConfigPath ?? defaultLocalConfigPath(baseEnv));
  };

  let lastActive = true;

  const planFor = (ctx: SessionLikeContext | undefined): ModelSwitchRoutePlan =>
    resolveModelSwitchPlan(ctx, { localConfig: getLocalConfig(), env: baseEnv });

  const withResolvedEnv = async <T>(plan: ModelSwitchRoutePlan, fn: () => Promise<T> | T): Promise<T> => {
    const prev: Record<string, string | undefined> = {};
    const next: Record<string, string | undefined> = {
      SOLPI_HANDOFF_MODEL: modelRefString(plan.handoff) ?? undefined,
      SOLPI_JUDGE_MODEL: modelRefString(plan.judge) ?? undefined,
      SOLPI_SUMMARY_MODEL: modelRefString(plan.summary) ?? undefined,
    };
    for (const key of ENV_KEYS) {
      prev[key] = process.env[key];
      if (next[key]) process.env[key] = next[key];
      else delete process.env[key];
    }
    try {
      return await fn();
    } finally {
      for (const key of ENV_KEYS) {
        if (prev[key] === undefined) delete process.env[key];
        else process.env[key] = prev[key];
      }
    }
  };

  const syncUi = (ctx: SessionLikeContext | undefined) => {
    const state = resolveModelSwitchState(ctx);
    const plan = planFor(ctx);
    const activeForModel = state.enabled && (Boolean(plan.handoff) || plan.midStint);
    lastActive = activeForModel;
    if (!ctx?.ui?.setStatus) return { state, plan, activeForModel };
    if (state.suppressedBySupervisor) {
      ctx.ui.setStatus(MODEL_SWITCH_STATUS_KEY, undefined);
    } else if (!state.preference) {
      ctx.ui.setStatus(MODEL_SWITCH_STATUS_KEY, "⚡ SoL-Pi · off");
    } else if (!activeForModel) {
      ctx.ui.setStatus(MODEL_SWITCH_STATUS_KEY, undefined);
    }
    return { state, plan, activeForModel };
  };

  const gatedPi = new Proxy(pi, {
    get(target, prop, receiver) {
      if (prop === "on") {
        return (eventName: string, handler: (event: unknown, ctx?: SessionLikeContext) => unknown) => {
          if (GATED_EVENTS.has(eventName)) {
            return target.on(eventName as never, async (event: unknown, ctx?: SessionLikeContext) => {
              const state = ctx ? resolveModelSwitchState(ctx) : { enabled: lastActive, preference: lastActive, suppressedBySupervisor: false };
              if (!state.enabled) {
                if (eventName === "before_agent_start" && ctx) {
                  await restoreStrongModelIfMidStint(target, ctx);
                  syncUi(ctx);
                }
                return undefined;
              }
              if (!ctx) {
                if (!lastActive) return undefined;
                return handler(event, ctx);
              }
              const plan = planFor(ctx);
              const activeForModel = Boolean(plan.handoff) || plan.midStint;
              lastActive = activeForModel;
              if (!activeForModel) {
                return undefined;
              }
              return withResolvedEnv(plan, () => handler(event, ctx));
            });
          }

          return target.on(eventName as never, async (event: unknown, ctx?: SessionLikeContext) => {
            const plan = ctx ? planFor(ctx) : null;
            const result = plan
              ? await withResolvedEnv(plan, () => handler(event, ctx))
              : await handler(event, ctx);
            if (ctx && (eventName === "session_start" || eventName === "session_tree" || eventName === "model_select")) {
              syncUi(ctx);
            }
            return result;
          });
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const lookup =
    options.lookup ??
    (async () => {
      try {
        return require("@earendil-works/pi-coding-agent");
      } catch {
        return piPackage();
      }
    });

  const installer = options.install ?? installModelSwitch;
  await installer(gatedPi, lookup);

  pi.on("session_switch", (_event, ctx) => {
    syncUi(ctx as SessionLikeContext);
  });

  const handleToggleCommand = async (args: string | undefined, ctx: ExtensionContext) => {
    const token = (args ?? "").trim().toLowerCase();
    const current = resolveModelSwitchState(ctx);
    const uiCtx = ctx as unknown as SessionLikeContext;
    const plan = planFor(uiCtx);

    if (token === "status") {
      let label: string;
      if (current.suppressedBySupervisor) {
        label = "off (disabled automatically in Supervisor sessions)";
      } else if (!current.preference) {
        label = "off";
      } else if (plan.handoff) {
        label = `on (handoff → ${modelRefString(plan.handoff)}, judge → ${modelRefString(plan.judge)}, source: ${plan.source})`;
      } else {
        label = `on (standby — no allowlisted cheaper handoff target for ${modelRefString(plan.strongModel) ?? "current model"})`;
      }
      if (ctx.hasUI) ctx.ui.notify(`SoL-Pi Model Switch: ${label}`, "info");
      syncUi(uiCtx);
      return;
    }

    let nextPreference: boolean;
    if (token === "on" || token === "enable" || token === "1" || token === "true") {
      nextPreference = true;
    } else if (token === "off" || token === "disable" || token === "0" || token === "false") {
      nextPreference = false;
    } else if (token === "") {
      nextPreference = !current.preference;
    } else {
      if (ctx.hasUI) {
        ctx.ui.notify("Usage: /ms [on|off|status] (or /model-switch [on|off|status])", "warning");
      }
      return;
    }

    pi.appendEntry(MODEL_SWITCH_TOGGLE_ENTRY_TYPE, {
      enabled: nextPreference,
      updatedAt: Date.now(),
    });

    if (!nextPreference) {
      const restored = await restoreStrongModelIfMidStint(pi, uiCtx);
      syncUi(uiCtx);
      if (ctx.hasUI) {
        ctx.ui.notify(
          restored
            ? "SoL-Pi Model Switch: off (restored strong model)."
            : "SoL-Pi Model Switch: off for this session.",
          "info",
        );
      }
      return;
    }

    const updated = syncUi(uiCtx);
    if (ctx.hasUI) {
      if (updated.state.suppressedBySupervisor) {
        ctx.ui.notify(
          "SoL-Pi Model Switch preference saved as on, but stays disabled while Supervisor role is active (/unassign-supervisor to resume).",
          "warning",
        );
      } else if (!updated.activeForModel) {
        ctx.ui.notify(
          `SoL-Pi Model Switch: on (standby — no allowlisted cheaper handoff target for ${modelRefString(updated.plan.strongModel) ?? "current model"}).`,
          "info",
        );
      } else {
        ctx.ui.setStatus(MODEL_SWITCH_STATUS_KEY, `⚡ SoL-Pi · ${ctx.model?.name ?? ctx.model?.id ?? "on"}`);
        ctx.ui.notify(
          `SoL-Pi Model Switch: on for this session (handoff → ${modelRefString(updated.plan.handoff)}).`,
          "info",
        );
      }
    }
  };

  for (const name of ["model-switch", "ms"]) {
    pi.registerCommand(name, {
      description: "Toggle SoL-Pi v2 model switching on/off for this session (always off in Supervisor sessions)",
      handler: handleToggleCommand,
    });
  }
}
