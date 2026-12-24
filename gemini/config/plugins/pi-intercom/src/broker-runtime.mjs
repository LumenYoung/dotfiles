import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  IntercomBrokerClient,
  getAgentDirPath,
  getBrokerSocketPath,
} from "./protocol.mjs";
import {
  defaultFallbackAlias,
  findAgyRootPid,
  getSavedAlias,
  isSubagentRecord,
  readMainConversationId,
  readProcCwd,
  readSessionMeta,
  saveAlias,
  writeSessionMeta,
} from "./state.mjs";
import { probeHerdrTerminal, triggerHerdrIdleWake } from "./wake.mjs";
import { getLsConfig, syncConversationTitle } from "./conversation-title.mjs";
import { recordAgyHerdrResume } from "./herdr-resume.mjs";

const DEFAULT_ASK_WAKE_DELAY_MS = 0;
const DEFAULT_SEND_WAKE_DELAY_MS = 4_000;
const DEFAULT_ASK_STALE_CHECK_MS = 300;
const DEFAULT_SEND_STALE_CHECK_MS = 2_500;
const ASK_BACKOFF_STEPS_MS = [500, 1_000, 2_000, 3_000];
const ASK_BACKOFF_MAX_MS = 5_000;
const DEFAULT_PENDING_ASK_TTL_MS = 10 * 60_000;

export function computeWakeBackoffMs(attempts, isUrgentAsk = false) {
  const n = Math.max(1, Math.floor(Number(attempts) || 1));
  if (isUrgentAsk) {
    return n <= ASK_BACKOFF_STEPS_MS.length ? ASK_BACKOFF_STEPS_MS[n - 1] : ASK_BACKOFF_MAX_MS;
  }
  return n <= 4 ? Math.min(2_000 * n, 10_000) : 30_000;
}

function parseWakeDelayMs(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

export class AgyIntercomRuntime {
  constructor(
    env = process.env,
    {
      fetchImpl = globalThis.fetch,
      enablePresencePoll = true,
      readMainCid = readMainConversationId,
      triggerWakeImpl = triggerHerdrIdleWake,
      probeTerminalImpl = probeHerdrTerminal,
      askWakeDelayMs = DEFAULT_ASK_WAKE_DELAY_MS,
      sendWakeDelayMs = parseWakeDelayMs(env?.AGY_INTERCOM_WAKE_DELAY_MS, DEFAULT_SEND_WAKE_DELAY_MS),
      askStaleCheckMs = DEFAULT_ASK_STALE_CHECK_MS,
      sendStaleCheckMs = DEFAULT_SEND_STALE_CHECK_MS,
    } = {},
  ) {
    this.env = env;
    this.fetchImpl = fetchImpl;
    this.readMainCid = readMainCid;
    this.triggerWakeImpl = triggerWakeImpl;
    this.probeTerminalImpl = probeTerminalImpl;
    this.askWakeDelayMs = askWakeDelayMs;
    this.sendWakeDelayMs = sendWakeDelayMs;
    this.askStaleCheckMs = askStaleCheckMs;
    this.sendStaleCheckMs = sendStaleCheckMs;
    this.pendingAskTtlMs = DEFAULT_PENDING_ASK_TTL_MS;
    this.agyPid = findAgyRootPid();
    this.client = new IntercomBrokerClient();
    this.sessionId = randomUUID();
    this.conversationId = null;
    this.cwd = readProcCwd(this.agyPid) || process.cwd();
    this.model = "antigravity";
    this.status = "idle";
    this.startedAt = Date.now();
    this.pendingAlias = env.AGY_INTERCOM_ALIAS?.trim() || null;
    this.alias = this.pendingAlias || defaultFallbackAlias(this.cwd);
    this.runtimeFallbackAlias = !this.pendingAlias;

    const lsConfig = getLsConfig(env);
    this.lsAddress = lsConfig?.lsAddress || null;
    this.csrfToken = lsConfig?.csrfToken || null;

    this.inbox = []; // { from, message, receivedAt, wantsWake }
    this.pendingAsks = new Map(); // messageId -> { from, message, receivedAt }
    this.askWaiters = new Map(); // sentMessageId -> { resolve, reject, timer }
    this.inboxWaiters = new Set(); // { resolve, timer }
    this.wakeTimer = null;
    this.wakeDueAt = null;
    this.staleThinkingTimer = null;
    this.staleThinkingDueAt = null;
    this.presencePollTimer = null;
    this.wakeAttempts = 0;
    this.lastWake = null;
    this.reconnectTimer = null;
    this.reconnectDelayMs = 1_000;
    this.stopped = false;
    this.connectingPromise = null;
    this.lastBrokerError = null;

    this.loadInitialMeta();
    this.bindClientEvents();
    if (enablePresencePoll) {
      this.presencePollTimer = setInterval(() => this.refreshConversationFromPresence(), 2_000);
      this.presencePollTimer.unref?.();
    }
  }

  persistMetaState() {
    if (!this.conversationId) return;
    try {
      const existing = readSessionMeta(this.agyPid, this.env) || {};
      writeSessionMeta(
        {
          ...existing,
          conversationId: this.conversationId,
          cwd: this.cwd,
          modelName: this.model,
          alias: this.alias,
          runtimeFallbackAlias: this.runtimeFallbackAlias,
        },
        this.agyPid,
        this.env,
      );
      recordAgyHerdrResume({
        conversationId: this.conversationId,
        alias: this.runtimeFallbackAlias ? null : this.alias,
        cwd: this.cwd,
        agyPid: this.agyPid,
        env: this.env,
      });
    } catch {
      // Non-fatal; never fail runtime on disk metadata write.
    }
  }

  bindConversation(cid) {
    if (!cid || cid === this.conversationId) return false;
    const prevCid = this.conversationId;
    const prevAlias = this.alias;
    const prevFallback = this.runtimeFallbackAlias;
    this.conversationId = cid;

    if (!prevCid && this.pendingAlias) {
      this.alias = this.pendingAlias;
      this.runtimeFallbackAlias = false;
      this.pendingAlias = null;
      saveAlias(cid, this.alias, this.env);
    } else {
      const saved = getSavedAlias(cid, this.env);
      if (saved) {
        this.alias = saved;
        this.runtimeFallbackAlias = false;
      } else {
        this.alias = defaultFallbackAlias(this.cwd);
        this.runtimeFallbackAlias = true;
      }
    }
    this.persistMetaState();
    return this.alias !== prevAlias || this.runtimeFallbackAlias !== prevFallback;
  }

  refreshConversationFromPresence({ syncTitle = true } = {}) {
    if (this.stopped) return false;
    const mainCid = this.readMainCid(this.agyPid);
    if (!mainCid || mainCid === this.conversationId) return false;
    const changed = this.bindConversation(mainCid);
    if (changed && this.client.isConnected()) {
      this.client.updatePresence({
        name: this.alias,
        runtimeFallbackAlias: this.runtimeFallbackAlias,
      });
    }
    if (syncTitle && !this.runtimeFallbackAlias) {
      this.syncTitleIfAliased().catch(() => {});
    }
    return changed;
  }

  loadInitialMeta() {
    const mainCid = this.readMainCid(this.agyPid);
    const meta = readSessionMeta(this.agyPid, this.env);
    if (meta?.cwd) this.cwd = meta.cwd;
    if (meta?.modelName) this.model = meta.modelName;
    const cid = mainCid || meta?.conversationId || null;
    if (cid) {
      this.bindConversation(cid);
      if (!this.runtimeFallbackAlias) {
        this.syncTitleIfAliased().catch(() => {});
      }
    } else if (!this.pendingAlias && meta?.cwd) {
      this.alias = defaultFallbackAlias(this.cwd);
      this.runtimeFallbackAlias = true;
    }
  }

  isSubagentEvent({ conversationId, artifactDirectoryPath } = {}) {
    if (!conversationId) return false;
    const mainCid = this.readMainCid(this.agyPid);
    if (mainCid) {
      return conversationId !== mainCid;
    }
    return isSubagentRecord(conversationId, this.conversationId, artifactDirectoryPath);
  }

  bindClientEvents() {
    this.client.on("message", (from, message) => this.handleIncomingMessage(from, message));
    this.client.on("message_control", (_from, control) => this.handleMessageControl(control));
    this.client.on("disconnected", () => {
      if (!this.stopped) this.scheduleReconnect();
    });
    this.client.on("error", (err) => {
      this.lastBrokerError = err instanceof Error ? err.message : String(err);
    });
  }

  buildRegistration() {
    return {
      name: this.alias,
      runtimeFallbackAlias: this.runtimeFallbackAlias,
      cwd: this.cwd,
      model: this.model,
      pid: this.agyPid,
      startedAt: this.startedAt,
      lastActivity: Date.now(),
      status: this.status,
      acknowledgesReceipts: true,
      ...(this.env.TMUX_PANE?.trim() ? { tmuxPane: this.env.TMUX_PANE.trim() } : {}),
      ...(this.env.HERDR_PANE_ID?.trim() ? { herdrPaneId: this.env.HERDR_PANE_ID.trim() } : {}),
      ...(this.env.HC_TERMINAL_ID?.trim() ? { herdrTerminalId: this.env.HC_TERMINAL_ID.trim() } : {}),
      ...(this.env.HC_TERMINAL_SOCKET?.trim() ? { herdrSessionPath: this.env.HC_TERMINAL_SOCKET.trim() } : {}),
    };
  }

  maybeSpawnInstalledBroker() {
    const brokerSock = getBrokerSocketPath(this.env);
    if (fs.existsSync(brokerSock)) return;
    const brokerScript = path.join(getAgentDirPath(this.env), "npm", "node_modules", "pi-intercom", "broker", "broker.ts");
    const tsxBin = path.join(getAgentDirPath(this.env), "npm", "node_modules", ".bin", "tsx");
    if (!fs.existsSync(brokerScript) || !fs.existsSync(tsxBin)) return;
    try {
      const child = spawn(tsxBin, [brokerScript], {
        detached: true,
        stdio: "ignore",
        env: this.env,
      });
      child.unref();
    } catch {}
  }

  async ensureConnected() {
    if (this.client.isConnected()) return true;
    if (this.connectingPromise) return this.connectingPromise;

    this.connectingPromise = (async () => {
      try {
        this.refreshConversationFromPresence({ syncTitle: false });
        await this.client.connect(this.buildRegistration(), this.sessionId);
        this.sessionId = this.client.sessionId || this.sessionId;
        this.reconnectDelayMs = 1_000;
        this.lastBrokerError = null;
        return true;
      } catch (err) {
        this.lastBrokerError = err instanceof Error ? err.message : String(err);
        this.maybeSpawnInstalledBroker();
        this.scheduleReconnect();
        return false;
      } finally {
        this.connectingPromise = null;
      }
    })();

    return this.connectingPromise;
  }

  scheduleReconnect() {
    if (this.stopped || this.reconnectTimer || this.client.isConnected()) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(delay * 2, 10_000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.ensureConnected().catch(() => {});
    }, delay);
    this.reconnectTimer.unref?.();
  }

  handleIncomingMessage(from, message) {
    // 1. Resolve an active outbound `ask` waiter directly if this is its reply.
    if (message.replyTo && this.askWaiters.has(message.replyTo)) {
      const waiter = this.askWaiters.get(message.replyTo);
      this.askWaiters.delete(message.replyTo);
      clearTimeout(waiter.timer);
      this.client.sendMessageReceipt({ messageId: message.id, status: "receiver_received", timestamp: Date.now() });
      this.client.sendMessageReceipt({ messageId: message.id, status: "acknowledged", timestamp: Date.now() });
      waiter.resolve({ from, message });
      return;
    }

    const wantsWake = !message.noWake || Boolean(message.expectsReply);
    const entry = { from, message, receivedAt: Date.now(), wantsWake };
    this.client.sendMessageReceipt({ messageId: message.id, status: "receiver_received", timestamp: entry.receivedAt });

    if (message.expectsReply) {
      this.pendingAsks.set(message.id, entry);
    }

    // 2. If `intercom({ action: "wait" })` is actively parked, hand off immediately.
    if (this.inboxWaiters.size > 0) {
      this.client.sendMessageReceipt({ messageId: message.id, status: "injected", timestamp: Date.now() });
      for (const waiter of this.inboxWaiters) {
        clearTimeout(waiter.timer);
        waiter.resolve([entry]);
      }
      this.inboxWaiters.clear();
      return;
    }

    this.inbox.push(entry);

    if (this.status === "idle") {
      this.client.sendMessageReceipt({ messageId: message.id, status: "queued", timestamp: Date.now() });
      if (wantsWake) {
        this.wakeAttempts = 0;
        this.scheduleIdleWake();
      }
    } else if (wantsWake) {
      // If a prior turn aborted without firing Stop, self-heal stale "thinking"
      // status once Herdr confirms the terminal is actually done/idle.
      this.scheduleStaleThinkingCheck(
        message.expectsReply ? this.askStaleCheckMs : this.sendStaleCheckMs,
      );
    }
  }

  handleMessageControl(control) {
    if (!control?.messageId) return;
    const idx = this.inbox.findIndex((item) => item.message.id === control.messageId);
    if (idx !== -1) {
      this.inbox.splice(idx, 1);
      const receiptStatus = control.action === "supersede" ? "superseded" : "cancelled";
      this.client.sendMessageReceipt({ messageId: control.messageId, status: receiptStatus, timestamp: Date.now() });
    }
    this.pendingAsks.delete(control.messageId);
    if (!this.hasWakePendingInbox()) {
      this.clearWakeTimer();
      this.wakeAttempts = 0;
    }
  }

  hasWakePendingInbox() {
    return this.inbox.some((item) => item.wantsWake);
  }

  hasUrgentAskPendingInbox() {
    return this.inbox.some((item) => Boolean(item.message?.expectsReply));
  }

  getWakeDelayMs() {
    return this.hasUrgentAskPendingInbox() ? this.askWakeDelayMs : this.sendWakeDelayMs;
  }

  clearWakeTimer() {
    if (this.wakeTimer) {
      clearTimeout(this.wakeTimer);
      this.wakeTimer = null;
    }
    this.wakeDueAt = null;
  }

  scheduleIdleWake(delayMs = this.getWakeDelayMs()) {
    const targetAt = Date.now() + delayMs;
    if (this.wakeTimer) {
      // Preempt a slower coalescing timer when an urgent ask arrives.
      if (this.wakeDueAt !== null && targetAt < this.wakeDueAt) {
        this.clearWakeTimer();
      } else {
        return;
      }
    }
    this.wakeDueAt = targetAt;
    this.wakeTimer = setTimeout(async () => {
      this.wakeTimer = null;
      this.wakeDueAt = null;
      if (this.stopped || this.status !== "idle" || !this.hasWakePendingInbox()) return;
      const result = await this.triggerWakeImpl(this.env, { trustRuntimeIdle: true });
      this.lastWake = { ...result, at: Date.now() };
      if (!result.triggered && result.retryable) {
        this.wakeAttempts += 1;
        // Blocking asks use a tight backoff (0.5s -> 1s -> 2s -> 3s -> 5s cap)
        // so a transient modal/draft does not stall the caller into timeout;
        // routine sends back off more gently (2s -> 4s -> 6s -> 8s -> 30s).
        const backoffMs = computeWakeBackoffMs(this.wakeAttempts, this.hasUrgentAskPendingInbox());
        if (!this.stopped && this.status === "idle" && this.hasWakePendingInbox()) {
          this.scheduleIdleWake(backoffMs);
        }
      } else {
        this.wakeAttempts = 0;
      }
    }, delayMs);
    this.wakeTimer.unref?.();
  }

  clearStaleThinkingTimer() {
    if (this.staleThinkingTimer) {
      clearTimeout(this.staleThinkingTimer);
      this.staleThinkingTimer = null;
    }
    this.staleThinkingDueAt = null;
  }

  scheduleStaleThinkingCheck(delayMs = this.sendStaleCheckMs) {
    const targetAt = Date.now() + delayMs;
    if (this.staleThinkingTimer) {
      // Preempt a slower check when an urgent blocking ask arrives.
      if (this.staleThinkingDueAt !== null && targetAt < this.staleThinkingDueAt) {
        this.clearStaleThinkingTimer();
      } else {
        return;
      }
    }
    this.staleThinkingDueAt = targetAt;
    this.staleThinkingTimer = setTimeout(async () => {
      this.staleThinkingTimer = null;
      this.staleThinkingDueAt = null;
      if (this.stopped || this.status !== "thinking" || !this.hasWakePendingInbox()) return;
      const probe = await this.probeTerminalImpl(this.env);
      if (this.stopped || this.status !== "thinking" || !this.hasWakePendingInbox()) return;
      if (probe.ok && probe.state === "live" && (probe.terminalStatus === "done" || probe.terminalStatus === "idle")) {
        this.setStatus("idle");
      }
    }, delayMs);
    this.staleThinkingTimer.unref?.();
  }

  async syncSessionMeta({ conversationId, cwd, modelName, lsAddress, csrfToken } = {}) {
    let changed = false;
    let cwdChanged = false;
    const hadLsConfig = Boolean(this.lsAddress && this.csrfToken);
    if (lsAddress && csrfToken) {
      this.lsAddress = lsAddress;
      this.csrfToken = csrfToken;
    }
    const gainedLsConfig = !hadLsConfig && Boolean(this.lsAddress && this.csrfToken);
    if (cwd && cwd !== this.cwd) {
      this.cwd = cwd;
      cwdChanged = true;
      if (this.runtimeFallbackAlias && !this.pendingAlias) {
        this.alias = defaultFallbackAlias(cwd);
        changed = true;
      }
    }
    if (modelName && modelName !== this.model) {
      this.model = modelName;
      changed = true;
    }
    const prevCid = this.conversationId;
    if (conversationId && this.bindConversation(conversationId)) {
      changed = true;
    }
    const cidSwitched = Boolean(conversationId && conversationId !== prevCid);
    if (cwdChanged && this.client.isConnected()) {
      // Broker presence updates do not mutate cwd; re-register with the same sessionId.
      await this.client.disconnect();
      await this.ensureConnected();
    } else if (changed && this.client.isConnected()) {
      this.client.updatePresence({
        name: this.alias,
        runtimeFallbackAlias: this.runtimeFallbackAlias,
        model: this.model,
      });
    }
    if ((gainedLsConfig || cidSwitched) && !this.runtimeFallbackAlias) {
      this.syncTitleIfAliased().catch(() => {});
    }
    return this.getIdentitySnapshot();
  }

  async syncTitleIfAliased() {
    if (this.runtimeFallbackAlias || !this.alias || !this.conversationId || !this.lsAddress || !this.csrfToken) {
      return { updated: false, reason: "not_aliased_or_missing_config" };
    }
    return syncConversationTitle({
      conversationId: this.conversationId,
      title: this.alias,
      lsAddress: this.lsAddress,
      csrfToken: this.csrfToken,
      fetchImpl: this.fetchImpl,
    });
  }

  setAlias(name) {
    const trimmed = String(name ?? "").trim();
    if (!trimmed) throw new Error("Alias cannot be empty.");
    this.refreshConversationFromPresence({ syncTitle: false });
    const previous = this.alias;
    this.alias = trimmed;
    this.runtimeFallbackAlias = false;
    if (this.conversationId) {
      this.pendingAlias = null;
      saveAlias(this.conversationId, trimmed, this.env);
      this.persistMetaState();
    } else {
      this.pendingAlias = trimmed;
    }
    if (this.client.isConnected()) {
      this.client.updatePresence({ name: trimmed, runtimeFallbackAlias: false });
    }
    return { previous, alias: trimmed, sessionId: this.sessionId, persisted: Boolean(this.conversationId) };
  }

  setStatus(status) {
    if (!status || status === this.status) return;
    this.status = status;
    if (this.client.isConnected()) {
      this.client.updatePresence({ status });
    }
    if (status === "idle") {
      if (!this.runtimeFallbackAlias) {
        this.syncTitleIfAliased().catch(() => {});
      }
      if (this.hasWakePendingInbox()) {
        this.wakeAttempts = 0;
        this.scheduleIdleWake();
      }
    }
  }

  drainInbox({ onlyIfWakePending = false } = {}) {
    if (this.inbox.length === 0) return [];
    if (onlyIfWakePending && !this.hasWakePendingInbox()) return [];
    const items = this.inbox.splice(0, this.inbox.length);
    this.clearWakeTimer();
    this.wakeAttempts = 0;
    const now = Date.now();
    for (const item of items) {
      this.client.sendMessageReceipt({ messageId: item.message.id, status: "injected", timestamp: now });
    }
    return items;
  }

  waitForInbox(timeoutMs) {
    if (this.inbox.length > 0) {
      return Promise.resolve(this.drainInbox());
    }
    return new Promise((resolve) => {
      const waiter = {
        resolve: (items) => resolve(items),
        timer: setTimeout(() => {
          this.inboxWaiters.delete(waiter);
          resolve([]);
        }, timeoutMs),
      };
      this.inboxWaiters.add(waiter);
    });
  }

  pruneStalePendingAsks(now = Date.now()) {
    if (this.pendingAsks.size === 0 || !(this.pendingAskTtlMs > 0)) return 0;
    let pruned = 0;
    for (const [id, entry] of this.pendingAsks) {
      if (now - (entry?.receivedAt ?? 0) >= this.pendingAskTtlMs) {
        this.pendingAsks.delete(id);
        pruned += 1;
      }
    }
    return pruned;
  }

  getIdentitySnapshot() {
    this.refreshConversationFromPresence({ syncTitle: false });
    this.pruneStalePendingAsks();
    return {
      connected: this.client.isConnected(),
      sessionId: this.sessionId,
      alias: this.alias,
      runtimeFallbackAlias: this.runtimeFallbackAlias,
      conversationId: this.conversationId,
      cwd: this.cwd,
      model: this.model,
      status: this.status,
      herdrTerminalId: this.env.HC_TERMINAL_ID?.trim() || null,
      unreadCount: this.inbox.length,
      pendingAskCount: this.pendingAsks.size,
      lastBrokerError: this.lastBrokerError,
      lastWake: this.lastWake,
    };
  }

  async shutdown() {
    this.stopped = true;
    this.clearWakeTimer();
    this.clearStaleThinkingTimer();
    if (this.presencePollTimer) clearInterval(this.presencePollTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    for (const [msgId, waiter] of this.askWaiters) {
      clearTimeout(waiter.timer);
      this.client.cancelAsk(msgId);
      waiter.reject(new Error("Session shutting down"));
    }
    this.askWaiters.clear();
    for (const waiter of this.inboxWaiters) {
      clearTimeout(waiter.timer);
      waiter.resolve([]);
    }
    this.inboxWaiters.clear();
    await this.client.disconnect();
  }
}
