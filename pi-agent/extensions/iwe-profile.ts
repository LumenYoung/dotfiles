import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type ResolvedIweProfile = {
  mode: "direct-fs" | "mcp";
  source: "local" | "cache" | "live";
  loadedKeys: string[];
  body: string;
  xml: string;
};

type ResolveIweProfileFn = (options?: {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}) => Promise<ResolvedIweProfile | null>;

async function loadResolver(): Promise<ResolveIweProfileFn | null> {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(homedir(), ".config", "mcp", "iwe-profile-resolver.mjs"),
    join(here, "..", "..", "mcp", "iwe-profile-resolver.mjs"),
  ];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const mod = await import(pathToFileURL(file).href);
      if (typeof mod?.resolveIweProfile === "function") {
        return mod.resolveIweProfile as ResolveIweProfileFn;
      }
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

export default function iweProfile(pi: ExtensionAPI) {
  let resolved: ResolvedIweProfile | null = null;

  pi.on("session_start", async (_event, ctx) => {
    resolved = null;
    try {
      const resolveIweProfile = await loadResolver();
      if (!resolveIweProfile) return;
      resolved = await resolveIweProfile({
        cwd: ctx?.cwd || process.cwd(),
        env: process.env,
        timeoutMs: 3500,
      });
    } catch {
      resolved = null;
    }
  });

  pi.on("before_agent_start", (event) => {
    if (resolved?.body) {
      event.systemPromptOptions.sections.iwe_kb_profile = resolved.body;
    } else {
      delete event.systemPromptOptions.sections.iwe_kb_profile;
    }
  });
}
