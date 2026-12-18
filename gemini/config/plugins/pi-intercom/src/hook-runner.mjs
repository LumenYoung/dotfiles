#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sendIpcRequest, sendIpcWithRetry } from "./ipc.mjs";
import { getLsConfig, syncConversationTitle } from "./conversation-title.mjs";
import { recordAgyHerdrResume } from "./herdr-resume.mjs";
import {
  LEGACY_WAKE_PROMPT,
  WAKE_PROMPT,
  findAgyRootPid,
  formatInboundMessages,
  getIpcSocketPath,
  getSavedAlias,
  readMainConversationId,
  readSessionMeta,
  shortSessionId,
  writeSessionMeta,
} from "./state.mjs";

function readHookInput() {
  try {
    const raw = fs.readFileSync(0, "utf-8").trim();
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function writeHookOutput(obj) {
  process.stdout.write(JSON.stringify(obj));
}

function parseAliasCommand(input) {
  if (typeof input !== "string") return null;
  const match = input.match(/^\s*\/(?:pi-intercom:)?alias(?:\s+(.*))?$/i);
  if (!match) return null;
  return { name: (match[1] || "").trim() };
}

function resolveExplicitAliasForTitle(snapshot, conversationId, env = process.env, { allowEnvAlias = false, agyPid = null } = {}) {
  if (snapshot && typeof snapshot === "object") {
    if (!snapshot.runtimeFallbackAlias && typeof snapshot.alias === "string" && snapshot.alias.trim()) {
      return snapshot.alias.trim();
    }
    return null;
  }
  const saved = getSavedAlias(conversationId, env);
  if (saved) return saved;
  if (allowEnvAlias) {
    const existingMeta = agyPid ? readSessionMeta(agyPid, env) : null;
    if (existingMeta?.conversationId && existingMeta.conversationId !== conversationId) {
      return null;
    }
    if (existingMeta?.conversationId === conversationId && existingMeta.runtimeFallbackAlias) {
      return null;
    }
    return env.AGY_INTERCOM_ALIAS?.trim() || null;
  }
  return null;
}

async function syncAliasTitleIfNeeded(snapshot, conversationId, env = process.env, opts = {}) {
  const lsConfig = getLsConfig(env);
  if (!lsConfig || !conversationId) return;
  const alias = resolveExplicitAliasForTitle(snapshot, conversationId, env, opts);
  if (!alias) return;
  await syncConversationTitle({
    conversationId,
    title: alias,
    lsAddress: lsConfig.lsAddress,
    csrfToken: lsConfig.csrfToken,
    timeoutMs: opts.timeoutMs ?? 800,
  }).catch(() => {});
}

export function buildInboundInjectSteps(items, { invocationNum = 0, lastUserInput = "" } = {}) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const formatted = formatInboundMessages(items);
  const trimmed = typeof lastUserInput === "string" ? lastUserInput.trim() : "";
  const isIdleWake = invocationNum === 0 && (trimmed === WAKE_PROMPT || trimmed === LEGACY_WAKE_PROMPT);
  const prefix = isIdleWake
    ? "This turn was automatically triggered by an incoming pi-intercom message while the session was idle. "
      + "Handle the peer message(s) below directly and reply via the intercom tool if expected.\n\n"
    : "";
  // Inject as systemMessage (not userMessage) so AGY /compact summarizes peer
  // messages instead of pinning them verbatim into `# User Requests`.
  return [
    {
      systemMessage: {
        systemMessage: `${prefix}${formatted}`,
        metadata: { user_markdown: formatted },
      },
    },
  ];
}

async function main() {
  const payload = readHookInput();
  const event = payload.hookEventName;
  const agyPid = findAgyRootPid();
  const mainCid = readMainConversationId(agyPid);
  // Subagent invocations share the parent agy PID but have a different conversationId
  // than the active main conversation's presence lock. Ignore them completely so they
  // cannot overwrite main status/alias or steal main's intercom inbox messages.
  if (mainCid && payload.conversationId && payload.conversationId !== mainCid) {
    writeHookOutput({});
    return;
  }

  const socketPath = getIpcSocketPath(agyPid, process.env);
  const lsConfig = getLsConfig(process.env);
  const meta = {
    conversationId: payload.conversationId || undefined,
    artifactDirectoryPath: payload.artifactDirectoryPath || undefined,
    cwd: payload.cwd || process.cwd(),
    modelName: payload.modelName || undefined,
  };
  const ipcMeta = lsConfig ? { ...meta, lsAddress: lsConfig.lsAddress, csrfToken: lsConfig.csrfToken } : meta;

  if (event === "SessionStart") {
    try {
      const syncRes = await sendIpcWithRetry(socketPath, { op: "sync_meta", ...ipcMeta }, { retries: 10, delayMs: 80 });
      if (!syncRes?.ignored) {
        writeSessionMeta(
          { ...meta, alias: syncRes.alias, runtimeFallbackAlias: syncRes.runtimeFallbackAlias },
          agyPid,
          process.env,
        );
      }
    } catch {
      // MCP server not up yet; persist meta so it loads on startup and sync title directly if aliased.
      await syncAliasTitleIfNeeded(null, payload.conversationId, process.env, { allowEnvAlias: true, agyPid });
      writeSessionMeta(meta, agyPid, process.env);
      const fallbackAlias = resolveExplicitAliasForTitle(null, payload.conversationId, process.env, { allowEnvAlias: true, agyPid });
      recordAgyHerdrResume({
        conversationId: payload.conversationId,
        alias: fallbackAlias,
        cwd: meta.cwd,
        agyPid,
        env: process.env,
      });
    }
    writeHookOutput({});
    return;
  }

  if (event === "PreInvocation") {
    const injectSteps = [];

    try {
      const syncRes = await sendIpcRequest(socketPath, { op: "sync_meta", ...ipcMeta });
      if (syncRes?.ignored) {
        writeHookOutput({});
        return;
      }
      await sendIpcRequest(socketPath, { op: "set_status", status: "thinking", ...meta });

      // Fast-path `/alias <name>` on the first invocation of a user turn.
      if (payload.invocationNum === 0) {
        const aliasCmd = parseAliasCommand(payload.lastUserInput);
        if (aliasCmd) {
          if (aliasCmd.name) {
            const res = await sendIpcRequest(socketPath, { op: "set_alias", name: aliasCmd.name, ...meta });
            injectSteps.push({
              systemMessage: {
                systemMessage:
                  `The user ran /alias. This session's pi-intercom alias has ALREADY been updated from "${res.previous}" to "${res.alias}" `
                  + `(short id: ${shortSessionId(res.sessionId)}${res.persisted ? ", persisted for this conversation" : ""}). `
                  + `Reply in one concise line confirming the new alias; do not call any tools.`,
              },
            });
          } else {
            const snap = await sendIpcRequest(socketPath, { op: "status" });
            injectSteps.push({
              systemMessage: {
                systemMessage:
                  `The user ran /alias without arguments. Current pi-intercom alias: "${snap.alias}"`
                  + `${snap.runtimeFallbackAlias ? " (fallback)" : ""}, short id: ${shortSessionId(snap.sessionId)}, `
                  + `connected: ${snap.connected ? "yes" : "no"}. `
                  + `Report this in one concise line and mention usage "/alias <name>"; do not call any tools.`,
              },
            });
          }
        }
      }

      // Drain any buffered inbound intercom messages and inject before the model call.
      const drained = await sendIpcRequest(socketPath, { op: "drain_inbox", ...meta });
      injectSteps.push(
        ...buildInboundInjectSteps(drained?.items, {
          invocationNum: payload.invocationNum,
          lastUserInput: payload.lastUserInput,
        }),
      );
    } catch {
      // Never block agy if the intercom MCP server is temporarily unreachable.
    }

    writeHookOutput(injectSteps.length > 0 ? { injectSteps } : {});
    return;
  }

  if (event === "Stop") {
    try {
      if (payload.terminationReason === "NO_TOOL_CALL" && !payload.continuationActive) {
        const drained = await sendIpcRequest(socketPath, {
          op: "drain_inbox",
          onlyIfWakePending: true,
          ...meta,
        });
        if (drained?.ignored) {
          writeHookOutput({});
          return;
        }
        if (Array.isArray(drained?.items) && drained.items.length > 0) {
          writeHookOutput({
            decision: "continue",
            reason: `New pi-intercom message(s) arrived during this turn:\n\n${formatInboundMessages(drained.items)}`,
          });
          return;
        }
      }
      const snap = await sendIpcRequest(socketPath, { op: "set_status", status: "idle", ...meta });
      // Await title sync on Stop so headless `agy -p` exits with the synced title
      // and any async turn-1 auto-title overwrite is restored.
      await syncAliasTitleIfNeeded(snap, payload.conversationId, process.env);
      recordAgyHerdrResume({
        conversationId: payload.conversationId,
        alias: resolveExplicitAliasForTitle(snap, payload.conversationId, process.env),
        cwd: meta.cwd,
        agyPid,
        env: process.env,
      });
    } catch {
      await syncAliasTitleIfNeeded(null, payload.conversationId, process.env);
      recordAgyHerdrResume({
        conversationId: payload.conversationId,
        alias: resolveExplicitAliasForTitle(null, payload.conversationId, process.env),
        cwd: meta.cwd,
        agyPid,
        env: process.env,
      });
    }
    writeHookOutput({});
    return;
  }

  writeHookOutput({});
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
})();

if (isDirectRun) {
  main().catch(() => {
    writeHookOutput({});
  });
}
