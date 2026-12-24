import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { syncConversationTitle } from "../src/conversation-title.mjs";
import { AgyIntercomRuntime, computeWakeBackoffMs } from "../src/broker-runtime.mjs";
import { saveAlias } from "../src/state.mjs";
import { formatStatusLine, resolveSessionLabel } from "../src/statusline.mjs";
import {
  evaluateWakeScreenSafety,
  hasUnsubmittedWakePrompt,
  isAgyVimModeEnabled,
  triggerHerdrIdleWake,
} from "../src/wake.mjs";
import { buildInboundInjectSteps } from "../src/hook-runner.mjs";
import { LEGACY_WAKE_PROMPT, WAKE_PROMPT } from "../src/state.mjs";
import { buildAgyResumeCommand, getHerdrResumeDir, recordAgyHerdrResume } from "../src/herdr-resume.mjs";
import {
  classifyPaneReadiness,
  classifyPiPaneReadiness,
  evaluatePiScreenSafety,
  evaluateScreenSafety,
  extractPiFooterAlias,
  formatDuration,
  formatWatchView,
  inspectBackgroundTasks,
  parseCliArgs,
  resolveAgyRestartCommand,
} from "../src/drain-restart.mjs";

function makeTempIntercomEnv(extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-intercom-test-"));
  return {
    dir,
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: dir,
      XDG_STATE_HOME: dir,
      HC_TERMINAL_ID: "",
      AGY_INTERCOM_ALIAS: "",
      ...extra,
    },
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function makeMockFetch(initialTitles = {}) {
  const titles = new Map(Object.entries(initialTitles));
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const method = String(url).split("/").pop();
    const body = init.body ? JSON.parse(init.body) : {};
    calls.push({ method, body, headers: init.headers });
    if (method === "GetConversation") {
      if (!titles.has(body.conversationId)) {
        return { ok: false, status: 404, json: async () => ({}) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: body.conversationId,
          annotations: { title: titles.get(body.conversationId) },
        }),
      };
    }
    if (method === "UpdateConversation") {
      titles.set(body.conversationId, body.annotations?.title ?? "");
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: body.conversationId,
          annotations: { title: titles.get(body.conversationId) },
        }),
      };
    }
    return { ok: false, status: 400, json: async () => ({}) };
  };
  return { fetchImpl, titles, calls };
}

test("syncConversationTitle updates mismatched title and skips when already equal", async () => {
  const { fetchImpl, titles, calls } = makeMockFetch({ "cid-1": "Pi Intercom Alias Jevision" });

  const first = await syncConversationTitle({
    conversationId: "cid-1",
    title: "jevision-0-agy",
    lsAddress: "localhost:9999",
    csrfToken: "tok",
    fetchImpl,
  });
  assert.equal(first.updated, true);
  assert.equal(first.previous, "Pi Intercom Alias Jevision");
  assert.equal(titles.get("cid-1"), "jevision-0-agy");
  assert.deepEqual(calls.map((c) => c.method), ["GetConversation", "UpdateConversation"]);

  const second = await syncConversationTitle({
    conversationId: "cid-1",
    title: "jevision-0-agy",
    lsAddress: "localhost:9999",
    csrfToken: "tok",
    fetchImpl,
  });
  assert.equal(second.updated, false);
  assert.equal(second.reason, "already_matches");
  assert.deepEqual(calls.map((c) => c.method), ["GetConversation", "UpdateConversation", "GetConversation"]);
});

test("runtime switches alias cleanly across resumed conversations and syncs title only when aliased", async () => {
  const { env, cleanup } = makeTempIntercomEnv();
  try {
    saveAlias("cid-a", "worker-a", env);
    saveAlias("cid-b", "worker-b", env);
    const { fetchImpl, titles } = makeMockFetch({
      "cid-a": "Old Auto Title A",
      "cid-b": "Old Auto Title B",
      "cid-c": "Keep Normal Title C",
    });

    let activePresenceCid = null;
    const runtime = new AgyIntercomRuntime(env, {
      fetchImpl,
      enablePresencePoll: false,
      readMainCid: () => activePresenceCid,
    });

    await runtime.syncSessionMeta({
      conversationId: "cid-a",
      cwd: "/tmp/repo",
      lsAddress: "localhost:9999",
      csrfToken: "tok",
    });
    assert.equal(runtime.alias, "worker-a");
    assert.equal(runtime.runtimeFallbackAlias, false);
    const syncA = await runtime.syncTitleIfAliased();
    assert.equal(syncA.updated, true);
    assert.equal(titles.get("cid-a"), "worker-a");

    // Switching to another aliased conversation via /resume (detected via presence lock) loads its saved alias instead of leaking worker-a.
    activePresenceCid = "cid-b";
    assert.equal(runtime.refreshConversationFromPresence(), true);
    assert.equal(runtime.alias, "worker-b");
    assert.equal(runtime.runtimeFallbackAlias, false);
    await runtime.syncTitleIfAliased();
    assert.equal(titles.get("cid-b"), "worker-b");

    // Switching to an unaliased conversation resets to fallback and leaves its title untouched.
    activePresenceCid = "cid-c";
    await runtime.syncSessionMeta({ conversationId: "cid-c", cwd: "/tmp/repo" });
    assert.equal(runtime.runtimeFallbackAlias, true);
    assert.equal(runtime.alias, "agy-repo");
    const syncC = await runtime.syncTitleIfAliased();
    assert.equal(syncC.updated, false);
    assert.equal(titles.get("cid-c"), "Keep Normal Title C");

    // Explicitly setting an alias on cid-c persists it and updates its title.
    runtime.setAlias("worker-c");
    const syncC2 = await runtime.syncTitleIfAliased();
    assert.equal(syncC2.updated, true);
    assert.equal(titles.get("cid-c"), "worker-c");
  } finally {
    cleanup();
  }
});

test("statusline resolves saved alias, env alias, conversation title, and fallback in order", () => {
  const { env, cleanup } = makeTempIntercomEnv();
  try {
    saveAlias("cid-1", "jevision-2-agy", env);

    assert.deepEqual(
      resolveSessionLabel({ conversation_id: "cid-1", conversation_title: "Old Title", cwd: "/tmp/jevision" }, { ...env, AGY_INTERCOM_ALIAS: "stale-env" }),
      { kind: "alias", label: "jevision-2-agy" },
    );
    assert.deepEqual(
      resolveSessionLabel({ conversation_id: "cid-new", conversation_title: "Some Title", cwd: "/tmp/jevision" }, { ...env, AGY_INTERCOM_ALIAS: "launch-alias" }),
      { kind: "alias", label: "launch-alias" },
    );
    assert.deepEqual(
      resolveSessionLabel({ conversation_id: "cid-unaliased", conversation_title: "Normal Chat", cwd: "/tmp/jevision" }, env),
      { kind: "title", label: "Normal Chat" },
    );
    assert.deepEqual(
      resolveSessionLabel({ conversation_id: "", cwd: "/tmp/jevision" }, env),
      { kind: "fallback", label: "agy-jevision" },
    );

    const rendered = formatStatusLine({ conversation_id: "cid-1", terminal_width: 40 }, env);
    assert.match(rendered, /alias:/);
    assert.match(rendered, /jevision-2-agy/);

    const truncated = formatStatusLine(
      { conversation_id: "cid-unaliased", conversation_title: "非常长的中文会话标题用来测试宽度截断效果", terminal_width: 24 },
      env,
    );
    assert.match(truncated, /…/);

    // Narrow terminal (<=16 cols) in fallback mode still truncates cleanly instead of overflowing.
    const narrow = formatStatusLine(
      { conversation_id: "", cwd: "/home/yang/very-long-workspace-directory-name", terminal_width: 14 },
      env,
      { sessionMeta: null },
    );
    const plainNarrow = narrow.replace(/\x1b\[[0-9;]*m/g, "");
    assert.ok(plainNarrow.length <= 12, `expected <= 12 cols, got ${plainNarrow.length}: ${plainNarrow}`);
    assert.match(plainNarrow, /…$/);

    // Control characters are flattened so statusline stays single-line.
    const sanitized = formatStatusLine(
      { conversation_id: "cid-unaliased", conversation_title: "Line1\nLine2\r\tTab", terminal_width: 80 },
      env,
      { sessionMeta: null },
    );
    assert.doesNotMatch(sanitized, /[\r\n\t]/);

    // Stale AGY_INTERCOM_ALIAS does not leak onto an unaliased /new or /resume conversation.
    assert.deepEqual(
      resolveSessionLabel(
        { conversation_id: "cid-other", conversation_title: "Unaliased Chat", cwd: "/tmp/jevision" },
        { ...env, AGY_INTERCOM_ALIAS: "launch-alias" },
        { sessionMeta: { conversationId: "cid-initial", alias: "launch-alias", runtimeFallbackAlias: false } },
      ),
      { kind: "title", label: "Unaliased Chat" },
    );
    assert.deepEqual(
      resolveSessionLabel(
        { conversation_id: "cid-unaliased", conversation_title: "Unaliased Chat", cwd: "/tmp/jevision" },
        { ...env, AGY_INTERCOM_ALIAS: "launch-alias" },
        { sessionMeta: { conversationId: "cid-unaliased", alias: "agy-jevision", runtimeFallbackAlias: true } },
      ),
      { kind: "title", label: "Unaliased Chat" },
    );
  } finally {
    cleanup();
  }
});

test("setAlias right after presence switch does not fire stale UpdateConversation for old alias", async () => {
  const { env, cleanup } = makeTempIntercomEnv();
  try {
    saveAlias("cid-b", "old-b", env);
    const { fetchImpl, titles, calls } = makeMockFetch({
      "cid-a": "worker-a",
      "cid-b": "Old Auto Title B",
    });

    let activePresenceCid = "cid-a";
    const runtime = new AgyIntercomRuntime(env, {
      fetchImpl,
      enablePresencePoll: false,
      readMainCid: () => activePresenceCid,
    });
    await runtime.syncSessionMeta({
      conversationId: "cid-a",
      cwd: "/tmp/repo",
      lsAddress: "localhost:9999",
      csrfToken: "tok",
    });
    calls.length = 0;

    // User switches to cid-b via /resume, then immediately runs setAlias before poll ticks.
    activePresenceCid = "cid-b";
    runtime.setAlias("new-b");
    await runtime.syncTitleIfAliased();
    await new Promise((r) => setTimeout(r, 20));

    const updates = calls.filter((c) => c.method === "UpdateConversation").map((c) => c.body.annotations.title);
    assert.deepEqual(updates, ["new-b"]);
    assert.equal(titles.get("cid-b"), "new-b");
  } finally {
    cleanup();
  }
});

test("wake helpers detect unsubmitted wake prompt in Vim mode without matching drafts or history", () => {
  const divider = "─".repeat(40);
  const unsubmitted = [
    "Some earlier output",
    divider,
    `> ${WAKE_PROMPT}`,
    "",
    divider,
    "-- INSERT --",
  ].join("\n");
  assert.equal(hasUnsubmittedWakePrompt(unsubmitted), true);

  const userDraft = [
    divider,
    `> my unfinished draft ${WAKE_PROMPT}`,
    divider,
    "-- INSERT --",
  ].join("\n");
  assert.equal(hasUnsubmittedWakePrompt(userDraft), false);

  const onlyInHistory = [
    WAKE_PROMPT,
    divider,
    "> ",
    divider,
    "-- INSERT --",
  ].join("\n");
  assert.equal(hasUnsubmittedWakePrompt(onlyInHistory), false);

  const withModal = [
    divider,
    `> ${WAKE_PROMPT}`,
    divider,
    "esc Cancel · ↑/↓ Navigate",
  ].join("\n");
  assert.equal(hasUnsubmittedWakePrompt(withModal), false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-vim-settings-"));
  try {
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ editorMode: "vim" }));
    assert.equal(isAgyVimModeEnabled({ ANTIGRAVITY_APP_DATA_DIR: dir }), true);
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ editorMode: "default" }));
    assert.equal(isAgyVimModeEnabled({ ANTIGRAVITY_APP_DATA_DIR: dir }), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildInboundInjectSteps injects intercom messages as systemMessage (never userMessage) with inline user_markdown", () => {
  const items = [
    {
      from: {
        id: "a29c4eaa-0000-0000-0000-000000000000",
        name: "jevision-5-agy",
        cwd: "/home/yang/git/jevision",
      },
      message: {
        id: "msg-1",
        content: { text: "S30 verified cleanly" },
      },
    },
  ];

  const idleSteps = buildInboundInjectSteps(items, { invocationNum: 0, lastUserInput: WAKE_PROMPT });
  assert.equal(idleSteps.length, 1);
  assert.equal("userMessage" in idleSteps[0], false);
  assert.ok(idleSteps[0].systemMessage.systemMessage.includes("automatically triggered by an incoming pi-intercom message"));
  assert.ok(idleSteps[0].systemMessage.systemMessage.includes("[INTERCOM MESSAGE] From: jevision-5-agy"));
  assert.ok(idleSteps[0].systemMessage.metadata.user_markdown.startsWith("[INTERCOM MESSAGE] From: jevision-5-agy"));

  const legacySteps = buildInboundInjectSteps(items, { invocationNum: 0, lastUserInput: LEGACY_WAKE_PROMPT });
  assert.equal(legacySteps.length, 1);
  assert.ok(legacySteps[0].systemMessage.systemMessage.includes("automatically triggered by an incoming pi-intercom message"));

  const normalTurnSteps = buildInboundInjectSteps(items, { invocationNum: 0, lastUserInput: "progress?" });
  assert.equal(normalTurnSteps.length, 1);
  assert.equal("userMessage" in normalTurnSteps[0], false);
  assert.equal(normalTurnSteps[0].systemMessage.systemMessage.includes("automatically triggered"), false);
  assert.equal(normalTurnSteps[0].systemMessage.systemMessage, normalTurnSteps[0].systemMessage.metadata.user_markdown);

  assert.deepEqual(buildInboundInjectSteps([], { invocationNum: 0, lastUserInput: WAKE_PROMPT }), []);
});

test("buildAgyResumeCommand preserves --agent supervisor and strips one-shot/old resume flags", () => {
  assert.equal(
    buildAgyResumeCommand(["agy"], "cid-1"),
    "agy --resume cid-1",
  );
  assert.equal(
    buildAgyResumeCommand(["agy", "--agent", "supervisor"], "cid-1"),
    "agy --agent supervisor --resume cid-1",
  );
  assert.equal(
    buildAgyResumeCommand(
      ["/home/yang/.local/bin/agy", "--agent=supervisor", "--resume", "old-cid", "--model", "Gemini 4 Neon (High)", "-c"],
      "cid-2",
    ),
    "agy --agent=supervisor --model 'Gemini 4 Neon (High)' --resume cid-2",
  );
  // Headless print runs and CLI subcommands must never be recorded as interactive pane resumes.
  assert.equal(buildAgyResumeCommand(["agy", "-p", "hello"], "cid-3"), null);
  assert.equal(buildAgyResumeCommand(["agy", "--print", "hello"], "cid-3"), null);
  assert.equal(buildAgyResumeCommand(["agy", "acp"], "cid-3"), null);
});

test("recordAgyHerdrResume writes per-terminal JSON state with bootId and supervisor command", () => {
  const { dir, env, cleanup } = makeTempIntercomEnv({ HC_TERMINAL_ID: "t84" });
  try {
    const ok = recordAgyHerdrResume({
      conversationId: "cid-sup",
      alias: "jevision-0-agy",
      cwd: "/home/yang/git/jevision",
      agyPid: process.pid,
      argv: ["agy", "--agent", "supervisor"],
      env,
    });
    assert.equal(ok, true);
    const saved = JSON.parse(fs.readFileSync(path.join(getHerdrResumeDir(env), "t84.json"), "utf-8"));
    assert.equal(saved.terminalId, "t84");
    assert.equal(saved.agent, "agy");
    assert.equal(saved.alias, "jevision-0-agy");
    assert.equal(saved.command, "agy --agent supervisor --resume cid-sup");
    assert.equal(saved.pid, process.pid);
    assert.ok(typeof saved.bootId === "string" && saved.bootId.length > 0);
  } finally {
    cleanup();
  }
});

test("drain-restart screen safety and command resolution handle drafts, modals, and supervisor flags", () => {
  const divider = "─".repeat(40);
  const idleEmpty = ["Previous reply", divider, "> ", divider, "auto · Gemini 4 Neon"].join("\n");
  assert.deepEqual(evaluateScreenSafety(idleEmpty), { safe: true, reason: "idle_empty_prompt" });

  const idlePlaceholder = [
    divider,
    "> Auto mode: edits & safe commands auto-approved (shift...",
    divider,
    "-- INSERT -- ? for shortcuts",
  ].join("\n");
  assert.deepEqual(evaluateScreenSafety(idlePlaceholder), { safe: true, reason: "idle_empty_prompt" });

  const withDraft = [divider, "> typing something...", divider, "-- INSERT --"].join("\n");
  assert.deepEqual(evaluateScreenSafety(withDraft), { safe: false, reason: "user_draft_present" });

  const withModal = [divider, "> ", divider, "esc Cancel · ↑/↓ Navigate"].join("\n");
  assert.deepEqual(evaluateScreenSafety(withModal), { safe: false, reason: "tui_modal_open" });

  const noPrompt = "Scrolled up into old history without prompt box";
  assert.deepEqual(evaluateScreenSafety(noPrompt), { safe: false, reason: "prompt_not_visible" });

  const { env, cleanup } = makeTempIntercomEnv();
  try {
    saveAlias("cid-live", "jevision-0-agy", env);
    const live = resolveAgyRestartCommand({
      terminalId: "t66",
      fgPid: 12345,
      env,
      readMainCid: () => "cid-live",
      readCmdline: () => ["agy", "--agent", "supervisor"],
    });
    assert.equal(live.command, "agy --agent supervisor --resume cid-live");
    assert.equal(live.alias, "jevision-0-agy");
    assert.equal(live.source, "live_proc");

    const bare = resolveAgyRestartCommand({
      terminalId: "t67",
      fgPid: 12346,
      env,
      readMainCid: () => null,
      readCmdline: () => ["agy", "--agent", "supervisor"],
    });
    assert.equal(bare.command, "agy --agent supervisor");
    assert.equal(bare.source, "live_argv_no_cid");

    const parsed = parseCliArgs(["--switch", "backup", "--only=t5r,t66", "--exclude", "t84", "--settle", "5", "--dry-run", "--no-watch"]);
    assert.equal(parsed.switchQuery, "backup");
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.settleSec, 5);
    assert.equal(parsed.timeoutMin, 0);
    assert.equal(parsed.watch, false);
    assert.deepEqual([...parsed.only], ["t5r,t66".split(",")[0], "t66"]);
    assert.deepEqual([...parsed.exclude], ["t84"]);
    assert.equal(parseCliArgs(["--watch"]).watch, true);
    assert.equal(parseCliArgs([]).watch, null);
    assert.deepEqual([...parseCliArgs([]).agents], ["agy"]);
    assert.deepEqual([...parseCliArgs(["--pi"]).agents], ["pi"]);
    assert.deepEqual([...parseCliArgs(["--all"]).agents].sort(), ["agy", "pi"]);
    assert.equal(parseCliArgs(["--pi", "--restart-pi"]).piMode, "restart");
    assert.equal(parseCliArgs(["--pi"]).piMode, "reload");

    // Pi screen safety: INSERT, NORMAL, VISUAL, draft, modal, and trailing [hc] incomplete line.
    const piIdleInsert = [
      "Audit complete.",
      divider,
      "",
      `${divider} INSERT`,
      "~/git/Infigen (main) • mlt2",
      "↑19M ↓1.9M R314M CH99.5% $54.083 48.3%/256k   (lumeny-openai) gpt-6.3-astra • high",
      "[hc] incomplete: older output may be missing",
    ].join("\n");
    assert.deepEqual(evaluatePiScreenSafety(piIdleInsert), { safe: true, reason: "idle_empty_prompt", vimMode: "INSERT" });
    assert.equal(extractPiFooterAlias(piIdleInsert), "mlt2");
    assert.equal(
      extractPiFooterAlias([
        divider,
        "",
        `${divider} INSERT`,
        "~/dotfiles (master)",
        "↑74k ↓3.8k R693k CH99.6%   (lumeny-openai) gpt-6.3-astra • high",
      ].join("\n")),
      null,
    );
    assert.deepEqual(classifyPiPaneReadiness({ hcStatus: "done", screen: piIdleInsert }), {
      ready: true,
      detail: "ready",
      vimMode: "INSERT",
    });

    const piIdleNormal = [divider, "", `${divider} NORMAL`, "~/dotfiles (master) • spec-invest"].join("\n");
    assert.deepEqual(evaluatePiScreenSafety(piIdleNormal), { safe: true, reason: "idle_empty_prompt", vimMode: "NORMAL" });
    assert.deepEqual(classifyPiPaneReadiness({ hcStatus: "idle", screen: piIdleNormal }), {
      ready: true,
      detail: "ready(vim:NORMAL)",
      vimMode: "NORMAL",
    });

    const piVisual = [divider, "", `${divider} VISUAL`, "~/dotfiles (master) • spec-invest"].join("\n");
    assert.deepEqual(evaluatePiScreenSafety(piVisual), { safe: false, reason: "pi_vim_visual", vimMode: "VISUAL" });

    const piDraft = [divider, "half typed prompt", `${divider} INSERT`, "~/dotfiles (master) • spec-invest"].join("\n");
    assert.deepEqual(evaluatePiScreenSafety(piDraft), { safe: false, reason: "user_draft_present", vimMode: "INSERT" });
    assert.deepEqual(classifyPiPaneReadiness({ hcStatus: "working", screen: piIdleInsert }), {
      ready: false,
      detail: "waiting(working)",
    });
  } finally {
    cleanup();
  }
});

test("drain-restart watch view lists not-completed panes with elapsed wait times and recent events", () => {
  assert.equal(formatDuration(0), "00m 00s");
  assert.equal(formatDuration(125_000), "02m 05s");
  assert.equal(formatDuration(3_723_000), "1h 02m 03s");

  const t0 = 1_000_000;
  const now = t0 + 185_000; // 03m 05s
  const view = formatWatchView({
    startedAt: t0,
    now,
    settleSec: 3,
    targets: [
      { addr: "t1", alias: "sup", state: "restarted", detail: "restarted(pid=2)", where: "space1/tab1", waitStartedAt: t0 },
      { addr: "t2", alias: "cron-worker", state: "pending", detail: "waiting(intercom_thinking)", where: "space1/tab2", waitStartedAt: t0, idleSince: null },
      { addr: "t3", alias: null, state: "pending", detail: "settling(0/3s)", where: "space2/tab1", waitStartedAt: t0 + 60_000, idleSince: now - 2_000 },
    ],
    recentEvents: ["[18:00:01] [t1 (sup)] OK -> new agy pid=2"],
  });

  assert.match(view, /1\/3 done \(1 restarted, 0 exited, 0 skipped, 0 failed\) \| 2 remaining \| elapsed 03m 05s/);
  assert.match(view, /Not completed \(2\):/);
  assert.match(view, /t2 \(cron-worker\)\s+03m 05s\s+waiting\(intercom_thinking\)\s+space1\/tab2/);
  assert.match(view, /t3\s+02m 05s\s+settling\(2\/3s\)\s+space2\/tab1/);
  assert.doesNotMatch(view, /Not completed[\s\S]*t1 \(sup\)[\s\S]*Recent events/);
  assert.match(view, /Recent events:\n  \[18:00:01\] \[t1 \(sup\)\] OK -> new agy pid=2/);
});

test("triggerHerdrIdleWake blocks when a user draft is present and never appends wake prompt", async () => {
  const divider = "─".repeat(40);
  const draftScreen = ["Previous reply", divider, "> 是不是应该让", divider, "auto · Gemini 4 Neon"].join("\n");
  const idleScreen = ["Previous reply", divider, "> Auto mode: edits & safe commands (shift+tab to cycle)", divider, "-- INSERT --"].join("\n");
  const unsubmittedDotScreen = ["Previous reply", divider, `> ${WAKE_PROMPT}`, divider, "-- INSERT --"].join("\n");
  const idleWithTimerBanner = [
    "Previous reply",
    divider,
    ">",
    divider,
    "  ● [14:30:10] 1h timer running",
    divider,
    "-- INSERT -- ? for shortcuts   auto · supervisor (Gemini Neon · high)  /agents · 1 task(s) · /tasks",
    "alias: jevision-0-agy",
  ].join("\n");
  const draftWithTimerBanner = [
    "Previous reply",
    divider,
    "> 是不是应该让",
    divider,
    "  ● [14:30:10] 1h timer running",
    divider,
    "-- INSERT -- ? for shortcuts",
    "alias: jevision-0-agy",
  ].join("\n");
  const dotWithTimerBanner = [
    "Previous reply",
    divider,
    `> ${WAKE_PROMPT}`,
    divider,
    "  ● [14:30:10] 1h timer running",
    divider,
    "-- INSERT -- ? for shortcuts",
  ].join("\n");

  assert.deepEqual(evaluateWakeScreenSafety(draftScreen), { safe: false, reason: "user_draft_present" });
  assert.deepEqual(evaluateWakeScreenSafety(idleScreen), { safe: true, reason: "idle_empty_prompt" });
  assert.deepEqual(evaluateWakeScreenSafety(unsubmittedDotScreen), { safe: false, reason: "unsubmitted_wake_prompt" });
  assert.deepEqual(evaluateWakeScreenSafety(idleWithTimerBanner), { safe: true, reason: "idle_empty_prompt" });
  assert.deepEqual(evaluateScreenSafety(idleWithTimerBanner), { safe: true, reason: "idle_empty_prompt" });
  assert.deepEqual(evaluateWakeScreenSafety(draftWithTimerBanner), { safe: false, reason: "user_draft_present" });
  assert.deepEqual(evaluateWakeScreenSafety(dotWithTimerBanner), { safe: false, reason: "unsubmitted_wake_prompt" });

  // Background-task classification: timer/cron-only vs real background shell tasks vs overflow.
  assert.deepEqual(inspectBackgroundTasks(idleScreen), { kind: "none", taskCount: 0, tasks: [] });
  assert.deepEqual(inspectBackgroundTasks(idleWithTimerBanner), {
    kind: "timer_only",
    taskCount: 1,
    tasks: ["1h timer"],
  });
  const cronOnlyScreen = [
    "Previous reply",
    divider,
    ">",
    divider,
    "  ● [01:11:16] cron (every 2 hours) running",
    divider,
    "-- INSERT -- ? for shortcuts   auto · supervisor · 1 task(s) · /tasks",
  ].join("\n");
  assert.deepEqual(inspectBackgroundTasks(cronOnlyScreen), {
    kind: "timer_only",
    taskCount: 1,
    tasks: ["cron (every 2 hours)"],
  });
  const shellBgScreen = [
    "Previous reply",
    divider,
    ">",
    divider,
    "  ● [14:44:44] set -euo pipefail KSH=(kubectl ...) running",
    divider,
    "-- INSERT -- ? for shortcuts   auto · 1 task(s) · /tasks",
  ].join("\n");
  assert.equal(inspectBackgroundTasks(shellBgScreen).kind, "bg_tasks");
  const overflowScreen = [
    "Previous reply",
    divider,
    ">",
    divider,
    "  ● [12:57:25] 2h timer running",
    "  ↓ 2 more",
    divider,
    "-- INSERT -- ? for shortcuts   auto · 3 task(s) · /tasks",
  ].join("\n");
  assert.equal(inspectBackgroundTasks(overflowScreen).kind, "bg_tasks");

  // drain-restart readiness classification:
  assert.deepEqual(
    classifyPaneReadiness({
      hcStatus: "working",
      intercom: { ok: true, confirmedIdle: true, reason: "intercom_idle" },
      screen: idleWithTimerBanner,
    }),
    { ready: true, detail: "ready(timer_only:1h timer)", hadTimers: true, timerSummary: "1h timer" },
  );
  assert.deepEqual(
    classifyPaneReadiness({
      hcStatus: "working",
      intercom: { ok: true, confirmedIdle: true, reason: "intercom_idle" },
      screen: shellBgScreen,
    }),
    { ready: false, detail: "waiting(bg_tasks:1)" },
  );
  assert.deepEqual(
    classifyPaneReadiness({
      hcStatus: "working",
      intercom: { ok: true, confirmedIdle: true, reason: "intercom_idle" },
      screen: idleScreen,
    }),
    { ready: true, detail: "ready", hadTimers: false },
  );
  assert.deepEqual(
    classifyPaneReadiness({
      hcStatus: "working",
      intercom: { ok: true, confirmedIdle: false, reason: "no_ipc" },
      screen: idleScreen,
    }),
    { ready: false, detail: "waiting(working)" },
  );

  const probeImpl = async () => ({
    ok: true,
    terminalId: "t99",
    hcEnv: {},
    state: "live",
    terminalStatus: "idle",
    app: "antigravity",
  });

  // 1. User draft present: must refuse to call `hc send`.
  const draftCalls = [];
  const draftRes = await triggerHerdrIdleWake(
    { AGY_INTERCOM_IDLE_WAKE: "herdr" },
    {
      probeImpl,
      runHcImpl: async (args) => {
        draftCalls.push(args);
        if (args[0] === "read") return { ok: true, code: 0, stdout: draftScreen, stderr: "" };
        throw new Error(`Unexpected hc call while user draft present: ${args.join(" ")}`);
      },
    },
  );
  assert.deepEqual(draftRes, { triggered: false, retryable: true, reason: "user_draft_present" });
  assert.equal(draftCalls.length, 1);
  assert.equal(draftCalls[0][0], "read");

  // 2. Empty placeholder prompt: allowed to send WAKE_PROMPT.
  const okCalls = [];
  const okRes = await triggerHerdrIdleWake(
    { AGY_INTERCOM_IDLE_WAKE: "herdr" },
    {
      probeImpl,
      runHcImpl: async (args) => {
        okCalls.push(args);
        if (args[0] === "read") return { ok: true, code: 0, stdout: idleScreen, stderr: "" };
        if (args[0] === "send") return { ok: true, code: 0, stdout: JSON.stringify({ started: true }), stderr: "" };
        throw new Error(`Unexpected hc call: ${args.join(" ")}`);
      },
    },
  );
  assert.equal(okRes.triggered, true);
  assert.equal(okCalls[1][0], "send");
  assert.equal(okCalls[1].at(-1), WAKE_PROMPT);

  // 3. Existing unsubmitted WAKE_PROMPT in Vim mode: submits via ctrl+s without sending a second `.`.
  const { dir, env, cleanup } = makeTempIntercomEnv();
  try {
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ editorMode: "vim" }));
    const vimCalls = [];
    let readCount = 0;
    const vimRes = await triggerHerdrIdleWake(
      { ...env, ANTIGRAVITY_APP_DATA_DIR: dir, AGY_INTERCOM_IDLE_WAKE: "herdr" },
      {
        probeImpl,
        runHcImpl: async (args) => {
          vimCalls.push(args);
          if (args[0] === "read") {
            readCount += 1;
            return { ok: true, code: 0, stdout: readCount === 1 ? unsubmittedDotScreen : idleScreen, stderr: "" };
          }
          if (args[0] === "keys") return { ok: true, code: 0, stdout: "", stderr: "" };
          throw new Error(`Must not call hc send when WAKE_PROMPT is already in box: ${args.join(" ")}`);
        },
      },
    );
    assert.equal(vimRes.triggered, true);
    assert.equal(vimRes.submittedVia, "ctrl+s");
    assert.ok(!vimCalls.some((c) => c[0] === "send"));
  } finally {
    cleanup();
  }
});

test("AgyIntercomRuntime honors noWake, coalesces sends, and wakes immediately for blocking asks", async () => {
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6].map((n) => computeWakeBackoffMs(n, true)),
    [500, 1_000, 2_000, 3_000, 5_000, 5_000],
  );
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6].map((n) => computeWakeBackoffMs(n, false)),
    [2_000, 4_000, 6_000, 8_000, 30_000, 30_000],
  );

  const { env, cleanup } = makeTempIntercomEnv();
  const wakeCalls = [];
  const probeCalls = [];
  const rt = new AgyIntercomRuntime(env, {
    enablePresencePoll: false,
    readMainCid: () => null,
    sendWakeDelayMs: 120,
    askStaleCheckMs: 25,
    sendStaleCheckMs: 200,
    probeTerminalImpl: async () => {
      probeCalls.push(Date.now());
      return { ok: true, state: "live", terminalStatus: "idle" };
    },
    triggerWakeImpl: async () => {
      wakeCalls.push(Date.now());
      return { triggered: true, retryable: false, terminalStatus: "idle" };
    },
  });
  assert.equal(rt.askWakeDelayMs, 0);
  rt.client.sendMessageReceipt = () => {};
  const from = { id: "peer-1", name: "jevision-2", cwd: "/tmp" };

  try {
    // 1. noWake: true buffers silently and never triggers a wake.
    rt.handleIncomingMessage(from, { id: "m1", noWake: true, content: { text: "FYI" } });
    await new Promise((r) => setTimeout(r, 160));
    assert.equal(wakeCalls.length, 0);
    assert.equal(rt.inbox.length, 1);

    // 2. Two rapid sends coalesce into a single wake after sendWakeDelayMs.
    const tSend = Date.now();
    rt.handleIncomingMessage(from, { id: "m2", content: { text: "status 1" } });
    await new Promise((r) => setTimeout(r, 30));
    rt.handleIncomingMessage(from, { id: "m3", content: { text: "status 2" } });
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(wakeCalls.length, 1);
    assert.ok(wakeCalls[0] - tSend >= 100, `expected coalesced delay >=100ms, got ${wakeCalls[0] - tSend}ms`);
    assert.equal(rt.drainInbox().length, 3);

    // 3. An urgent ask preempts an already-armed slower send wake timer immediately (0ms).
    wakeCalls.length = 0;
    const tPreempt = Date.now();
    rt.handleIncomingMessage(from, { id: "m4", content: { text: "normal send" } });
    await new Promise((r) => setTimeout(r, 10));
    rt.handleIncomingMessage(from, { id: "m5", expectsReply: true, content: { text: "urgent ask" } });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(wakeCalls.length, 1);
    assert.ok(wakeCalls[0] - tPreempt < 60, `expected immediate ask preemption, got ${wakeCalls[0] - tPreempt}ms`);
    rt.drainInbox();

    // 4. An urgent ask arriving during stale "thinking" preempts the slower 200ms probe and wakes immediately.
    wakeCalls.length = 0;
    probeCalls.length = 0;
    rt.setStatus("thinking");
    const tStale = Date.now();
    rt.handleIncomingMessage(from, { id: "m6", content: { text: "send while stale thinking" } });
    await new Promise((r) => setTimeout(r, 10));
    rt.handleIncomingMessage(from, { id: "m7", expectsReply: true, content: { text: "urgent ask while stale thinking" } });
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(probeCalls.length, 1);
    assert.equal(wakeCalls.length, 1);
    assert.ok(wakeCalls[0] - tStale < 120, `expected fast stale-thinking recovery for ask, got ${wakeCalls[0] - tStale}ms`);
    rt.drainInbox();

    // 5. Cancelling the only wake-pending ask clears any armed wake timer.
    wakeCalls.length = 0;
    rt.handleIncomingMessage(from, { id: "m8", content: { text: "send to cancel" } });
    rt.handleMessageControl({ action: "cancel", messageId: "m8" });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(wakeCalls.length, 0);
  } finally {
    await rt.shutdown();
    cleanup();
  }
});
