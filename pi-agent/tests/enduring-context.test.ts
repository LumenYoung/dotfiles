import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import enduringContext, {
  buildReloadInstruction,
  createAcpTracker,
  evaluateAcpDelta,
  findProjectConfig,
  resetAcpBaseline,
} from "../extensions/enduring-context.ts";

function makeWorkspace(extraConfig: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pi-enduring-ctx-"));
  mkdirSync(join(dir, ".agents"), { recursive: true });
  writeFileSync(
    join(dir, ".agents", "enduring-context.json"),
    JSON.stringify({
      iwe_root: "Demo Project",
      anchor_tag: "anchor",
      todo_tree: "TODO_TREE.md",
      reload_scope: "supervisor_only",
      supervisor_aliases: ["demo-0"],
      ...extraConfig,
    }),
  );
  return dir;
}

function writeSidecar(sessionFile: string, blocks: Array<{ runId: string; tier: number; compressedTokens: number }>, schemaVersion = 1) {
  writeFileSync(
    `${sessionFile}.acp.json`,
    JSON.stringify({ schemaVersion, producer: "billion-context-pi@test", blocks }),
  );
}

test("tiered ACP delta triggers on tier>=2 or cumulative compressedTokens >= threshold without duplicates", () => {
  const dir = makeWorkspace();
  try {
    const sessionFile = join(dir, "session.jsonl");
    writeSidecar(sessionFile, [{ runId: "r0", tier: 1, compressedTokens: 25_000 }]);

    const tracker = createAcpTracker();
    resetAcpBaseline(tracker, sessionFile);

    // Existing historical block r0 must not trigger
    assert.equal(evaluateAcpDelta(tracker, sessionFile, 20_000), null);

    // Small tier-1 fold below threshold accumulates quietly
    writeSidecar(sessionFile, [
      { runId: "r0", tier: 1, compressedTokens: 25_000 },
      { runId: "r1", tier: 1, compressedTokens: 12_000 },
    ]);
    assert.equal(evaluateAcpDelta(tracker, sessionFile, 20_000), null);
    assert.equal(tracker.accumulatedTokens, 12_000);

    // No-op / repeated check with unchanged sidecar does not re-accumulate
    assert.equal(evaluateAcpDelta(tracker, sessionFile, 20_000), null);
    assert.equal(tracker.accumulatedTokens, 12_000);

    // Second tier-1 fold pushes cumulative >= 20k -> triggers and resets accumulator
    writeSidecar(sessionFile, [
      { runId: "r0", tier: 1, compressedTokens: 25_000 },
      { runId: "r1", tier: 1, compressedTokens: 12_000 },
      { runId: "r2", tier: 1, compressedTokens: 9_000 },
    ]);
    assert.equal(evaluateAcpDelta(tracker, sessionFile, 20_000), "acp_compressed_21000tok");
    assert.equal(tracker.accumulatedTokens, 0);

    // Repeat call after trigger is a no-op
    assert.equal(evaluateAcpDelta(tracker, sessionFile, 20_000), null);

    // Tier-2 fold triggers immediately even with small token count
    writeSidecar(sessionFile, [
      { runId: "r0", tier: 1, compressedTokens: 25_000 },
      { runId: "r1", tier: 1, compressedTokens: 12_000 },
      { runId: "r2", tier: 1, compressedTokens: 9_000 },
      { runId: "r3", tier: 2, compressedTokens: 3_000 },
    ]);
    assert.equal(evaluateAcpDelta(tracker, sessionFile, 20_000), "acp_tier2_fold");
    assert.equal(evaluateAcpDelta(tracker, sessionFile, 20_000), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("extension hooks handle session_start, mid-turn compress tool_result, overflow before_agent_start, and worker skip", () => {
  const dir = makeWorkspace();
  try {
    const sessionFile = join(dir, "sup.jsonl");
    writeSidecar(sessionFile, []);

    const handlers = new Map<string, (event: any, ctx: any) => any>();
    let alias = "demo-0";
    const fakePi = {
      on(name: string, fn: (event: any, ctx: any) => any) {
        handlers.set(name, fn);
      },
      getSessionName() {
        return alias;
      },
    };
    enduringContext(fakePi as any);

    const ctx = { cwd: dir, sessionManager: { getSessionFile: () => sessionFile } };

    // 1. session_start triggers once on before_agent_start
    handlers.get("session_start")!({}, ctx);
    const startEvent = { systemPromptOptions: { sections: {} as Record<string, string> } };
    handlers.get("before_agent_start")!(startEvent, ctx);
    assert.match(startEvent.systemPromptOptions.sections.enduring_context_reload, /trigger="session_start"/);

    // 2. Subsequent turn clears section
    const nextEvent = { systemPromptOptions: { sections: { enduring_context_reload: "stale" } as Record<string, string> } };
    handlers.get("before_agent_start")!(nextEvent, ctx);
    assert.equal(nextEvent.systemPromptOptions.sections.enduring_context_reload, undefined);

    // 3. Mid-turn compress tool_result with tier-2 block appends reload instruction directly and deduplicates before_agent_start
    writeSidecar(sessionFile, [{ runId: "r_t2", tier: 2, compressedTokens: 5_000 }]);
    const tr = handlers.get("tool_result")!(
      { toolName: "compress", isError: false, content: [{ type: "text", text: "Compressed 1 block." }] },
      ctx,
    );
    assert.ok(tr && Array.isArray(tr.content) && tr.content.length === 2);
    assert.match(tr.content[1].text, /trigger="acp_tier2_fold"/);

    const afterToolEvent = { systemPromptOptions: { sections: {} as Record<string, string> } };
    handlers.get("before_agent_start")!(afterToolEvent, ctx);
    assert.equal(afterToolEvent.systemPromptOptions.sections.enduring_context_reload, undefined);

    // 4. Out-of-band compression (e.g. overflow-selfheal) caught on before_agent_start
    writeSidecar(sessionFile, [
      { runId: "r_t2", tier: 2, compressedTokens: 5_000 },
      { runId: "r_heal", tier: 1, compressedTokens: 25_000 },
    ]);
    const healEvent = { systemPromptOptions: { sections: {} as Record<string, string> } };
    handlers.get("before_agent_start")!(healEvent, ctx);
    assert.match(healEvent.systemPromptOptions.sections.enduring_context_reload, /trigger="acp_compressed_25000tok"/);

    // 5. Non-supervisor alias is never triggered
    alias = "demo-2";
    handlers.get("session_compact")!({}, ctx);
    const workerEvent = { systemPromptOptions: { sections: {} as Record<string, string> } };
    handlers.get("before_agent_start")!(workerEvent, ctx);
    assert.equal(workerEvent.systemPromptOptions.sections.enduring_context_reload, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildReloadInstruction includes Item 3 Frozen Project Contract when present and preserves behavior when absent", () => {
  const dirAbsent = makeWorkspace();
  const dirDefault = makeWorkspace();
  const dirCustom = makeWorkspace({ contract_file: "specs/CONTRACT.yaml" });
  const dirDisabled = makeWorkspace({ contract_file: null });
  try {
    // 1. Absent CONTRACT.yaml -> unchanged 2-track reload
    const cfgAbsent = findProjectConfig(dirAbsent)!;
    const msgAbsent = buildReloadInstruction(cfgAbsent, "session_start");
    assert.ok(!msgAbsent.includes("Frozen Project Contract"));
    assert.ok(msgAbsent.includes("3. Writeback & Delegation Guardrails:"));

    // 2. Default CONTRACT.yaml present -> includes Item 3
    const defaultContract = join(dirDefault, "CONTRACT.yaml");
    writeFileSync(defaultContract, "version: 1\n");
    const cfgDefault = findProjectConfig(dirDefault)!;
    const msgDefault = buildReloadInstruction(cfgDefault, "session_start");
    assert.ok(msgDefault.includes(`3. Frozen Project Contract: read ${defaultContract}`));
    assert.ok(msgDefault.includes("4. Writeback & Delegation Guardrails:"));

    // 3. Custom contract_file present
    mkdirSync(join(dirCustom, "specs"), { recursive: true });
    const customContract = join(dirCustom, "specs", "CONTRACT.yaml");
    writeFileSync(customContract, "version: 1\n");
    const cfgCustom = findProjectConfig(dirCustom)!;
    const msgCustom = buildReloadInstruction(cfgCustom, "session_compact");
    assert.ok(msgCustom.includes(`3. Frozen Project Contract: read ${customContract}`));

    // 4. Explicitly disabled contract_file: null
    writeFileSync(join(dirDisabled, "CONTRACT.yaml"), "version: 1\n");
    const cfgDisabled = findProjectConfig(dirDisabled)!;
    const msgDisabled = buildReloadInstruction(cfgDisabled, "session_start");
    assert.ok(!msgDisabled.includes("Frozen Project Contract"));
    assert.ok(msgDisabled.includes("3. Writeback & Delegation Guardrails:"));
  } finally {
    rmSync(dirAbsent, { recursive: true, force: true });
    rmSync(dirDefault, { recursive: true, force: true });
    rmSync(dirCustom, { recursive: true, force: true });
    rmSync(dirDisabled, { recursive: true, force: true });
  }
});

test("buildReloadInstruction expands safe contract includes (including symlinked repoRoot and flow lists) and blocks escapes", () => {
  const outer = mkdtempSync(join(tmpdir(), "pi-ec-sym-"));
  const dir = makeWorkspace();
  const linkDir = join(outer, "repo-link");
  const outsideFile = join(outer, "outside.yaml");
  try {
    writeFileSync(outsideFile, "invariants: []\n");
    mkdirSync(join(dir, "tracks"), { recursive: true });
    const trackA = join(dir, "tracks", "track-a.yaml");
    const trackB = join(dir, "tracks", "track-b.yaml");
    writeFileSync(trackA, "invariants: []\n");
    writeFileSync(trackB, "invariants: []\n");
    symlinkSync(outsideFile, join(dir, "tracks", "sym-escape.yaml"));
    symlinkSync(dir, linkDir);

    // Block list + comment-only item + missing + escapes (opened via symlinked repoRoot)
    writeFileSync(
      join(dir, "CONTRACT.yaml"),
      [
        "version: 2",
        "includes:",
        '  - "tracks/track-a.yaml" # valid track include',
        "  - # comment-only entry ignored",
        "  - tracks/missing.yaml",
        "  - ../escape.yaml",
        "  - tracks/sym-escape.yaml",
        "global: []",
      ].join("\n"),
    );
    const cfgViaLink = findProjectConfig(linkDir)!;
    const msgLink = buildReloadInstruction(cfgViaLink, "session_compact");
    assert.ok(msgLink.includes(`and included track file(s): ${join(linkDir, "tracks", "track-a.yaml")}`));
    assert.ok(msgLink.includes("tracks/missing.yaml"));
    assert.ok(msgLink.includes("../escape.yaml"));
    assert.ok(msgLink.includes("tracks/sym-escape.yaml"));
    assert.ok(!msgLink.includes("comment-only"));

    // Flow list syntax
    writeFileSync(
      join(dir, "CONTRACT.yaml"),
      'version: 2\nincludes: ["tracks/track-a.yaml", \'tracks/track-b.yaml\']\nglobal: []\n',
    );
    const msgFlow = buildReloadInstruction(findProjectConfig(dir)!, "session_start");
    assert.ok(msgFlow.includes(`${trackA}, ${trackB}`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outer, { recursive: true, force: true });
  }
});
