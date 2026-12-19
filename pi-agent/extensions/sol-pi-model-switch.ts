import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import installModelSwitch, { piPackage } from "../vendor/SoL-Pi/src/model-switch/pi/extension.js";
import { handoffsOf, sameModel } from "../vendor/SoL-Pi/src/model-switch/pi/lib/session.js";
import { isSupervisorRoleActiveInSession } from "./supervisor-role.ts";

export const MODEL_SWITCH_TOGGLE_ENTRY_TYPE = "sol-pi-model-switch-toggle";
export const MODEL_SWITCH_STATUS_KEY = "sol-pi-savings";

interface ToggleEntryData {
  enabled?: unknown;
}

type SessionLikeContext = {
  mode?: string;
  hasUI?: boolean;
  model?: { provider?: string; id?: string; api?: string; name?: string };
  modelRegistry?: {
    find?: (provider: string, id: string) => unknown;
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

export default async function solPiModelSwitch(
  pi: ExtensionAPI,
  options: {
    install?: typeof installModelSwitch;
    lookup?: () => Promise<unknown>;
  } = {},
) {
  let lastEnabled = true;

  const syncUi = (ctx: SessionLikeContext | undefined) => {
    const state = resolveModelSwitchState(ctx);
    lastEnabled = state.enabled;
    if (!ctx?.ui?.setStatus) return state;
    if (state.suppressedBySupervisor) {
      ctx.ui.setStatus(MODEL_SWITCH_STATUS_KEY, undefined);
    } else if (!state.preference) {
      ctx.ui.setStatus(MODEL_SWITCH_STATUS_KEY, "⚡ SoL-Pi · off");
    }
    return state;
  };

  const gatedPi = new Proxy(pi, {
    get(target, prop, receiver) {
      if (prop === "on") {
        return (eventName: string, handler: (event: unknown, ctx?: SessionLikeContext) => unknown) => {
          if (GATED_EVENTS.has(eventName)) {
            return target.on(eventName as never, async (event: unknown, ctx?: SessionLikeContext) => {
              const effectiveEnabled = ctx ? resolveModelSwitchState(ctx).enabled : lastEnabled;
              if (!effectiveEnabled) {
                if (eventName === "before_agent_start" && ctx) {
                  await restoreStrongModelIfMidStint(target, ctx);
                  syncUi(ctx);
                }
                return undefined;
              }
              lastEnabled = true;
              return handler(event, ctx);
            });
          }

          return target.on(eventName as never, async (event: unknown, ctx?: SessionLikeContext) => {
            const result = await handler(event, ctx);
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

    if (token === "status") {
      const label = current.suppressedBySupervisor
        ? "off (disabled automatically in Supervisor sessions)"
        : current.preference
          ? "on"
          : "off";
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
      if (updated.suppressedBySupervisor) {
        ctx.ui.notify(
          "SoL-Pi Model Switch preference saved as on, but stays disabled while Supervisor role is active (/unassign-supervisor to resume).",
          "warning",
        );
      } else {
        ctx.ui.setStatus(MODEL_SWITCH_STATUS_KEY, `⚡ SoL-Pi · ${ctx.model?.name ?? ctx.model?.id ?? "on"}`);
        ctx.ui.notify("SoL-Pi Model Switch: on for this session.", "info");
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
