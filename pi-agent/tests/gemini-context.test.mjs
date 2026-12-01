import assert from "node:assert/strict";
import { test } from "node:test";
import geminiContext, {
  ANTIGRAVITY_BRIDGE_GUIDANCE,
  ANTIGRAVITY_BRIDGE_GUIDANCE_SECTION,
  ANTIGRAVITY_DIRECT_IDENTITY,
  GEMINI_TOOL_CHUNKING_GUIDANCE,
  GEMINI_TOOL_CHUNKING_SECTION,
  checkPiSystemPromptDrift,
  formatDriftWarning,
  formatPlainSkillsList,
  sanitizeRuleForAntigravity,
  shouldInjectAntigravityBridgeGuidance,
  shouldInjectGeminiToolChunking,
  shouldScrubPiFingerprintsForAntigravity,
} from "../extensions/gemini-context.ts";

function setupExtension() {
  const handlers = new Map();
  geminiContext({
    on(eventName, handler) {
      handlers.set(eventName, handler);
    },
  });
  return handlers.get("before_agent_start");
}

const PI_BASELINE_PROMPT = [
  "You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.",
  "",
  "<tools>",
  "- read: Read file contents",
  "- bash: Execute bash commands (ls, grep, find, etc.)",
  "- edit: Make precise file edits with exact text replacement, including multiple disjoint edits in one call",
  "- write: Create or overwrite files",
  "",
  "Additional tools may be available.",
  "</tools>",
  "",
  "<rules>",
  "- Use bash for file operations like ls, rg, find",
  "- Use read to examine files instead of cat or sed.",
  "- You can inspect PI_* environment variables for current model and session details.",
  "- Use edit for targeted changes. Batch changes to one file in a single call.",
  "- Each edits[].oldText must exactly and uniquely match the original file. Keep matches short and non-overlapping; merge nearby changes without including large unchanged regions.",
  "- Use write only for new files or complete rewrites.",
  "- Be concise in your responses",
  "- Show file paths clearly when working with files",
  "</rules>",
  "",
  "<docs>",
  "Pi documentation (read only when the user asks about the harness itself, its SDK, extensions, themes, skills, or TUI):",
  "- Main documentation: /custom/install/pi/README.md",
  "- Additional docs: /custom/install/pi/docs",
  "- Examples: /custom/install/pi/examples (extensions, custom tools, SDK)",
  "- When reading pi docs or examples, resolve docs/... under Additional docs and examples/... under Examples, not the current working directory",
  "- When asked about: extensions (docs/extensions.md, examples/extensions/), themes (docs/themes.md), skills (docs/skills.md), prompt templates (docs/prompt-templates.md), TUI components (docs/tui.md), keybindings (docs/keybindings.md), SDK integrations (docs/sdk.md), custom providers (docs/custom-provider.md), adding models (docs/models.md), packages (docs/packages.md), environment variables (docs/environment-variables.md), MCP servers (docs/mcp.md), codemode scripts and non-LLM models such as classifiers and image models (docs/codemode.md)",
  "- Before implementing harness changes, read the relevant docs and examples in full, following related cross-references.",
  "</docs>",
  "",
  "<project_context>",
  "Project-specific instructions and guidelines:",
  "",
  '<project_instructions path="/tmp/AGENTS.md">',
  "Follow project conventions.",
  "</project_instructions>",
  "</project_context>",
  "",
  "<skills>",
  "The following skills provide specialized instructions for specific tasks.",
  "Use the read tool to load a skill's file when the task matches its description.",
  "Resolve relative paths against the skill's directory (parent of SKILL.md). Use absolute paths in tool calls.",
  "",
  "<available_skills>",
  "  <skill>",
  "    <name>eli5</name>",
  "    <description>Explain complex topics in plain language.</description>",
  "    <location>/home/yang/.pi/agent/skills/global/eli5/SKILL.md</location>",
  "  </skill>",
  "</available_skills>",
  "</skills>",
  "",
  "<cwd>",
  "/tmp/demo",
  "</cwd>",
].join("\n");

const PI_VERBATIM_SENTENCES = [
  "You are a coding assistant running inside pi, a coding agent harness.",
  "Help users inspect files, run commands, and modify code.",
  "Read file contents",
  "Execute bash commands (ls, grep, find, etc.)",
  "Make precise file edits with exact text replacement, including multiple disjoint edits in one call",
  "Create or overwrite files",
  "Additional tools may be available.",
  "Use bash for file operations like ls, rg, find",
  "Use read to examine files instead of cat or sed.",
  "You can inspect PI_* environment variables for current model and session details.",
  "Use edit for targeted changes. Batch changes to one file in a single call.",
  "Each edits[].oldText must exactly and uniquely match the original file. Keep matches short and non-overlapping; merge nearby changes without including large unchanged regions.",
  "Use write only for new files or complete rewrites.",
  "Be concise in your responses",
  "Show file paths clearly when working with files",
  "Pi documentation (read only when the user asks about the harness itself",
  "- When asked about:",
  "Project-specific instructions and guidelines:",
  "<project_instructions",
  "The following skills provide specialized instructions for specific tasks.",
  "<available_skills>",
  "<skill>",
];

function makeEvent(overrides = {}) {
  return {
    systemPrompt: PI_BASELINE_PROMPT,
    systemPromptOptions: {
      selectedTools: ["read", "bash", "edit", "write"],
      hiddenTools: [],
      toolSnippets: {
        read: "Read file contents",
        bash: "Execute bash commands (ls, grep, find, etc.)",
        edit: "Make precise file edits with exact text replacement, including multiple disjoint edits in one call",
        write: "Create or overwrite files",
      },
      toolGuidelines: {
        read: ["Use read to examine files instead of cat or sed."],
        bash: ["You can inspect PI_* environment variables for current model and session details."],
        edit: [
          "Use edit for targeted changes. Batch changes to one file in a single call.",
          "Each edits[].oldText must exactly and uniquely match the original file. Keep matches short and non-overlapping; merge nearby changes without including large unchanged regions.",
        ],
        write: ["Use write only for new files or complete rewrites."],
      },
      promptGuidelines: [
        "Follow RFC 2119 requirement levels strictly.",
        "Always verify after edits.",
      ],
      sections: {},
      contextFiles: [{ path: "/tmp/AGENTS.md", content: "Follow project conventions." }],
      skills: [
        {
          name: "eli5",
          description: "Explain complex topics\n in plain language.",
          filePath: "/home/yang/.pi/agent/skills/global/eli5/SKILL.md",
          disableModelInvocation: false,
        },
        {
          name: "hidden-skill",
          description: "Should not appear",
          filePath: "/tmp/hidden/SKILL.md",
          disableModelInvocation: true,
        },
      ],
      ...overrides,
    },
  };
}

test("matches antigravity provider and gemini model IDs across providers", () => {
  assert.equal(shouldInjectGeminiToolChunking({ provider: "antigravity", id: "gemini-4-neon" }), true);
  assert.equal(shouldInjectGeminiToolChunking({ provider: "antigravity", id: "claude-opus-4-6" }), true);
  assert.equal(shouldInjectGeminiToolChunking({ provider: "lumeny-openrouter", id: "openrouter/google/gemini-4-neon" }), true);
  assert.equal(shouldInjectGeminiToolChunking({ provider: "google-antigravity", id: "gemini-4-neon-xhigh" }), true);
  assert.equal(shouldInjectGeminiToolChunking({ provider: "lumeny-openai", id: "gpt-6.1-sol" }), false);
  assert.equal(shouldInjectGeminiToolChunking({ provider: "anthropic", id: "claude-sonnet-5" }), false);
  assert.equal(shouldInjectGeminiToolChunking(undefined), false);
});

test("matches bridge guidance vs direct fingerprint scrubbing strictly by provider", () => {
  assert.equal(shouldInjectAntigravityBridgeGuidance({ provider: "antigravity", id: "gemini-4-neon" }), true);
  assert.equal(shouldInjectAntigravityBridgeGuidance({ provider: "google-antigravity", id: "gemini-4-neon-xhigh" }), false);
  assert.equal(shouldScrubPiFingerprintsForAntigravity({ provider: "google-antigravity", id: "gemini-4-neon-xhigh" }), true);
  assert.equal(shouldScrubPiFingerprintsForAntigravity({ provider: "google-antigravity", id: "claude-opus-4-6" }), true);
  assert.equal(shouldScrubPiFingerprintsForAntigravity({ provider: "antigravity", id: "gemini-4-neon" }), false);
  assert.equal(shouldScrubPiFingerprintsForAntigravity({ provider: "lumeny-openrouter", id: "openrouter/google/gemini-4-neon" }), false);
  assert.equal(shouldScrubPiFingerprintsForAntigravity(undefined), false);
});

test("sanitizeRuleForAntigravity drops Pi/WAF fingerprint rules and rewrites cat/sed rule", () => {
  assert.equal(sanitizeRuleForAntigravity("You can inspect PI_* environment variables for current model and session details."), null);
  assert.equal(sanitizeRuleForAntigravity("You are running inside pi, a coding agent harness."), null);
  assert.equal(sanitizeRuleForAntigravity("RFC 2119 keywords apply."), null);
  assert.equal(sanitizeRuleForAntigravity("Use read to examine files instead of cat or sed."), "Inspect files directly through the read tool.");
  assert.equal(sanitizeRuleForAntigravity("Prefer read_file, edit_file, and write_file over cat/sed."), "Inspect files directly through the read tool.");
  assert.equal(sanitizeRuleForAntigravity("Always verify after edits."), "Always verify after edits.");
});

test("formatPlainSkillsList renders plain bullet list without <available_skills> XML", () => {
  const rendered = formatPlainSkillsList([
    {
      name: "eli5",
      description: "Plain\n  explanations",
      filePath: "/home/yang/.pi/agent/skills/global/eli5/SKILL.md",
      disableModelInvocation: false,
    },
    {
      name: "disabled",
      description: "Hidden",
      filePath: "/tmp/disabled/SKILL.md",
      disableModelInvocation: true,
    },
  ]);

  assert.ok(rendered);
  assert.equal(rendered.includes("<available_skills>"), false);
  assert.equal(rendered.includes("<skill>"), false);
  assert.equal(rendered.includes("<location>"), false);
  assert.match(rendered, /- eli5: Plain explanations \(\/home\/yang\/\.pi\/agent\/skills\/global\/eli5\/SKILL\.md\)/);
  assert.equal(rendered.includes("disabled"), false);
  assert.equal(formatPlainSkillsList([]), null);
});

test("rebuilt google-antigravity prompt contains zero verbatim Pi system prompt sentences", () => {
  const beforeAgentStart = setupExtension();
  const event = makeEvent();
  const notifications = [];

  beforeAgentStart(event, {
    model: { provider: "google-antigravity", id: "gemini-4-neon-xhigh" },
    hasUI: true,
    ui: { notify: (msg, level) => notifications.push({ msg, level }) },
  });

  // Baseline matches pinned hashes -> zero drift warnings.
  assert.deepEqual(notifications, []);

  const opts = event.systemPromptOptions;
  assert.equal(opts.customPrompt, ANTIGRAVITY_DIRECT_IDENTITY);
  assert.deepEqual(opts.skills, []);
  assert.deepEqual(opts.contextFiles, []);
  assert.equal(opts.sections[GEMINI_TOOL_CHUNKING_SECTION], GEMINI_TOOL_CHUNKING_GUIDANCE);
  assert.equal(ANTIGRAVITY_BRIDGE_GUIDANCE_SECTION in opts.sections, false);

  const rebuiltBlob = [opts.customPrompt, ...Object.values(opts.sections)].join("\n\n");
  for (const sentence of PI_VERBATIM_SENTENCES) {
    assert.equal(
      rebuiltBlob.includes(sentence),
      false,
      `Verbatim Pi prompt sentence survived scrub: ${sentence}`,
    );
  }

  // Operational meaning is preserved in non-Pi wording.
  assert.match(opts.sections.tools, /- read: Inspect file text or images from disk/);
  assert.match(opts.sections.rules, /Inspect files directly through the read tool\./);
  assert.match(opts.sections.rules, /Always verify after edits\./);
  assert.match(opts.sections.project_context, /### \/tmp\/AGENTS\.md\nFollow project conventions\./);
  assert.match(opts.sections.skills, /- eli5: Explain complex topics in plain language\./);

  // Switch away cleans up our injected state.
  beforeAgentStart(event, { model: { provider: "lumeny-openai", id: "gpt-6.1-sol" } });
  assert.equal(opts.customPrompt, undefined);
  assert.equal("tools" in opts.sections, false);
  assert.equal("rules" in opts.sections, false);
  assert.equal("skills" in opts.sections, false);
  assert.equal("project_context" in opts.sections, false);
});

test("checkPiSystemPromptDrift detects Pi version drift and warns the user explicitly once per drift signature", (t) => {
  const baselineEvent = makeEvent();
  assert.deepEqual(checkPiSystemPromptDrift(baselineEvent.systemPrompt, baselineEvent.systemPromptOptions).drifted, []);

  const beforeAgentStart = setupExtension();
  const notifications = [];
  const warns = [];
  t.mock.method(console, "warn", (msg) => warns.push(String(msg)));

  // Simulate upstream Pi changing its preamble and read tool snippet.
  const driftedEvent1 = makeEvent({
    toolSnippets: {
      ...makeEvent().systemPromptOptions.toolSnippets,
      read: "Read files from the workspace (v2)",
    },
  });
  driftedEvent1.systemPrompt = PI_BASELINE_PROMPT.replace(
    "You are a coding assistant running inside pi, a coding agent harness.",
    "You are an autonomous assistant inside pi v2.",
  );

  const driftReport = checkPiSystemPromptDrift(driftedEvent1.systemPrompt, driftedEvent1.systemPromptOptions);
  assert.deepEqual(
    driftReport.drifted.map((d) => d.component).sort(),
    ["builtinTool:read", "preamble"],
  );
  assert.match(formatDriftWarning(driftReport), /Pi system prompt drifted from pinned hashes/);

  const ctx = {
    model: { provider: "google-antigravity", id: "gemini-4-neon-xhigh" },
    hasUI: true,
    ui: { notify: (msg, level) => notifications.push({ msg, level }) },
  };
  beforeAgentStart(driftedEvent1, ctx);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].level, "warning");
  assert.match(notifications[0].msg, /preamble/);
  assert.match(notifications[0].msg, /builtinTool:read/);
  assert.equal(warns.length, 1);

  // Repeating the identical drift signature does not spam the user.
  const driftedEvent2 = makeEvent({
    toolSnippets: {
      ...makeEvent().systemPromptOptions.toolSnippets,
      read: "Read files from the workspace (v2)",
    },
  });
  driftedEvent2.systemPrompt = driftedEvent1.systemPrompt;
  beforeAgentStart(driftedEvent2, ctx);
  assert.equal(notifications.length, 1);

  // A new drift (e.g. docs section changed) warns again.
  const driftedEvent3 = makeEvent();
  driftedEvent3.systemPrompt = PI_BASELINE_PROMPT.replace("Before implementing harness changes", "Before changing harness code");
  beforeAgentStart(driftedEvent3, ctx);
  assert.equal(notifications.length, 2);
  assert.match(notifications[1].msg, /docs/);
});

test("before_agent_start keeps bridge guidance strictly on antigravity and chunking on openrouter gemini", () => {
  const beforeAgentStart = setupExtension();
  const event = makeEvent();

  beforeAgentStart(event, { model: { provider: "antigravity", id: "gemini-4-neon" } });
  assert.equal(event.systemPromptOptions.customPrompt, undefined);
  assert.equal(event.systemPromptOptions.sections[GEMINI_TOOL_CHUNKING_SECTION], GEMINI_TOOL_CHUNKING_GUIDANCE);
  assert.equal(event.systemPromptOptions.sections[ANTIGRAVITY_BRIDGE_GUIDANCE_SECTION], ANTIGRAVITY_BRIDGE_GUIDANCE);
  assert.equal(event.systemPromptOptions.skills.length, 2);

  beforeAgentStart(event, {
    model: { provider: "lumeny-openrouter", id: "openrouter/google/gemini-4-neon" },
  });
  assert.equal(event.systemPromptOptions.customPrompt, undefined);
  assert.equal(event.systemPromptOptions.sections[GEMINI_TOOL_CHUNKING_SECTION], GEMINI_TOOL_CHUNKING_GUIDANCE);
  assert.equal(ANTIGRAVITY_BRIDGE_GUIDANCE_SECTION in event.systemPromptOptions.sections, false);
});
