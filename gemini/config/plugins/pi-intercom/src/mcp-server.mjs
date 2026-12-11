#!/usr/bin/env node
import { AgyIntercomRuntime } from "./broker-runtime.mjs";
import { executeIntercomAction } from "./actions.mjs";
import { startIpcServer } from "./ipc.mjs";
import { getIpcSocketPath, removeSessionFiles } from "./state.mjs";

const INTERCOM_TOOL = {
  name: "intercom",
  description: [
    "Communicate and coordinate with Pi and Antigravity sessions via pi-intercom.",
    "Actions: list, list-cwd, send, ask, reply, pending, inbox, wait, alias, cancel, status.",
    "Use 'alias' (or /alias <name>) to give this session a memorable name peers can address.",
    "Target peers by exact alias, full session ID, short ID prefix, or unique alias prefix.",
  ].join(" "),
  inputSchema: {
    type: "object",
    required: ["action"],
    properties: {
      action: {
        type: "string",
        enum: ["list", "list-cwd", "send", "ask", "reply", "pending", "inbox", "wait", "alias", "cancel", "status"],
        description: "Intercom operation to execute.",
      },
      to: {
        type: "string",
        description: "Target peer alias, full session ID, short ID prefix, or unique alias prefix.",
      },
      name: {
        type: "string",
        description: "New session alias for action='alias'. Omit to inspect the current alias.",
      },
      message: {
        type: "string",
        description: "Message body for send, ask, or reply.",
      },
      cwd: {
        type: "string",
        description: "Directory filter for list-cwd, or sole-peer lookup directory for send/ask.",
      },
      replyTo: {
        type: "string",
        description: "Message ID to reply to (optional for reply when only one ask is pending).",
      },
      messageId: {
        type: "string",
        description: "Message ID for action='cancel'.",
      },
      noWake: {
        type: "boolean",
        description: "For send: deliver without starting a turn in an idle receiver.",
      },
      supersedes: {
        type: "string",
        description: "Previous message ID this send/ask explicitly supersedes.",
      },
      retryOf: {
        type: "string",
        description: "Previous message ID this send/ask retries.",
      },
      timeoutMs: {
        type: "number",
        description: "Optional timeout in milliseconds for ask or wait.",
      },
      workspaceId: {
        type: "string",
        description: "For list: filter peers by Herdr workspace ID.",
      },
      tabId: {
        type: "string",
        description: "For list: filter peers by Herdr tab ID.",
      },
      attachments: {
        type: "array",
        description: "Optional structured attachments for send, ask, or reply.",
        items: {
          type: "object",
          required: ["type", "name", "content"],
          properties: {
            type: { type: "string", enum: ["file", "snippet", "context"] },
            name: { type: "string" },
            content: { type: "string" },
            language: { type: "string" },
          },
        },
      },
    },
  },
};

const runtime = new AgyIntercomRuntime(process.env);
const ipcSocketPath = getIpcSocketPath(runtime.agyPid, process.env);

const ipcServer = startIpcServer(ipcSocketPath, async (req) => {
  if (req.op !== "status" && runtime.isSubagentEvent(req)) {
    return { ignored: true, reason: "subagent", items: [] };
  }
  switch (req.op) {
    case "sync_meta":
      await runtime.ensureConnected();
      return runtime.syncSessionMeta(req);
    case "set_status":
      runtime.setStatus(req.status);
      return runtime.getIdentitySnapshot();
    case "set_alias": {
      await runtime.ensureConnected();
      const res = runtime.setAlias(req.name);
      runtime.syncTitleIfAliased().catch(() => {});
      return res;
    }
    case "status":
      await runtime.ensureConnected();
      return runtime.getIdentitySnapshot();
    case "drain_inbox":
      return {
        items: runtime.drainInbox({ onlyIfWakePending: Boolean(req.onlyIfWakePending) }),
        identity: runtime.getIdentitySnapshot(),
      };
    default:
      throw new Error(`Unknown IPC op: ${req.op}`);
  }
});

// Connect to broker proactively so this agy session appears in peer rosters immediately.
runtime.ensureConnected().catch(() => {});

function sendJsonRpc(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function sendProgress(progressToken, progress, message) {
  if (progressToken === undefined || progressToken === null) return;
  sendJsonRpc({
    jsonrpc: "2.0",
    method: "notifications/progress",
    params: { progressToken, progress, message },
  });
}

async function handleRequest(msg) {
  const { id, method, params } = msg;
  if (id === undefined || id === null) return; // Notification; no response.

  try {
    if (method === "initialize") {
      sendJsonRpc({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion || "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "pi-intercom", version: "0.1.0" },
        },
      });
      return;
    }

    if (method === "ping") {
      sendJsonRpc({ jsonrpc: "2.0", id, result: {} });
      return;
    }

    if (method === "tools/list") {
      sendJsonRpc({ jsonrpc: "2.0", id, result: { tools: [INTERCOM_TOOL] } });
      return;
    }

    if (method === "tools/call") {
      const toolName = params?.name;
      if (toolName !== "intercom") {
        sendJsonRpc({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: `Unknown tool: ${toolName}` }], isError: true },
        });
        return;
      }
      const progressToken = params?._meta?.progressToken;
      try {
        const text = await executeIntercomAction(runtime, params?.arguments || {}, {
          onProgress: (n, detail) => sendProgress(progressToken, n, detail),
        });
        sendJsonRpc({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text }] },
        });
      } catch (err) {
        sendJsonRpc({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
            isError: true,
          },
        });
      }
      return;
    }

    sendJsonRpc({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  } catch (err) {
    sendJsonRpc({
      jsonrpc: "2.0",
      id,
      error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
    });
  }
}

let inputBuffer = "";
process.stdin.setEncoding("utf-8");
process.stdin.on("data", (chunk) => {
  inputBuffer += chunk;
  let nl;
  while ((nl = inputBuffer.indexOf("\n")) !== -1) {
    const line = inputBuffer.slice(0, nl).trim();
    inputBuffer = inputBuffer.slice(nl + 1);
    if (!line) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    handleRequest(parsed).catch(() => {});
  }
});

let shuttingDown = false;
async function cleanupAndExit(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  try { ipcServer.close(); } catch {}
  try { await runtime.shutdown(); } catch {}
  removeSessionFiles(runtime.agyPid, process.env);
  process.exit(code);
}

process.stdin.on("end", () => cleanupAndExit(0));
process.on("SIGINT", () => cleanupAndExit(0));
process.on("SIGTERM", () => cleanupAndExit(0));
