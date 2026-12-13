import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import {
  applySequentialEdits,
  augmentToolsList,
  buildCompactDiff,
  createIweProxy,
  expandContentPathArgs,
  inspectMarkdownStructure,
  loadServerConfig,
  parseSseMessages,
  readLocalMarkdownFile,
  validateEdits,
} from "./iwe-mcp-proxy.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "iwe-mcp-proxy-test-"));
after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function makeJsonResponse(body, { status = 200, sessionId = "sid-1" } = {}) {
  const headers = new Headers({ "content-type": "application/json" });
  if (sessionId) headers.set("mcp-session-id", sessionId);
  return new Response(JSON.stringify(body), { status, headers });
}

test("loadServerConfig reads stdio env url/tokenEnv and legacy url/bearerTokenEnv", () => {
  const stdioCfg = path.join(tmpDir, "stdio-mcp.json");
  fs.writeFileSync(
    stdioCfg,
    JSON.stringify({
      mcpServers: {
        iwe: {
          command: "node",
          args: ["~/.config/mcp/iwe-mcp-proxy.mjs"],
          env: { IWE_MCP_URL: "https://stdio.example/mcp", IWE_TOKEN_ENV: "CUSTOM_KEY" },
        },
      },
    }),
  );
  assert.deepEqual(loadServerConfig({ IWE_MCP_CONFIG: stdioCfg }), {
    url: "https://stdio.example/mcp",
    tokenEnv: "CUSTOM_KEY",
  });

  const httpCfg = path.join(tmpDir, "http-mcp.json");
  fs.writeFileSync(
    httpCfg,
    JSON.stringify({
      mcpServers: {
        iwe: { url: "https://http.example/mcp", bearerTokenEnv: "HTTP_KEY" },
      },
    }),
  );
  assert.deepEqual(loadServerConfig({ IWE_MCP_CONFIG: httpCfg }), {
    url: "https://http.example/mcp",
    tokenEnv: "HTTP_KEY",
  });
});

test("augmentToolsList adds content_path, iwe_query hint, and iwe_patch tool", () => {
  const upstream = [
    {
      name: "iwe_create",
      description: "Create a doc.",
      inputSchema: {
        type: "object",
        properties: { key: { type: "string" }, content: { type: "string" } },
        required: ["key", "content"],
      },
    },
    {
      name: "iwe_update",
      description: "Update a doc.",
      inputSchema: {
        type: "object",
        properties: { key: { type: "string" }, content: { type: "string" } },
        required: ["key", "content"],
      },
    },
    {
      name: "iwe_query",
      description: "Run query.",
      inputSchema: { type: "object", properties: {} },
    },
  ];

  const out = augmentToolsList(upstream);
  assert.equal(out.length, 4);

  const createTool = out.find((t) => t.name === "iwe_create");
  assert.deepEqual(createTool.inputSchema.required, ["key"]);
  assert.equal(createTool.inputSchema.properties.content_path.type, "string");
  assert.match(createTool.description, /content_path/);

  const updateTool = out.find((t) => t.name === "iwe_update");
  assert.deepEqual(updateTool.inputSchema.required, ["key"]);
  assert.equal(updateTool.inputSchema.properties.content_path.type, "string");

  const queryTool = out.find((t) => t.name === "iwe_query");
  assert.match(queryTool.description, /YAML syntax quick-ref:/);

  const patchTool = out.find((t) => t.name === "iwe_patch");
  assert.ok(patchTool);
  assert.deepEqual(patchTool.inputSchema.required, ["key", "edits"]);
});

test("readLocalMarkdownFile & expandContentPathArgs validate paths, UTF-8, NUL, and exclusivity", () => {
  const mdPath = path.join(tmpDir, "note.md");
  fs.writeFileSync(mdPath, "---\ndate: 2026-12-13\n---\n\n# Note\n\nHello $1 $$ world.\n");

  const expanded = expandContentPathArgs("iwe_create", {
    key: "Work/Demo",
    content_path: mdPath,
    if_exists: "skip",
  });
  assert.equal(expanded.key, "Work/Demo");
  assert.equal(expanded.if_exists, "skip");
  assert.equal("content_path" in expanded, false);
  assert.match(expanded.content, /# Note/);

  // Strips null content_path when inline content is given.
  const stripped = expandContentPathArgs("iwe_update", {
    key: "Work/Demo",
    content: "# Inline\n",
    content_path: null,
  });
  assert.equal("content_path" in stripped, false);
  assert.equal(stripped.content, "# Inline\n");

  assert.throws(
    () => expandContentPathArgs("iwe_create", { key: "k", content: "a", content_path: mdPath }),
    /mutually exclusive/,
  );
  assert.throws(
    () => expandContentPathArgs("iwe_create", { key: "k" }),
    /provide either/,
  );
  assert.throws(
    () => readLocalMarkdownFile("relative/path.md"),
    /absolute path/,
  );
  assert.throws(
    () => readLocalMarkdownFile(tmpDir),
    /regular file/,
  );

  const binPath = path.join(tmpDir, "bin.md");
  fs.writeFileSync(binPath, Buffer.from([0x23, 0x20, 0x00, 0x41]));
  assert.throws(() => readLocalMarkdownFile(binPath), /NUL bytes/);

  const badUtf8 = path.join(tmpDir, "bad.md");
  fs.writeFileSync(badUtf8, Buffer.from([0xff, 0xfe, 0xfd]));
  assert.throws(() => readLocalMarkdownFile(badUtf8), /valid UTF-8/);
});

test("applySequentialEdits & validateEdits enforce exact counts, allowed keys, and literal $ replacements", () => {
  const src = "alpha beta alpha\nprice: $10\n";
  assert.throws(
    () => validateEdits([{ old_text: "alpha", new_text: "x", expected: 2 }]),
    /unknown field\(s\) expected/,
  );
  assert.throws(
    () => applySequentialEdits(src, [{ old_text: "alpha", new_text: "ALPHA" }]),
    /matched 2 times \(expected 1/,
  );
  assert.throws(
    () => applySequentialEdits(src, [{ old_text: "missing", new_text: "x" }]),
    /not found/,
  );

  const out = applySequentialEdits(src, [
    { old_text: "alpha", new_text: "$$&$1", expect: 2 },
    { old_text: "price: $10", new_text: "price: $20" },
  ]);
  assert.equal(out, "$$&$1 beta $$&$1\nprice: $20\n");
});

test("buildCompactDiff emits two compact hunks for distant edits in >500-line docs", () => {
  const lines = Array.from({ length: 560 }, (_, i) => `line ${i + 1}`);
  const afterLines = [...lines];
  afterLines[1] = "line 2 edited";
  afterLines[529] = "line 530 edited";
  const diff = buildCompactDiff(lines.join("\n"), afterLines.join("\n"), { context: 1 });
  assert.match(diff, /@@ -1,3 \+1,3 @@\n line 1\n-line 2\n\+line 2 edited\n line 3/);
  assert.match(diff, /@@ -529,3 \+529,3 @@\n line 529\n-line 530\n\+line 530 edited\n line 531/);
  assert.equal(diff.includes("truncated"), false);
});

test("inspectMarkdownStructure ignores fenced # comments and tracks frontmatter changes", () => {
  const before = "---\ndate: 2026-12-13\n---\n\n# Title\n\n```bash\n# shell comment\n```\n";
  const after = "---\ndate: 2026-12-13\ntags: [anchor]\n---\n\n# Title\n\n```bash\n# shell comment\n```\n";
  assert.deepEqual(inspectMarkdownStructure(before, after), {
    frontmatter_present: true,
    frontmatter_changed: true,
    h1_count: 1,
    h1_title: "Title",
  });
});

test("buildCompactDiff emits compact unified hunks", () => {
  const before = ["a", "b", "c", "d", "e", "f", "g"].join("\n");
  const after = ["a", "b", "c", "D", "e", "f", "g"].join("\n");
  const diff = buildCompactDiff(before, after, { context: 1 });
  assert.equal(diff, "@@ -3,3 +3,3 @@\n c\n-d\n+D\n e");
});

test("proxy handles iwe_create content_path and iwe_patch (dry_run + apply + warnings)", async () => {
  const rawDoc = "---\ndate: 2026-12-13\n---\n\n# Demo\n\nLine one.\nLine two.\n";
  const localFile = path.join(tmpDir, "upload.md");
  fs.writeFileSync(localFile, "---\ndate: 2026-12-13\n---\n\n# Uploaded\n\nBody.\n");

  const calls = [];
  const emitted = [];

  const proxy = createIweProxy({
    url: "https://mock.example/mcp",
    tokenEnv: "IWE_KEY",
    env: { IWE_KEY: "test-token" },
    writeStdout: (obj) => emitted.push(obj),
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body);
      if (body.method === "resources/read") {
        assert.equal(body.params.uri, "iwe://documents/Work/Demo");
        return makeJsonResponse({
          jsonrpc: "2.0",
          id: body.id,
          result: { contents: [{ uri: body.params.uri, text: rawDoc }] },
        });
      }
      if (body.method === "tools/call" && body.params.name === "iwe_create") {
        return makeJsonResponse({
          jsonrpc: "2.0",
          id: body.id,
          result: { content: [{ type: "text", text: JSON.stringify({ key: "Work/New", created: true }) }] },
        });
      }
      if (body.method === "tools/call" && body.params.name === "iwe_update") {
        return makeJsonResponse({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({ key: "Work/Demo", previous_title: "Demo", new_title: "Demo" }),
              },
              { type: "text", text: "warning: orphan: Work/Demo" },
            ],
          },
        });
      }
      throw new Error(`Unexpected RPC: ${JSON.stringify(body)}`);
    },
  });

  // 1. iwe_create with content_path sends only { key, content } to remote.
  await proxy.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "iwe_create", arguments: { key: "Work/New", content_path: localFile } },
  });
  assert.equal("content_path" in calls[0].params.arguments, false);
  assert.match(calls[0].params.arguments.content, /# Uploaded/);
  assert.equal(emitted[0].id, 1);

  // 2. iwe_patch dry_run does NOT call iwe_update.
  await proxy.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "iwe_patch",
      arguments: {
        key: "Work/Demo",
        edits: [{ old_text: "Line two.", new_text: "Line two updated." }],
        dry_run: true,
      },
    },
  });
  assert.equal(calls.length, 2); // Only resources/read was added.
  const dryPayload = JSON.parse(emitted[1].result.content[0].text);
  assert.equal(dryPayload.dry_run, true);
  assert.equal(dryPayload.changed, true);
  assert.match(dryPayload.diff, /-Line two\.\n\+Line two updated\./);
  assert.equal(dryPayload.structure.h1_count, 1);

  // 3. iwe_patch apply calls iwe_update with raw frontmatter preserved and keeps warnings.
  await proxy.handleMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "iwe_patch",
      arguments: {
        key: "Work/Demo",
        edits: [{ old_text: "Line two.", new_text: "Line two updated." }],
      },
    },
  });
  const updateCall = calls.at(-1);
  assert.equal(updateCall.params.name, "iwe_update");
  assert.equal(
    updateCall.params.arguments.content,
    "---\ndate: 2026-12-13\n---\n\n# Demo\n\nLine one.\nLine two updated.\n",
  );
  assert.equal(emitted[2].result.content.length, 2);
  const applyPayload = JSON.parse(emitted[2].result.content[0].text);
  assert.equal(applyPayload.patched, true);
  assert.equal(emitted[2].result.content[1].text, "warning: orphan: Work/Demo");
});

test("tool-level errors return MCP isError: true without JSON-RPC protocol error (keeps Pi session alive)", async () => {
  let networkCalls = 0;
  const emitted = [];
  const proxy = createIweProxy({
    url: "https://mock.example/mcp",
    tokenEnv: "IWE_KEY",
    env: { IWE_KEY: "test-token" },
    writeStdout: (obj) => emitted.push(obj),
    fetchImpl: async (_url, init) => {
      networkCalls += 1;
      const body = JSON.parse(init.body);
      if (body.method === "resources/read") {
        return makeJsonResponse({
          jsonrpc: "2.0",
          id: body.id,
          result: { contents: [{ uri: body.params.uri, text: "# Doc\n\nBody.\n" }] },
        });
      }
      throw new Error(`Unexpected RPC: ${body.method}`);
    },
  });

  // Unknown edit field fails before any network call.
  await proxy.handleMessage({
    jsonrpc: "2.0",
    id: 10,
    method: "tools/call",
    params: {
      name: "iwe_patch",
      arguments: { key: "Work/Doc", edits: [{ old_text: "Body.", new_text: "X", expected: 1 }] },
    },
  });
  assert.equal(networkCalls, 0);
  assert.equal(emitted[0].error, undefined);
  assert.equal(emitted[0].result.isError, true);
  assert.match(emitted[0].result.content[0].text, /unknown field\(s\) expected/);

  // Non-matching old_text returns isError: true.
  await proxy.handleMessage({
    jsonrpc: "2.0",
    id: 11,
    method: "tools/call",
    params: {
      name: "iwe_patch",
      arguments: { key: "Work/Doc", edits: [{ old_text: "Missing", new_text: "X" }] },
    },
  });
  assert.equal(emitted[1].error, undefined);
  assert.equal(emitted[1].result.isError, true);
  assert.match(emitted[1].result.content[0].text, /not found/);

  // Bad content_path returns isError: true.
  await proxy.handleMessage({
    jsonrpc: "2.0",
    id: 12,
    method: "tools/call",
    params: {
      name: "iwe_create",
      arguments: { key: "Work/Doc", content_path: "/nonexistent-iwe-path.md" },
    },
  });
  assert.equal(emitted[2].error, undefined);
  assert.equal(emitted[2].result.isError, true);
  assert.match(emitted[2].result.content[0].text, /Cannot read `content_path`/);
});

test("empty-body HTTP errors emit JSON-RPC error instead of hanging, and notification-only SSE fails closed", async () => {
  const emitted = [];
  let mode = "http502";
  const proxy = createIweProxy({
    url: "https://mock.example/mcp",
    tokenEnv: "IWE_KEY",
    env: { IWE_KEY: "test-token" },
    writeStdout: (obj) => emitted.push(obj),
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (mode === "http502") {
        return new Response("", { status: 502 });
      }
      if (body.method === "resources/read") {
        return makeJsonResponse({
          jsonrpc: "2.0",
          id: body.id,
          result: { contents: [{ uri: body.params.uri, text: "# Doc\n\nOld.\n" }] },
        });
      }
      // Notification-only SSE frame with no matching response id for iwe_update.
      return new Response(
        'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    },
  });

  await proxy.handleMessage({ jsonrpc: "2.0", id: 20, method: "tools/list", params: {} });
  assert.equal(emitted[0].id, 20);
  assert.equal(emitted[0].error.code, -32000);
  assert.match(emitted[0].error.message, /HTTP 502/);

  mode = "sse-notif-only";
  await proxy.handleMessage({
    jsonrpc: "2.0",
    id: 21,
    method: "tools/call",
    params: {
      name: "iwe_patch",
      arguments: { key: "Work/Doc", edits: [{ old_text: "Old.", new_text: "New." }] },
    },
  });
  assert.equal(emitted[1].result.isError, true);
  assert.match(emitted[1].result.content[0].text, /Missing JSON-RPC response/);
});

test("proxy recovers from 404 expired session, parses SSE, and augments tools/list", async () => {
  const emitted = [];
  let calls = 0;
  const proxy = createIweProxy({
    url: "https://mock.example/mcp",
    tokenEnv: "IWE_KEY",
    env: { IWE_KEY: "test-token" },
    writeStdout: (obj) => emitted.push(obj),
    fetchImpl: async (_url, init) => {
      calls += 1;
      const body = JSON.parse(init.body);
      if (body.method === "initialize") {
        const sid = calls === 1 ? "sid-old" : "sid-new";
        return new Response(
          `data: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } })}\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream", "mcp-session-id": sid } },
        );
      }
      if (body.method === "notifications/initialized") {
        return new Response("", { status: 202 });
      }
      if (body.method === "tools/list" && init.headers["mcp-session-id"] === "sid-old") {
        return new Response("session expired", { status: 404 });
      }
      if (body.method === "tools/list" && init.headers["mcp-session-id"] === "sid-new") {
        return makeJsonResponse(
          {
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                {
                  name: "iwe_create",
                  description: "Create doc.",
                  inputSchema: { type: "object", properties: { key: {}, content: {} }, required: ["key", "content"] },
                },
              ],
            },
          },
          { sessionId: "sid-new" },
        );
      }
      throw new Error(`Unexpected call #${calls}: ${JSON.stringify(body)}`);
    },
  });

  await proxy.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
  await proxy.handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" });
  await proxy.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });

  assert.equal(proxy.getSessionId(), "sid-new");
  const listResp = emitted.find((m) => m.id === 2);
  assert.ok(listResp.result.tools.some((t) => t.name === "iwe_patch"));
  assert.ok(listResp.result.tools.find((t) => t.name === "iwe_create").inputSchema.properties.content_path);
  assert.equal(parseSseMessages("data: [DONE]\n\ndata: {\"ok\":true}\n\n").length, 1);
});
