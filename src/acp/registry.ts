import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  AgentProtocol,
  CustomAgentConfig,
  RegistryAgent,
  ResolvedAgent,
} from "../types.js";
import { resolveProviderAgents } from "../drivers/providers.js";

export const ACP_REGISTRY_URL =
  "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";

export function getPileHome(): string {
  const envDir = process.env.PILE_HOME?.trim();
  if (envDir) return path.resolve(expandHome(envDir));
  return path.join(os.homedir(), ".pile");
}

export const DEFAULT_REGISTRY_PATH = path.join(getPileHome(), "registry.json");

export const T3_FALLBACK_REGISTRY_PATH = path.join(
  os.homedir(),
  ".t3",
  "caches",
  "acp-registry",
  "registry.json",
);

export const DEFAULT_CUSTOM_AGENTS_PATH = path.join(
  getPileHome(),
  "agents.json",
);

const DEFAULT_REFRESH_TIMEOUT_MS = 10_000;
const DEFAULT_REFRESH_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB

const AGENT_ALIASES: Record<string, string> = {
  vibe: "mistral-vibe",
  mistral: "mistral-vibe",
  "vibe-acp": "mistral-vibe",
  claude: "claude-acp",
  "claude-agent-acp": "claude-acp",
  codex: "codex-acp",
  "gemini-cli": "gemini",
  pi: "pi-acp",
  antigravity: "antigravity-acp",
  agy: "antigravity-acp",
  openrouter: "openrouter",
  deepseek: "deepseek",
  openai: "openai",
  groq: "groq",
  ollama: "ollama",
  lmstudio: "lmstudio",
  "lm-studio": "lmstudio",
  xai: "xai",
  grok: "xai",
  together: "together",
  "mistral-api": "mistral-api",
};

const DEFAULT_PRIORITY_ORDER = [
  "claude-acp",
  "codex-acp",
  "mistral-vibe",
  "vibe-acp",
  "antigravity-acp",
  "gemini",
  "pi-acp",
];

interface NativeDriverSpec {
  binary: string;
  protocol: AgentProtocol;
  args: string[];
  hint: (binPath: string) => string;
}

interface KnownAgentSpec {
  id: string;
  name: string;
  description: string;
  binaries: string[];
  binaryArgs?: string[];
  nativeDriver?: NativeDriverSpec;
  fallbackNpxPackage?: string;
}

const CLAUDE_NATIVE_ARGS = [
  "-p",
  "--input-format",
  "stream-json",
  "--output-format",
  "stream-json",
  "--verbose",
  "--include-partial-messages",
  "--permission-prompt-tool",
  "stdio",
];

const CODEX_NATIVE_ARGS = ["app-server", "--listen", "stdio://"];

const KNOWN_AGENTS: Record<string, KnownAgentSpec> = {
  "mistral-vibe": {
    id: "mistral-vibe",
    name: "Mistral Vibe",
    description: "Mistral's open-source coding assistant",
    binaries: ["vibe-acp"],
  },
  "vibe-acp": {
    id: "vibe-acp",
    name: "Mistral Vibe",
    description: "Mistral's open-source coding assistant",
    binaries: ["vibe-acp"],
  },
  "pi-acp": {
    id: "pi-acp",
    name: "pi ACP",
    description: "ACP adapter for pi coding agent",
    binaries: ["pi-acp"],
    fallbackNpxPackage: "pi-acp",
  },
  "claude-acp": {
    id: "claude-acp",
    name: "Claude Agent",
    description: "Anthropic's Claude Code (native stream-json or ACP wrapper)",
    binaries: ["claude-agent-acp"],
    nativeDriver: {
      binary: "claude",
      protocol: "claude-stream-json",
      args: CLAUDE_NATIVE_ARGS,
      hint: (binPath) => `native: ${binPath} (stream-json)`,
    },
  },
  "codex-acp": {
    id: "codex-acp",
    name: "Codex",
    description: "OpenAI's Codex (native app-server or ACP adapter)",
    binaries: ["codex-acp"],
    nativeDriver: {
      binary: "codex",
      protocol: "codex-app-server",
      args: CODEX_NATIVE_ARGS,
      hint: (binPath) => `native: ${binPath} app-server --listen stdio://`,
    },
  },
  gemini: {
    id: "gemini",
    name: "Gemini CLI",
    description: "Google's official CLI for Gemini",
    binaries: ["gemini"],
    binaryArgs: ["--acp"],
  },
  "antigravity-acp": {
    id: "antigravity-acp",
    name: "Google Antigravity",
    description: "Google's AI coding agent",
    binaries: ["antigravity", "antigravity-acp", "agy"],
    binaryArgs: ["acp", "--process-per-session"],
  },
};

function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

function getPlatformKey(): string {
  const platform =
    process.platform === "win32"
      ? "windows"
      : process.platform === "darwin"
        ? "darwin"
        : "linux";
  const arch =
    process.arch === "arm64"
      ? "aarch64"
      : process.arch === "x64"
        ? "x86_64"
        : process.arch;
  return `${platform}-${arch}`;
}

function getPlatformKeys(): string[] {
  const primary = getPlatformKey();
  if (process.platform === "linux" && !primary.endsWith("-musl")) {
    return [primary, `${primary}-musl`];
  }
  return [primary];
}

function getSearchDirs(envPath?: string): string[] {
  const rawPath = envPath !== undefined ? envPath : (process.env.PATH ?? "");
  const dirs = rawPath
    .split(path.delimiter)
    .map((d) => d.trim())
    .filter(Boolean)
    .map((d) => expandHome(d));

  // Only augment with ~/.local/bin when caller didn't override envPath.
  if (envPath === undefined) {
    const localBin = path.join(os.homedir(), ".local", "bin");
    if (!dirs.includes(localBin)) {
      dirs.push(localBin);
    }
  }

  return [...new Set(dirs)];
}

function isExecutable(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform !== "win32") {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function findExecutable(name: string, searchDirs: string[]): string | undefined {
  if (!name) return undefined;
  const candidateNames =
    process.platform === "win32" && !path.extname(name)
      ? [name, `${name}.exe`, `${name}.cmd`, `${name}.bat`]
      : [name];

  for (const dir of searchDirs) {
    for (const candidateName of candidateNames) {
      const fullPath = path.join(dir, candidateName);
      if (isExecutable(fullPath)) {
        return fullPath;
      }
    }
  }
  return undefined;
}

function hasPathSeparator(command: string): boolean {
  return command.includes("/") || command.includes("\\");
}

function quoteCmdArg(arg: string): string {
  if (/[\r\n\0%]/.test(arg)) {
    throw new Error(
      `Refusing to pass unsafe character (CR/LF/NUL/%) to Windows cmd.exe shim: ${JSON.stringify(arg)}`,
    );
  }
  if (arg.length === 0) return '""';
  // Only quote when needed. Inside double quotes cmd.exe treats ()&|<>^ literally,
  // so do NOT caret-escape inside quotes (which corrupts paths like "Program Files (x86)").
  if (!/[\s()"^&|<>!]/.test(arg)) {
    return arg;
  }
  const inner = arg
    .replace(/(\\*)"/g, '$1$1""')
    .replace(/(\\+)$/, "$1$1");
  return `"${inner}"`;
}

/**
 * Resolve a spawn invocation safely without `shell: true`.
 * On Windows, `.cmd`/`.bat` shims are invoked through `cmd.exe /d /s /c`
 * with `windowsVerbatimArguments: true`.
 */
export function resolveSpawnCommand(
  command: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[]; shell: false; windowsVerbatimArguments?: boolean } {
  if (platform === "win32" && /\.(cmd|bat)$/i.test(command)) {
    const cmdLine = [quoteCmdArg(command), ...args.map(quoteCmdArg)].join(" ");
    return {
      command: process.env.ComSpec || "cmd.exe",
      args: ["/d", "/s", "/c", `"${cmdLine}"`],
      shell: false,
      windowsVerbatimArguments: true,
    };
  }
  return { command, args: [...args], shell: false };
}

function describeShape(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return `array(len=${value.length})`;
  if (typeof value === "object") {
    const keys = Object.keys(value as Record<string, unknown>);
    const shown = keys.slice(0, 5).join(", ");
    const extra = keys.length > 5 ? ", ..." : "";
    return `object{${shown}${extra}}`;
  }
  return typeof value;
}

function readJsonFile(filePath: string): unknown {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    return JSON.parse(raw) as unknown;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`Warning: failed to load ${filePath}: ${msg}\n`);
    }
    return undefined;
  }
}

function isValidRegistryAgent(entry: unknown): entry is RegistryAgent {
  return (
    typeof entry === "object" &&
    entry !== null &&
    typeof (entry as RegistryAgent).id === "string" &&
    (entry as RegistryAgent).id.length > 0 &&
    typeof (entry as RegistryAgent).name === "string"
  );
}

function extractRegistryList(data: unknown): unknown[] | undefined {
  if (Array.isArray(data)) {
    return data;
  }
  if (
    typeof data === "object" &&
    data !== null &&
    Array.isArray((data as { agents?: unknown }).agents)
  ) {
    return (data as { agents: unknown[] }).agents;
  }
  return undefined;
}

export function loadRegistry(registryPath?: string): RegistryAgent[] {
  let targetPath: string;
  if (registryPath !== undefined) {
    targetPath = expandHome(registryPath);
  } else {
    const primaryPath = path.join(getPileHome(), "registry.json");
    if (fs.existsSync(primaryPath)) {
      targetPath = primaryPath;
    } else if (fs.existsSync(T3_FALLBACK_REGISTRY_PATH)) {
      targetPath = T3_FALLBACK_REGISTRY_PATH;
    } else {
      return [];
    }
  }

  const data = readJsonFile(targetPath);
  if (!data) return [];

  const list = extractRegistryList(data);
  if (!list) return [];

  return list.filter(isValidRegistryAgent);
}

export async function refreshRegistry(opts?: {
  url?: string;
  targetPath?: string;
  timeoutMs?: number;
  maxBytes?: number;
}): Promise<{ path: string; count: number }> {
  const url = opts?.url ?? ACP_REGISTRY_URL;
  const targetPath = path.resolve(
    expandHome(opts?.targetPath ?? path.join(getPileHome(), "registry.json")),
  );
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_REFRESH_TIMEOUT_MS;
  const maxBytes = opts?.maxBytes ?? DEFAULT_REFRESH_MAX_BYTES;

  const res = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch ACP registry from ${url}: HTTP ${res.status} ${res.statusText}`);
  }

  const contentLengthHeader = res.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new Error(
        `ACP registry response exceeds maximum size (${contentLength} > ${maxBytes} bytes)`,
      );
    }
  }

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  if (res.body) {
    const reader = res.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(
            `ACP registry response exceeds maximum size (> ${maxBytes} bytes)`,
          );
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
  } else {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new Error(
        `ACP registry response exceeds maximum size (${buf.byteLength} > ${maxBytes} bytes)`,
      );
    }
    totalBytes = buf.byteLength;
    chunks.push(buf);
  }

  const rawText = Buffer.concat(chunks, totalBytes).toString("utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText) as unknown;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`ACP registry response is not valid JSON: ${msg}`);
  }

  const list = extractRegistryList(parsed);
  if (!list) {
    throw new Error(
      "ACP registry response must be a JSON array or an object with an 'agents' array",
    );
  }

  const invalidIndex = list.findIndex((entry) => !isValidRegistryAgent(entry));
  if (invalidIndex !== -1) {
    throw new Error(
      `ACP registry entry at index ${invalidIndex} is missing a valid 'id' or 'name'`,
    );
  }

  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  try {
    fs.writeFileSync(tmpPath, rawText, "utf8");
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failures.
    }
    throw err;
  }

  return { path: targetPath, count: list.length };
}

export function loadCustomAgents(configPath?: string): CustomAgentConfig[] {
  const resolvedPath =
    configPath !== undefined
      ? configPath
      : path.join(getPileHome(), "agents.json");
  const fullPath = expandHome(resolvedPath);
  const data = readJsonFile(fullPath);
  if (data === undefined) return [];

  const list = extractRegistryList(data);
  if (!list) {
    process.stderr.write(
      `Warning: ${fullPath} must be a JSON array or an object with an 'agents' array (got ${describeShape(data)})\n`,
    );
    return [];
  }

  const out: CustomAgentConfig[] = [];
  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    const valid =
      typeof entry === "object" &&
      entry !== null &&
      typeof (entry as CustomAgentConfig).id === "string" &&
      (entry as CustomAgentConfig).id.length > 0 &&
      typeof (entry as CustomAgentConfig).command === "string" &&
      (entry as CustomAgentConfig).command.length > 0;
    if (!valid) {
      process.stderr.write(
        `Warning: ignoring invalid custom agent entry at index ${i} in ${fullPath}: expected object with non-empty string 'id' and 'command' (got ${describeShape(entry)})\n`,
      );
      continue;
    }
    const cfg = entry as CustomAgentConfig;
    const aliasTarget = AGENT_ALIASES[cfg.id.toLowerCase()];
    if (aliasTarget && aliasTarget !== cfg.id.toLowerCase()) {
      process.stderr.write(
        `Warning: custom agent id "${cfg.id}" in ${fullPath} shadows built-in alias for "${aliasTarget}"\n`,
      );
    }
    out.push(cfg);
  }
  return out;
}

function resolveBinarySpec(
  entry: RegistryAgent,
  platformKeys: string[],
): { archive?: string; cmd?: string; args?: string[]; env?: Record<string, string> } | undefined {
  const binaries = entry.distribution?.binary;
  if (!binaries) return undefined;
  for (const key of platformKeys) {
    if (binaries[key]) {
      return binaries[key];
    }
  }
  return undefined;
}

function resolveRegistryAgent(
  entry: RegistryAgent,
  searchDirs: string[],
  platformKeys: string[],
  npxPath: string | undefined,
  uvxPath: string | undefined,
): ResolvedAgent {
  const known = KNOWN_AGENTS[entry.id];
  const binSpec = resolveBinarySpec(entry, platformKeys);
  const npxSpec = entry.distribution?.npx;
  const uvxSpec = entry.distribution?.uvx;

  // 0. Prefer native protocol drivers (e.g. codex app-server, claude stream-json) when local CLI exists.
  const registryVersionLabel = entry.version ? `reg ${entry.version}` : undefined;
  if (known?.nativeDriver) {
    const nativePath = findExecutable(known.nativeDriver.binary, searchDirs);
    if (nativePath) {
      return {
        id: entry.id,
        name: entry.name,
        version: registryVersionLabel,
        description: entry.description,
        command: nativePath,
        args: [...known.nativeDriver.args],
        source: "local",
        protocol: known.nativeDriver.protocol,
        available: true,
        launchHint: known.nativeDriver.hint(nativePath),
      };
    }
  }

  // 1. Check known local binary candidates first.
  if (known) {
    for (const binName of known.binaries) {
      const binPath = findExecutable(binName, searchDirs);
      if (binPath) {
        const args = known.binaryArgs ?? binSpec?.args ?? npxSpec?.args ?? [];
        return {
          id: entry.id,
          name: entry.name,
          version: registryVersionLabel,
          description: entry.description,
          command: binPath,
          args: [...args],
          env: binSpec?.env ? { ...binSpec.env } : undefined,
          source: "local",
          available: true,
          launchHint: `local: ${binPath}${args.length ? ` ${args.join(" ")}` : ""}`,
        };
      }
    }
  }

  // 2. Check registry binary entry matching the current platform on PATH.
  if (binSpec?.cmd) {
    const cleanName = path.basename(binSpec.cmd.replace(/^\.\//, ""));
    const binPath = findExecutable(cleanName, searchDirs);
    if (binPath) {
      const args = binSpec.args ?? [];
      return {
        id: entry.id,
        name: entry.name,
        version: registryVersionLabel,
        description: entry.description,
        command: binPath,
        args: [...args],
        env: binSpec.env ? { ...binSpec.env } : undefined,
        source: "local",
        available: true,
        launchHint: `local: ${binPath}${args.length ? ` ${args.join(" ")}` : ""}`,
      };
    }
  }

  // 3. Check npx distribution (or known fallback npx package like pi-acp).
  const effectiveNpx =
    npxSpec ??
    (known?.fallbackNpxPackage ? { package: known.fallbackNpxPackage } : undefined);
  if (effectiveNpx && npxPath) {
    const args = ["-y", effectiveNpx.package, ...(effectiveNpx.args ?? [])];
    const hintBase = `npx -y ${effectiveNpx.package}${effectiveNpx.args?.length ? ` ${effectiveNpx.args.join(" ")}` : ""} (may download on first run)`;
    return {
      id: entry.id,
      name: entry.name,
      version: entry.version,
      description: entry.description,
      command: npxPath,
      args,
      env: effectiveNpx.env ? { ...effectiveNpx.env } : undefined,
      source: "registry",
      available: true,
      launchHint: hintBase,
    };
  }

  // 4. Check uvx distribution.
  if (uvxSpec && uvxPath) {
    const args = [uvxSpec.package, ...(uvxSpec.args ?? [])];
    const hint = `uvx ${uvxSpec.package}${uvxSpec.args?.length ? ` ${uvxSpec.args.join(" ")}` : ""} (may download on first run)`;
    return {
      id: entry.id,
      name: entry.name,
      version: entry.version,
      description: entry.description,
      command: uvxPath,
      args,
      env: uvxSpec.env ? { ...uvxSpec.env } : undefined,
      source: "registry",
      available: true,
      launchHint: hint,
    };
  }

  // 5. Unavailable — pick best command/args stub and descriptive reason.
  let command = known?.binaries[0] ?? entry.id;
  let args: string[] = known?.binaryArgs ? [...known.binaryArgs] : [];
  let launchHint: string;

  if (effectiveNpx) {
    command = "npx";
    args = ["-y", effectiveNpx.package, ...(effectiveNpx.args ?? [])];
    launchHint = `requires npx on PATH (${effectiveNpx.package})`;
  } else if (uvxSpec) {
    command = "uvx";
    args = [uvxSpec.package, ...(uvxSpec.args ?? [])];
    launchHint = `requires uvx on PATH (${uvxSpec.package})`;
  } else if (binSpec?.cmd) {
    command = path.basename(binSpec.cmd.replace(/^\.\//, ""));
    args = binSpec.args ? [...binSpec.args] : [];
    launchHint = `${command} not found on PATH`;
  } else {
    launchHint = "no supported binary or runner found";
  }

  const refUrl =
    (typeof entry.repository === "string" && entry.repository.trim()) ||
    (typeof (entry as RegistryAgent & { website?: string }).website === "string" &&
      (entry as RegistryAgent & { website?: string }).website!.trim()) ||
    "";
  if (refUrl) {
    launchHint = `${launchHint} — ${refUrl}`;
  }

  return {
    id: entry.id,
    name: entry.name,
    version: entry.version,
    description: entry.description,
    command,
    args,
    source: "registry",
    available: false,
    launchHint,
  };
}

function resolveCustomAgent(
  custom: CustomAgentConfig,
  searchDirs: string[],
  existing?: ResolvedAgent,
): ResolvedAgent {
  const expanded = expandHome(custom.command);
  let resolvedPath: string | undefined;

  if (hasPathSeparator(custom.command)) {
    const absPath = path.resolve(expanded);
    if (isExecutable(absPath)) {
      resolvedPath = absPath;
    }
  } else {
    resolvedPath = findExecutable(custom.command, searchDirs);
  }

  const args = custom.args ? [...custom.args] : [];
  const available = Boolean(resolvedPath);
  const command = resolvedPath ?? expanded;
  const launchHint = available
    ? `custom: ${command}${args.length ? ` ${args.join(" ")}` : ""}`
    : `custom command not found (${custom.command})`;

  const env =
    existing?.env || custom.env
      ? { ...existing?.env, ...custom.env }
      : undefined;

  return {
    id: custom.id,
    name: custom.name ?? existing?.name ?? custom.id,
    version: undefined,
    description: custom.description ?? existing?.description,
    command,
    args,
    env,
    source: "custom",
    ...(custom.protocol ? { protocol: custom.protocol } : {}),
    available,
    launchHint,
  };
}

function sortTier(agent: ResolvedAgent): number {
  if (!agent.available) return 4;
  if (agent.source === "local") return 0;
  if (agent.source === "provider") return 1;
  if (agent.source === "custom") return 2;
  return 3;
}

export function resolveAgents(opts?: {
  registryPath?: string;
  customConfigPath?: string;
  envPath?: string;
}): ResolvedAgent[] {
  const searchDirs = getSearchDirs(opts?.envPath);
  const platformKeys = getPlatformKeys();
  const npxPath = findExecutable("npx", searchDirs);
  const uvxPath = findExecutable("uvx", searchDirs);

  const registryEntries = loadRegistry(opts?.registryPath);
  const resolvedMap = new Map<string, ResolvedAgent>();

  for (const entry of registryEntries) {
    resolvedMap.set(
      entry.id,
      resolveRegistryAgent(entry, searchDirs, platformKeys, npxPath, uvxPath),
    );
  }

  // Synthesize known agents that are absent from the registry when a local binary exists
  // (or a known fallback npx package like pi-acp is runnable via npx).
  for (const known of Object.values(KNOWN_AGENTS)) {
    if (known.id === "vibe-acp") continue; // canonical id is mistral-vibe
    if (resolvedMap.has(known.id)) continue;
    const candidate = resolveRegistryAgent(
      { id: known.id, name: known.name, description: known.description },
      searchDirs,
      platformKeys,
      npxPath,
      uvxPath,
    );
    if (
      candidate.available &&
      (candidate.source === "local" || Boolean(known.fallbackNpxPackage))
    ) {
      resolvedMap.set(known.id, candidate);
    }
  }

  // Merge OpenAI-compatible HTTP provider agents (env keys + ~/.pile/providers.json).
  for (const provider of resolveProviderAgents()) {
    resolvedMap.set(provider.id, provider);
  }

  // Merge custom agents, giving them precedence over same-id registry/provider entries.
  const customEntries = loadCustomAgents(opts?.customConfigPath);
  for (const custom of customEntries) {
    resolvedMap.set(
      custom.id,
      resolveCustomAgent(custom, searchDirs, resolvedMap.get(custom.id)),
    );
  }

  return [...resolvedMap.values()].sort((a, b) => {
    const tierDiff = sortTier(a) - sortTier(b);
    if (tierDiff !== 0) return tierDiff;
    return a.id.localeCompare(b.id);
  });
}

export function findAgent(
  idOrAlias: string,
  agents?: ResolvedAgent[],
): ResolvedAgent | undefined {
  const list = agents ?? resolveAgents();
  const query = idOrAlias.trim().toLowerCase();
  if (!query) return undefined;

  // 1. Exact ID match first (case-insensitive).
  const exact = list.find((a) => a.id.toLowerCase() === query);
  if (exact) return exact;

  // 2. Alias lookup.
  const aliasTarget = AGENT_ALIASES[query];
  if (aliasTarget) {
    const aliased = list.find((a) => a.id.toLowerCase() === aliasTarget);
    if (aliased) return aliased;
    if (aliasTarget === "mistral-vibe") {
      const vibeAcp = list.find((a) => a.id.toLowerCase() === "vibe-acp");
      if (vibeAcp) return vibeAcp;
    }
  }

  // 3. Exact display name match (case-insensitive).
  return list.find((a) => a.name.toLowerCase() === query);
}

export function pickDefaultAgent(agents: ResolvedAgent[]): ResolvedAgent | undefined {
  for (const id of DEFAULT_PRIORITY_ORDER) {
    const match = agents.find((a) => a.available && a.source === "local" && a.id === id);
    if (match) return match;
  }

  for (const id of DEFAULT_PRIORITY_ORDER) {
    const match = agents.find((a) => a.available && a.id === id);
    if (match) return match;
  }

  return agents.find((a) => a.available);
}

export function formatAgentTable(agents: ResolvedAgent[]): string {
  if (agents.length === 0) return "No agents found.";

  const rows = agents.map((a) => ({
    status: a.available ? "✓" : "✗",
    id: a.id,
    name: a.name,
    source: a.source,
    version: a.version ?? "-",
    hint: a.launchHint,
  }));

  const headers = {
    status: " ",
    id: "ID",
    name: "NAME",
    source: "SOURCE",
    version: "VERSION",
    hint: "LAUNCH",
  };

  const idW = Math.max(headers.id.length, ...rows.map((r) => r.id.length));
  const nameW = Math.max(headers.name.length, ...rows.map((r) => r.name.length));
  const srcW = Math.max(headers.source.length, ...rows.map((r) => r.source.length));
  const verW = Math.max(headers.version.length, ...rows.map((r) => r.version.length));

  const formatRow = (r: typeof headers) =>
    `${r.status}  ${r.id.padEnd(idW)}  ${r.name.padEnd(nameW)}  ${r.source.padEnd(srcW)}  ${r.version.padEnd(verW)}  ${r.hint}`;

  return [formatRow(headers), ...rows.map(formatRow)].join("\n");
}
