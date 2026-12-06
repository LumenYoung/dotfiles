import { execFile } from "node:child_process";
import fs from "node:fs";
import { buildHerdrInstructions, detectHerdrContext } from "./herdr-context.mjs";

function execProbe(command, args, options) {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        timeout: options.timeout,
        maxBuffer: options.maxBuffer,
      },
      (err, stdout) => {
        if (err) {
          resolve({
            code: typeof err.code === "number" ? err.code : 1,
            stdout: stdout || "",
            killed: Boolean(err.killed),
          });
          return;
        }
        resolve({ code: 0, stdout: stdout || "", killed: false });
      },
    );
  });
}

async function main() {
  // Drain stdin cleanly so the parent never gets EPIPE.
  try {
    fs.readFileSync(0, "utf8");
  } catch {
    // ignore
  }

  const context = await detectHerdrContext(process.env, execProbe);
  const instructions = buildHerdrInstructions(context);
  if (!instructions) {
    process.stdout.write("{}");
    return;
  }

  process.stdout.write(
    JSON.stringify({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: `<herdr_environment>\n${instructions}\n</herdr_environment>`,
          },
        },
      ],
    }),
  );
}

main().catch(() => {
  process.stdout.write("{}");
});
