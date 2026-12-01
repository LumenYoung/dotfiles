import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const GEMINI_TOOL_CHUNKING_SECTION = "gemini_tool_chunking";

export const GEMINI_TOOL_CHUNKING_GUIDANCE = [
  "Large tool-call payloads buffer silently until the entire JSON argument closes and can stall or drop the stream.",
  "- Keep any single `write`, `edit`, or `bash` heredoc payload small (target <= 200 lines / ~8 KB per tool call).",
  "- For large artifacts (HTML/SVG pages, reports, long scripts), write a working minimal scaffold first, then fill sections incrementally with focused `edit` calls, separate files (.css/.js/.svg), or a small generator script.",
  "- Checkpoint a usable partial file on disk early instead of composing the entire artifact in one call.",
].join("\n");

export function shouldInjectGeminiToolChunking(model?: {
  provider?: string;
  id?: string;
}): boolean {
  const provider = model?.provider ?? "";
  const modelId = model?.id ?? "";
  return provider === "antigravity" || /gemini/i.test(modelId);
}

/**
 * Injects chunked tool-write guidance into the system prompt for Gemini models
 * and the Antigravity bridge provider so oversized single tool-call payloads
 * do not silently buffer past stream or ACP inactivity timeouts.
 */
export default function (pi: ExtensionAPI) {
  pi.on("before_agent_start", (event, ctx) => {
    if (shouldInjectGeminiToolChunking(ctx.model)) {
      event.systemPromptOptions.sections[GEMINI_TOOL_CHUNKING_SECTION] =
        GEMINI_TOOL_CHUNKING_GUIDANCE;
    } else {
      delete event.systemPromptOptions.sections[GEMINI_TOOL_CHUNKING_SECTION];
    }
  });
}
