import fs from "node:fs";
import net from "node:net";

/**
 * Start a lightweight local Unix-socket JSON-lines IPC server so short-lived
 * agy hook invocations can talk to the long-lived stdio MCP server in <5ms.
 */
export function startIpcServer(socketPath, handler) {
  try { fs.unlinkSync(socketPath); } catch {}
  const server = net.createServer((conn) => {
    let buffer = "";
    conn.setEncoding("utf-8");
    conn.on("data", async (chunk) => {
      buffer += chunk;
      let nl;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let response;
        try {
          const req = JSON.parse(line);
          const data = await handler(req);
          response = { ok: true, data };
        } catch (err) {
          response = { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
        try {
          conn.write(JSON.stringify(response) + "\n");
        } catch {}
      }
    });
  });

  server.listen(socketPath, () => {
    try { fs.chmodSync(socketPath, 0o600); } catch {}
  });
  return server;
}

/**
 * Send one request to the local IPC server and wait for the JSON-line reply.
 */
export function sendIpcRequest(socketPath, payload, { timeoutMs = 1_500 } = {}) {
  return new Promise((resolve, reject) => {
    const conn = net.connect(socketPath);
    let buffer = "";
    let settled = false;

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      conn.destroy();
      if (err) reject(err);
      else resolve(val);
    };

    const timer = setTimeout(() => finish(new Error("IPC timeout")), timeoutMs);
    conn.setEncoding("utf-8");
    conn.on("error", (err) => finish(err));
    conn.on("data", (chunk) => {
      buffer += chunk;
      const nl = buffer.indexOf("\n");
      if (nl === -1) return;
      const line = buffer.slice(0, nl).trim();
      try {
        const res = JSON.parse(line);
        if (res.ok) finish(null, res.data);
        else finish(new Error(res.error || "IPC error"));
      } catch (err) {
        finish(err);
      }
    });
    conn.on("connect", () => {
      conn.write(JSON.stringify(payload) + "\n");
    });
  });
}

/**
 * Wait briefly for the MCP server IPC socket during SessionStart startup races.
 */
export async function sendIpcWithRetry(socketPath, payload, { retries = 12, delayMs = 75, timeoutMs = 1_200 } = {}) {
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      return await sendIpcRequest(socketPath, payload, { timeoutMs });
    } catch (err) {
      lastErr = err;
      if (i < retries) await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastErr;
}
