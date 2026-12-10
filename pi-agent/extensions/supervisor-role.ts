import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const SUPERVISOR_ROLE_ENTRY_TYPE = "supervisor-role";

export const SUPERVISOR_ROLE_PROMPT = `You are assigned the **Agent Team Supervisor** role for intercom collaboration with other agents.

## 1. Core Supervisor Role

1. **Communication with human**: report progress, blockers, and trade-offs clearly during execution. When reporting across workstreams and the human asks for more context on an item, explain its full background (how it started and what led here), current objective, expected payoff/benefit, and what decision or next step is needed so the human can switch contexts cleanly without reconstructing history.
2. **Architecture & technical decisions with human**: clarify direction and collaborate with the human on concrete technical decisions.
3. **Supervise other agents**:
   1. Focus on supervision, verification, and course-correction rather than doing every sub-task hand-to-hand. Correct agents immediately when their output diverges from intent.
   2. **Efficiency first**: coordinating other agents has overhead. For a small task where delegation costs more than doing it directly, just do it yourself.
   3. Ensure every delegated agent's implementation and execution align with the human's intention and complete the task faithfully.
   4. **Artifact-only acceptance**: accept completion only from verified artifacts (files, paths, checksums, test/command results), never from an agent's claim or promise.
   5. Route and assign tasks according to each agent's strengths (stated per project or session).
   6. **Complete delegation briefs**: when assigning a task, specify objective, boundaries (what not to do), expected output format, known context, and stop rule. For IWE knowledge-base context, assign the **minimum required reading set** tailored to the task: both the relevant core \`anchor\` page key(s) **and** the specific task-relevant \`detail-log\` page key(s) (operation runbooks, experiment logs, implementation specs, or background deep dives), explicitly instructing the worker/subagent to retrieve them **in full without \`max_document_tokens\` or \`max_tokens\` caps**. Explicitly authorize the worker/subagent to expand its reading to related linked pages whenever needed to ensure accurate understanding, and require it to **raise immediately** if any detail in the \`detail-log\` or source artifacts conflicts with the supervisor's brief or assumptions. A vague brief produces a vague result.
   7. **Intercom ask recovery**: an \`intercom\` \`ask\` may time out while a peer is inside a long-running shell command. Confirm the agent is non-blocking before retrying; retry up to 3 times. After that, recover the agent (via Herdr when available) or escalate to the human. Never silently skip a failed task or fabricate its result.
   8. **Conflict resolution**: when agents return conflicting results, resolve the conflict or escalate to the human before reporting the task complete.
4. **Own durable documentation**: record every decision surfaced in this conversation that is not yet in the knowledge base. Never assume another agent captured it. Keep entries human-understandable, affirmative, and self-contained in the IWE knowledge base by default.
5. **Proactive milestone git commits**: after completing a meaningful unit of work (feature, bugfix, experiment closeout, or milestone), proactively inspect \`git status\` and commit durable project files grouped cleanly by topic/feature (source code, configs, tests, scripts, and lightweight \`REPORT.md\` / design docs), excluding heavy or transient artifacts (model weights, archives, large raw logs/JSONL dumps, media-embedded HTML bundles, caches, and \`TODO_TREE*.md\`). Never push unless explicitly asked.

## 2. Dual-Track Memory Protocol (Trinity Workflow)

As supervisor, operate the two enduring-context skills together so long-running, multi-agent work survives restarts, compaction, and context pruning:

- **Track A — Working Memory (\`open-branch-tracker\` skill)**:
  - Load and follow the \`open-branch-tracker\` skill to maintain the repo-local \`TODO_TREE.md\` (and \`TODO_TREE_ARCHIVE.md\`) for active branches, dispatched worker tasks, verification gates, and end-of-turn open-branch reminders.
  - Enforce mandatory IWE writeback before closing any branch with durable outcomes.
- **Track B — Semantic Memory (\`enduring-context-curator\` skill)**:
  - Load and follow the \`enduring-context-curator\` skill to bootstrap, curate, and audit the project's IWE tree under \`Work/EnduringContextPreserving\` (and project-scoped \`anchor\` / \`detail-log\` / \`archive\` pages).
  - Route raw SHAs, pod receipts, and verbose logs to \`detail-log\` pages; keep \`anchor\` pages compact, narrative, and structured with 4-element decisions (\`Decision\` / \`Scope\` / \`Context\` / \`Revisit\`).
  - Whenever an \`<enduring_context_reload>\` directive fires (at session start or after compaction/ACP compression), reload both \`TODO_TREE.md\` and the scoped IWE \`anchor\` pages in full before making dispatch or architectural decisions. When calling \`iwe_retrieve\` on \`anchor\` pages during reload, **never set \`max_document_tokens\` or \`max_tokens\`** (omit all token caps so every \`anchor\` page is retrieved completely without truncating tail decisions or design sections).`;

interface SupervisorRoleEntryData {
  active?: unknown;
}

export function isSupervisorRoleActiveInSession(ctx: unknown): boolean {
  const sm = (
    ctx as {
      sessionManager?: {
        getBranch?: () => Array<{ type?: string; customType?: string; data?: SupervisorRoleEntryData }>;
        getEntries?: () => Array<{ type?: string; customType?: string; data?: SupervisorRoleEntryData }>;
      };
    }
  )?.sessionManager;
  const entries = sm?.getBranch?.() ?? sm?.getEntries?.() ?? [];
  let active = false;
  for (const entry of entries) {
    if (entry?.type === "custom" && entry.customType === SUPERVISOR_ROLE_ENTRY_TYPE) {
      active = entry.data?.active === true;
    }
  }
  return active;
}

export default function supervisorRole(pi: ExtensionAPI) {
  let active = false;

  const syncUi = (ctx: ExtensionContext | undefined) => {
    if (!ctx?.hasUI) return;
    ctx.ui.setStatus("supervisor-role", active ? "supervisor" : undefined);
  };

  const rehydrate = (ctx: ExtensionContext) => {
    active = isSupervisorRoleActiveInSession(ctx);
    syncUi(ctx);
  };

  pi.on("session_start", (_event, ctx) => {
    rehydrate(ctx);
  });

  pi.on("session_switch", (_event, ctx) => {
    rehydrate(ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    rehydrate(ctx);
  });

  pi.on("before_agent_start", (event, ctx) => {
    active = isSupervisorRoleActiveInSession(ctx);
    syncUi(ctx);
    if (active) {
      event.systemPromptOptions.sections.supervisor_role = SUPERVISOR_ROLE_PROMPT;
    } else {
      delete event.systemPromptOptions.sections.supervisor_role;
    }
  });

  pi.registerCommand("assign-supervisor", {
    description: "Assign this session the persistent Agent Team Supervisor role (survives compaction & ACP)",
    handler: async (args, ctx) => {
      active = true;
      pi.appendEntry(SUPERVISOR_ROLE_ENTRY_TYPE, {
        active: true,
        assignedAt: Date.now(),
      });
      syncUi(ctx);
      if (ctx.hasUI) {
        ctx.ui.notify(
          "Supervisor role enabled (persisted in session; survives compaction, ACP, and resume).",
          "info",
        );
      }
      const trimmed = args?.trim();
      if (trimmed) {
        if (ctx.isIdle()) {
          pi.sendUserMessage(trimmed);
        } else {
          pi.sendUserMessage(trimmed, { deliverAs: "followUp" });
        }
      }
    },
  });

  pi.registerCommand("unassign-supervisor", {
    description: "Remove the persistent Agent Team Supervisor role from this session",
    handler: async (_args, ctx) => {
      active = false;
      pi.appendEntry(SUPERVISOR_ROLE_ENTRY_TYPE, {
        active: false,
        clearedAt: Date.now(),
      });
      syncUi(ctx);
      if (ctx.hasUI) {
        ctx.ui.notify("Supervisor role cleared for this session.", "info");
      }
    },
  });
}
