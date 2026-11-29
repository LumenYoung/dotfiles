import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Injects an ELI5-by-default instruction into the system prompt only when the
 * active model is a GPT model (matched by "gpt" in the model id). Non-GPT
 * sessions (Claude, Gemini, etc.) get no extra instructions.
 */
export default function (pi: ExtensionAPI) {
  pi.on("before_agent_start", (event, ctx) => {
    const modelId = ctx.model?.id ?? "";
    if (/gpt/i.test(modelId)) {
      event.systemPromptOptions.sections.eli5_style =
        "Talk to me by default in ELI5. Go deeper if I ask.";
    } else {
      delete event.systemPromptOptions.sections.eli5_style;
    }
  });
}