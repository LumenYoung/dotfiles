import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const DEFAULT_ACP_RELOAD_TOKEN_THRESHOLD = 20_000;

export interface EnduringContextConfig {
  repoRoot: string;
  iwe_root: string;
  anchor_tag: string;
  todo_tree: string;
  contract_file: string | null;
  reload_scope: string;
  supervisor_aliases: string[];
  acp_reload_token_threshold: number;
}

export interface AcpBlockSummary {
  runId: string;
  tier: number;
  compressedTokens: number;
}

export interface AcpTrackerState {
  sessionFile: string | null;
  seenRunIds: Set<string>;
  accumulatedTokens: number;
}

export function findProjectConfig(startDir: string | undefined): EnduringContextConfig | null {
  if (!startDir) return null;
  let current = resolve(startDir);
  while (true) {
    const candidate = join(current, ".agents", "enduring-context.json");
    if (existsSync(candidate)) {
      try {
        const raw = JSON.parse(readFileSync(candidate, "utf8"));
        if (raw && typeof raw.iwe_root === "string" && raw.iwe_root.trim()) {
          const threshold =
            typeof raw.acp_reload_token_threshold === "number" &&
            Number.isFinite(raw.acp_reload_token_threshold) &&
            raw.acp_reload_token_threshold > 0
              ? raw.acp_reload_token_threshold
              : DEFAULT_ACP_RELOAD_TOKEN_THRESHOLD;
          return {
            repoRoot: current,
            iwe_root: raw.iwe_root.trim(),
            anchor_tag:
              typeof raw.anchor_tag === "string" && raw.anchor_tag.trim()
                ? raw.anchor_tag.trim()
                : "anchor",
            todo_tree:
              typeof raw.todo_tree === "string" && raw.todo_tree.trim()
                ? raw.todo_tree.trim()
                : "TODO_TREE.md",
            contract_file:
              raw.contract_file === null || raw.contract_file === false
                ? null
                : typeof raw.contract_file === "string" && raw.contract_file.trim()
                  ? raw.contract_file.trim()
                  : "CONTRACT.yaml",
            reload_scope:
              typeof raw.reload_scope === "string" && raw.reload_scope.trim()
                ? raw.reload_scope.trim()
                : "supervisor_only",
            supervisor_aliases: Array.isArray(raw.supervisor_aliases)
              ? raw.supervisor_aliases.filter((v: unknown): v is string => typeof v === "string" && v.trim().length > 0)
              : [],
            acp_reload_token_threshold: threshold,
          };
        }
      } catch {
        return null;
      }
    }
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

export function resolvePiAlias(pi: ExtensionAPI): string | null {
  const fromSession = (pi as { getSessionName?: () => string | undefined }).getSessionName?.()?.trim();
  if (fromSession) return fromSession;
  const fromEnv = process.env.PI_INTERCOM_ALIAS?.trim();
  if (fromEnv) return fromEnv;
  return null;
}

export function isAssignedSupervisorSession(ctx: unknown): boolean {
  const sm = (
    ctx as {
      sessionManager?: {
        getBranch?: () => Array<{ type?: string; customType?: string; data?: { active?: unknown } }>;
        getEntries?: () => Array<{ type?: string; customType?: string; data?: { active?: unknown } }>;
      };
    }
  )?.sessionManager;
  const entries = sm?.getBranch?.() ?? sm?.getEntries?.() ?? [];
  let active = false;
  for (const entry of entries) {
    if (entry?.type === "custom" && entry.customType === "supervisor-role") {
      active = entry.data?.active === true;
    }
  }
  return active;
}

export function shouldTrigger(
  config: EnduringContextConfig,
  alias: string | null,
  assignedSupervisor = false,
): boolean {
  if (process.env.ENDURING_CONTEXT_DISABLED === "1") return false;
  if (config.reload_scope === "all") return true;
  if (process.env.ENDURING_CONTEXT_SUPERVISOR === "1") return true;
  if (assignedSupervisor) return true;
  if (!alias) return false;
  if (config.supervisor_aliases.length > 0) {
    return config.supervisor_aliases.includes(alias);
  }
  return /(?:^|[-_])(0|0-agy|supervisor)$/i.test(alias);
}

/**
 * Reads blocks from the documented billion-context-pi sidecar (`<sessionFile>.acp.json`,
 * schemaVersion <= 1). Unknown newer schema versions or missing files return null.
 */
export function readAcpBlocks(sessionFile: string | undefined): AcpBlockSummary[] | null {
  if (!sessionFile) return null;
  const sidecarPath = `${sessionFile}.acp.json`;
  if (!existsSync(sidecarPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(sidecarPath, "utf8")) as {
      schemaVersion?: unknown;
      blocks?: unknown;
    };
    if (typeof raw.schemaVersion === "number" && raw.schemaVersion > 1) {
      return null;
    }
    if (!Array.isArray(raw.blocks)) return [];
    const blocks: AcpBlockSummary[] = [];
    for (const item of raw.blocks) {
      if (!item || typeof item !== "object") continue;
      const b = item as Record<string, unknown>;
      if (typeof b.runId !== "string" || !b.runId.trim()) continue;
      blocks.push({
        runId: b.runId,
        tier: typeof b.tier === "number" && Number.isFinite(b.tier) ? b.tier : 1,
        compressedTokens:
          typeof b.compressedTokens === "number" && Number.isFinite(b.compressedTokens) && b.compressedTokens > 0
            ? b.compressedTokens
            : 0,
      });
    }
    return blocks;
  } catch {
    return null;
  }
}

export function createAcpTracker(): AcpTrackerState {
  return {
    sessionFile: null,
    seenRunIds: new Set<string>(),
    accumulatedTokens: 0,
  };
}

export function resetAcpBaseline(tracker: AcpTrackerState, sessionFile: string | undefined): void {
  tracker.sessionFile = sessionFile ?? null;
  tracker.seenRunIds.clear();
  tracker.accumulatedTokens = 0;
  const blocks = readAcpBlocks(sessionFile);
  if (!blocks) return;
  for (const b of blocks) {
    tracker.seenRunIds.add(b.runId);
  }
}

/**
 * Evaluates newly written ACP blocks against the tiered reload policy:
 * - Trigger immediately on any new tier >= 2 fold (distillation / condensation).
 * - Trigger when cumulative newly compressed tokens across tier-1 folds reach `tokenThreshold`.
 * Always advances the seen `runId` watermark so triggers never duplicate across hooks.
 */
export function evaluateAcpDelta(
  tracker: AcpTrackerState,
  sessionFile: string | undefined,
  tokenThreshold: number,
): string | null {
  if (!sessionFile) return null;
  if (tracker.sessionFile !== sessionFile) {
    resetAcpBaseline(tracker, sessionFile);
    return null;
  }
  const blocks = readAcpBlocks(sessionFile);
  if (!blocks || blocks.length === 0) return null;

  let maxNewTier = 0;
  let newTokenSum = 0;
  let newRunCount = 0;

  for (const b of blocks) {
    if (tracker.seenRunIds.has(b.runId)) continue;
    tracker.seenRunIds.add(b.runId);
    newRunCount += 1;
    if (b.tier > maxNewTier) maxNewTier = b.tier;
    newTokenSum += b.compressedTokens;
  }

  if (newRunCount === 0) return null;

  tracker.accumulatedTokens += newTokenSum;

  if (maxNewTier >= 2) {
    tracker.accumulatedTokens = 0;
    return `acp_tier${maxNewTier}_fold`;
  }

  if (tracker.accumulatedTokens >= tokenThreshold) {
    const total = tracker.accumulatedTokens;
    tracker.accumulatedTokens = 0;
    return `acp_compressed_${total}tok`;
  }

  return null;
}

function unquoteContractScalar(raw: string): string {
  const value = raw.trim();
  if (!value || value.startsWith("#")) return "";
  const dq = value.match(/^"([^"]*)"(?:\s+#.*)?$/);
  if (dq) return dq[1].trim();
  const sq = value.match(/^'([^']*)'(?:\s+#.*)?$/);
  if (sq) return sq[1].trim();
  return value.replace(/\s+#.*$/, "").trim();
}

function isInsideRoot(rel: string): boolean {
  return Boolean(rel) && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function parseContractIncludes(yamlText: string): string[] {
  const lines = yamlText.split(/\r?\n/);
  const includes: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const match = lines[i].match(/^includes\s*:\s*(.*)$/);
    if (!match) continue;
    const rest = match[1].trim();
    if (rest.startsWith("[")) {
      const endIdx = rest.indexOf("]");
      const inner = endIdx !== -1 ? rest.slice(1, endIdx) : rest.slice(1);
      for (const part of inner.split(",")) {
        const item = unquoteContractScalar(part);
        if (item && !includes.includes(item)) includes.push(item);
      }
      break;
    }
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j];
      if (!next.trim() || /^\s*#/.test(next)) continue;
      const itemMatch = next.match(/^\s*-\s+(.+)$/);
      if (!itemMatch) break;
      const item = unquoteContractScalar(itemMatch[1]);
      if (item && !includes.includes(item)) includes.push(item);
    }
    break;
  }
  return includes;
}

export function resolveContractIncludes(
  repoRoot: string,
  contractPath: string,
): { includedPaths: string[]; missingIncludes: string[] } {
  const includedPaths: string[] = [];
  const missingIncludes: string[] = [];
  let raw: string;
  try {
    raw = readFileSync(contractPath, "utf8");
  } catch {
    return { includedPaths, missingIncludes };
  }
  const declared = parseContractIncludes(raw);
  if (declared.length === 0) return { includedPaths, missingIncludes };

  const lexicalRoot = resolve(repoRoot);
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(repoRoot);
  } catch {
    canonicalRoot = lexicalRoot;
  }
  const baseDir = dirname(contractPath);

  for (const rel of declared) {
    if (isAbsolute(rel)) {
      missingIncludes.push(rel);
      continue;
    }
    const candidate = resolve(baseDir, rel);
    const lexicalRel = relative(lexicalRoot, candidate);
    if (!isInsideRoot(lexicalRel)) {
      missingIncludes.push(rel);
      continue;
    }
    try {
      const realCandidate = realpathSync(candidate);
      const realRel = relative(canonicalRoot, realCandidate);
      if (!isInsideRoot(realRel) || !statSync(realCandidate).isFile()) {
        missingIncludes.push(rel);
        continue;
      }
      if (!includedPaths.includes(candidate)) includedPaths.push(candidate);
    } catch {
      missingIncludes.push(rel);
    }
  }
  return { includedPaths, missingIncludes };
}

export function buildReloadInstruction(config: EnduringContextConfig, reason: string): string {
  const todoPath = join(config.repoRoot, config.todo_tree);
  const root = config.iwe_root;
  const tag = config.anchor_tag;
  const contractFile = config.contract_file === undefined ? "CONTRACT.yaml" : config.contract_file;
  const contractPath = contractFile ? join(config.repoRoot, contractFile) : null;
  const hasContract = Boolean(contractPath && existsSync(contractPath));
  const lines = [
    `<enduring_context_reload trigger="${reason}">`,
    `ENDURING CONTEXT RELOAD REQUIRED (${reason}) — per Work/EnduringContextPreserving:`,
    hasContract
      ? `Before making architectural/dispatch decisions or closing tasks in this turn, reload BOTH memory tracks and the frozen contract:`
      : `Before making architectural/dispatch decisions or closing tasks in this turn, reload BOTH memory tracks:`,
    `1. Working Memory (active branches): read ${todoPath}`,
    `2. Semantic Memory (durable architecture & scoped decisions): query IWE for all "${tag}" pages under "${root}" and retrieve them:`,
    `   iwe_query(operation="find", document="""`,
    `   filter:`,
    `     $or:`,
    `       - $key: "${root}"`,
    `       - $key:`,
    `           $startsWith: "${root}/"`,
    `     tags: "${tag}"`,
    `   addFields:`,
    `     key: "$key"`,
    `     title: "$title"`,
    `   limit: 50`,
    `   """)`,
    `   Then call iwe_retrieve on the returned keys in full — DO NOT set max_document_tokens or max_tokens (no token caps on anchor reloads; batch keys across multiple calls if needed rather than truncating).`,
  ];
  if (hasContract && contractPath) {
    const { includedPaths, missingIncludes } = resolveContractIncludes(config.repoRoot, contractPath);
    const includeClause =
      includedPaths.length > 0 ? ` and included track file(s): ${includedPaths.join(", ")}` : "";
    const missingClause =
      missingIncludes.length > 0 ? ` [WARNING: unresolved contract include(s): ${missingIncludes.join(", ")}]` : "";
    lines.push(
      `3. Frozen Project Contract: read ${contractPath}${includeClause} (frozen project invariants; read-only SSoT unless explicitly authorized by the user).${missingClause}`,
    );
  }
  const guardNum = hasContract ? 4 : 3;
  lines.push(
    `${guardNum}. Writeback & Delegation Guardrails: route raw SHAs/pod receipts/long logs to "detail-log" pages (keep "${tag}" pages as coherent narrative anchors; never put ephemeral pre-run SHAs or active caps in "${tag}" pages), record 4-element decisions (Decision/Scope/Context/Revisit) in matching "${tag}" pages, and pass 1-2 relevant "${tag}" page keys when briefing workers/subagents — instructing them to retrieve those pages in full without max_document_tokens or max_tokens caps.`,
    `</enduring_context_reload>`,
  );
  return lines.join("\n");
}

function getSessionFile(ctx: unknown): string | undefined {
  const sm = (ctx as { sessionManager?: { getSessionFile?: () => string | undefined } })?.sessionManager;
  return sm?.getSessionFile?.() ?? undefined;
}

function getCtxCwd(ctx: unknown, fallback: string | undefined): string {
  return (ctx as { cwd?: string })?.cwd ?? fallback ?? process.cwd();
}

export default function enduringContext(pi: ExtensionAPI) {
  let pendingReason: string | null = null;
  let activeCwd: string | undefined = process.cwd();
  const acpTracker = createAcpTracker();

  const handleSessionBoundary = (reason: string, ctx: unknown) => {
    activeCwd = getCtxCwd(ctx, activeCwd);
    resetAcpBaseline(acpTracker, getSessionFile(ctx));
    pendingReason = reason;
  };

  pi.on("session_start", (_event, ctx) => {
    handleSessionBoundary("session_start", ctx);
  });

  pi.on("session_switch", (_event, ctx) => {
    handleSessionBoundary("session_switch", ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    handleSessionBoundary("session_tree", ctx);
  });

  pi.on("session_compact", (_event, ctx) => {
    handleSessionBoundary("session_compact", ctx);
  });

  pi.on("tool_result", (event, ctx) => {
    if (event.isError || event.toolName !== "compress") return;
    const cwd = getCtxCwd(ctx, activeCwd);
    const config = findProjectConfig(cwd);
    const alias = resolvePiAlias(pi);
    const assigned = isAssignedSupervisorSession(ctx);
    if (!config || !shouldTrigger(config, alias, assigned)) return;

    const acpReason = evaluateAcpDelta(acpTracker, getSessionFile(ctx), config.acp_reload_token_threshold);
    if (!acpReason) return;

    const notice = buildReloadInstruction(config, acpReason);
    const existing = Array.isArray(event.content) ? event.content : [];
    return {
      content: [...existing, { type: "text" as const, text: `\n\n${notice}` }],
    };
  });

  pi.on("before_agent_start", (event, ctx) => {
    const cwd = getCtxCwd(ctx, activeCwd);
    const config = findProjectConfig(cwd);
    const alias = resolvePiAlias(pi);
    const assigned = isAssignedSupervisorSession(ctx);

    let reason = pendingReason;
    pendingReason = null;

    if (!reason && config && shouldTrigger(config, alias, assigned)) {
      reason = evaluateAcpDelta(acpTracker, getSessionFile(ctx), config.acp_reload_token_threshold);
    }

    if (reason && config && shouldTrigger(config, alias, assigned)) {
      event.systemPromptOptions.sections.enduring_context_reload = buildReloadInstruction(config, reason);
    } else {
      delete event.systemPromptOptions.sections.enduring_context_reload;
    }
  });
}
