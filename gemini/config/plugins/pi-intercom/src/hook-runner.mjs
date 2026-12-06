#!/usr/bin/env node
import fs from "node:fs";
import { sendIpcRequest, sendIpcWithRetry } from "./ipc.mjs";
import {
  WAKE_PROMPT,
  findAgyRootPid,
  formatInboundMessages,
  getIpcSocketPath,
  readMainConversationId,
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
  const meta = {
    conversationId: payload.conversationId || undefined,
    artifactDirectoryPath: payload.artifactDirectoryPath || undefined,
    cwd: payload.cwd || process.cwd(),
    modelName: payload.modelName || undefined,
  };

  if (event === "SessionStart") {
    try {
      const syncRes = await sendIpcWithRetry(socketPath, { op: "sync_meta", ...meta }, { retries: 10, delayMs: 80 });
      if (!syncRes?.ignored) {
        writeSessionMeta(meta, agyPid, process.env);
      }
    } catch {
      // MCP server not up yet; persist meta so it loads on startup.
      writeSessionMeta(meta, agyPid, process.env);
    }
    writeHookOutput({});
    return;
  }

  if (event === "PreInvocation") {
    const injectSteps = [];

    try {
      const syncRes = await sendIpcRequest(socketPath, { op: "sync_meta", ...meta });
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
      if (Array.isArray(drained?.items) && drained.items.length > 0) {
        if (payload.invocationNum === 0 && payload.lastUserInput?.trim() === WAKE_PROMPT) {
          injectSteps.push({
            systemMessage: {
              systemMessage:
                "This turn was automatically triggered by an incoming pi-intercom message while the session was idle. "
                + "Handle the peer message(s) below directly and reply via the intercom tool if expected.",
            },
          });
        }
        injectSteps.push({ userMessage: formatInboundMessages(drained.items) });
      }
    } catch {
      // Never block agy if the intercom MCP server is temporarily unreachable.
    }

    writeHookOutput(injectSteps.length > 0 ? { injectSteps } : {});
    return;
  }

  if (event === "PostInvocation") {
    try {
      const drained = await sendIpcRequest(socketPath, { op: "drain_inbox", ...meta });
      if (!drained?.ignored && Array.isArray(drained?.items) && drained.items.length > 0) {
        writeHookOutput({
          injectSteps: [{ userMessage: formatInboundMessages(drained.items) }],
        });
        return;
      }
    } catch {}
    writeHookOutput({});
    return;
  }

  if (event === "Stop") {
    try {
      if (payload.terminationReason === "NO_TOOL_CALL" && !payload.continuationActive) {
        const drained = await sendIpcRequest(socketPath, { op: "drain_inbox", ...meta });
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
      await sendIpcRequest(socketPath, { op: "set_status", status: "idle", ...meta });
    } catch {}
    writeHookOutput({});
    return;
  }

  writeHookOutput({});
}

main().catch(() => {
  writeHookOutput({});
});
