import assert from "node:assert/strict";
import { test } from "node:test";
import geminiContext, {
  GEMINI_TOOL_CHUNKING_GUIDANCE,
  GEMINI_TOOL_CHUNKING_SECTION,
  shouldInjectGeminiToolChunking,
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

test("matches antigravity provider and gemini model IDs across providers", () => {
  assert.equal(
    shouldInjectGeminiToolChunking({ provider: "antigravity", id: "gemini-4-neon" }),
    true,
  );
  assert.equal(
    shouldInjectGeminiToolChunking({ provider: "antigravity", id: "claude-opus-4-6" }),
    true,
  );
  assert.equal(
    shouldInjectGeminiToolChunking({
      provider: "lumeny-openrouter",
      id: "openrouter/google/gemini-4-neon",
    }),
    true,
  );
  assert.equal(
    shouldInjectGeminiToolChunking({
      provider: "google-antigravity",
      id: "gemini-4-neon-xhigh",
    }),
    true,
  );
  assert.equal(
    shouldInjectGeminiToolChunking({ provider: "lumeny-openai", id: "gpt-6.1-sol" }),
    false,
  );
  assert.equal(
    shouldInjectGeminiToolChunking({ provider: "anthropic", id: "claude-sonnet-5" }),
    false,
  );
  assert.equal(shouldInjectGeminiToolChunking(undefined), false);
});

test("before_agent_start injects section for Gemini/Antigravity and removes it on switch away", () => {
  const beforeAgentStart = setupExtension();
  assert.equal(typeof beforeAgentStart, "function");

  const event = { systemPromptOptions: { sections: {} } };

  beforeAgentStart(event, { model: { provider: "antigravity", id: "gemini-4-neon" } });
  assert.equal(
    event.systemPromptOptions.sections[GEMINI_TOOL_CHUNKING_SECTION],
    GEMINI_TOOL_CHUNKING_GUIDANCE,
  );

  beforeAgentStart(event, { model: { provider: "lumeny-openai", id: "gpt-6.1-sol" } });
  assert.equal(
    GEMINI_TOOL_CHUNKING_SECTION in event.systemPromptOptions.sections,
    false,
  );

  beforeAgentStart(event, {
    model: { provider: "lumeny-openrouter", id: "openrouter/google/gemini-4-neon" },
  });
  assert.equal(
    event.systemPromptOptions.sections[GEMINI_TOOL_CHUNKING_SECTION],
    GEMINI_TOOL_CHUNKING_GUIDANCE,
  );
});
