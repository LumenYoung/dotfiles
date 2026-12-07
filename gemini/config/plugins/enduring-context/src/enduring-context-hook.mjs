import fs from "node:fs";
import { evaluateHookEvent } from "./enduring-context.mjs";

function parseEventArg(argv) {
  const idx = argv.indexOf("--event");
  if (idx !== -1 && argv[idx + 1]) return argv[idx + 1];
  return "PreInvocation";
}

function main() {
  let raw = "";
  try {
    raw = fs.readFileSync(0, "utf8");
  } catch {
    raw = "";
  }
  let payload = {};
  try {
    payload = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    payload = {};
  }

  const eventKind = parseEventArg(process.argv.slice(2));
  const message = evaluateHookEvent(eventKind, payload, process.env);
  if (!message) {
    process.stdout.write("{}");
    return;
  }

  process.stdout.write(
    JSON.stringify({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: message,
          },
        },
      ],
    }),
  );
}

try {
  main();
} catch {
  process.stdout.write("{}");
}
