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
