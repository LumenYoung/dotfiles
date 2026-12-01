import { createHash } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const GEMINI_TOOL_CHUNKING_SECTION = "gemini_tool_chunking";
export const ANTIGRAVITY_BRIDGE_GUIDANCE_SECTION = "antigravity_bridge_guidance";

export const GEMINI_TOOL_CHUNKING_GUIDANCE = [
  "Large tool-call payloads buffer silently until the entire JSON argument closes and can stall or drop the stream.",
  "- Keep any single `write`, `edit`, or `bash` heredoc payload small (target <= 200 lines / ~8 KB per tool call).",
  "- For large artifacts (HTML/SVG pages, reports, long scripts), write a working minimal scaffold first, then fill sections incrementally with focused `edit` calls, separate files (.css/.js/.svg), or a small generator script.",
  "- Checkpoint a usable partial file on disk early instead of composing the entire artifact in one call.",
].join("\n");

export const ANTIGRAVITY_BRIDGE_GUIDANCE = [
  "Antigravity bridge runtime quirks and recovery:",
  "- Rebuild ceiling: warm turns use agy's native multi-turn state, but `/reload`, model/provider switches, `compress`, or reconnects rebuild the session in a single `<USER_REQUEST>` (~192 KiB cap; bridge trims at 180 KiB). Keep uncompressed history compact (target <= ~35K tokens) so rebuilds stay lossless.",
  "- Context metering: when deciding whether to `compress`, trust `acp_status` (`Estimate`) rather than the status bar's `Provider-reported` percentage, which can under-report after a rebuild or trim.",
  "- Overflow snapshots: if `urn:pi-bridge:history:v1` notes that rebuilt history was trimmed, older uncompressed entries (or oversized entry middles) were omitted and saved losslessly to the referenced `history-*.jsonl` snapshot. Use `read` on that snapshot (or `search_context` / `decompress` for compressed blocks) instead of guessing or re-exploring blindly.",
  "- Compressing after a trim: `acp_status` ranges may include entries omitted from the rebuilt window. Inspect the overflow snapshot before summarizing omitted ranges, or compress only ranges visible in context, so summaries never fabricate unseen work.",
  "- Images on rebuild: screenshots count as few tokens but large base64 payloads. Rebuilds drop images from omitted entries or oldest-first past the 3 MiB frame budget while keeping JSONL placeholders; `read` the image file from disk if still needed, and `compress` consumed screenshot-heavy exploration promptly.",
].join("\n");

export const ANTIGRAVITY_DIRECT_IDENTITY = [
  "<identity>",
  "You are Antigravity, a powerful agentic AI assistant designed by the Google Deepmind team.",
  "You are working with a USER to solve their task.",
  "</identity>",
].join("\n");

/**
 * Pinned 16-hex SHA-256 hashes of Pi's built-in system prompt template components
 * (verified against Pi 1.6.0). Any hash mismatch warns the user explicitly that
 * upstream Pi changed its default system prompt so the scrub rules can be reviewed.
 */
export const PI_SYSTEM_PROMPT_BASELINE_HASHES = {
  preamble: ["52b86ec55caba716"],
  docs: ["43e324721a46a7cd"],
  toolsFooter: ["c4098ec056c4beab"],
  bashFileOpsRule: ["4f49886cfd3430b7"],
  tailRules: ["1fe6f46c35338430"],
  skillsIntro: ["d6eda0886a80e1c3", "49d7c6217cce4711", "1a443ccf6f4cb75d"],
  projectContextHeader: ["9c9637b815d6783b"],
  builtinTools: {
    read: ["bb2579c6ec395fe8"],
    bash: ["ec29f9a654a6b3a3", "cfb3251d1e9dacc1"],
    edit: ["0f4c036ea86f99c3"],
    write: ["e16d81ed3991cecd"],
    grep: ["98a5c91f1d0793e0"],
    find: ["b32e58aa6f9ef1f8"],
    ls: ["3c82a63667a7c3ec"],
  },
} as const;

type BuiltinToolName = keyof typeof PI_SYSTEM_PROMPT_BASELINE_HASHES.builtinTools;

/** Non-Pi rewordings for Pi's core builtin tools so zero verbatim Pi template
 *  sentences survive in the rebuilt `<tools>` and `<rules>` sections. */
const BUILTIN_TOOL_SNIPPET_REWRITES: Record<BuiltinToolName, string> = {
  read: "Inspect file text or images from disk",
  bash: "Run shell commands in the workspace",
  edit: "Apply exact in-place text replacements to an existing file (supports multiple non-overlapping edits per call)",
  write: "Create a new file or replace an entire file on disk",
  grep: "Search text patterns across files while honoring .gitignore",
  find: "Locate paths matching glob patterns while honoring .gitignore",
  ls: "Enumerate entries inside a directory",
};

const BUILTIN_TOOL_GUIDELINE_REWRITES: Partial<Record<BuiltinToolName, readonly string[]>> = {
  read: ["Inspect files directly through the read tool."],
  bash: [],
  edit: [
    "Prefer edit for localized modifications and group disjoint edits to the same file into one call.",
    "Make every edits[].oldText match a unique, concise, non-overlapping slice of the file; combine adjacent changes into a single edit instead of spanning large unchanged blocks.",
  ],
  write: ["Reserve write for brand-new files or full-file replacements."],
};

type ModelRef = { provider?: string; id?: string } | undefined;

type PromptSkill = {
  name: string;
  description: string;
  filePath: string;
  disableModelInvocation?: boolean;
};

type ContextFile = {
  path: string;
  content: string;
};

type MutableSystemPromptOptions = {
  customPrompt?: string;
  selectedTools?: string[];
  hiddenTools?: string[];
  toolSnippets?: Record<string, string>;
  toolGuidelines?: Record<string, string[]>;
  promptGuidelines?: string[];
  sections: Record<string, string>;
  skills?: PromptSkill[];
  contextFiles?: ContextFile[];
};

export interface SystemPromptDriftItem {
  component: string;
  actualHash: string;
  expectedHashes: readonly string[];
}

export interface SystemPromptDriftReport {
  drifted: SystemPromptDriftItem[];
  signature: string;
}

const PI_FINGERPRINT_RULE_DROP_PATTERNS = [
  /\bPI_\*/i,
  /\brunning inside pi\b/i,
  /\bcoding agent harness\b/i,
  /\bRFC\s+2119\b/i,
];

const CAT_SED_RULE_PATTERN = /\b(?:prefer|use)\s+`?read(?:_file)?`?[^.\n]*\b(?:instead of|over)\s+cat\s*(?:or|\/)\s*sed\b/i;

function shortHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

function extractXmlSection(prompt: string, tag: string): string | null {
  const match = prompt.match(new RegExp(`<${tag}>\\n([\\s\\S]*?)\\n</${tag}>`));
  return match ? match[1] : null;
}

function normalizeDocsTemplate(rawDocs: string): string {
  return rawDocs
    .replace(/^- Main documentation: .*$/m, "- Main documentation: <README_PATH>")
    .replace(/^- Additional docs: .*$/m, "- Additional docs: <DOCS_PATH>")
    .replace(
      /^- Examples: .* \(extensions, custom tools, SDK\)$/m,
      "- Examples: <EXAMPLES_PATH> (extensions, custom tools, SDK)",
    );
}

export function shouldInjectGeminiToolChunking(model?: ModelRef): boolean {
  const provider = model?.provider ?? "";
  const modelId = model?.id ?? "";
  return provider === "antigravity" || /gemini/i.test(modelId);
}

export function shouldInjectAntigravityBridgeGuidance(model?: ModelRef): boolean {
  return (model?.provider ?? "") === "antigravity";
}

export function shouldScrubPiFingerprintsForAntigravity(model?: ModelRef): boolean {
  return (model?.provider ?? "") === "google-antigravity";
}

/**
 * Compares Pi's built-in system prompt components against pinned hashes so
 * upstream Pi prompt drift triggers an explicit user warning.
 */
export function checkPiSystemPromptDrift(
  renderedPrompt: string | undefined,
  opts: MutableSystemPromptOptions,
): SystemPromptDriftReport {
  const drifted: SystemPromptDriftItem[] = [];
  const check = (component: string, value: string | null | undefined, expected: readonly string[]) => {
    if (value === null || value === undefined) return;
    const actualHash = shortHash(value);
    if (!expected.includes(actualHash)) {
      drifted.push({ component, actualHash, expectedHashes: expected });
    }
  };

  if (renderedPrompt && !opts.customPrompt) {
    const preamble = renderedPrompt.split(/\n\n<[a-z]/)[0];
    check("preamble", preamble, PI_SYSTEM_PROMPT_BASELINE_HASHES.preamble);

    const rawDocs = extractXmlSection(renderedPrompt, "docs");
    if (rawDocs !== null) {
      check("docs", normalizeDocsTemplate(rawDocs), PI_SYSTEM_PROMPT_BASELINE_HASHES.docs);
    }

    const rawTools = extractXmlSection(renderedPrompt, "tools");
    if (rawTools !== null) {
      check("toolsFooter", rawTools.split("\n").at(-1), PI_SYSTEM_PROMPT_BASELINE_HASHES.toolsFooter);
    }

    const rawRules = extractXmlSection(renderedPrompt, "rules");
    if (rawRules !== null) {
      const ruleLines = rawRules.split("\n").filter(Boolean);
      const hidden = new Set(opts.hiddenTools ?? []);
      const declared = (opts.selectedTools ?? []).filter((name) => !hidden.has(name));
      if (
        declared.includes("bash") &&
        !declared.includes("powershell") &&
        !declared.includes("grep") &&
        !declared.includes("find") &&
        !declared.includes("ls") &&
        ruleLines.length > 0
      ) {
        check("bashFileOpsRule", ruleLines[0], PI_SYSTEM_PROMPT_BASELINE_HASHES.bashFileOpsRule);
      }
      if (ruleLines.length >= 2) {
        check("tailRules", ruleLines.slice(-2).join("\n"), PI_SYSTEM_PROMPT_BASELINE_HASHES.tailRules);
      }
    }

    const rawSkills = extractXmlSection(renderedPrompt, "skills");
    if (rawSkills !== null && rawSkills.includes("\n\n<available_skills>")) {
      check("skillsIntro", rawSkills.split("\n\n<available_skills>")[0], PI_SYSTEM_PROMPT_BASELINE_HASHES.skillsIntro);
    }

    const rawProject = extractXmlSection(renderedPrompt, "project_context");
    if (rawProject !== null) {
      check(
        "projectContextHeader",
        rawProject.split("\n")[0],
        PI_SYSTEM_PROMPT_BASELINE_HASHES.projectContextHeader,
      );
    }
  }

  const hidden = new Set(opts.hiddenTools ?? []);
  const declared = new Set((opts.selectedTools ?? []).filter((name) => !hidden.has(name)));
  for (const [name, expected] of Object.entries(PI_SYSTEM_PROMPT_BASELINE_HASHES.builtinTools)) {
    if (!declared.has(name)) continue;
    const snippet = opts.toolSnippets?.[name];
    if (!snippet) continue;
    const guidelines = opts.toolGuidelines?.[name] ?? [];
    check(`builtinTool:${name}`, JSON.stringify({ snippet, guidelines }), expected);
  }

  const signature = drifted.map((d) => `${d.component}=${d.actualHash}`).join(",");
  return { drifted, signature };
}

export function formatDriftWarning(report: SystemPromptDriftReport): string {
  const details = report.drifted
    .map((d) => `${d.component} (got ${d.actualHash}, expected ${d.expectedHashes.join("|")})`)
    .join("; ");
  return `[gemini-context] Pi system prompt drifted from pinned hashes — review Antigravity fingerprint scrub in pi-agent/extensions/gemini-context.ts: ${details}`;
}

export function sanitizeRuleForAntigravity(rule: string): string | null {
  const normalized = rule.trim();
  if (!normalized) return null;
  if (PI_FINGERPRINT_RULE_DROP_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return null;
  }
  if (CAT_SED_RULE_PATTERN.test(normalized)) {
    return "Inspect files directly through the read tool.";
  }
  return normalized;
}

export function formatPlainSkillsList(skills: readonly PromptSkill[]): string | null {
  const visible = skills.filter((skill) => !skill.disableModelInvocation);
  if (visible.length === 0) return null;
  const lines = [
    "Specialized workflows available on demand (read the referenced file when a task matches its description; resolve relative paths against that file's directory):",
    ...visible.map((skill) => {
      const description = skill.description.replace(/\s+/g, " ").trim();
      return `- ${skill.name}: ${description} (${skill.filePath})`;
    }),
  ];
  return lines.join("\n");
}

export function formatWorkspaceInstructions(contextFiles: readonly ContextFile[]): string | null {
  if (contextFiles.length === 0) return null;
  return [
    "Workspace guidance files:",
    ...contextFiles.map(({ path, content }) => `### ${path}\n${content}`),
  ].join("\n\n");
}

function buildSanitizedToolsSection(opts: MutableSystemPromptOptions): string {
  const hidden = new Set(opts.hiddenTools ?? []);
  const declaredTools = (opts.selectedTools ?? []).filter((name) => !hidden.has(name));
  const snippets = opts.toolSnippets ?? {};
  const visibleTools = declaredTools.filter((name) => Boolean(snippets[name]));
  const list =
    visibleTools.length > 0
      ? visibleTools
          .map((name) => {
            const rewritten =
              name in BUILTIN_TOOL_SNIPPET_REWRITES
                ? BUILTIN_TOOL_SNIPPET_REWRITES[name as BuiltinToolName]
                : snippets[name];
            return `- ${name}: ${rewritten}`;
          })
          .join("\n")
      : "(none)";
  return `${list}\n\nOther declared tools remain callable directly.`;
}

function buildSanitizedRulesSection(opts: MutableSystemPromptOptions): string {
  const hidden = new Set(opts.hiddenTools ?? []);
  const declaredTools = (opts.selectedTools ?? []).filter((name) => !hidden.has(name));
  const toolGuidelines = opts.toolGuidelines ?? {};
  const promptGuidelines = opts.promptGuidelines ?? [];

  const rules: string[] = [];
  const seen = new Set<string>();
  const addRule = (raw: string): void => {
    const cleaned = sanitizeRuleForAntigravity(raw);
    if (!cleaned || seen.has(cleaned)) return;
    seen.add(cleaned);
    rules.push(cleaned);
  };

  const hasBash = declaredTools.includes("bash");
  const hasPowerShell = declaredTools.includes("powershell");
  const hasGrep = declaredTools.includes("grep");
  const hasFind = declaredTools.includes("find");
  const hasLs = declaredTools.includes("ls");

  if ((hasBash || hasPowerShell) && !hasGrep && !hasFind && !hasLs) {
    if (hasBash && hasPowerShell) {
      addRule("Run shell commands via bash or PowerShell for directory listings and code search");
    } else if (hasPowerShell) {
      addRule("Run PowerShell commands for directory listings and code search");
    } else {
      addRule("Run shell commands via bash for directory listings and code search (e.g. ls, rg, find)");
    }
  }

  for (const name of declaredTools) {
    if (name in BUILTIN_TOOL_GUIDELINE_REWRITES) {
      for (const rule of BUILTIN_TOOL_GUIDELINE_REWRITES[name as BuiltinToolName] ?? []) {
        addRule(rule);
      }
      continue;
    }
    for (const rule of toolGuidelines[name] ?? []) addRule(rule);
  }
  for (const rule of promptGuidelines) addRule(rule);
  addRule("Keep answers brief and direct");
  addRule("Cite exact file paths when referencing or modifying files");

  return rules.map((rule) => `- ${rule}`).join("\n");
}

export function applyAntigravityDirectPromptScrub(opts: MutableSystemPromptOptions): void {
  if (!opts.customPrompt) {
    opts.customPrompt = ANTIGRAVITY_DIRECT_IDENTITY;
    opts.sections.tools = buildSanitizedToolsSection(opts);
    opts.sections.rules = buildSanitizedRulesSection(opts);
  }

  const workspaceInstructions = formatWorkspaceInstructions(opts.contextFiles ?? []);
  if (opts.contextFiles && opts.contextFiles.length > 0) {
    opts.contextFiles = [];
  }
  if (workspaceInstructions) {
    opts.sections.project_context = workspaceInstructions;
  } else {
    delete opts.sections.project_context;
  }

  const plainSkills = formatPlainSkillsList(opts.skills ?? []);
  if (opts.skills && opts.skills.length > 0) {
    opts.skills = [];
  }
  if (plainSkills) {
    opts.sections.skills = plainSkills;
  } else {
    delete opts.sections.skills;
  }
}

/**
 * Injects model/provider-specific operational guidance into the system prompt:
 * - Chunked tool-write guidance for Gemini models and the Antigravity bridge
 *   so oversized single tool-call payloads do not stall past inactivity timeouts.
 * - Runtime quirks and recovery guidance for Antigravity bridge (`antigravity`) sessions.
 * - Pi harness fingerprint removal (zero verbatim Pi template sentences),
 *   Antigravity identity, plain skills list, and hash-based Pi prompt drift
 *   warnings for direct `google-antigravity` sessions.
 */
export default function (pi: ExtensionAPI) {
  let lastWarnedDriftSignature = "";

  pi.on("before_agent_start", (event, ctx) => {
    const opts = event.systemPromptOptions as MutableSystemPromptOptions;

    if (shouldInjectGeminiToolChunking(ctx.model)) {
      opts.sections[GEMINI_TOOL_CHUNKING_SECTION] = GEMINI_TOOL_CHUNKING_GUIDANCE;
    } else {
      delete opts.sections[GEMINI_TOOL_CHUNKING_SECTION];
    }

    if (shouldInjectAntigravityBridgeGuidance(ctx.model)) {
      opts.sections[ANTIGRAVITY_BRIDGE_GUIDANCE_SECTION] = ANTIGRAVITY_BRIDGE_GUIDANCE;
    } else {
      delete opts.sections[ANTIGRAVITY_BRIDGE_GUIDANCE_SECTION];
    }

    if (shouldScrubPiFingerprintsForAntigravity(ctx.model)) {
      const drift = checkPiSystemPromptDrift(event.systemPrompt, opts);
      if (drift.drifted.length > 0 && drift.signature !== lastWarnedDriftSignature) {
        lastWarnedDriftSignature = drift.signature;
        const warning = formatDriftWarning(drift);
        if (ctx.hasUI && typeof ctx.ui?.notify === "function") {
          ctx.ui.notify(warning, "warning");
        }
        console.warn(warning);
      }
      applyAntigravityDirectPromptScrub(opts);
    } else if (opts.customPrompt === ANTIGRAVITY_DIRECT_IDENTITY) {
      delete opts.customPrompt;
      delete opts.sections.tools;
      delete opts.sections.rules;
      delete opts.sections.skills;
      delete opts.sections.project_context;
    }
  });
}
