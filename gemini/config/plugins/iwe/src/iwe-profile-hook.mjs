import fs from "node:fs";
import { resolveIweProfile, resolveLocalVaultProfile } from "./iwe-profile-resolver.mjs";

async function main() {
  let stdinText = "";
  try {
    stdinText = fs.readFileSync(0, "utf8");
  } catch {
    // Ignore empty stdin.
  }

  let workspacePaths = [];
  try {
    const payload = stdinText.trim() ? JSON.parse(stdinText) : null;
    if (Array.isArray(payload?.workspacePaths)) {
      workspacePaths = payload.workspacePaths.filter(
        (p) => typeof p === "string" && p.trim(),
      );
    }
  } catch {
    // Fall back to process.cwd().
  }

  // Check every workspace root in multi-root sessions for a local vault first.
  let resolved = null;
  for (const dir of workspacePaths) {
    resolved = resolveLocalVaultProfile(dir);
    if (resolved) break;
  }
  if (!resolved) {
    resolved = await resolveIweProfile({
      cwd: workspacePaths[0] || process.cwd(),
      env: process.env,
      timeoutMs: 3500,
    });
  }

  if (!resolved?.xml) {
    process.stdout.write("{}");
    return;
  }

  process.stdout.write(
    JSON.stringify({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: resolved.xml,
          },
        },
      ],
    }),
  );
}

main().catch(() => {
  process.stdout.write("{}");
});
