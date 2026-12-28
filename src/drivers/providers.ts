import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ResolvedAgent } from "../types.js";

export interface ProviderPreset {
  id: string;
  name: string;
  baseUrl: string;
  /** Environment variable holding the API key (never embed or log key values). */
  apiKeyEnv?: string;
  defaultModel: string;
  models?: string[];
  /** Defaults to true; false for local endpoints like Ollama or LM Studio. */
  requiresApiKey?: boolean;
  supportsReasoning?: boolean;
  contextWindow?: number;
  timeoutMs?: number;
}

export const BUILTIN_PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: "openai",
    name: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    apiKeyEnv: "OPENAI_API_KEY",
    defaultModel: "gpt-4.1",
    models: ["gpt-4.1", "gpt-4.1-mini", "gpt-4.1-nano", "o3", "o4-mini"],
    requiresApiKey: true,
    supportsReasoning: true,
    contextWindow: 128_000,
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    apiKeyEnv: "OPENROUTER_API_KEY",
    defaultModel: "anthropic/claude-sonnet-4",
    models: [
      "anthropic/claude-sonnet-4",
      "openai/gpt-4.1",
      "deepseek/deepseek-r1",
      "google/gemini-2.5-pro",
    ],
    requiresApiKey: true,
    supportsReasoning: true,
    contextWindow: 200_000,
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    apiKeyEnv: "DEEPSEEK_API_KEY",
    defaultModel: "deepseek-chat",
    models: ["deepseek-chat", "deepseek-reasoner"],
    requiresApiKey: true,
    supportsReasoning: true,
    contextWindow: 64_000,
  },
  {
    id: "mistral-api",
    name: "Mistral API",
    baseUrl: "https://api.mistral.ai/v1",
    apiKeyEnv: "MISTRAL_API_KEY",
    defaultModel: "devstral-latest",
    models: ["devstral-latest", "codestral-latest", "mistral-large-latest"],
    requiresApiKey: true,
    supportsReasoning: false,
    contextWindow: 128_000,
  },
  {
    id: "groq",
    name: "Groq",
    baseUrl: "https://api.groq.com/openai/v1",
    apiKeyEnv: "GROQ_API_KEY",
    defaultModel: "llama-3.3-70b-versatile",
    models: [
      "llama-3.3-70b-versatile",
      "qwen-qwq-32b",
      "deepseek-r1-distill-llama-70b",
    ],
    requiresApiKey: true,
    supportsReasoning: true,
    contextWindow: 128_000,
  },
  {
    id: "xai",
    name: "xAI",
    baseUrl: "https://api.x.ai/v1",
    apiKeyEnv: "XAI_API_KEY",
    defaultModel: "grok-3",
    models: ["grok-3", "grok-3-mini"],
    requiresApiKey: true,
    supportsReasoning: true,
    contextWindow: 131_072,
  },
  {
    id: "together",
    name: "Together AI",
    baseUrl: "https://api.together.xyz/v1",
    apiKeyEnv: "TOGETHER_API_KEY",
    defaultModel: "meta-llama/Llama-3.3-70B-Instruct-Turbo",
    models: [
      "meta-llama/Llama-3.3-70B-Instruct-Turbo",
      "deepseek-ai/DeepSeek-R1",
    ],
    requiresApiKey: true,
    supportsReasoning: true,
    contextWindow: 128_000,
  },
  {
    id: "ollama",
    name: "Ollama (local)",
    baseUrl: "http://127.0.0.1:11434/v1",
    defaultModel: "qwen2.5-coder:7b",
    models: ["qwen2.5-coder:7b", "llama3.1:8b", "deepseek-r1:8b"],
    requiresApiKey: false,
    supportsReasoning: true,
    contextWindow: 32_768,
  },
  {
    id: "lmstudio",
    name: "LM Studio (local)",
    baseUrl: "http://127.0.0.1:1234/v1",
    defaultModel: "local-model",
    models: ["local-model"],
    requiresApiKey: false,
    supportsReasoning: false,
    contextWindow: 32_768,
  },
];

function expandHome(targetPath: string): string {
  if (targetPath === "~") return os.homedir();
  if (targetPath.startsWith("~/")) {
    return path.join(os.homedir(), targetPath.slice(2));
  }
  return targetPath;
}

function getDefaultProvidersPath(env: NodeJS.ProcessEnv = process.env): string {
  const pileHomeEnv = env.PILE_HOME?.trim();
  const pileHome = pileHomeEnv
    ? path.resolve(expandHome(pileHomeEnv))
    : path.join(os.homedir(), ".pile");
  return path.join(pileHome, "providers.json");
}

function normalizeBaseUrl(rawUrl: string): string {
  return rawUrl.trim().replace(/\/+$/, "");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateProviderPreset(raw: unknown, index: number, configPath: string): ProviderPreset | null {
  if (!isRecord(raw)) {
    process.stderr.write(
      `[pile] Ignoring invalid provider entry at index ${index} in ${configPath}: expected object\n`,
    );
    return null;
  }

  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const baseUrl = typeof raw.baseUrl === "string" ? normalizeBaseUrl(raw.baseUrl) : "";
  const defaultModel = typeof raw.defaultModel === "string" ? raw.defaultModel.trim() : "";

  if (!id || !baseUrl || !defaultModel) {
    process.stderr.write(
      `[pile] Ignoring invalid provider entry at index ${index} in ${configPath}: id, baseUrl, and defaultModel are required\n`,
    );
    return null;
  }

  const name =
    typeof raw.name === "string" && raw.name.trim().length > 0 ? raw.name.trim() : id;

  const preset: ProviderPreset = {
    id,
    name,
    baseUrl,
    defaultModel,
  };

  if (typeof raw.apiKeyEnv === "string" && raw.apiKeyEnv.trim().length > 0) {
    preset.apiKeyEnv = raw.apiKeyEnv.trim();
  }

  if (Array.isArray(raw.models)) {
    const models = raw.models
      .filter((m): m is string => typeof m === "string" && m.trim().length > 0)
      .map((m) => m.trim());
    if (models.length > 0) {
      preset.models = Array.from(new Set(models));
    }
  }

  if (typeof raw.requiresApiKey === "boolean") {
    preset.requiresApiKey = raw.requiresApiKey;
  }

  if (typeof raw.supportsReasoning === "boolean") {
    preset.supportsReasoning = raw.supportsReasoning;
  }

  if (
    typeof raw.contextWindow === "number" &&
    Number.isFinite(raw.contextWindow) &&
    raw.contextWindow > 0
  ) {
    preset.contextWindow = Math.floor(raw.contextWindow);
  }

  if (
    typeof raw.timeoutMs === "number" &&
    Number.isFinite(raw.timeoutMs) &&
    raw.timeoutMs > 0
  ) {
    preset.timeoutMs = Math.floor(raw.timeoutMs);
  }

  return preset;
}

/**
 * Load custom OpenAI-compatible providers from `~/.pile/providers.json`
 * (respecting `PILE_HOME`). Accepts either a top-level array or `{ providers: [...] }`.
 * Ignores `ENOENT` silently and warns on stderr for malformed JSON.
 */
export function loadCustomProviders(configPath?: string): ProviderPreset[] {
  const filePath = configPath ? path.resolve(expandHome(configPath)) : getDefaultProvidersPath();

  let rawText: string;
  try {
    rawText = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return [];
    }
    process.stderr.write(
      `[pile] Failed to read providers config at ${filePath}: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    process.stderr.write(
      `[pile] Malformed JSON in providers config at ${filePath}: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    return [];
  }

  let list: unknown[];
  if (Array.isArray(parsed)) {
    list = parsed;
  } else if (isRecord(parsed) && Array.isArray(parsed.providers)) {
    list = parsed.providers;
  } else {
    process.stderr.write(
      `[pile] Invalid providers config at ${filePath}: expected an array or { "providers": [...] }\n`,
    );
    return [];
  }

  const out: ProviderPreset[] = [];
  for (let i = 0; i < list.length; i++) {
    const validated = validateProviderPreset(list[i], i, filePath);
    if (validated) {
      out.push(validated);
    }
  }
  return out;
}

function hasEnvKey(env: NodeJS.ProcessEnv, keyName?: string): boolean {
  if (!keyName) return false;
  const val = env[keyName];
  return typeof val === "string" && val.trim().length > 0;
}

/**
 * Merge built-in provider presets with custom entries from `~/.pile/providers.json`
 * and resolve them into `ResolvedAgent` descriptors without ever exposing API key values.
 */
export function resolveProviderAgents(opts?: {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
}): ResolvedAgent[] {
  const env = opts?.env ?? process.env;
  const configPath = opts?.configPath ?? getDefaultProvidersPath(env);

  const merged = new Map<string, ProviderPreset>();
  for (const preset of BUILTIN_PROVIDER_PRESETS) {
    merged.set(preset.id, preset);
  }

  const customIds = new Set<string>();
  const customProviders = loadCustomProviders(configPath);
  for (const custom of customProviders) {
    merged.set(custom.id, custom);
    customIds.add(custom.id);
  }

  const resolved: ResolvedAgent[] = [];
  for (const preset of merged.values()) {
    const isCustom = customIds.has(preset.id);
    const requiresApiKey = preset.requiresApiKey ?? true;
    const keySet = hasEnvKey(env, preset.apiKeyEnv);

    const baseUrl = normalizeBaseUrl(preset.baseUrl);
    let safeUrl = baseUrl;
    try {
      const parsed = new URL(baseUrl);
      parsed.username = "";
      parsed.password = "";
      parsed.search = "";
      parsed.hash = "";
      safeUrl = parsed.toString().replace(/\/+$/, "");
    } catch {
      safeUrl = baseUrl
        .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@]+@/gi, "$1")
        .replace(/[?#].*$/, "");
    }

    let available: boolean;
    let launchHint: string;

    if (!requiresApiKey) {
      if (isCustom) {
        available = true;
        launchHint = keySet
          ? `http: ${safeUrl} (${preset.apiKeyEnv} set)`
          : `http: ${safeUrl} (no API key required)`;
      } else {
        // Keep built-in local servers off the default available list unless configured
        // in ~/.pile/providers.json so offline localhost ports don't clutter selection.
        available = false;
        launchHint = `local HTTP endpoint (${safeUrl}); configure in ~/.pile/providers.json to enable`;
      }
    } else if (keySet) {
      available = true;
      launchHint = `http: ${safeUrl} (${preset.apiKeyEnv} set)`;
    } else if (preset.apiKeyEnv) {
      available = false;
      launchHint = `set ${preset.apiKeyEnv} to enable (${safeUrl})`;
    } else {
      available = false;
      launchHint = `set apiKeyEnv or requiresApiKey: false in ~/.pile/providers.json`;
    }

    const models = preset.models
      ? Array.from(new Set([preset.defaultModel, ...preset.models]))
      : [preset.defaultModel];

    const agentEnv: Record<string, string> = {
      PILE_PROVIDER_ID: preset.id,
      PILE_PROVIDER_BASE_URL: baseUrl,
      PILE_PROVIDER_MODEL: preset.defaultModel,
      PILE_PROVIDER_MODELS: JSON.stringify(models),
    };
    if (preset.apiKeyEnv) {
      agentEnv.PILE_PROVIDER_API_KEY_ENV = preset.apiKeyEnv;
    }
    if (!requiresApiKey) {
      agentEnv.PILE_PROVIDER_REQUIRES_API_KEY = "false";
    }
    if (preset.supportsReasoning !== undefined) {
      agentEnv.PILE_PROVIDER_SUPPORTS_REASONING = preset.supportsReasoning ? "true" : "false";
    }
    if (preset.contextWindow !== undefined && preset.contextWindow > 0) {
      agentEnv.PILE_PROVIDER_CONTEXT_WINDOW = String(preset.contextWindow);
    }
    if (preset.timeoutMs !== undefined && preset.timeoutMs > 0) {
      agentEnv.PILE_PROVIDER_TIMEOUT_MS = String(preset.timeoutMs);
    }

    resolved.push({
      id: preset.id,
      name: preset.name,
      description: `${preset.name} OpenAI-compatible API (default: ${preset.defaultModel})`,
      command: "http",
      args: [baseUrl],
      env: agentEnv,
      source: "provider" as ResolvedAgent["source"],
      protocol: "openai-compat" as ResolvedAgent["protocol"],
      available,
      launchHint,
    });
  }

  return resolved;
}
