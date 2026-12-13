#!/usr/bin/env node
/**
 * Zero-dependency MCP stdio <-> Streamable HTTP proxy for IWE.
 *
 * Shared by both Antigravity (`agy`) and Pi (`pi-mcp-adapter`) via
 * `~/.config/mcp/iwe-mcp-proxy.mjs`.
 *
 * Client-side extensions layered cleanly on top of remote `iwec`:
 *   1. `content_path` on `iwe_create` and `iwe_update` (mutually exclusive with
 *      inline `content`): reads a local UTF-8 Markdown file verbatim and sends
 *      a standard `{ key, content, ... }` payload to the remote server.
 *   2. `iwe_patch`: exact-match sequential text patching backed by raw
 *      `resources/read` (`iwe://documents/{key}`) + `iwe_update`, returning a
 *      compact unified diff, structural checks, and all remote stats warnings.
 *
 * Credentials remain strictly in environment variables (default `IWE_KEY`).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

export const DEFAULT_URL = "https://mem.lumeny.io/mcp";
export const DEFAULT_TOKEN_ENV = "IWE_KEY";
export const MAX_CONTENT_BYTES = 5 * 1024 * 1024;
const MAX_DIFF_LINES = 200;

export function loadServerConfig(env = process.env) {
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

export const IWE_PATCH_TOOL_SCHEMA = {
  name: "iwe_patch",
  description:
    "Apply one or more exact string replacements to an existing IWE document via raw `iwe://documents/{key}` + `iwe_update`. Preserves exact YAML frontmatter and heading levels, enforces strict match counts, runs remote schema validation, and returns a compact diff, structural check, and remote stats warnings. Prefer this over `iwe_query` for localized single-document text or frontmatter edits.",
  inputSchema: {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {
      key: {
        type: "string",
        description: "Document key to patch (omit file extension).",
      },
      edits: {
        type: "array",
        minItems: 1,
        description:
          "Ordered list of exact-match replacements applied sequentially to the raw document (including YAML frontmatter).",
        items: {
          type: "object",
          properties: {
            old_text: {
              type: "string",
              minLength: 1,
              description: "Exact substring to find in the document.",
            },
            new_text: {
              type: "string",
              description: "Replacement text (may be empty string to delete `old_text`).",
            },
            expect: {
              type: "integer",
              minimum: 1,
              default: 1,
              description:
                "Exact number of occurrences `old_text` must match before replacing (default: 1).",
            },
          },
          required: ["old_text", "new_text"],
          additionalProperties: false,
        },
      },
      dry_run: {
        type: "boolean",
        default: false,
        description:
          "Preview the unified diff and structural check without writing to the server. Default: false.",
      },
    },
    required: ["key", "edits"],
    additionalProperties: false,
  },
};

export function augmentToolsList(tools) {
  if (!Array.isArray(tools)) return tools;
  const augmented = tools.map((tool) => {
    if (!tool || typeof tool !== "object") return tool;
    if (tool.name === "iwe_query") {
      const baseDescription = typeof tool.description === "string" ? tool.description : "";
      const hint =
        " YAML syntax quick-ref: `filter: { $key: ... }`; `project: { hits: { $blocks: { $text: ... } } }`; `update:` puts `$set`/`$unset` and block ops (`$replaceText: { $text, from, to, expect: 1 }`, `$insertAfter: { $header, content, expect: 1 }`, `$append: { $header, content, expect: 1 }`) directly under `update:` (not nested under `content:`). For single-document text/frontmatter edits, prefer `iwe_patch`.";
      const description = baseDescription.includes("YAML syntax quick-ref:")
        ? baseDescription
        : `${baseDescription}${hint}`.trim();
      return { ...tool, description };
    }
    if (tool.name !== "iwe_create" && tool.name !== "iwe_update") return tool;

    const schema = structuredClone(tool.inputSchema || { type: "object", properties: {} });
    schema.properties = schema.properties || {};
    schema.properties.content_path = {
      type: "string",
      description:
        tool.name === "iwe_create"
          ? "Absolute path to a local UTF-8 Markdown file to upload verbatim instead of inline `content` (mutually exclusive with `content`). Include YAML frontmatter first when present, then title heading and body."
          : "Absolute path to a local UTF-8 Markdown file to upload verbatim instead of inline `content` (mutually exclusive with `content`).",
    };
    if (Array.isArray(schema.required)) {
      schema.required = schema.required.filter((field) => field !== "content");
    }

    const baseDescription = typeof tool.description === "string" ? tool.description : "";
    const note =
      " Pass either inline `content` or local file `content_path` (mutually exclusive).";
    const description = baseDescription.includes("content_path")
      ? baseDescription
      : `${baseDescription}${note}`.trim();

    return { ...tool, description, inputSchema: schema };
  });

  if (!augmented.some((tool) => tool?.name === "iwe_patch")) {
    augmented.push(structuredClone(IWE_PATCH_TOOL_SCHEMA));
  }
  return augmented;
}

export function readLocalMarkdownFile(filePath, { maxBytes = MAX_CONTENT_BYTES } = {}) {
  if (typeof filePath !== "string" || !filePath.trim()) {
    throw new Error("`content_path` must be a non-empty absolute file path");
  }
  const normalized = filePath.trim();
  if (!path.isAbsolute(normalized)) {
    throw new Error(
      `\`content_path\` must be an absolute path (received "${filePath}")`,
    );
  }

  let stats;
  try {
    stats = fs.statSync(normalized);
  } catch (err) {
    throw new Error(`Cannot read \`content_path\` "${normalized}": ${err.message}`);
  }
  if (!stats.isFile()) {
    throw new Error(`\`content_path\` must point to a regular file: "${normalized}"`);
  }
  if (stats.size > maxBytes) {
    throw new Error(
      `\`content_path\` "${normalized}" is ${stats.size} bytes, exceeding limit of ${maxBytes} bytes`,
    );
  }

  const buf = fs.readFileSync(normalized);
  if (buf.includes(0)) {
    throw new Error(
      `\`content_path\` "${normalized}" contains NUL bytes and appears to be binary`,
    );
  }

  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    throw new Error(`\`content_path\` "${normalized}" is not valid UTF-8 text`);
  }
}

export function expandContentPathArgs(toolName, rawArgs) {
  const args = rawArgs && typeof rawArgs === "object" ? { ...rawArgs } : {};
  const hasContent = args.content !== undefined && args.content !== null;
  const hasPath = args.content_path !== undefined && args.content_path !== null;

  if (hasContent && hasPath) {
    throw new Error(
      `${toolName}: \`content\` and \`content_path\` are mutually exclusive; provide exactly one`,
    );
  }
  if (!hasContent && !hasPath) {
    throw new Error(
      `${toolName}: provide either \`content\` or \`content_path\``,
    );
  }
  if (hasPath) {
    args.content = readLocalMarkdownFile(args.content_path);
  }
  delete args.content_path;
  return args;
}

export function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    count += 1;
    pos = idx + needle.length;
  }
  return count;
}

const ALLOWED_EDIT_KEYS = new Set(["old_text", "new_text", "expect"]);

export function validateEdits(edits) {
  if (!Array.isArray(edits) || edits.length === 0) {
    throw new Error("`edits` must be a non-empty array of { old_text, new_text, expect? }");
  }
  return edits.map((edit, i) => {
    if (!edit || typeof edit !== "object" || Array.isArray(edit)) {
      throw new Error(`edits[${i}] must be an object`);
    }
    const unknown = Object.keys(edit).filter((k) => !ALLOWED_EDIT_KEYS.has(k));
    if (unknown.length > 0) {
      throw new Error(
        `edits[${i}] has unknown field(s) ${unknown.join(", ")}; accepted: old_text, new_text, expect`,
      );
    }
    const { old_text: oldText, new_text: newText } = edit;
    const expect = edit.expect === undefined || edit.expect === null ? 1 : edit.expect;
    if (typeof oldText !== "string" || oldText.length === 0) {
      throw new Error(`edits[${i}].old_text must be a non-empty string`);
    }
    if (typeof newText !== "string") {
      throw new Error(`edits[${i}].new_text must be a string`);
    }
    if (!Number.isInteger(expect) || expect < 1) {
      throw new Error(`edits[${i}].expect must be a positive integer`);
    }
    return { oldText, newText, expect };
  });
}

export function applySequentialEdits(originalText, edits) {
  const normalized = validateEdits(edits);

  let current = originalText;
  for (let i = 0; i < normalized.length; i += 1) {
    const { oldText, newText, expect } = normalized[i];
    const found = countOccurrences(current, oldText);
    if (found !== expect) {
      const detail =
        found === 0
          ? "not found in document"
          : `matched ${found} times (expected ${expect}; include more surrounding context or set expect: ${found})`;
      throw new Error(`edits[${i}] failed: old_text ${detail}`);
    }

    // Use split/join for strictly literal replacement (never interprets $&, $$, $1).
    current = current.split(oldText).join(newText);
  }
  return current;
}

function splitFrontmatter(text) {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) {
    return { frontmatter: null, body: text };
  }
  return { frontmatter: match[0], body: text.slice(match[0].length) };
}

export function inspectMarkdownStructure(beforeText, afterText) {
  const before = splitFrontmatter(beforeText);
  const after = splitFrontmatter(afterText);

  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let h1Count = 0;
  let firstH1 = null;

  for (const line of after.body.split(/\r?\n/)) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
      }
      continue;
    }
    if (!inFence && /^#\s+/.test(line)) {
      h1Count += 1;
      if (firstH1 === null) firstH1 = line.replace(/^#\s+/, "").trim();
    }
  }

  return {
    frontmatter_present: after.frontmatter !== null,
    frontmatter_changed: before.frontmatter !== after.frontmatter,
    h1_count: h1Count,
    h1_title: firstH1,
  };
}

function myersDiff(a, b, maxD = 256) {
  const m = a.length;
  const n = b.length;
  const limit = Math.min(maxD, m + n);
  const offset = limit;
  const v = new Int32Array(2 * limit + 1);
  const trace = [];
  let foundD = -1;

  for (let d = 0; d <= limit; d += 1) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && v[k - 1 + offset] < v[k + 1 + offset])
          ? v[k + 1 + offset]
          : v[k - 1 + offset] + 1;
      let y = x - k;
      while (x < m && y < n && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      v[k + offset] = x;
      if (x === m && y === n) {
        foundD = d;
        break;
      }
    }
    if (foundD !== -1) break;
  }
  if (foundD === -1) return null;

  const rev = [];
  let x = m;
  let y = n;
  for (let d = foundD; d > 0; d -= 1) {
    const prevV = trace[d];
    const k = x - y;
    const prevK =
      k === -d || (k !== d && prevV[k - 1 + offset] < prevV[k + 1 + offset])
        ? k + 1
        : k - 1;
    const prevX = prevV[prevK + offset];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      rev.push({ type: " ", aIdx: x - 1, bIdx: y - 1 });
      x -= 1;
      y -= 1;
    }
    if (x === prevX) {
      rev.push({ type: "+", aIdx: x, bIdx: y - 1 });
      y -= 1;
    } else {
      rev.push({ type: "-", aIdx: x - 1, bIdx: y });
      x -= 1;
    }
  }
  while (x > 0 && y > 0) {
    rev.push({ type: " ", aIdx: x - 1, bIdx: y - 1 });
    x -= 1;
    y -= 1;
  }
  rev.reverse();
  return rev;
}

export function buildCompactDiff(beforeText, afterText, { context = 2, maxLines = MAX_DIFF_LINES } = {}) {
  if (beforeText === afterText) return "";

  const a = beforeText.split(/\r?\n/);
  const b = afterText.split(/\r?\n/);

  // Trim identical prefix & suffix to keep Myers work minimal.
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);

  const myersOps = myersDiff(aMid, bMid);
  const ops = myersOps
    ? myersOps.map((op) => ({
        type: op.type,
        line: op.type === "+" ? bMid[op.bIdx] : aMid[op.aIdx],
        oldNo: prefix + op.aIdx + 1,
        newNo: prefix + op.bIdx + 1,
      }))
    : [
        ...aMid.map((line, i) => ({ type: "-", line, oldNo: prefix + i + 1, newNo: prefix + 1 })),
        ...bMid.map((line, j) => ({ type: "+", line, oldNo: prefix + aMid.length + 1, newNo: prefix + j + 1 })),
      ];

  // Wrap with bounded leading/trailing unchanged context from prefix/suffix.
  const leadStart = Math.max(0, prefix - context);
  const fullOps = [];
  for (let i = leadStart; i < prefix; i += 1) {
    fullOps.push({ type: " ", line: a[i], oldNo: i + 1, newNo: i + 1 });
  }
  fullOps.push(...ops);
  const tailCount = Math.min(context, suffix);
  for (let i = 0; i < tailCount; i += 1) {
    const oldIdx = a.length - suffix + i;
    const newIdx = b.length - suffix + i;
    fullOps.push({ type: " ", line: a[oldIdx], oldNo: oldIdx + 1, newNo: newIdx + 1 });
  }

  // Group into compact hunks separated by unchanged spans larger than 2 * context.
  const changeIndices = [];
  for (let idx = 0; idx < fullOps.length; idx += 1) {
    if (fullOps[idx].type !== " ") changeIndices.push(idx);
  }
  if (changeIndices.length === 0) return "";

  const hunks = [];
  let hunkStart = Math.max(0, changeIndices[0] - context);
  let hunkEnd = Math.min(fullOps.length - 1, changeIndices[0] + context);
  for (let k = 1; k < changeIndices.length; k += 1) {
    const nextStart = Math.max(0, changeIndices[k] - context);
    const nextEnd = Math.min(fullOps.length - 1, changeIndices[k] + context);
    if (nextStart <= hunkEnd + 1) {
      hunkEnd = Math.max(hunkEnd, nextEnd);
    } else {
      hunks.push([hunkStart, hunkEnd]);
      hunkStart = nextStart;
      hunkEnd = nextEnd;
    }
  }
  hunks.push([hunkStart, hunkEnd]);

  const out = [];
  for (const [start, end] of hunks) {
    const slice = fullOps.slice(start, end + 1);
    const oldStart = slice[0].oldNo;
    const newStart = slice[0].newNo;
    const oldCount = slice.filter((op) => op.type !== "+").length;
    const newCount = slice.filter((op) => op.type !== "-").length;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const op of slice) {
      out.push(`${op.type}${op.line}`);
    }
  }

  if (out.length > maxLines) {
    const hidden = out.length - maxLines;
    return `${out.slice(0, maxLines).join("\n")}\n... (${hidden} more diff lines truncated)`;
  }
  return out.join("\n");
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

export function createIweProxy({
  url,
  tokenEnv = DEFAULT_TOKEN_ENV,
  env = process.env,
  fetchImpl = globalThis.fetch,
  writeStdout = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`),
} = {}) {
  const resolved = url ? { url, tokenEnv } : loadServerConfig(env);
  const MCP_URL = resolved.url;
  const TOKEN_ENV = resolved.tokenEnv;

  let mcpSessionId = null;
  let protocolVersion = null;
  let cachedInitialize = null;
  let cachedInitializedNotification = null;
  let internalSeq = 0;

  function writeJsonRpcError(id, code, message, data) {
    if (id === undefined || id === null) return;
    const error = data !== undefined ? { code, message, data } : { code, message };
    writeStdout({ jsonrpc: "2.0", id, error });
  }

  function writeToolError(id, message) {
    if (id === undefined || id === null) return;
    writeStdout({
      jsonrpc: "2.0",
      id,
      result: { isError: true, content: [{ type: "text", text: message }] },
    });
  }

  function buildHeaders(token) {
    const headers = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    };
    if (mcpSessionId) headers["mcp-session-id"] = mcpSessionId;
    if (protocolVersion) headers["mcp-protocol-version"] = protocolVersion;
    return headers;
  }

  async function postJsonRpc(msg, token) {
    const res = await fetchImpl(MCP_URL, {
      method: "POST",
      headers: buildHeaders(token),
      body: JSON.stringify(msg),
    });

    const nextSid = res.headers.get("mcp-session-id");
    if (nextSid) mcpSessionId = nextSid;

    const contentType = (res.headers.get("content-type") || "").toLowerCase();
    const bodyText = await res.text();
    return { res, contentType, bodyText };
  }

  function decodeResponseItems(contentType, bodyText) {
    if (!bodyText.trim()) return [];
    if (contentType.includes("text/event-stream")) {
      return parseSseMessages(bodyText);
    }
    const parsed = JSON.parse(bodyText);
    return Array.isArray(parsed) ? parsed : [parsed];
  }

  async function reinitializeSession(token) {
    if (!cachedInitialize) return false;
    mcpSessionId = null;
    const { res, contentType, bodyText } = await postJsonRpc(cachedInitialize, token);
    if (!res.ok) return false;
    let initMsg = null;
    try {
      initMsg = decodeResponseItems(contentType, bodyText)[0] ?? null;
    } catch {
      initMsg = null;
    }
    if (initMsg?.result?.protocolVersion) {
      protocolVersion = String(initMsg.result.protocolVersion);
    }
    if (cachedInitializedNotification) {
      await postJsonRpc(cachedInitializedNotification, token).catch(() => {});
    }
    return true;
  }

  async function sendRemote(msg, token) {
    let { res, contentType, bodyText } = await postJsonRpc(msg, token);
    if (res.status === 404 && mcpSessionId && msg?.method !== "initialize") {
      const recovered = await reinitializeSession(token);
      if (recovered) {
        ({ res, contentType, bodyText } = await postJsonRpc(msg, token));
      }
    }
    return { res, contentType, bodyText };
  }

  async function callRemoteRpc(method, params, token) {
    internalSeq += 1;
    const id = `iwe-proxy-internal-${internalSeq}`;
    const { res, contentType, bodyText } = await sendRemote(
      { jsonrpc: "2.0", id, method, params },
      token,
    );
    if (!res.ok) {
      const snippet = bodyText.trim().slice(0, 400);
      return {
        error: {
          code: -32000,
          message: `IWE MCP HTTP ${res.status} from ${MCP_URL}${snippet ? `: ${snippet}` : ""}`,
        },
      };
    }
    let items;
    try {
      items = decodeResponseItems(contentType, bodyText);
    } catch (err) {
      return {
        error: { code: -32700, message: `Invalid JSON from IWE MCP: ${err.message}` },
      };
    }
    const matched = items.find(
      (item) => item && item.id === id && ("result" in item || "error" in item),
    );
    if (!matched) {
      return {
        error: { code: -32603, message: `Missing JSON-RPC response from IWE MCP for ${method}` },
      };
    }
    return matched;
  }

  async function handlePatchCall(msg, token) {
    const args = msg?.params?.arguments;
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      writeToolError(msg.id, "iwe_patch requires an object arguments payload");
      return;
    }

    const allowedKeys = new Set(["key", "edits", "dry_run"]);
    const unknown = Object.keys(args).filter((k) => !allowedKeys.has(k));
    if (unknown.length > 0) {
      writeToolError(
        msg.id,
        `iwe_patch does not accept argument(s) ${unknown.join(", ")}; accepted: key, edits, dry_run`,
      );
      return;
    }

    const key = typeof args.key === "string" ? args.key.trim() : "";
    if (!key) {
      writeToolError(msg.id, "iwe_patch requires a non-empty string `key`");
      return;
    }
    if (args.dry_run !== undefined && args.dry_run !== null && typeof args.dry_run !== "boolean") {
      writeToolError(msg.id, "iwe_patch `dry_run` must be a boolean");
      return;
    }
    const dryRun = Boolean(args.dry_run);

    // Validate edits shape (including disallowed extra keys) before hitting the network.
    try {
      validateEdits(args.edits);
    } catch (err) {
      writeToolError(msg.id, `iwe_patch: ${err.message}`);
      return;
    }

    // 1. Fetch exact raw Markdown (with original frontmatter & heading levels) via resources/read.
    const readResp = await callRemoteRpc(
      "resources/read",
      { uri: `iwe://documents/${key}` },
      token,
    );
    if (readResp.error) {
      writeToolError(
        msg.id,
        readResp.error.message || `Failed to read raw document '${key}'`,
      );
      return;
    }

    const rawText = readResp?.result?.contents?.[0]?.text;
    if (typeof rawText !== "string") {
      writeToolError(
        msg.id,
        `Unexpected resources/read response for 'iwe://documents/${key}'`,
      );
      return;
    }

    // 2. Apply sequential exact-match replacements strictly.
    let updatedText;
    try {
      updatedText = applySequentialEdits(rawText, args.edits);
    } catch (err) {
      writeToolError(msg.id, `iwe_patch: ${err.message}`);
      return;
    }

    const changed = updatedText !== rawText;
    const structure = inspectMarkdownStructure(rawText, updatedText);
    const diff = buildCompactDiff(rawText, updatedText);

    if (dryRun || !changed) {
      const payload = {
        key,
        dry_run: dryRun,
        changed,
        edits_applied: args.edits.length,
        structure,
        diff,
      };
      writeStdout({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: [{ type: "text", text: JSON.stringify(payload) }] },
      });
      return;
    }

    // 3. Submit patched raw Markdown via remote iwe_update (keeps schema + graph warnings intact).
    const updateResp = await callRemoteRpc(
      "tools/call",
      { name: "iwe_update", arguments: { key, content: updatedText } },
      token,
    );
    if (updateResp.error) {
      writeToolError(
        msg.id,
        updateResp.error.message || `iwe_update failed while patching '${key}'`,
      );
      return;
    }
    if (updateResp?.result?.isError) {
      writeStdout({ jsonrpc: "2.0", id: msg.id, result: updateResp.result });
      return;
    }

    const remoteBlocks = Array.isArray(updateResp?.result?.content)
      ? updateResp.result.content
      : [];
    let remoteMeta = {};
    const warningBlocks = [];
    for (let i = 0; i < remoteBlocks.length; i += 1) {
      const block = remoteBlocks[i];
      if (i === 0 && block?.type === "text" && typeof block.text === "string") {
        try {
          remoteMeta = JSON.parse(block.text);
          continue;
        } catch {
          // Keep as pass-through block if non-JSON.
        }
      }
      warningBlocks.push(block);
    }

    const summary = {
      key: remoteMeta.key ?? key,
      patched: true,
      edits_applied: args.edits.length,
      ...(remoteMeta.previous_title !== undefined
        ? { previous_title: remoteMeta.previous_title }
        : {}),
      ...(remoteMeta.new_title !== undefined ? { new_title: remoteMeta.new_title } : {}),
      structure,
      diff,
    };

    writeStdout({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        content: [{ type: "text", text: JSON.stringify(summary) }, ...warningBlocks],
      },
    });
  }

  async function handleMessage(msg) {
    const isRequest = msg && typeof msg === "object" && msg.id !== undefined && msg.id !== null;
    const token = env[TOKEN_ENV];

    if (!token || !token.trim()) {
      writeJsonRpcError(
        msg?.id,
        -32001,
        `Missing ${TOKEN_ENV} environment variable for IWE MCP (${MCP_URL}). Export ${TOKEN_ENV} and restart.`,
      );
      return;
    }
    const cleanToken = token.trim();

    if (msg?.method === "initialize") {
      cachedInitialize = msg;
      if (msg?.params?.protocolVersion) {
        protocolVersion = String(msg.params.protocolVersion);
      }
    } else if (msg?.method === "notifications/initialized") {
      cachedInitializedNotification = msg;
    }

    // Intercept client-side tool extensions on tools/call.
    let outboundMsg = msg;
    if (msg?.method === "tools/call") {
      const toolName = msg?.params?.name;
      if (toolName === "iwe_patch") {
        await handlePatchCall(msg, cleanToken);
        return;
      }
      if (toolName === "iwe_create" || toolName === "iwe_update") {
        const rawArgs = msg?.params?.arguments;
        if (
          rawArgs &&
          typeof rawArgs === "object" &&
          (rawArgs.content_path !== undefined || rawArgs.content === undefined || rawArgs.content === null)
        ) {
          let expandedArgs;
          try {
            expandedArgs = expandContentPathArgs(toolName, rawArgs);
          } catch (err) {
            writeToolError(msg.id, err.message);
            return;
          }
          outboundMsg = {
            ...msg,
            params: { ...msg.params, arguments: expandedArgs },
          };
        }
      }
    }

    const { res, contentType, bodyText } = await sendRemote(outboundMsg, cleanToken);

    if (!res.ok) {
      const snippet = bodyText.trim().slice(0, 400);
      writeJsonRpcError(
        msg?.id,
        -32000,
        `IWE MCP HTTP ${res.status} from ${MCP_URL}${snippet ? `: ${snippet}` : ""}`,
      );
      return;
    }

    if (res.status === 202 || res.status === 204 || !isRequest) {
      return;
    }

    if (!bodyText.trim()) {
      writeJsonRpcError(
        msg.id,
        -32603,
        `Empty HTTP ${res.status} response from IWE MCP (${MCP_URL})`,
      );
      return;
    }

    let items;
    try {
      items = decodeResponseItems(contentType, bodyText);
    } catch (err) {
      if (isRequest) {
        writeJsonRpcError(msg.id, -32700, `Invalid JSON from IWE MCP: ${err.message}`);
      }
      return;
    }

    for (const item of items) {
      if (msg?.method === "initialize" && item?.result?.protocolVersion) {
        protocolVersion = String(item.result.protocolVersion);
      }
      if (msg?.method === "tools/list" && Array.isArray(item?.result?.tools)) {
        writeStdout({
          ...item,
          result: {
            ...item.result,
            tools: augmentToolsList(item.result.tools),
          },
        });
        continue;
      }
      writeStdout(item);
    }
  }

  async function shutdown() {
    const token = env[TOKEN_ENV];
    if (mcpSessionId && token && token.trim()) {
      try {
        await fetchImpl(MCP_URL, {
          method: "DELETE",
          headers: buildHeaders(token.trim()),
          signal: AbortSignal.timeout(1500),
        });
      } catch {
        // Best-effort session teardown.
      }
    }
  }

  return { handleMessage, shutdown, getSessionId: () => mcpSessionId };
}

function isDirectMain() {
  if (!process.argv[1]) return false;
  try {
    const argvUrl = pathToFileURL(process.argv[1]).href;
    if (import.meta.url === argvUrl) return true;
    const realUrl = pathToFileURL(fs.realpathSync(process.argv[1])).href;
    return import.meta.url === realUrl;
  } catch {
    return false;
  }
}

if (isDirectMain()) {
  const proxy = createIweProxy();
  let queue = Promise.resolve();

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    queue = queue.then(() =>
      proxy.handleMessage(parsed).catch((err) => {
        if (parsed?.id !== undefined && parsed?.id !== null) {
          process.stdout.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: parsed.id,
              error: { code: -32603, message: `IWE MCP proxy error: ${err?.message || String(err)}` },
            })}\n`,
          );
        }
      }),
    );
  });

  const finish = async () => {
    await proxy.shutdown();
    process.exit(0);
  };

  rl.on("close", () => {
    queue.finally(() => finish());
  });
  process.on("SIGINT", finish);
  process.on("SIGTERM", finish);
}
