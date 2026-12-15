import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CONFIG_REL_PATH = path.join(".agents", "enduring-context.json");
const STATE_FILENAME = ".enduring-context-state.json";

export function findProjectConfig(startDir) {
  if (!startDir) return null;
  let current = path.resolve(startDir);
  while (true) {
    const candidate = path.join(current, CONFIG_REL_PATH);
    if (fs.existsSync(candidate)) {
      try {
        const raw = JSON.parse(fs.readFileSync(candidate, "utf8"));
        if (raw && typeof raw.iwe_root === "string" && raw.iwe_root.trim()) {
          return {
            repoRoot: current,
            configPath: candidate,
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
              ? raw.supervisor_aliases.filter((v) => typeof v === "string" && v.trim())
              : [],
          };
        }
      } catch {
        return null;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

export function resolveAgyAlias(conversationId, env = process.env) {
  const fromEnv = env.AGY_INTERCOM_ALIAS?.trim();
  if (fromEnv) return fromEnv;
  if (!conversationId) return null;
  const intercomDir =
    env.PI_INTERCOM_DIR?.trim() || path.join(os.homedir(), ".pi", "agent", "intercom");
  const aliasesFile = path.join(intercomDir, "agy", "aliases.json");
  try {
    const map = JSON.parse(fs.readFileSync(aliasesFile, "utf8"));
    const entry = map?.[conversationId];
    if (typeof entry === "string" && entry.trim()) return entry.trim();
    if (entry && typeof entry.alias === "string" && entry.alias.trim()) {
      return entry.alias.trim();
    }
  } catch {
    // ignore missing or malformed alias file
  }
  return null;
}

export function isSupervisorAgentProcess(startPid = process.pid) {
  let pid = startPid;
  for (let depth = 0; depth < 8 && pid > 1; depth += 1) {
    try {
      const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
      const argv = cmdline.split("\0").filter(Boolean);
      const bin = argv[0] ? path.basename(argv[0]) : "";
      if (bin === "agy") {
        for (let i = 1; i < argv.length; i += 1) {
          if (argv[i] === "--agent" && argv[i + 1] === "supervisor") return true;
          if (argv[i] === "--agent=supervisor") return true;
        }
        return false;
      }
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const rparen = stat.lastIndexOf(")");
      if (rparen === -1) break;
      const fields = stat.slice(rparen + 2).split(" ");
      const ppid = Number(fields[1]);
      if (!Number.isInteger(ppid) || ppid <= 1 || ppid === pid) break;
      pid = ppid;
    } catch {
      break;
    }
  }
  return false;
}

export function shouldTriggerForSession(config, alias, env = process.env, isSupervisorAgent = false) {
  if (!config) return false;
  if (env.ENDURING_CONTEXT_DISABLED === "1") return false;
  if (config.reload_scope === "all") return true;
  if (env.ENDURING_CONTEXT_SUPERVISOR === "1") return true;
  if (isSupervisorAgent) return true;
  if (!alias) return false;
  if (config.supervisor_aliases.length > 0) {
    return config.supervisor_aliases.includes(alias);
  }
  return /(?:^|[-_])(0|0-agy|supervisor)$/i.test(alias);
}

export function findLatestCheckpointIndex(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return -1;
  let latest = -1;
  try {
    const content = fs.readFileSync(transcriptPath, "utf8");
    const lines = content.split("\n");
    for (const line of lines) {
      if (!line.includes('"CHECKPOINT"')) continue;
      try {
        const obj = JSON.parse(line);
        if (obj?.type === "CHECKPOINT" && Number.isInteger(obj.step_index)) {
          if (obj.step_index > latest) latest = obj.step_index;
        }
      } catch {
        // ignore partial line
      }
    }
  } catch {
    return -1;
  }
  return latest;
}

export function readState(artifactDir) {
  if (!artifactDir) return { lastCheckpoint: -1, sessionStarted: false };
  const file = path.join(artifactDir, STATE_FILENAME);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return {
      lastCheckpoint: Number.isInteger(parsed?.lastCheckpoint) ? parsed.lastCheckpoint : -1,
      sessionStarted: Boolean(parsed?.sessionStarted),
    };
  } catch {
    return { lastCheckpoint: -1, sessionStarted: false };
  }
}

export function writeState(artifactDir, state) {
  if (!artifactDir) return;
  try {
    fs.mkdirSync(artifactDir, { recursive: true });
    const file = path.join(artifactDir, STATE_FILENAME);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state) + "\n", "utf8");
    fs.renameSync(tmp, file);
  } catch {
    // non-fatal
  }
}

function unquoteContractScalar(raw) {
  const value = raw.trim();
  if (!value || value.startsWith("#")) return "";
  const dq = value.match(/^"([^"]*)"(?:\s+#.*)?$/);
  if (dq) return dq[1].trim();
  const sq = value.match(/^'([^']*)'(?:\s+#.*)?$/);
  if (sq) return sq[1].trim();
  return value.replace(/\s+#.*$/, "").trim();
}

function isInsideRoot(rel) {
  return Boolean(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export function parseContractIncludes(yamlText) {
  const lines = yamlText.split(/\r?\n/);
  const includes = [];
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

export function resolveContractIncludes(repoRoot, contractPath) {
  const includedPaths = [];
  const missingIncludes = [];
  let raw;
  try {
    raw = fs.readFileSync(contractPath, "utf8");
  } catch {
    return { includedPaths, missingIncludes };
  }
  const declared = parseContractIncludes(raw);
  if (declared.length === 0) return { includedPaths, missingIncludes };

  const lexicalRoot = path.resolve(repoRoot);
  let canonicalRoot;
  try {
    canonicalRoot = fs.realpathSync(repoRoot);
  } catch {
    canonicalRoot = lexicalRoot;
  }
  const baseDir = path.dirname(contractPath);

  for (const rel of declared) {
    if (path.isAbsolute(rel)) {
      missingIncludes.push(rel);
      continue;
    }
    const candidate = path.resolve(baseDir, rel);
    const lexicalRel = path.relative(lexicalRoot, candidate);
    if (!isInsideRoot(lexicalRel)) {
      missingIncludes.push(rel);
      continue;
    }
    try {
      const realCandidate = fs.realpathSync(candidate);
      const realRel = path.relative(canonicalRoot, realCandidate);
      if (!isInsideRoot(realRel) || !fs.statSync(realCandidate).isFile()) {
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

export function buildReloadInstruction(config, reason) {
  const todoPath = path.join(config.repoRoot, config.todo_tree);
  const root = config.iwe_root;
  const tag = config.anchor_tag;
  const contractFile = config.contract_file === undefined ? "CONTRACT.yaml" : config.contract_file;
  const contractPath = contractFile ? path.join(config.repoRoot, contractFile) : null;
  const hasContract = Boolean(contractPath && fs.existsSync(contractPath));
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
      missingIncludes.length > 0
        ? ` [WARNING: unresolved contract include(s): ${missingIncludes.join(", ")}]`
        : "";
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

export function evaluateHookEvent(eventKind, payload, env = process.env) {
  const workspaces = Array.isArray(payload?.workspacePaths) ? payload.workspacePaths : [];
  let config = null;
  for (const ws of workspaces) {
    config = findProjectConfig(ws);
    if (config) break;
  }
  if (!config && env.PWD) config = findProjectConfig(env.PWD);
  if (!config) return null;

  const alias = resolveAgyAlias(payload?.conversationId, env);
  const isSupervisorAgent = isSupervisorAgentProcess();
  if (!shouldTriggerForSession(config, alias, env, isSupervisorAgent)) return null;

  const artifactDir = payload?.artifactDirectoryPath;
  const state = readState(artifactDir);

  if (eventKind === "SessionStart") {
    const latest = findLatestCheckpointIndex(payload?.transcriptPath);
    writeState(artifactDir, { lastCheckpoint: latest, sessionStarted: true });
    return buildReloadInstruction(config, "session_start");
  }

  if (eventKind === "PreInvocation") {
    const latest = findLatestCheckpointIndex(payload?.transcriptPath);
    if (latest > state.lastCheckpoint) {
      writeState(artifactDir, { lastCheckpoint: latest, sessionStarted: true });
      return buildReloadInstruction(config, `compaction_checkpoint_${latest}`);
    }
  }

  return null;
}
