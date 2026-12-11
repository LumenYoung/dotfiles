import { randomUUID } from "node:crypto";
import { getAskTimeoutMs } from "./protocol.mjs";
import {
  canonicalizeCwd,
  formatInboundMessages,
  formatSessionLine,
  resolvePeerTarget,
  shortSessionId,
} from "./state.mjs";

function formatSender(from) {
  return from.name ? `${from.name} (${shortSessionId(from.id)})` : shortSessionId(from.id);
}

function resolvePendingAsk(pendingAsks, { replyTo, to }) {
  if (replyTo) {
    const exact = pendingAsks.get(replyTo);
    if (exact) return { ask: exact };
    return { error: `No pending ask found with messageId '${replyTo}'.` };
  }
  const all = [...pendingAsks.values()];
  if (all.length === 0) return { error: "No pending asks to reply to." };
  if (to) {
    const q = String(to).trim().toLowerCase();
    const matches = all.filter(
      (a) =>
        a.from.id === to
        || a.from.id.startsWith(to)
        || a.from.name?.toLowerCase() === q
        || a.from.name?.toLowerCase().startsWith(q),
    );
    if (matches.length === 1) return { ask: matches[0] };
    if (matches.length === 0) return { error: `No pending ask from '${to}'.` };
    return { error: `Multiple pending asks from '${to}'. Specify replyTo.` };
  }
  if (all.length === 1) return { ask: all[0] };
  const list = all.map((a) => `${a.message.id} from ${formatSender(a.from)}`).join(", ");
  return { error: `Multiple pending asks (${list}). Specify 'replyTo' or 'to'.` };
}

export async function executeIntercomAction(runtime, args = {}, { onProgress } = {}) {
  const action = String(args.action || "").trim();

  if (action === "alias") {
    if (!args.name || !String(args.name).trim()) {
      const snap = runtime.getIdentitySnapshot();
      return `Current alias: ${snap.alias}${snap.runtimeFallbackAlias ? " (fallback)" : ""} | sessionId: ${shortSessionId(snap.sessionId)} (${snap.sessionId})`;
    }
    await runtime.ensureConnected();
    const res = runtime.setAlias(args.name);
    await runtime.syncTitleIfAliased().catch(() => {});
    return `Alias updated: ${res.previous} -> ${res.alias} (${shortSessionId(res.sessionId)})${res.persisted ? " [persisted for this conversation]" : ""}`;
  }

  if (action === "status") {
    await runtime.ensureConnected();
    const s = runtime.getIdentitySnapshot();
    const lines = [
      `Connected: ${s.connected ? "yes" : "no"}`,
      `Alias: ${s.alias}${s.runtimeFallbackAlias ? " (fallback — set via /alias <name> or action='alias')" : ""}`,
      `Session ID: ${s.sessionId} (short: ${shortSessionId(s.sessionId)})`,
      `CWD: ${s.cwd}`,
      `Model: ${s.model}`,
      `Status: ${s.status}`,
      `Herdr terminal: ${s.herdrTerminalId || "none"}`,
      `Pending asks: ${s.pendingAskCount} | Unread inbox: ${s.unreadCount}`,
    ];
    if (s.lastWake) {
      const detail = s.lastWake.triggered
        ? `ok (terminal status=${s.lastWake.terminalStatus})`
        : `skipped (${s.lastWake.reason})`;
      lines.push(`Last idle wake: ${detail}`);
    }
    if (s.lastBrokerError) lines.push(`Last broker error: ${s.lastBrokerError}`);
    return lines.join("\n");
  }

  if (action === "inbox") {
    const items = runtime.drainInbox();
    if (items.length === 0) return "Inbox is empty.";
    return formatInboundMessages(items);
  }

  if (action === "pending") {
    const asks = [...runtime.pendingAsks.values()];
    const unread = runtime.inbox;
    if (asks.length === 0 && unread.length === 0) {
      return "No pending asks or unread inbox messages.";
    }
    const lines = [];
    if (asks.length > 0) {
      lines.push(`Pending asks (${asks.length}):`);
      for (const a of asks) {
        const preview = (a.message.content?.text || "").replace(/\s+/g, " ").slice(0, 140);
        lines.push(`- messageId=${a.message.id} | from=${formatSender(a.from)} | "${preview}"`);
      }
    }
    if (unread.length > 0) {
      lines.push(`Unread inbox messages (${unread.length}): call intercom({ action: "inbox" }) to read.`);
    }
    return lines.join("\n");
  }

  if (action === "wait") {
    const ok = await runtime.ensureConnected();
    if (!ok) throw new Error(`Cannot connect to pi-intercom broker: ${runtime.lastBrokerError || "unavailable"}`);
    const timeoutMs = Number.isSafeInteger(args.timeoutMs) && args.timeoutMs > 0 ? args.timeoutMs : 120_000;
    let progressTick = 0;
    const keepalive = setInterval(() => {
      onProgress?.(++progressTick, `Waiting for intercom message (${progressTick * 15}s)...`);
    }, 15_000);
    try {
      const items = await runtime.waitForInbox(timeoutMs);
      if (items.length === 0) return `Timed out after ${Math.round(timeoutMs / 1000)}s with no incoming intercom messages.`;
      return formatInboundMessages(items);
    } finally {
      clearInterval(keepalive);
    }
  }

  // All remaining actions require an active broker connection.
  const ok = await runtime.ensureConnected();
  if (!ok) {
    throw new Error(`Not connected to pi-intercom broker (${runtime.lastBrokerError || "broker unavailable"}).`);
  }

  if (action === "list" || action === "list-cwd") {
    let sessions = await runtime.client.listSessions();
    if (action === "list-cwd") {
      const wanted = canonicalizeCwd(args.cwd || ".", runtime.cwd);
      sessions = sessions.filter((s) => canonicalizeCwd(s.cwd, runtime.cwd) === wanted);
    }
    if (args.workspaceId) {
      sessions = sessions.filter((s) => s.herdrLocation?.status === "current" && s.herdrLocation.workspace.id === args.workspaceId);
    }
    if (args.tabId) {
      sessions = sessions.filter((s) => s.herdrLocation?.status === "current" && s.herdrLocation.tab.id === args.tabId);
    }
    if (sessions.length === 0) {
      return action === "list-cwd" ? "No active sessions in that directory." : "No active sessions connected.";
    }
    return `Active sessions (${sessions.length}):\n` + sessions.map((s) => formatSessionLine(s, runtime.sessionId)).join("\n");
  }

  if (action === "cancel") {
    if (!args.messageId) throw new Error("action='cancel' requires 'messageId'.");
    const res = await runtime.client.cancelMessage(args.messageId);
    return res.delivered
      ? `Cancellation requested for message ${args.messageId}.`
      : `Failed to cancel message ${args.messageId}: ${res.reason || "unknown error"}`;
  }

  if (action === "reply") {
    if (!args.message) throw new Error("action='reply' requires 'message'.");
    const { ask, error } = resolvePendingAsk(runtime.pendingAsks, { replyTo: args.replyTo, to: args.to });
    if (error) throw new Error(error);
    const res = await runtime.client.send(ask.from.id, {
      text: args.message,
      attachments: args.attachments,
      replyTo: ask.message.id,
    });
    if (!res.delivered) {
      throw new Error(`Failed to deliver reply to ${formatSender(ask.from)}: ${res.reason || "unknown error"}`);
    }
    runtime.pendingAsks.delete(ask.message.id);
    runtime.client.sendMessageReceipt({ messageId: ask.message.id, status: "acknowledged", timestamp: Date.now() });
    return `Reply sent to ${formatSender(ask.from)} (replyTo=${ask.message.id}, messageId=${res.id}).`;
  }

  if (action === "send" || action === "ask") {
    if (!args.message) throw new Error(`action='${action}' requires 'message'.`);
    const sessions = await runtime.client.listSessions();
    const { session: target, error } = resolvePeerTarget(sessions, runtime.sessionId, {
      to: args.to,
      cwd: args.cwd,
      baseCwd: runtime.cwd,
    });
    if (error) throw new Error(error);

    if (action === "send") {
      const res = await runtime.client.send(target.id, {
        text: args.message,
        attachments: args.attachments,
        replyTo: args.replyTo,
        noWake: Boolean(args.noWake),
        supersedes: args.supersedes,
        retryOf: args.retryOf,
      });
      if (!res.delivered) {
        throw new Error(`Delivery failed to ${formatSender(target)}: ${res.reason || "unknown error"}`);
      }
      if (args.replyTo && runtime.pendingAsks.has(args.replyTo)) {
        runtime.pendingAsks.delete(args.replyTo);
      }
      return `Sent to ${formatSender(target)} (messageId=${res.id}, delivery=${res.delivery}).`;
    }

    // action === "ask": send with expectsReply=true and block until reply arrives.
    const messageId = randomUUID();
    const timeoutMs = Number.isSafeInteger(args.timeoutMs) && args.timeoutMs > 0
      ? args.timeoutMs
      : getAskTimeoutMs(runtime.env);

    const replyPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        runtime.askWaiters.delete(messageId);
        runtime.client.cancelAsk(messageId);
        reject(new Error(`Timed out waiting for reply from ${formatSender(target)} after ${Math.round(timeoutMs / 1000)}s (messageId=${messageId}).`));
      }, timeoutMs);
      runtime.askWaiters.set(messageId, { resolve, reject, timer });
    });

    const sendRes = await runtime.client.send(target.id, {
      messageId,
      text: args.message,
      attachments: args.attachments,
      expectsReply: true,
      supersedes: args.supersedes,
      retryOf: args.retryOf,
    });

    if (!sendRes.delivered) {
      const waiter = runtime.askWaiters.get(messageId);
      if (waiter) {
        clearTimeout(waiter.timer);
        runtime.askWaiters.delete(messageId);
      }
      throw new Error(`Failed to send ask to ${formatSender(target)}: ${sendRes.reason || "unknown error"}`);
    }

    let progressTick = 0;
    const keepalive = setInterval(() => {
      onProgress?.(++progressTick, `Waiting for reply from ${formatSender(target)} (${progressTick * 15}s)...`);
    }, 15_000);
    try {
      const reply = await replyPromise;
      return formatInboundMessages([reply]);
    } finally {
      clearInterval(keepalive);
    }
  }

  throw new Error(`Unknown intercom action '${action}'. Valid actions: list, list-cwd, send, ask, reply, pending, inbox, wait, alias, cancel, status.`);
}
