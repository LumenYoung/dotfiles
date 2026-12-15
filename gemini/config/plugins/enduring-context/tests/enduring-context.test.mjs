import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { evaluateHookEvent, shouldTriggerForSession } from "../src/enduring-context.mjs";

function makeTempProject(configObj) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ec-test-"));
  if (configObj) {
    fs.mkdirSync(path.join(dir, ".agents"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".agents", "enduring-context.json"),
      JSON.stringify(configObj, null, 2),
      "utf8",
    );
  }
  return dir;
}

test("silently skips repos without .agents/enduring-context.json", () => {
  const dir = makeTempProject(null);
  const res = evaluateHookEvent(
    "SessionStart",
    { workspacePaths: [dir], artifactDirectoryPath: dir },
    { AGY_INTERCOM_ALIAS: "jevision-0-agy" },
  );
  assert.equal(res, null);
});

test("skips worker sessions when reload_scope is supervisor_only", () => {
  const dir = makeTempProject({
    iwe_root: "ProjRoot",
    anchor_tag: "anchor",
    todo_tree: "TODO_TREE.md",
    reload_scope: "supervisor_only",
    supervisor_aliases: ["proj-0", "proj-0-agy"],
  });
  const res = evaluateHookEvent(
    "SessionStart",
    { workspacePaths: [dir], artifactDirectoryPath: dir },
    { AGY_INTERCOM_ALIAS: "proj-2" },
  );
  assert.equal(res, null);
});

test("fires on SessionStart and exactly once per new CHECKPOINT in PreInvocation", () => {
  const dir = makeTempProject({
    iwe_root: "Jev based Image Compression and Dynamic Vision",
    anchor_tag: "anchor",
    todo_tree: "TODO_TREE.md",
    reload_scope: "supervisor_only",
    supervisor_aliases: ["jevision-0", "jevision-0-agy"],
  });
  const transcript = path.join(dir, "transcript.jsonl");
  fs.writeFileSync(transcript, '{"step_index":1,"type":"USER_INPUT"}\n', "utf8");
  const env = { AGY_INTERCOM_ALIAS: "jevision-0-agy" };
  const payload = {
    workspacePaths: [dir],
    artifactDirectoryPath: dir,
    transcriptPath: transcript,
    conversationId: "conv-1",
  };

  // 1. SessionStart fires
  const startMsg = evaluateHookEvent("SessionStart", payload, env);
  assert.ok(startMsg && startMsg.includes('trigger="session_start"'));
  assert.ok(startMsg.includes('$startsWith: "Jev based Image Compression and Dynamic Vision/"'));
  assert.ok(startMsg.includes('tags: "anchor"'));

  // 2. PreInvocation with no CHECKPOINT is a no-op
  assert.equal(evaluateHookEvent("PreInvocation", payload, env), null);

  // 3. New CHECKPOINT appended -> fires once
  fs.appendFileSync(transcript, '{"step_index":472,"type":"CHECKPOINT"}\n', "utf8");
  const compactMsg = evaluateHookEvent("PreInvocation", payload, env);
  assert.ok(compactMsg && compactMsg.includes('trigger="compaction_checkpoint_472"'));

  // 4. Subsequent PreInvocation with same CHECKPOINT -> no-op
  assert.equal(evaluateHookEvent("PreInvocation", payload, env), null);

  // 5. Second CHECKPOINT -> fires again
  fs.appendFileSync(transcript, '{"step_index":745,"type":"CHECKPOINT"}\n', "utf8");
  const compactMsg2 = evaluateHookEvent("PreInvocation", payload, env);
  assert.ok(compactMsg2 && compactMsg2.includes('trigger="compaction_checkpoint_745"'));
});

test("triggers for agy --agent supervisor even before an intercom alias is set", () => {
  const cfg = {
    iwe_root: "ProjRoot",
    anchor_tag: "anchor",
    todo_tree: "TODO_TREE.md",
    reload_scope: "supervisor_only",
    supervisor_aliases: ["proj-0", "proj-0-agy"],
  };
  assert.equal(shouldTriggerForSession(cfg, null, {}, false), false);
  assert.equal(shouldTriggerForSession(cfg, null, {}, true), true);
  assert.equal(shouldTriggerForSession(cfg, "proj-2", {}, true), true);
  assert.equal(shouldTriggerForSession(cfg, null, { ENDURING_CONTEXT_DISABLED: "1" }, true), false);
});

test("includes Item 3 Frozen Project Contract when contract_file exists, and omits it when absent", () => {
  const baseCfg = {
    iwe_root: "ProjRoot",
    anchor_tag: "anchor",
    todo_tree: "TODO_TREE.md",
    reload_scope: "supervisor_only",
    supervisor_aliases: ["proj-0-agy"],
  };
  const env = { AGY_INTERCOM_ALIAS: "proj-0-agy" };

  // 1. Absent CONTRACT.yaml preserves original 2-track + item-3 guardrails layout
  const dirAbsent = makeTempProject(baseCfg);
  const msgAbsent = evaluateHookEvent(
    "SessionStart",
    { workspacePaths: [dirAbsent], artifactDirectoryPath: dirAbsent },
    env,
  );
  assert.ok(msgAbsent);
  assert.ok(!msgAbsent.includes("Frozen Project Contract"));
  assert.ok(msgAbsent.includes("3. Writeback & Delegation Guardrails:"));

  // 2. Default CONTRACT.yaml present in repo root appends Item 3 and shifts guardrails to Item 4
  const dirDefault = makeTempProject(baseCfg);
  const defaultContract = path.join(dirDefault, "CONTRACT.yaml");
  fs.writeFileSync(defaultContract, "version: 1\n", "utf8");
  const msgDefault = evaluateHookEvent(
    "SessionStart",
    { workspacePaths: [dirDefault], artifactDirectoryPath: dirDefault },
    env,
  );
  assert.ok(msgDefault);
  assert.ok(msgDefault.includes(`3. Frozen Project Contract: read ${defaultContract}`));
  assert.ok(msgDefault.includes("4. Writeback & Delegation Guardrails:"));

  // 3. Custom contract_file present vs disabled (null)
  const dirCustom = makeTempProject({ ...baseCfg, contract_file: "specs/CUSTOM_CONTRACT.yaml" });
  fs.mkdirSync(path.join(dirCustom, "specs"), { recursive: true });
  const customContract = path.join(dirCustom, "specs/CUSTOM_CONTRACT.yaml");
  fs.writeFileSync(customContract, "version: 1\n", "utf8");
  const msgCustom = evaluateHookEvent(
    "SessionStart",
    { workspacePaths: [dirCustom], artifactDirectoryPath: dirCustom },
    env,
  );
  assert.ok(msgCustom);
  assert.ok(msgCustom.includes(`3. Frozen Project Contract: read ${customContract}`));

  const dirDisabled = makeTempProject({ ...baseCfg, contract_file: null });
  fs.writeFileSync(path.join(dirDisabled, "CONTRACT.yaml"), "version: 1\n", "utf8");
  const msgDisabled = evaluateHookEvent(
    "SessionStart",
    { workspacePaths: [dirDisabled], artifactDirectoryPath: dirDisabled },
    env,
  );
  assert.ok(msgDisabled);
  assert.ok(!msgDisabled.includes("Frozen Project Contract"));
});

test("expands safe contract includes (including symlinked repoRoot and flow lists) and blocks escapes", () => {
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), "ec-sym-"));
  const dir = makeTempProject({
    iwe_root: "ProjRoot",
    anchor_tag: "anchor",
    todo_tree: "TODO_TREE.md",
    reload_scope: "supervisor_only",
    supervisor_aliases: ["proj-0-agy"],
  });
  const linkDir = path.join(outer, "repo-link");
  const outsideFile = path.join(outer, "outside.yaml");
  fs.writeFileSync(outsideFile, "invariants: []\n", "utf8");
  fs.mkdirSync(path.join(dir, "tracks"), { recursive: true });
  const trackA = path.join(dir, "tracks", "track-a.yaml");
  const trackB = path.join(dir, "tracks", "track-b.yaml");
  fs.writeFileSync(trackA, "invariants: []\n", "utf8");
  fs.writeFileSync(trackB, "invariants: []\n", "utf8");
  fs.symlinkSync(outsideFile, path.join(dir, "tracks", "sym-escape.yaml"));
  fs.symlinkSync(dir, linkDir);

  fs.writeFileSync(
    path.join(dir, "CONTRACT.yaml"),
    [
      "version: 2",
      "includes:",
      '  - "tracks/track-a.yaml" # track include',
      "  - # comment-only ignored",
      "  - tracks/missing.yaml",
      "  - ../escape.yaml",
      "  - tracks/sym-escape.yaml",
      "global: []",
    ].join("\n"),
    "utf8",
  );
  const msgLink = evaluateHookEvent(
    "SessionStart",
    { workspacePaths: [linkDir], artifactDirectoryPath: linkDir },
    { AGY_INTERCOM_ALIAS: "proj-0-agy" },
  );
  assert.ok(msgLink);
  assert.ok(msgLink.includes(`and included track file(s): ${path.join(linkDir, "tracks", "track-a.yaml")}`));
  assert.ok(msgLink.includes("tracks/missing.yaml"));
  assert.ok(msgLink.includes("../escape.yaml"));
  assert.ok(msgLink.includes("tracks/sym-escape.yaml"));
  assert.ok(!msgLink.includes("comment-only"));

  fs.writeFileSync(
    path.join(dir, "CONTRACT.yaml"),
    'version: 2\nincludes: ["tracks/track-a.yaml", \'tracks/track-b.yaml\']\nglobal: []\n',
    "utf8",
  );
  const msgFlow = evaluateHookEvent(
    "SessionStart",
    { workspacePaths: [dir], artifactDirectoryPath: dir },
    { AGY_INTERCOM_ALIAS: "proj-0-agy" },
  );
  assert.ok(msgFlow);
  assert.ok(msgFlow.includes(`${trackA}, ${trackB}`));
  fs.rmSync(outer, { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
});
