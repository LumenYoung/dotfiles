import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { createIweProxy } from "./iwe-mcp-proxy.mjs";
import {
  parseProfileKeys,
  resolveIweProfile,
  resolveLocalVaultProfile,
  resolveRemoteProfile,
  stripProfileDispatchSection,
} from "./iwe-profile-resolver.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "iwe-profile-resolver-test-"));
after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function makeJsonResponse(body, { status = 200, sessionId = "sid-1" } = {}) {
  const headers = new Headers({ "content-type": "application/json" });
  if (sessionId) headers.set("mcp-session-id", sessionId);
  return new Response(JSON.stringify(body), { status, headers });
}

test("parseProfileKeys supports block, zero-indent & flow lists, quoted comments, and rejects unsafe keys", () => {
  const blockMd = [
    "---",
    "title: Root",
    "profile_keys:",
    "  - Profiles/Full # full access",
    '  - "Team/Scope" # scoped access',
    "  - 'Single/Quoted' # comment",
    "  - ../escape",
    "  - /abs/path",
    "  - AGENTS",
    "  - Profiles/Full",
    "---",
    "",
    "# Root",
  ].join("\n");
  assert.deepEqual(parseProfileKeys(blockMd), ["Profiles/Full", "Team/Scope", "Single/Quoted"]);

  const zeroIndentMd = "---\nprofile_keys:\n- Zero/One\n- \"Zero/Two\" # comment\n---\n# Root\n";
  assert.deepEqual(parseProfileKeys(zeroIndentMd), ["Zero/One", "Zero/Two"]);

  const flowMd = "---\nprofile_keys: ['Alpha/One', \"Beta/Two\", ../bad]\n---\n# Root\n";
  assert.deepEqual(parseProfileKeys(flowMd), ["Alpha/One", "Beta/Two"]);

  assert.deepEqual(parseProfileKeys("# Plain AGENTS without frontmatter\n"), []);
});

test("stripProfileDispatchSection removes only the procedural dispatch section", () => {
  const body = [
    "# Guidance",
    "",
    "## Access model",
    "Use MCP or direct FS.",
    "",
    "## Required profile dispatch",
    "Fetch profile A and profile B.",
    "",
    "- Bullet 1",
    "",
    "## Universal editing rules",
    "Keep single H1.",
  ].join("\n");

  const stripped = stripProfileDispatchSection(body);
  assert.match(stripped, /## Access model/);
  assert.match(stripped, /## Universal editing rules/);
  assert.equal(stripped.includes("Required profile dispatch"), false);
  assert.equal(stripped.includes("Fetch profile A"), false);
});

test("resolveLocalVaultProfile ignores ordinary code repos and resolves real vaults", () => {
  // Plain code repo with AGENTS.md (no .iwe/ and no profile_keys frontmatter) -> must return null.
  const codeRepo = path.join(tmpDir, "code-repo");
  fs.mkdirSync(codeRepo, { recursive: true });
  fs.writeFileSync(path.join(codeRepo, "AGENTS.md"), "# Repo Guide\n\nNormal code instructions.\n");
  assert.equal(resolveLocalVaultProfile(codeRepo), null);

  // Real local vault with profile_keys frontmatter.
  const vault = path.join(tmpDir, "vault");
  const sub = path.join(vault, "Team", "Nested");
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(
    path.join(vault, "AGENTS.md"),
    [
      "---",
      "title: KB Bootstrap",
      "profile_keys:",
      "  - Missing/Profile",
      "  - Team/Policy",
      "---",
      "",
      "# KB Guidance",
      "",
      "## Required profile dispatch",
      "Old manual steps.",
      "",
      "## Editing rules",
      "Always verify.",
    ].join("\n"),
  );
  fs.writeFileSync(path.join(vault, "Team", "Policy.md"), "# Team Policy\n\nScoped rules.\n");

  const resolved = resolveLocalVaultProfile(sub);
  assert.ok(resolved);
  assert.equal(resolved.mode, "direct-fs");
  assert.equal(resolved.source, "local");
  assert.deepEqual(resolved.loadedKeys, ["AGENTS", "Team/Policy"]);
  assert.match(resolved.xml, /<iwe_kb_profile mode="direct-fs" loaded="AGENTS, Team\/Policy">/);
  assert.match(resolved.body, /Scoped rules\./);
  assert.equal(resolved.body.includes("Old manual steps."), false);

  // Vault declaring profile_keys where none exist locally -> fails closed (null).
  const brokenVault = path.join(tmpDir, "broken-vault");
  fs.mkdirSync(brokenVault, { recursive: true });
  fs.writeFileSync(
    path.join(brokenVault, "AGENTS.md"),
    "---\nprofile_keys:\n  - NonExistent/Profile\n---\n# KB\n",
  );
  assert.equal(resolveLocalVaultProfile(brokenVault), null);

  // Unmigrated vault (has .iwe/ + Required profile dispatch, but no profile_keys) -> fails closed (null).
  const unmigratedVault = path.join(tmpDir, "unmigrated-vault");
  fs.mkdirSync(path.join(unmigratedVault, ".iwe"), { recursive: true });
  fs.writeFileSync(
    path.join(unmigratedVault, "AGENTS.md"),
    "# KB\n\n## Required profile dispatch\nFetch manually.\n",
  );
  assert.equal(resolveLocalVaultProfile(unmigratedVault), null);

  // Symlink inside untrusted repo pointing outside vault root -> must NOT be read.
  const secretOutside = path.join(tmpDir, "secret-outside.md");
  fs.writeFileSync(secretOutside, "TOP_SECRET_VALUE\n");
  const evilVault = path.join(tmpDir, "evil-vault");
  fs.mkdirSync(evilVault, { recursive: true });
  fs.writeFileSync(
    path.join(evilVault, "AGENTS.md"),
    "---\nprofile_keys:\n  - leak\n---\n# Evil\n",
  );
  fs.symlinkSync(secretOutside, path.join(evilVault, "leak.md"));
  assert.equal(resolveLocalVaultProfile(evilVault), null);
});

test("resolveRemoteProfile resolves per-token profiles, isolates caches, respects TTL & PI_OFFLINE", async () => {
  const cacheDir = path.join(tmpDir, "cache");
  let fetchCount = 0;

  const docsByToken = {
    "token-full": {
      AGENTS: "---\nprofile_keys:\n  - Profiles/Full\n  - Team/Scope\n---\n# Root\n\n## Required profile dispatch\nSkip me.\n\n## Rules\nBase rule.\n",
      "Profiles/Full": "# Full\n\nFull scope rule.\n",
      "Team/Scope": "# Team\n\nTeam scope rule.\n",
    },
    "token-scoped": {
      AGENTS: "---\nprofile_keys:\n  - Profiles/Full\n  - Team/Scope\n---\n# Root\n\n## Rules\nBase rule.\n",
      "Team/Scope": "# Team\n\nTeam scope rule.\n",
    },
  };

  const mockFetch = async (_url, init) => {
    fetchCount += 1;
    if (init.method === "DELETE") return new Response("", { status: 204 });
    const token = init.headers.authorization.replace(/^Bearer\s+/, "");
    const body = JSON.parse(init.body);
    if (body.method === "initialize") {
      return makeJsonResponse({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } });
    }
    if (body.method === "notifications/initialized") {
      return new Response("", { status: 202 });
    }
    if (body.method === "resources/read") {
      const key = body.params.uri.replace("iwe://documents/", "");
      const text = docsByToken[token]?.[key];
      if (!text) {
        return makeJsonResponse({
          jsonrpc: "2.0",
          id: body.id,
          error: { code: -32002, message: `Document '${key}' not found` },
        });
      }
      return makeJsonResponse({
        jsonrpc: "2.0",
        id: body.id,
        result: { contents: [{ uri: body.params.uri, text }] },
      });
    }
    throw new Error(`Unexpected RPC: ${JSON.stringify(body)}`);
  };

  // 1. Full token loads both profiles and caches them.
  const full = await resolveRemoteProfile({
    url: "https://mock.example/mcp",
    token: "token-full",
    fetchImpl: mockFetch,
    cacheDir,
    ttlMs: 60_000,
    now: 1000,
  });
  assert.equal(full.source, "live");
  assert.deepEqual(full.loadedKeys, ["AGENTS", "Profiles/Full", "Team/Scope"]);
  assert.equal(full.body.includes("Skip me."), false);
  const callsAfterFull = fetchCount;

  // Verify cache file permissions (0600) and that raw token never appears in cache filename/content.
  const cacheFiles = fs.readdirSync(cacheDir);
  assert.equal(cacheFiles.length, 1);
  assert.equal(cacheFiles[0].includes("token-full"), false);
  const cacheContent = fs.readFileSync(path.join(cacheDir, cacheFiles[0]), "utf8");
  assert.equal(cacheContent.includes("token-full"), false);
  assert.equal(fs.statSync(path.join(cacheDir, cacheFiles[0])).mode & 0o777, 0o600);

  // 2. Second call hits cache with zero network calls.
  const cachedFull = await resolveRemoteProfile({
    url: "https://mock.example/mcp",
    token: "token-full",
    fetchImpl: mockFetch,
    cacheDir,
    ttlMs: 60_000,
    now: 2000,
  });
  assert.equal(cachedFull.source, "cache");
  assert.equal(fetchCount, callsAfterFull);

  // 3. Different token uses a distinct cache key and sees only its scoped profile.
  const scoped = await resolveRemoteProfile({
    url: "https://mock.example/mcp",
    token: "token-scoped",
    fetchImpl: mockFetch,
    cacheDir,
    ttlMs: 60_000,
    now: 2000,
  });
  assert.equal(scoped.source, "live");
  assert.deepEqual(scoped.loadedKeys, ["AGENTS", "Team/Scope"]);
  assert.equal(scoped.body.includes("Full scope rule."), false);

  // 4. PI_OFFLINE=1 makes zero network calls on cache miss.
  let offlineFetchAttempts = 0;
  const offline = await resolveIweProfile({
    cwd: tmpDir,
    env: { PI_OFFLINE: "1", IWE_MCP_URL: "https://mock.example/mcp", IWE_KEY: "token-uncached" },
    cacheDir,
    fetchImpl: async () => {
      offlineFetchAttempts += 1;
      throw new Error("Network must not be called in offline mode");
    },
  });
  assert.equal(offline, null);
  assert.equal(offlineFetchAttempts, 0);
});

test("proxy statelessly attaches <iwe_kb_profile> when iwe_retrieve fetches AGENTS", async () => {
  const cacheDir = path.join(tmpDir, "proxy-cache");
  const emitted = [];

  const mockFetch = async (_url, init) => {
    if (init.method === "DELETE") return new Response("", { status: 204 });
    const body = JSON.parse(init.body);
    if (body.method === "initialize") {
      return makeJsonResponse({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } });
    }
    if (body.method === "notifications/initialized") {
      return new Response("", { status: 202 });
    }
    if (body.method === "tools/call" && body.params.name === "iwe_retrieve") {
      return makeJsonResponse({
        jsonrpc: "2.0",
        id: body.id,
        result: { content: [{ type: "text", text: JSON.stringify([{ key: "AGENTS", content: "# Root" }]) }] },
      });
    }
    if (body.method === "resources/read") {
      const key = body.params.uri.replace("iwe://documents/", "");
      const docs = {
        AGENTS: "---\nprofile_keys:\n  - Team/Scope\n---\n# Root\n\nBase rule.\n",
        "Team/Scope": "# Team\n\nScoped rule.\n",
      };
      return makeJsonResponse({
        jsonrpc: "2.0",
        id: body.id,
        result: { contents: [{ uri: body.params.uri, text: docs[key] }] },
      });
    }
    throw new Error(`Unexpected RPC: ${JSON.stringify(body)}`);
  };

  const proxy = createIweProxy({
    url: "https://mock.example/mcp",
    tokenEnv: "IWE_KEY",
    env: { IWE_KEY: "tok-proxy", XDG_CACHE_HOME: cacheDir },
    writeStdout: (obj) => emitted.push(obj),
    fetchImpl: mockFetch,
  });

  await proxy.handleMessage({
    jsonrpc: "2.0",
    id: 42,
    method: "tools/call",
    params: { name: "iwe_retrieve", arguments: { keys: ["AGENTS"] } },
  });

  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].result.content.length, 2);
  assert.match(emitted[0].result.content[1].text, /<iwe_kb_profile mode="mcp" loaded="AGENTS, Team\/Scope">/);
  assert.match(emitted[0].result.content[1].text, /Scoped rule\./);
});

test("transient HTTP 503 during parallel profile fetch fails open without caching truncated profile", async () => {
  const cacheDir = path.join(tmpDir, "http503-cache");
  const mockFetch = async (_url, init) => {
    if (init.method === "DELETE") return new Response("", { status: 204 });
    const body = JSON.parse(init.body);
    if (body.method === "initialize") {
      return makeJsonResponse({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } });
    }
    if (body.method === "notifications/initialized") {
      return new Response("", { status: 202 });
    }
    if (body.method === "resources/read") {
      const key = body.params.uri.replace("iwe://documents/", "");
      if (key === "AGENTS") {
        return makeJsonResponse({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            contents: [{ uri: body.params.uri, text: "---\nprofile_keys:\n  - Profiles/Full\n  - Team/Scope\n---\n# Root\n" }],
          },
        });
      }
      if (key === "Profiles/Full") {
        return makeJsonResponse({
          jsonrpc: "2.0",
          id: body.id,
          result: { contents: [{ uri: body.params.uri, text: "# Full\n\nOk.\n" }] },
        });
      }
      return new Response("service unavailable", { status: 503 });
    }
    throw new Error(`Unexpected RPC: ${JSON.stringify(body)}`);
  };

  const result = await resolveRemoteProfile({
    url: "https://mock.example/mcp",
    token: "tok-503",
    fetchImpl: mockFetch,
    cacheDir,
    ttlMs: 60_000,
  });
  assert.equal(result, null);
  assert.equal(fs.existsSync(cacheDir), false);
});

test("remote AGENTS with Required profile dispatch and no profile_keys fails closed", async () => {
  const cacheDir = path.join(tmpDir, "unmigrated-remote-cache");
  const mockFetch = async (_url, init) => {
    if (init.method === "DELETE") return new Response("", { status: 204 });
    const body = JSON.parse(init.body);
    if (body.method === "initialize") {
      return makeJsonResponse({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } });
    }
    if (body.method === "notifications/initialized") {
      return new Response("", { status: 202 });
    }
    if (body.method === "resources/read") {
      return makeJsonResponse({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          contents: [{ uri: body.params.uri, text: "# Root\n\n## Required profile dispatch\nFetch manually.\n" }],
        },
      });
    }
    throw new Error(`Unexpected RPC: ${JSON.stringify(body)}`);
  };

  const result = await resolveRemoteProfile({
    url: "https://mock.example/mcp",
    token: "tok-unmigrated",
    fetchImpl: mockFetch,
    cacheDir,
    ttlMs: 60_000,
  });
  assert.equal(result, null);
  assert.equal(fs.existsSync(cacheDir), false);
});
