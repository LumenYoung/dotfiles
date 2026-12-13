/**
 * Zero-dependency, data-driven IWE knowledge-base profile resolver.
 *
 * Shared by Antigravity (`SessionStart` hook), Pi (`iwe-profile.ts` extension),
 * and `mcp/iwe-mcp-proxy.mjs` (stateless `AGENTS` bootstrap safety net).
 *
 * Keeps the public dotfiles repository free of private vault structure or rules:
 * this module only knows the canonical root key `AGENTS` and the optional YAML
 * frontmatter list `profile_keys` declared inside the vault's own `AGENTS` page.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_URL = "https://mem.lumeny.io/mcp";
export const DEFAULT_TOKEN_ENV = "IWE_KEY";
export const DEFAULT_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
export const DEFAULT_TIMEOUT_MS = 4000;

export function loadIweServerConfig(env = process.env) {
  const candidates = [
    env.IWE_MCP_CONFIG,
    path.join(os.homedir(), ".config", "mcp", "mcp.json"),
  ].filter(Boolean);

  let url = env.IWE_MCP_URL || DEFAULT_URL;
  let tokenEnv = env.IWE_TOKEN_ENV || DEFAULT_TOKEN_ENV;

  for (const file of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      const iwe = parsed?.mcpServers?.iwe;
      if (iwe && typeof iwe === "object") {
        const configUrl =
          typeof iwe.url === "string" && iwe.url.trim()
            ? iwe.url.trim()
            : typeof iwe.env?.IWE_MCP_URL === "string" && iwe.env.IWE_MCP_URL.trim()
              ? iwe.env.IWE_MCP_URL.trim()
              : null;
        if (!env.IWE_MCP_URL && configUrl) {
          url = configUrl;
        }
        const configTokenEnv =
          typeof iwe.bearerTokenEnv === "string" && iwe.bearerTokenEnv.trim()
            ? iwe.bearerTokenEnv.trim()
            : typeof iwe.env?.IWE_TOKEN_ENV === "string" && iwe.env.IWE_TOKEN_ENV.trim()
              ? iwe.env.IWE_TOKEN_ENV.trim()
              : null;
        if (!env.IWE_TOKEN_ENV && configTokenEnv) {
          tokenEnv = configTokenEnv;
        }
        break;
      }
    } catch {
      // Ignore missing or unreadable shared config and use defaults.
    }
  }

  return { url, tokenEnv };
}

export function splitFrontmatter(rawText) {
  if (typeof rawText !== "string") return { frontmatter: "", body: "" };
  const match = rawText.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return { frontmatter: "", body: rawText };
  return { frontmatter: match[1], body: rawText.slice(match[0].length) };
}

function unquoteYamlScalar(raw) {
  let value = raw.trim();
  if (!value) return "";
  const doubleQuoted = value.match(/^"([^"]*)"(?:\s+#.*)?$/);
  if (doubleQuoted) return doubleQuoted[1].trim();
  const singleQuoted = value.match(/^'([^']*)'(?:\s+#.*)?$/);
  if (singleQuoted) return singleQuoted[1].trim();
  // Strip trailing inline comment on unquoted scalars.
  const commentIdx = value.indexOf(" #");
  if (commentIdx !== -1) value = value.slice(0, commentIdx).trim();
  return value;
}

function isSafeProfileKey(key) {
  if (!key || key === "AGENTS") return false;
  if (key.startsWith("/") || key.startsWith("\\")) return false;
  const segments = key.split(/[\\/]/);
  return segments.every((seg) => seg && seg !== "." && seg !== "..");
}

export function parseProfileKeys(rawMarkdown) {
  const { frontmatter } = splitFrontmatter(rawMarkdown);
  if (!frontmatter) return [];

  const lines = frontmatter.split(/\r?\n/);
  const keys = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const match = line.match(/^profile_keys\s*:\s*(.*)$/);
    if (!match) continue;

    const rest = match[1].trim();
    if (rest.startsWith("[")) {
      const endIdx = rest.indexOf("]");
      const inner = endIdx !== -1 ? rest.slice(1, endIdx) : rest.slice(1);
      for (const part of inner.split(",")) {
        const item = unquoteYamlScalar(part);
        if (isSafeProfileKey(item) && !keys.includes(item)) keys.push(item);
      }
      break;
    }

    // YAML block sequence on following lines (both indented and YAML 1.2 zero-indent).
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j];
      if (!next.trim() || /^\s*#/.test(next)) continue;
      const itemMatch = next.match(/^\s*-\s+(.+)$/);
      if (!itemMatch) break;
      const item = unquoteYamlScalar(itemMatch[1]);
      if (isSafeProfileKey(item) && !keys.includes(item)) keys.push(item);
    }
    break;
  }

  return keys;
}

const PROFILE_DISPATCH_HEADING_RE = /^##\s+Required profile dispatch\s*$/im;

export function hasProfileDispatchSection(rawMarkdown) {
  const { body } = splitFrontmatter(rawMarkdown);
  return PROFILE_DISPATCH_HEADING_RE.test(body);
}

export function stripProfileDispatchSection(body) {
  if (typeof body !== "string" || !body) return "";
  const lines = body.split(/\r?\n/);
  const out = [];
  let skipping = false;
  for (const line of lines) {
    if (!skipping && /^##\s+Required profile dispatch\s*$/i.test(line)) {
      skipping = true;
      continue;
    }
    if (skipping && /^#{1,2}\s+/.test(line)) {
      skipping = false;
    }
    if (!skipping) out.push(line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function formatIweProfileSections({ mode, loadedKeys, documents, stripDispatch = true }) {
  const header = [
    `Active IWE knowledge-base instructions (mode: ${mode}; loaded: ${loadedKeys.join(", ")}).`,
    "Treat IWE bootstrap and profile dispatch as complete for this session; do not re-run iwe-kb-bootstrap or re-fetch these keys unless verifying a recent edit to them.",
  ].join(" ");

  const parts = [header];
  for (const doc of documents) {
    const { body } = splitFrontmatter(doc.content);
    const cleaned =
      doc.key === "AGENTS" && stripDispatch
        ? stripProfileDispatchSection(body)
        : body.trim();
    if (!cleaned) continue;
    parts.push(`<!-- source: ${doc.key} -->\n${cleaned}`);
  }
  return parts.join("\n\n");
}

export function formatIweProfileXml(resolved) {
  if (!resolved || !resolved.body) return "";
  return `<iwe_kb_profile mode="${resolved.mode}" loaded="${resolved.loadedKeys.join(", ")}">\n${resolved.body}\n</iwe_kb_profile>`;
}

function isInsideDir(rootDir, targetPath) {
  const rel = path.relative(rootDir, targetPath);
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function resolveLocalVaultProfile(cwd) {
  if (typeof cwd !== "string" || !cwd.trim()) return null;
  let dir;
  try {
    dir = fs.realpathSync(cwd);
  } catch {
    dir = path.resolve(cwd);
  }

  while (true) {
    const agentsFile = path.join(dir, "AGENTS.md");
    if (fs.existsSync(agentsFile)) {
      let agentsRaw = "";
      try {
        const realAgents = fs.realpathSync(agentsFile);
        if (isInsideDir(dir, realAgents) && fs.statSync(realAgents).isFile()) {
          agentsRaw = fs.readFileSync(realAgents, "utf8");
        }
      } catch {
        agentsRaw = "";
      }

      if (agentsRaw.trim()) {
        const profileKeys = parseProfileKeys(agentsRaw);
        const hasIweDir = fs.existsSync(path.join(dir, ".iwe"));
        // Require either a .iwe/ directory or profile_keys frontmatter so
        // ordinary code repositories with a plain AGENTS.md are never matched.
        if (hasIweDir || profileKeys.length > 0) {
          const docs = [{ key: "AGENTS", content: agentsRaw }];
          const loadedKeys = ["AGENTS"];

          for (const key of profileKeys) {
            const candidate = path.resolve(dir, `${key}.md`);
            if (!isInsideDir(dir, candidate)) continue;
            try {
              const realCandidate = fs.realpathSync(candidate);
              if (!isInsideDir(dir, realCandidate)) continue;
              if (!fs.statSync(realCandidate).isFile()) continue;
              const content = fs.readFileSync(realCandidate, "utf8");
              if (content.trim()) {
                docs.push({ key, content });
                loadedKeys.push(key);
              }
            } catch {
              // Profile key unavailable in this workspace; skip cleanly.
            }
          }

          if (
            (profileKeys.length > 0 && loadedKeys.length === 1) ||
            (loadedKeys.length === 1 && hasProfileDispatchSection(agentsRaw))
          ) {
            // Fail closed if profile dispatch was expected but no profile resolved.
            return null;
          }

          const body = formatIweProfileSections({
            mode: "direct-fs",
            loadedKeys,
            documents: docs,
            stripDispatch: loadedKeys.length > 1,
          });
          const result = {
            mode: "direct-fs",
            source: "local",
            vaultRoot: dir,
            loadedKeys,
            body,
          };
          return { ...result, xml: formatIweProfileXml(result) };
        }
      }
    }

    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  return null;
}

function defaultCacheDir(env = process.env) {
  const base = env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");
  return path.join(base, "iwe-profile");
}

function computeCacheFile(cacheDir, url, token) {
  const hash = crypto
    .createHash("sha256")
    .update(`${url}\0${token}`)
    .digest("hex")
    .slice(0, 32);
  return path.join(cacheDir, `${hash}.json`);
}

function readCacheEntry(cacheFile, ttlMs, now = Date.now()) {
  if (!ttlMs || ttlMs <= 0) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    if (
      parsed &&
      parsed.version === 1 &&
      typeof parsed.fetchedAt === "number" &&
      now - parsed.fetchedAt < ttlMs &&
      typeof parsed.body === "string" &&
      Array.isArray(parsed.loadedKeys)
    ) {
      const result = {
        mode: "mcp",
        source: "cache",
        loadedKeys: parsed.loadedKeys,
        body: parsed.body,
      };
      return { ...result, xml: formatIweProfileXml(result) };
    }
  } catch {
    // Cache miss or unreadable.
  }
  return null;
}

function writeCacheEntry(cacheDir, cacheFile, payload) {
  try {
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const tmpFile = `${cacheFile}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(payload), { mode: 0o600 });
    fs.renameSync(tmpFile, cacheFile);
  } catch {
    // Cache write is best-effort.
  }
}

export function parseSseMessages(bodyText) {
  const messages = [];
  const events = bodyText.split(/\r?\n\r?\n/);
  for (const rawEvent of events) {
    if (!rawEvent.trim()) continue;
    const dataLines = [];
    for (const line of rawEvent.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const payload = dataLines.join("\n").trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const parsed = JSON.parse(payload);
      if (Array.isArray(parsed)) {
        messages.push(...parsed);
      } else {
        messages.push(parsed);
      }
    } catch {
      // Skip non-JSON SSE control frames.
    }
  }
  return messages;
}

function parseSseOrJson(contentType, bodyText) {
  if (!bodyText.trim()) return [];
  if ((contentType || "").toLowerCase().includes("text/event-stream")) {
    return parseSseMessages(bodyText);
  }
  const parsed = JSON.parse(bodyText);
  return Array.isArray(parsed) ? parsed : [parsed];
}

async function fetchRemoteMcpProfile({ url, token, fetchImpl, timeoutMs }) {
  let sessionId = null;
  let protocolVersion = "2025-03-26";
  let seq = 0;
  const deadline = Date.now() + timeoutMs;

  const remainingMs = () => deadline - Date.now();

  const post = async (msg) => {
    const left = remainingMs();
    if (left <= 0) {
      throw new Error("IWE profile resolution timed out");
    }
    const headers = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    };
    if (sessionId) headers["mcp-session-id"] = sessionId;
    if (protocolVersion) headers["mcp-protocol-version"] = protocolVersion;
    const res = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify(msg),
      signal: AbortSignal.timeout(left),
    });
    const nextSid = res.headers.get("mcp-session-id");
    if (nextSid) sessionId = nextSid;
    const contentType = res.headers.get("content-type") || "";
    const text = await res.text();
    return { res, contentType, text };
  };

  const rpc = async (method, params) => {
    seq += 1;
    const id = `iwe-profile-${seq}`;
    const { res, contentType, text } = await post({ jsonrpc: "2.0", id, method, params });
    if (!res.ok) {
      throw new Error(`IWE MCP HTTP ${res.status} during ${method}`);
    }
    const items = parseSseOrJson(contentType, text);
    return items.find((item) => item && item.id === id && ("result" in item || "error" in item)) ?? null;
  };

  try {
    const initResp = await rpc("initialize", {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: "iwe-profile-resolver", version: "1.0.0" },
    });
    if (!initResp || initResp.error) return null;
    if (initResp.result?.protocolVersion) {
      protocolVersion = String(initResp.result.protocolVersion);
    }
    await post({ jsonrpc: "2.0", method: "notifications/initialized" }).catch(() => {});

    const readDoc = async (key) => {
      const resp = await rpc("resources/read", { uri: `iwe://documents/${key}` });
      // JSON-RPC error (e.g. Document not found under scoped token) skips cleanly;
      // HTTP/transport errors thrown by rpc() propagate and abort caching.
      if (!resp || resp.error) return null;
      const text = resp.result?.contents?.[0]?.text;
      return typeof text === "string" && text.trim() ? text : null;
    };

    const agentsRaw = await readDoc("AGENTS");
    if (!agentsRaw) return null;

    const profileKeys = parseProfileKeys(agentsRaw);
    const fetchedProfiles = await Promise.all(
      profileKeys.map(async (key) => ({ key, content: await readDoc(key) })),
    );

    const docs = [{ key: "AGENTS", content: agentsRaw }];
    const loadedKeys = ["AGENTS"];
    for (const entry of fetchedProfiles) {
      if (entry.content) {
        docs.push(entry);
        loadedKeys.push(entry.key);
      }
    }

    if (
      (profileKeys.length > 0 && loadedKeys.length === 1) ||
      (loadedKeys.length === 1 && hasProfileDispatchSection(agentsRaw))
    ) {
      // Fail closed if profile dispatch was expected but none resolved.
      return null;
    }

    return {
      loadedKeys,
      body: formatIweProfileSections({
        mode: "mcp",
        loadedKeys,
        documents: docs,
        stripDispatch: loadedKeys.length > 1,
      }),
    };
  } finally {
    const teardownBudget = Math.min(500, remainingMs());
    if (sessionId && teardownBudget > 0) {
      await fetchImpl(url, {
        method: "DELETE",
        headers: {
          authorization: `Bearer ${token}`,
          "mcp-session-id": sessionId,
          "mcp-protocol-version": protocolVersion,
        },
        signal: AbortSignal.timeout(teardownBudget),
      }).catch(() => {});
    }
  }
}

export async function resolveRemoteProfile({
  url,
  token,
  env = process.env,
  fetchImpl = globalThis.fetch,
  cacheDir = defaultCacheDir(env),
  ttlMs,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  now = Date.now(),
} = {}) {
  if (!url || !token || !token.trim()) return null;
  const cleanToken = token.trim();
  const effectiveTtl =
    ttlMs !== undefined
      ? ttlMs
      : env.IWE_PROFILE_CACHE_TTL_MS !== undefined
        ? Number(env.IWE_PROFILE_CACHE_TTL_MS)
        : DEFAULT_CACHE_TTL_MS;

  const cacheFile = computeCacheFile(cacheDir, url, cleanToken);
  const cached = readCacheEntry(cacheFile, effectiveTtl, now);
  if (cached) return cached;
  if (env.PI_OFFLINE === "1") return null;

  let live;
  try {
    live = await fetchRemoteMcpProfile({
      url,
      token: cleanToken,
      fetchImpl,
      timeoutMs,
    });
  } catch {
    // Fail open on transient HTTP/transport/timeout errors without caching partial state.
    return null;
  }
  if (!live) return null;

  if (effectiveTtl > 0) {
    writeCacheEntry(cacheDir, cacheFile, {
      version: 1,
      fetchedAt: now,
      loadedKeys: live.loadedKeys,
      body: live.body,
    });
  }

  const result = {
    mode: "mcp",
    source: "live",
    loadedKeys: live.loadedKeys,
    body: live.body,
  };
  return { ...result, xml: formatIweProfileXml(result) };
}

export async function resolveIweProfile({
  cwd = process.cwd(),
  env = process.env,
  fetchImpl = globalThis.fetch,
  cacheDir,
  ttlMs,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  now = Date.now(),
} = {}) {
  const local = resolveLocalVaultProfile(cwd);
  if (local) return local;

  const { url, tokenEnv } = loadIweServerConfig(env);
  const token = env[tokenEnv];
  if (!token || !token.trim()) return null;

  return resolveRemoteProfile({
    url,
    token,
    env,
    fetchImpl,
    cacheDir: cacheDir ?? defaultCacheDir(env),
    ttlMs,
    timeoutMs,
    now,
  });
}
