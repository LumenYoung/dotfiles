import { EventEmitter } from "node:events";
import net from "node:net";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export const MAX_FRAME_BYTES = 1024 * 1024;
const MAX_QUEUED_WRITE_BYTES = 8 * MAX_FRAME_BYTES;
export const EXACT_SEND_FEATURE = "exact-send-v1";

export function getAgentDirPath(env = process.env, homeDir = homedir(), cwd = process.cwd()) {
  const configured = env.PI_CODING_AGENT_DIR?.trim();
  if (!configured) return join(homeDir, ".pi", "agent");
  return isAbsolute(configured) ? configured : resolve(cwd, configured);
}

export function getIntercomDirPath(env = process.env) {
  return join(getAgentDirPath(env), "intercom");
}

export function getBrokerSocketPath(env = process.env) {
  return join(getIntercomDirPath(env), "broker.sock");
}

export function getIntercomScopeId(env = process.env) {
  const scopeId = env.PI_INTERCOM_SCOPE_ID?.trim();
  return scopeId || undefined;
}

export function getLivenessIntervalMs(env = process.env) {
  const raw = Number.parseInt(env.PI_INTERCOM_LIVENESS_INTERVAL_MS ?? "", 10);
  return Number.isSafeInteger(raw) && raw > 0 ? raw : 30_000;
}

export function getAskTimeoutMs(env = process.env) {
  const raw = Number.parseInt(env.PI_INTERCOM_ASK_TIMEOUT_MS ?? "", 10);
  return Number.isSafeInteger(raw) && raw > 0 ? raw : 10 * 60 * 1000;
}

export function writeFrame(socket, msg) {
  if (socket.writableLength > MAX_QUEUED_WRITE_BYTES) {
    socket.destroy();
    return;
  }
  const json = JSON.stringify(msg);
  const payloadLength = Buffer.byteLength(json, "utf-8");
  const frame = Buffer.allocUnsafeSlow(4 + payloadLength);
  frame.writeUInt32BE(payloadLength, 0);
  frame.write(json, 4, payloadLength, "utf-8");
  socket.write(frame);
}

export function createFrameReader(onMessage, onError, maxFrameBytes = MAX_FRAME_BYTES) {
  const header = Buffer.allocUnsafe(4);
  let headerBytes = 0;
  let payload = null;
  let payloadBytes = 0;
  let payloadLength = 0;

  return (chunk) => {
    let offset = 0;
    while (offset < chunk.length) {
      if (payload === null) {
        const needed = 4 - headerBytes;
        const copyLen = Math.min(needed, chunk.length - offset);
        chunk.copy(header, headerBytes, offset, offset + copyLen);
        headerBytes += copyLen;
        offset += copyLen;
        if (headerBytes < 4) continue;
        payloadLength = header.readUInt32BE(0);
        headerBytes = 0;
        if (payloadLength === 0 || payloadLength > maxFrameBytes) {
          onError(new Error(`Invalid intercom frame length: ${payloadLength}`));
          return;
        }
        payload = Buffer.allocUnsafe(payloadLength);
        payloadBytes = 0;
      }
      const needed = payloadLength - payloadBytes;
      const copyLen = Math.min(needed, chunk.length - offset);
      chunk.copy(payload, payloadBytes, offset, offset + copyLen);
      payloadBytes += copyLen;
      offset += copyLen;
      if (payloadBytes < payloadLength) continue;

      const completed = payload;
      payload = null;
      payloadBytes = 0;
      payloadLength = 0;

      let parsed;
      try {
        parsed = JSON.parse(completed.toString("utf-8"));
      } catch (err) {
        onError(new Error(`Failed to parse intercom frame: ${err.message}`));
        return;
      }
      try {
        onMessage(parsed);
      } catch (err) {
        onError(err instanceof Error ? err : new Error(String(err)));
        return;
      }
    }
  };
}

export class IntercomBrokerClient extends EventEmitter {
  constructor() {
    super();
    this.socket = null;
    this._sessionId = null;
    this._features = new Set();
    this.pendingSends = new Map();
    this.pendingLists = new Map();
    this.nextSenderSequence = 1;
    this.disconnecting = false;
    this.livenessTimer = null;
    this.livenessInFlight = false;
  }

  get sessionId() {
    return this._sessionId;
  }

  isConnected() {
    const s = this.socket;
    return Boolean(s && this._sessionId && !this.disconnecting && !s.destroyed && !s.writableEnded && s.writable);
  }

  supportsFeature(feature) {
    return this._features.has(feature);
  }

  failPending(error) {
    for (const p of this.pendingSends.values()) p.reject(error);
    this.pendingSends.clear();
    for (const p of this.pendingLists.values()) p.reject(error);
    this.pendingLists.clear();
  }

  startLivenessHeartbeat() {
    this.stopLivenessHeartbeat();
    const interval = getLivenessIntervalMs();
    this.livenessTimer = setInterval(async () => {
      if (this.livenessInFlight || !this.isConnected()) return;
      this.livenessInFlight = true;
      try {
        await this.listSessions({ timeoutMs: Math.min(5_000, interval) });
      } catch {
        if (this.socket && !this.socket.destroyed) this.socket.destroy();
      } finally {
        this.livenessInFlight = false;
      }
    }, interval);
    this.livenessTimer.unref?.();
  }

  stopLivenessHeartbeat() {
    if (this.livenessTimer) {
      clearInterval(this.livenessTimer);
      this.livenessTimer = null;
    }
    this.livenessInFlight = false;
  }

  connect(session, sessionId) {
    if (this.socket) return Promise.reject(new Error("Already connected"));

    return new Promise((resolve, reject) => {
      const socketPath = getBrokerSocketPath();
      const socket = net.connect(socketPath);
      this.socket = socket;
      this.disconnecting = false;
      let settled = false;
      let established = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          socket.destroy();
          reject(new Error("Broker connection timeout"));
        }
      }, 10_000);

      const cleanupConnect = () => {
        this.off("_registered", onRegistered);
        clearTimeout(timer);
      };

      const onRegistered = () => {
        settled = true;
        established = true;
        cleanupConnect();
        this.startLivenessHeartbeat();
        resolve();
      };

      const onError = (err) => {
        if (!settled) {
          settled = true;
          cleanupConnect();
          if (this.socket === socket) this.socket = null;
          socket.destroy();
          reject(err instanceof Error ? err : new Error(String(err)));
        } else if (established) {
          this.emit("error", err);
          if (!socket.destroyed) socket.destroy();
        }
      };

      const onClose = () => {
        const wasDisconnecting = this.disconnecting;
        this.disconnecting = false;
        this.stopLivenessHeartbeat();
        cleanupConnect();
        this.failPending(new Error("Broker disconnected"));
        if (this.socket === socket) this.socket = null;
        this._sessionId = null;
        this._features.clear();
        if (!settled) {
          settled = true;
          reject(new Error("Connection closed before registration"));
        } else if (established && !wasDisconnecting) {
          this.emit("disconnected");
        }
      };

      const reader = createFrameReader(
        (msg) => this.handleBrokerMessage(msg),
        (err) => onError(err),
      );

      socket.on("data", reader);
      socket.on("error", onError);
      socket.on("close", onClose);
      this.once("_registered", onRegistered);

      const scopeId = getIntercomScopeId();
      try {
        writeFrame(socket, {
          type: "register",
          session: { ...session, livenessIntervalMs: getLivenessIntervalMs() },
          ...(sessionId ? { sessionId } : {}),
          ...(scopeId ? { scopeId } : {}),
        });
      } catch (err) {
        onError(err);
      }
    });
  }

  handleBrokerMessage(msg) {
    if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return;
    switch (msg.type) {
      case "registered":
        this._sessionId = msg.sessionId;
        this._features = new Set(Array.isArray(msg.features) ? msg.features : []);
        this.emit("_registered", msg);
        break;
      case "sessions": {
        const pending = this.pendingLists.get(msg.requestId);
        if (pending) {
          this.pendingLists.delete(msg.requestId);
          pending.resolve(Array.isArray(msg.sessions) ? msg.sessions : []);
        }
        break;
      }
      case "message":
        this.emit("message", msg.from, msg.message);
        break;
      case "delivered": {
        const pending = this.pendingSends.get(msg.messageId);
        if (pending) {
          this.pendingSends.delete(msg.messageId);
          pending.resolve({
            id: msg.messageId,
            delivered: true,
            delivery: msg.delivery === "queued" ? "queued" : "socket_delivered",
            retryable: msg.retryable === true,
            outcomeKnown: msg.outcomeKnown !== false,
            code: msg.code,
            demoted: msg.demoted,
          });
        }
        break;
      }
      case "delivery_failed": {
        const pending = this.pendingSends.get(msg.messageId);
        if (pending) {
          this.pendingSends.delete(msg.messageId);
          pending.resolve({
            id: msg.messageId,
            delivered: false,
            reason: msg.reason || "Delivery failed",
            delivery: msg.delivery === "unknown" ? "unknown" : "failed",
            retryable: msg.retryable === true,
            outcomeKnown: msg.outcomeKnown !== false,
            code: msg.code,
          });
        }
        break;
      }
      case "message_receipt":
        this.emit("message_receipt", msg.from, msg.receipt);
        break;
      case "message_control":
        this.emit("message_control", msg.from, msg.control);
        break;
      case "error":
        if (this._sessionId === null) {
          throw new Error(msg.error || "Broker registration error");
        }
        this.emit("error", new Error(msg.error || "Broker error"));
        break;
      default:
        break;
    }
  }

  requireSocket() {
    if (!this.isConnected()) throw new Error("Not connected to pi-intercom broker");
    return this.socket;
  }

  listSessions({ timeoutMs = 5_000 } = {}) {
    const socket = this.requireSocket();
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingLists.delete(requestId)) reject(new Error("List sessions timeout"));
      }, timeoutMs);
      this.pendingLists.set(requestId, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      writeFrame(socket, { type: "list", requestId });
    });
  }

  async send(to, options) {
    const socket = this.requireSocket();
    const messageId = options.messageId ?? randomUUID();
    const message = {
      id: messageId,
      timestamp: Date.now(),
      senderSequence: this.nextSenderSequence++,
      ...(options.supersedes ? { supersedes: options.supersedes } : {}),
      ...(options.retryOf ? { retryOf: options.retryOf } : {}),
      ...(options.replyTo ? { replyTo: options.replyTo } : {}),
      ...(options.expectsReply ? { expectsReply: true } : {}),
      ...(options.noWake ? { noWake: true } : {}),
      content: {
        text: options.text,
        ...(options.attachments?.length ? { attachments: options.attachments } : {}),
      },
    };

    const sendOnce = (targetId, targetEpoch) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingSends.delete(messageId)) reject(new Error("Send timeout"));
      }, 10_000);
      this.pendingSends.set(messageId, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      writeFrame(socket, {
        type: "send",
        to,
        message,
        ...(targetId && targetEpoch ? { targetId, targetEpoch } : {}),
      });
    });

    if (!this.supportsFeature(EXACT_SEND_FEATURE) || options.replyTo) {
      return sendOnce();
    }

    const resolveExact = async () => {
      const sessions = await this.listSessions();
      const byId = sessions.find((s) => s.id === to);
      const byName = byId ? [] : sessions.filter((s) => s.name?.toLowerCase() === to.toLowerCase());
      const byPrefix = byId || byName.length ? [] : sessions.filter((s) => s.id.startsWith(to));
      const matches = byId ? [byId] : byName.length ? byName : byPrefix;
      const target = matches.length === 1 ? matches[0] : null;
      return target?.endpointEpoch ? { id: target.id, epoch: target.endpointEpoch } : null;
    };

    const exact = await resolveExact();
    if (!exact) return sendOnce();
    const result = await sendOnce(exact.id, exact.epoch);
    if (result.code !== "E_TARGET_REBOUND") return result;
    const rebound = await resolveExact();
    return rebound ? sendOnce(rebound.id, rebound.epoch) : result;
  }

  cancelMessage(messageId) {
    const socket = this.requireSocket();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingSends.delete(messageId)) reject(new Error("Cancel timeout"));
      }, 10_000);
      this.pendingSends.set(messageId, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      writeFrame(socket, { type: "cancel_message", messageId });
    });
  }

  cancelAsk(messageId) {
    if (!this.isConnected()) return;
    try { writeFrame(this.socket, { type: "cancel_ask", messageId }); } catch {}
  }

  sendMessageReceipt(receipt) {
    if (!this.isConnected()) return;
    try { writeFrame(this.socket, { type: "message_receipt", receipt }); } catch {}
  }

  updatePresence(updates) {
    if (!this.isConnected()) return;
    try { writeFrame(this.socket, { type: "presence", ...updates }); } catch {}
  }

  async disconnect() {
    const socket = this.socket;
    if (!socket) return;
    this.disconnecting = true;
    this.stopLivenessHeartbeat();
    this.failPending(new Error("Client disconnected"));
    await new Promise((resolve) => {
      const done = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => { socket.destroy(); done(); }, 1_500);
      socket.once("close", done);
      try {
        writeFrame(socket, { type: "unregister" });
        socket.end();
      } catch {
        socket.destroy();
      }
    });
  }
}
