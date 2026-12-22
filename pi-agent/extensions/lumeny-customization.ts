import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const FALLBACK_MODEL_IDS = [
  "gpt-6.1-sol",
  "gpt-6-sol",
  "gpt-6-luna",
  "gpt-6-astra",
  "gpt-5.6-sol",
  "gpt-5.6-luna",
  "gpt-5.6-terra",
  "gpt-5.5",
  "gpt-5.4",
  "gpt-5.4-mini",
];

type RemoteModelsPayload = {
  data?: Array<{ id?: unknown; owned_by?: unknown; name?: unknown }>;
  models?: Array<{ id?: unknown; owned_by?: unknown; name?: unknown }>;
};

const DEFAULT_CONTEXT_WINDOW = 256000;

const MODEL_CONTEXT_WINDOWS: Record<string, number> = {
  "gpt-6.1-sol": 500000,
  "gpt-6-astra": 260000,
  "gpt-5.6-sol": 256000,
  "gpt-5.6-luna": 256000,
  "gpt-5.6-terra": 256000,
  "gpt-5.5": 256000,
  "gpt-5.4": 256000,
  "gpt-5.4-mini": 256000,
};

type ModelCost = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};

const ZERO_COST: ModelCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

// Official OpenAI list prices (USD per million tokens) so extensions such as
// SoL-Pi v2 model-switch can rank strong/cheap pairs and estimate savings.
const MODEL_COSTS: Record<string, ModelCost> = {
  "gpt-6-luna": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  "gpt-5.6-luna": { input: 0.2, output: 1.2, cacheRead: 0.02, cacheWrite: 0.25 },
  "gpt-6.1-terra": { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25 },
  "gpt-6-sol": { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  "gpt-6.1-sol": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "gpt-6.2-sol": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "gpt-5.6-terra": { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2.5 },
  "gpt-5.6-sol": { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 },
  "gpt-6.2-astra": { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
  "gpt-6.3-astra": { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
  "gpt-6-astra": { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
};

const MODEL_MAX_TOKENS: Record<string, number> = {
  // OpenRouter checks available credits against the requested output budget.
  "openrouter/google/gemini-4-neon": 65536,
  "gpt-5.6-sol": 32768,
  "gpt-5.6-luna": 32768,
  "gpt-5.6-terra": 32768,
  "gpt-5.5": 32768,
  "gpt-5.4": 32768,
  "gpt-5.4-mini": 32768,
};

function configuredModelIds(): string[] | null {
  const raw = process.env.LUMENY_OPENAI_MODEL_IDS?.trim();
  if (!raw) return null;
  return raw
    .split(/[\s,]+/)
    .map((id) => id.trim())
    .filter(Boolean);
}

function isOpenAIModelId(id: string): boolean {
  if (id.startsWith("gpt-image-")) return false;
  return id.startsWith("gpt-") || id.startsWith("codex-");
}

function isTruthyEnv(value: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes((value ?? "").trim().toLowerCase());
}

function uniqueModelIds(ids: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

async function discoverModelIds(baseUrl: string, apiKey: string) {
  const modelsUrl = `${baseUrl.replace(/\/+$/, "")}/models`;
  const timeoutMs = Number(process.env.LUMENY_OPENAI_MODEL_DISCOVERY_TIMEOUT_MS ?? "5000");
  const response = await fetch(modelsUrl, {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 5000),
  });

  if (!response.ok) {
    throw new Error(`GET ${modelsUrl} failed with HTTP ${response.status}`);
  }

  const payload = (await response.json()) as RemoteModelsPayload;
  const entries = payload.data ?? payload.models ?? [];
  const modelIds = new Set<string>();
  const antigravityIds = new Set<string>();
  for (const model of entries) {
    const id = typeof model.id === "string" ? model.id.trim() : "";
    if (!id) continue;
    if (model.owned_by === "antigravity") antigravityIds.add(id);
    else if (isOpenAIModelId(id) || id.startsWith("openrouter/") || id.startsWith("mythor/")) modelIds.add(id);
  }
  return { modelIds: [...modelIds], antigravityIds: [...antigravityIds] };
}

function modelName(id: string): string {
  return id
    .split("-")
    .map((part) => {
      const upper = part.toUpperCase();
      if (["GPT", "API"].includes(upper)) return upper;
      if (["opus", "sonnet", "haiku"].includes(part)) return part.charAt(0).toUpperCase() + part.slice(1);
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join("-")
    .replace("Mini", "Mini");
}

function antigravityModelMetadata(id: string): {
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
} {
  if (/^gemini-3\.\d+-flash-lite\b/.test(id)) {
    return { contextWindow: 1_048_576, maxTokens: 65_535, reasoning: true };
  }
  if (id.startsWith("gemini-")) {
    return { contextWindow: 1_048_576, maxTokens: 65_536, reasoning: true };
  }
  if (/^claude-(?:opus|sonnet)-5\b/.test(id)) {
    return { contextWindow: 1_000_000, maxTokens: 128_000, reasoning: true };
  }
  if (id.startsWith("claude-")) {
    return { contextWindow: 200_000, maxTokens: 64_000, reasoning: true };
  }
  if (id.startsWith("gpt-oss-120b")) {
    return { contextWindow: 114_000, maxTokens: 32_768, reasoning: false };
  }
  return {
    contextWindow: 32_768,
    maxTokens: 4_096,
    reasoning: /-(high|xhigh|medium|thinking)$/.test(id),
  };
}

export default async function lumenyCustomization(pi: ExtensionAPI) {
  const baseUrl = process.env.LUMENY_OPENAI_BASE_URL?.trim();
  const apiKey = process.env.LUMENY_OPENAI_API_KEY?.trim();
  if (!baseUrl) {
    console.warn("[lumeny-customization] LUMENY_OPENAI_BASE_URL is not set; leaving Lumeny providers unregistered.");
    return;
  }
  if (!apiKey) {
    console.warn("[lumeny-customization] LUMENY_OPENAI_API_KEY is not set; leaving Lumeny providers unregistered.");
    return;
  }

  let modelIds = configuredModelIds();
  let antigravityIds: string[] = [];
  if (!modelIds) {
    if (isTruthyEnv(process.env.PI_OFFLINE)) {
      modelIds = FALLBACK_MODEL_IDS;
    } else {
      try {
        ({ modelIds, antigravityIds } = await discoverModelIds(baseUrl, apiKey));
        if (modelIds.length === 0 && antigravityIds.length === 0) {
          console.warn("[lumeny-customization] Remote /models returned no supported models; using fallback model list.");
          modelIds = FALLBACK_MODEL_IDS;
        }
      } catch (error) {
        console.warn(
          `[lumeny-customization] Failed to discover models from CLIProxyAPI; using fallback model list: ${error instanceof Error ? error.message : String(error)}`,
        );
        modelIds = FALLBACK_MODEL_IDS;
      }
    }
  }
  const openaiIds = uniqueModelIds(modelIds.filter(isOpenAIModelId));

  pi.registerProvider("lumeny-openai", {
    name: "Lumeny OpenAI",
    baseUrl,
    api: "openai-responses",
    apiKey,
    models: openaiIds.map((id) => ({
      id,
      // Send strict: false for ordinary tools so this route preserves optional arguments.
      ...(id === "gpt-6.2-astra" || id === "gpt-6.3-astra" ? { compat: { supportsStrictMode: true } } : {}),
      name: modelName(id),
      reasoning: true,
      input: ["text", "image"] as ("text" | "image")[],
      contextWindow: MODEL_CONTEXT_WINDOWS[id] ?? DEFAULT_CONTEXT_WINDOW,
      maxTokens: MODEL_MAX_TOKENS[id] ?? 32768,
      cost: MODEL_COSTS[id] ?? ZERO_COST,
      thinkingLevelMap: {
        minimal: "low",
        low: "low",
        medium: "medium",
        high: "high",
        xhigh: "high",
      },
    })),
  });

  if (antigravityIds.length > 0) {
    pi.registerProvider("google-antigravity", {
      name: "Google Antigravity (via CPA)",
      baseUrl,
      apiKey,
      api: "openai-completions",
      models: antigravityIds.map((id) => ({
        id,
        name: id,
        ...antigravityModelMetadata(id),
        input: id.startsWith("gemini-") || id.startsWith("claude-") ? ["text", "image"] : ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        compat: { supportsStore: false, supportsDeveloperRole: false, maxTokensField: "max_tokens" },
      })),
    });
  }

  const mythorIds = uniqueModelIds(modelIds.filter((id) => id.startsWith("mythor/")));
  if (mythorIds.length > 0) {
    pi.registerProvider("lumeny-mythor", {
      name: "Lumeny MyThor",
      baseUrl,
      apiKey,
      api: "openai-completions",
      models: mythorIds.map((id) => {
        // CPA's /v1/models lists IDs only. These capabilities are from its Gemini catalog.
        const isQwen4 = id === "mythor/qwen4-35b-a3b-fp8";
        return {
          id,
          name: id,
          contextWindow: isQwen4 ? 262144 : 32768,
          input: isQwen4 ? ["text", "image"] : ["text"],
          maxTokens: 4096,
          reasoning: false,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          compat: { supportsStore: false, supportsDeveloperRole: false, maxTokensField: "max_tokens" },
        };
      }),
    });
  }

  const openRouterIds = uniqueModelIds(modelIds.filter((id) => id.startsWith("openrouter/")));
  if (openRouterIds.length > 0) {
    pi.registerProvider("lumeny-openrouter", {
      name: "Lumeny OpenRouter",
      baseUrl,
      api: "openai-completions",
      apiKey,
      models: await openRouterModels(openRouterIds),
    });
  }
}

// Per-model OpenRouter provider routing overrides (keyed by upstream OpenRouter ID).
// `order` prefers the listed tier/provider first and falls back to unlisted standard
// endpoints automatically on capacity errors (OpenRouter's default allow_fallbacks=true).
const OPENROUTER_MODEL_ROUTING: Record<string, { order: string[] }> = {
  "google/gemini-4-neon": { order: ["google-ai-studio/flex"] },
};

type OpenRouterCatalogModel = {
  id: string;
  name?: string;
  context_length?: number;
  top_provider?: { max_completion_tokens?: number | null };
  architecture?: { input_modalities?: string[] };
  supported_parameters?: string[];
  pricing?: Record<string, string>;
};

async function openRouterModels(ids: string[]) {
  let catalog: OpenRouterCatalogModel[] = [];
  if (!isTruthyEnv(process.env.PI_OFFLINE)) {
    try {
      // CPA lists routable IDs, but omits model limits. Public metadata needs no key.
      const response = await fetch("https://openrouter.ai/api/v1/models", {
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload = await response.json();
      if (!Array.isArray(payload.data)) throw new Error("Missing model data array");
      catalog = payload.data;
    } catch {
      console.warn("[lumeny-customization] OpenRouter metadata unavailable; using conservative limits for CPA OpenRouter models.");
    }
  }
  const byId = new Map(catalog.filter((m) => m && typeof m.id === "string").map((m) => [m.id, m]));
  return ids.map((id) => {
    const upstreamId = id.slice("openrouter/".length);
    const metadata = byId.get(upstreamId);
    const contextWindow = positiveInteger(metadata?.context_length, 32768);
    const input: ("text" | "image")[] = ["text"];
    if (Array.isArray(metadata?.architecture?.input_modalities) && metadata.architecture.input_modalities.includes("image")) {
      input.push("image");
    }
    const routing = OPENROUTER_MODEL_ROUTING[upstreamId];
    return {
      id,
      name: typeof metadata?.name === "string" && metadata.name.trim() ? metadata.name : upstreamId,
      reasoning: Array.isArray(metadata?.supported_parameters) && metadata.supported_parameters.includes("reasoning"),
      input,
      contextWindow,
      maxTokens: Math.min(
        positiveInteger(metadata?.top_provider?.max_completion_tokens, 4096),
        contextWindow,
        MODEL_MAX_TOKENS[id] ?? Infinity,
      ),
      cost: {
        input: pricePerMillion(metadata?.pricing?.prompt),
        output: pricePerMillion(metadata?.pricing?.completion),
        cacheRead: pricePerMillion(metadata?.pricing?.input_cache_read ?? metadata?.pricing?.prompt),
        cacheWrite: pricePerMillion(metadata?.pricing?.input_cache_write ?? metadata?.pricing?.prompt),
      },
      // The CPA hostname/provider name cannot trigger Pi's OpenRouter auto-detection.
      compat: {
        supportsStore: false,
        supportsDeveloperRole: false,
        maxTokensField: "max_tokens" as const,
        thinkingFormat: "openrouter" as const,
        ...(upstreamId.startsWith("anthropic/") ? { cacheControlFormat: "anthropic" as const } : {}),
        ...(routing ? { openRouterRouting: routing } : {}),
      },
    };
  });
}

function positiveInteger(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
}

function pricePerMillion(value: string | undefined): number {
  const price = Number(value);
  return Number.isFinite(price) && price >= 0 ? price * 1_000_000 : 0;
}
