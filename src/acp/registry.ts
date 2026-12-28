import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  CustomAgentConfig,
  RegistryAgent,
  ResolvedAgent,
} from "../types.js";

export const DEFAULT_REGISTRY_PATH = path.join(
  os.homedir(),
  ".t3",
  "caches",
  "acp-registry",
  "registry.json",
);

export const DEFAULT_CUSTOM_AGENTS_PATH = path.join(
  os.homedir(),
  ".pi-lite",
  "agents.json",
);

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
};

const DEFAULT_PRIORITY_ORDER = [
  "claude-acp",
  "codex-acp",
  "gemini",
  "antigravity-acp",
  "pi-acp",
];

interface KnownAgentSpec {
  id: string;
  name: string;
  description: string;
  binaries: string[];
  binaryArgs?: string[];
  fallbackCli?: { binary: string; note: string };
  fallbackNpxPackage?: string;
}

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
    description: "ACP wrapper for Anthropic's Claude",
    binaries: ["claude-agent-acp"],
    fallbackCli: {
      binary: "claude",
      note: "claude CLI found, needs claude-agent-acp wrapper",
    },
  },
  "codex-acp": {
    id: "codex-acp",
    name: "Codex",
    description: "ACP adapter for OpenAI's coding assistant",
    binaries: ["codex-acp"],
    fallbackCli: {
      binary: "codex",
      note: "codex CLI found, needs codex-acp wrapper",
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

export function loadRegistry(registryPath = DEFAULT_REGISTRY_PATH): RegistryAgent[] {
  const data = readJsonFile(expandHome(registryPath));
  if (!data) return [];

  const list = Array.isArray(data)
    ? data
    : typeof data === "object" && Array.isArray((data as { agents?: unknown }).agents)
      ? (data as { agents: unknown[] }).agents
      : [];

  return list.filter(
    (entry): entry is RegistryAgent =>
      typeof entry === "object" &&
      entry !== null &&
      typeof (entry as RegistryAgent).id === "string" &&
      (entry as RegistryAgent).id.length > 0 &&
      typeof (entry as RegistryAgent).name === "string",
  );
}

export function loadCustomAgents(
  configPath = DEFAULT_CUSTOM_AGENTS_PATH,
): CustomAgentConfig[] {
  const data = readJsonFile(expandHome(configPath));
  if (!data) return [];

  const list = Array.isArray(data)
    ? data
    : typeof data === "object" && Array.isArray((data as { agents?: unknown }).agents)
      ? (data as { agents: unknown[] }).agents
      : [];

  return list.filter(
    (entry): entry is CustomAgentConfig =>
      typeof entry === "object" &&
      entry !== null &&
      typeof (entry as CustomAgentConfig).id === "string" &&
      (entry as CustomAgentConfig).id.length > 0 &&
      typeof (entry as CustomAgentConfig).command === "string" &&
      (entry as CustomAgentConfig).command.length > 0,
  );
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

  // 1. Check known local binary candidates first.
  if (known) {
    for (const binName of known.binaries) {
      const binPath = findExecutable(binName, searchDirs);
      if (binPath) {
        const args = binSpec?.args ?? npxSpec?.args ?? known.binaryArgs ?? [];
        return {
          id: entry.id,
          name: entry.name,
          version: entry.version,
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
        version: entry.version,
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

  // 3. Check fallback CLI note (e.g. `claude` or `codex` installed without ACP wrapper).
  const fallbackCliFound =
    known?.fallbackCli && findExecutable(known.fallbackCli.binary, searchDirs)
      ? known.fallbackCli.note
      : undefined;

  // 4. Check npx distribution (or known fallback npx package like pi-acp).
  const effectiveNpx =
    npxSpec ??
    (known?.fallbackNpxPackage ? { package: known.fallbackNpxPackage } : undefined);
  if (effectiveNpx && npxPath) {
    const args = ["-y", effectiveNpx.package, ...(effectiveNpx.args ?? [])];
    const hintBase = `npx -y ${effectiveNpx.package}${effectiveNpx.args?.length ? ` ${effectiveNpx.args.join(" ")}` : ""}`;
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
      launchHint: fallbackCliFound ? `${hintBase} (${fallbackCliFound})` : hintBase,
    };
  }

  // 5. Check uvx distribution.
  if (uvxSpec && uvxPath) {
    const args = [uvxSpec.package, ...(uvxSpec.args ?? [])];
    const hint = `uvx ${uvxSpec.package}${uvxSpec.args?.length ? ` ${uvxSpec.args.join(" ")}` : ""}`;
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

  // 6. Unavailable — pick best command/args stub and descriptive reason.
  let command = known?.binaries[0] ?? entry.id;
  let args: string[] = known?.binaryArgs ? [...known.binaryArgs] : [];
  let launchHint: string;

  if (fallbackCliFound) {
    launchHint = `unavailable: ${fallbackCliFound}${effectiveNpx ? " (and npx not on PATH)" : ""}`;
  } else if (effectiveNpx) {
    command = "npx";
    args = ["-y", effectiveNpx.package, ...(effectiveNpx.args ?? [])];
    launchHint = `unavailable: requires npx on PATH (${effectiveNpx.package})`;
  } else if (uvxSpec) {
    command = "uvx";
    args = [uvxSpec.package, ...(uvxSpec.args ?? [])];
    launchHint = `unavailable: requires uvx on PATH (${uvxSpec.package})`;
  } else if (binSpec?.cmd) {
    command = path.basename(binSpec.cmd.replace(/^\.\//, ""));
    args = binSpec.args ? [...binSpec.args] : [];
    launchHint = `unavailable: ${command} not found on PATH`;
  } else {
    launchHint = "unavailable: no supported binary or runner found";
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
    : `unavailable: custom command not found (${custom.command})`;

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
    available,
    launchHint,
  };
}

function sortTier(agent: ResolvedAgent): number {
  if (!agent.available) return 3;
  if (agent.source === "local") return 0;
  if (agent.source === "custom") return 1;
  return 2;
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

  // Merge custom agents, giving them precedence over same-id registry entries.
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
  const localVibe = agents.find(
    (a) =>
      a.available &&
      a.source === "local" &&
      (a.id === "mistral-vibe" || a.id === "vibe-acp"),
  );
  if (localVibe) return localVibe;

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
