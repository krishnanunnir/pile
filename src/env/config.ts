import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { AgentProfile, PileContext, SkillEntry } from "../types.js";
import { listThemeNames } from "./theme.js";

const MAX_SECTION_CHARS = 6_000;
const MAX_SYSTEM_PROMPT_CHARS = 16_000;
const MAX_READ_BYTES = 256 * 1024;

function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}

export interface PileSettings {
  defaultAgent?: string;
  defaultModel?: string;
  theme?: string;
}

export function findPileHome(): string {
  const envDir = process.env.PILE_HOME?.trim();
  if (envDir) return resolve(expandHome(envDir));
  return join(homedir(), ".pile");
}

export function findExtraConfigDir(override?: string): string | undefined {
  const raw = override?.trim() || process.env.PILE_EXTRA_CONFIG_DIR?.trim();
  if (!raw) return undefined;
  return resolve(expandHome(raw));
}

export function loadSettings(pileHome = findPileHome()): PileSettings {
  const filePath = join(pileHome, "settings.json");
  const raw = readJsonIfExists<{
    defaultAgent?: unknown;
    defaultModel?: unknown;
    theme?: unknown;
  }>(filePath, { warn: true });
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const settings: PileSettings = {};
  if (typeof raw.defaultAgent === "string" && raw.defaultAgent.trim()) {
    settings.defaultAgent = raw.defaultAgent.trim();
  }
  if (typeof raw.defaultModel === "string" && raw.defaultModel.trim()) {
    settings.defaultModel = raw.defaultModel.trim();
  }
  if (typeof raw.theme === "string" && raw.theme.trim()) {
    settings.theme = raw.theme.trim();
  }
  return settings;
}

export function saveSettings(
  patch: Partial<PileSettings>,
  pileHome = findPileHome(),
): string {
  const rawTargetPath = join(pileHome, "settings.json");
  let targetPath = rawTargetPath;
  try {
    if (lstatSync(rawTargetPath).isSymbolicLink()) {
      targetPath = realpathSync(rawTargetPath);
    }
  } catch {
    // Missing file or dangling symlink: fall back to rawTargetPath.
  }
  let merged: Record<string, unknown> = {};
  if (existsSync(targetPath)) {
    const rawText = readFileSync(targetPath, "utf8").trim();
    if (rawText.length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch (err) {
        throw new Error(
          `Refusing to overwrite malformed settings JSON at ${targetPath}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(
          `Refusing to overwrite settings at ${targetPath}: expected a JSON object`,
        );
      }
      merged = { ...(parsed as Record<string, unknown>) };
    }
  }

  for (const key of ["defaultAgent", "defaultModel", "theme"] as const) {
    if (!(key in patch)) continue;
    const value = patch[key];
    if (typeof value === "string" && value.trim()) {
      merged[key] = value.trim();
    } else if (value === undefined || (typeof value === "string" && !value.trim())) {
      delete merged[key];
    }
  }

  const targetDir = dirname(targetPath);
  mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  const tmpPath = join(
    targetDir,
    `.${basename(targetPath)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  const serialized = `${JSON.stringify(merged, null, 2)}\n`;
  try {
    writeFileSync(tmpPath, serialized, { encoding: "utf8", mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failures.
    }
    throw err;
  }

  return targetPath;
}

function readTextIfExists(filePath: string, maxBytes = MAX_READ_BYTES): string | undefined {
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size > maxBytes) return undefined;
    const content = readFileSync(filePath, "utf8").trim();
    return content.length > 0 ? content : undefined;
  } catch {
    return undefined;
  }
}

function readJsonIfExists<T>(
  filePath: string,
  opts?: { warn?: boolean },
): T | undefined {
  const text = readTextIfExists(filePath);
  if (!text) return undefined;
  try {
    return JSON.parse(text) as T;
  } catch (err) {
    if (opts?.warn) {
      process.stderr.write(
        `pile: failed to parse JSON in ${filePath}: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
    return undefined;
  }
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const suffix = "\n…(truncated)";
  return text.slice(0, Math.max(0, maxChars - suffix.length)).trimEnd() + suffix;
}

export interface ParsedFrontmatter {
  fields: Record<string, string | string[]>;
  body: string;
}

function stripYamlQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    const inner = trimmed.slice(1, -1);
    return inner.replace(/\\(["\\nrt])/g, (_m, ch: string) => {
      switch (ch) {
        case "n":
          return "\n";
        case "r":
          return "\r";
        case "t":
          return "\t";
        default:
          return ch;
      }
    });
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

export function parseFrontmatter(content: string): ParsedFrontmatter {
  const normalized = content.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { fields: {}, body: normalized.trim() };
  }
  const endIdx = normalized.indexOf("\n---\n", 4);
  const eofIdx = endIdx === -1 && normalized.endsWith("\n---") ? normalized.length - 4 : endIdx;
  if (eofIdx === -1) {
    return { fields: {}, body: normalized.trim() };
  }

  const header = normalized.slice(4, eofIdx);
  const body = normalized.slice(endIdx === -1 ? normalized.length : endIdx + 5).trim();
  const fields: Record<string, string | string[]> = {};

  const lines = header.split("\n");
  let i = 0;

  while (i < lines.length) {
    const line = lines[i].trimEnd();
    if (!line.trim() || line.trim().startsWith("#")) {
      i++;
      continue;
    }

    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!match) {
      i++;
      continue;
    }
    const key = match[1].toLowerCase();
    const rawVal = match[2].trim();
    i++;

    const blockMatch = /^([>|])([+-])?$/.exec(rawVal);
    if (blockMatch) {
      const style = blockMatch[1];
      const chomp = blockMatch[2] ?? "";
      let baseIndent: number | undefined;
      const contentLines: string[] = [];
      let pendingBlanks = 0;

      while (i < lines.length) {
        const nextRaw = lines[i];
        if (nextRaw.trim() === "") {
          pendingBlanks++;
          i++;
          continue;
        }
        const indentMatch = /^([ \t]+)/.exec(nextRaw);
        const indentLen = indentMatch ? indentMatch[1].length : 0;
        if (indentLen === 0) break;
        if (baseIndent === undefined) baseIndent = indentLen;
        if (indentLen < baseIndent) break;

        while (pendingBlanks > 0) {
          contentLines.push("");
          pendingBlanks--;
        }
        const sliced = nextRaw.slice(baseIndent);
        contentLines.push(style === "|" ? sliced : sliced.trimEnd());
        i++;
      }

      let value: string;
      if (style === "|") {
        value = contentLines.join("\n");
      } else {
        const out: string[] = [];
        for (let idx = 0; idx < contentLines.length; idx++) {
          const cur = contentLines[idx];
          if (cur === "") {
            out.push("\n");
            continue;
          }
          if (idx > 0 && contentLines[idx - 1] !== "") {
            out.push(" ");
          }
          out.push(cur);
        }
        value = out.join("");
      }

      if (contentLines.length === 0) {
        fields[key] = chomp === "+" && pendingBlanks > 0 ? "\n".repeat(pendingBlanks) : "";
      } else if (chomp === "-") {
        fields[key] = value;
      } else if (chomp === "+") {
        fields[key] = value + "\n" + "\n".repeat(pendingBlanks);
      } else {
        fields[key] = value + "\n";
      }
      continue;
    }

    if (!rawVal) {
      const items: string[] = [];
      while (i < lines.length) {
        const nextLine = lines[i].trimEnd();
        if (!nextLine.trim() || nextLine.trim().startsWith("#")) {
          i++;
          continue;
        }
        if (/^\s*-\s+/.test(nextLine)) {
          items.push(stripYamlQuotes(nextLine.replace(/^\s*-\s+/, "")));
          i++;
          continue;
        }
        break;
      }
      fields[key] = items;
      continue;
    }

    if (rawVal.startsWith("[") && rawVal.endsWith("]")) {
      const items = rawVal
        .slice(1, -1)
        .split(",")
        .map((s) => stripYamlQuotes(s))
        .filter(Boolean);
      fields[key] = items;
    } else {
      fields[key] = stripYamlQuotes(rawVal);
    }
  }

  return { fields, body };
}

function asString(value: string | string[] | undefined): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.length > 0) return value.join(" ");
  return undefined;
}

function asToolsList(value: string | string[] | undefined): string[] | undefined {
  if (!value) return undefined;
  if (Array.isArray(value)) {
    const items = value.map((s) => s.trim()).filter(Boolean);
    return items.length > 0 ? items : undefined;
  }
  const items = value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

function discoverSkills(pileHome: string, extraConfigDir: string | undefined, cwd: string): SkillEntry[] {
  const sources: Array<{ dir: string; source: SkillEntry["source"] }> = [];
  if (extraConfigDir && extraConfigDir !== pileHome) {
    sources.push({ dir: join(extraConfigDir, "skills"), source: "extra" });
  }
  sources.push({ dir: join(pileHome, "skills"), source: "pile" });
  sources.push({ dir: join(cwd, ".pile", "skills"), source: "project" });

  const byName = new Map<string, SkillEntry>();

  for (const { dir, source } of sources) {
    if (!existsSync(dir)) continue;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const skillDir = join(dir, entry.name);
      const skillFile = join(skillDir, "SKILL.md");
      try {
        // statSync follows symlinks (skills may be symlinked from external repos).
        if (!statSync(skillFile).isFile()) continue;
      } catch {
        continue;
      }

      const raw = readTextIfExists(skillFile);
      if (!raw) continue;
      const { fields } = parseFrontmatter(raw);
      const name = asString(fields.name) || entry.name;
      const description = asString(fields.description) || "";
      byName.set(name, { name, description, path: skillFile, source });
    }
  }

  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function discoverAgents(pileHome: string, extraConfigDir: string | undefined, cwd: string): AgentProfile[] {
  const dirs: string[] = [];
  if (extraConfigDir && extraConfigDir !== pileHome) {
    dirs.push(join(extraConfigDir, "agents"));
  }
  dirs.push(join(pileHome, "agents"));
  dirs.push(join(cwd, ".pile", "agents"));

  const byName = new Map<string, AgentProfile>();

  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.name.endsWith(".md") || entry.name.startsWith(".")) continue;
      const filePath = join(dir, entry.name);
      try {
        if (!statSync(filePath).isFile()) continue;
      } catch {
        continue;
      }

      const raw = readTextIfExists(filePath);
      if (!raw) continue;
      const { fields, body } = parseFrontmatter(raw);
      const name = asString(fields.name) || basename(entry.name, ".md");
      const description = asString(fields.description) || "";
      const profile: AgentProfile = {
        name,
        description,
        path: filePath,
        body,
      };
      const model = asString(fields.model);
      if (model) profile.model = model;
      const thinking = asString(fields.thinking);
      if (thinking) profile.thinking = thinking;
      const tools = asToolsList(fields.tools);
      if (tools) profile.tools = tools;

      byName.set(name, profile);
    }
  }

  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function loadKeybindings(pileHome: string, extraConfigDir?: string): Record<string, string[]> {
  const merged: Record<string, string[]> = {};
  const dirs: string[] = [];
  if (extraConfigDir && extraConfigDir !== pileHome) {
    dirs.push(extraConfigDir);
  }
  dirs.push(pileHome);
  for (const dir of dirs) {
    const filePath = join(dir, "keybindings.json");
    const raw = readJsonIfExists<Record<string, unknown>>(filePath, { warn: true });
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    for (const [action, binding] of Object.entries(raw)) {
      if (Array.isArray(binding)) {
        const valid = binding.filter((b): b is string => typeof b === "string");
        if (valid.length !== binding.length) {
          process.stderr.write(
            `pile: ignoring non-string keybinding entry for "${action}" in ${filePath}\n`,
          );
        }
        merged[action] = valid;
      } else if (typeof binding === "string") {
        merged[action] = [binding];
      } else {
        process.stderr.write(
          `pile: ignoring invalid keybinding for "${action}" in ${filePath}: expected string or string[]\n`,
        );
      }
    }
  }
  return merged;
}

function loadProjectThemeOverride(cwd: string): string | undefined {
  const filePath = join(cwd, ".pile", "settings.json");
  const raw = readJsonIfExists<{ theme?: unknown }>(filePath, { warn: true });
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  if (typeof raw.theme === "string" && raw.theme.trim()) {
    return raw.theme.trim();
  }
  return undefined;
}

function resolveThemeName(
  pileHome: string,
  extraConfigDir?: string,
  themeOverride?: string,
  cwd?: string,
): string {
  const override = themeOverride?.trim();
  if (override) return override;

  if (cwd) {
    const projectTheme = loadProjectThemeOverride(cwd);
    if (projectTheme) return projectTheme;
  }

  const pileSettings = loadSettings(pileHome);
  if (pileSettings.theme) return pileSettings.theme;

  if (extraConfigDir && extraConfigDir !== pileHome) {
    const extraSettings = loadSettings(extraConfigDir);
    if (extraSettings.theme) return extraSettings.theme;
  }

  return "minimal";
}

function buildSystemPromptAppend(sections: Array<{ heading: string; content: string }>): string {
  if (sections.length === 0) return "";
  const parts: string[] = [];
  const omitted: string[] = [];
  let total = 0;

  for (let i = 0; i < sections.length; i++) {
    const section = sections[i];
    const header = `## ${section.heading}\n\n`;
    const remaining = MAX_SYSTEM_PROMPT_CHARS - total - header.length;
    if (remaining <= 64) {
      for (let j = i; j < sections.length; j++) {
        omitted.push(sections[j].heading);
      }
      break;
    }
    const body = truncateText(section.content, Math.min(MAX_SECTION_CHARS, remaining));
    const chunk = `${header}${body}`;
    parts.push(chunk);
    total += chunk.length + 2;
  }

  if (omitted.length > 0) {
    parts.push(
      `> Note: omitted prompt context sections due to size limit (${MAX_SYSTEM_PROMPT_CHARS} chars): ${omitted.join(", ")}`,
    );
  }

  return parts.join("\n\n");
}

export function loadPileContext(opts: {
  cwd: string;
  themeOverride?: string;
  extraConfigDir?: string;
}): PileContext {
  const cwd = resolve(opts.cwd);
  const pileHome = findPileHome();
  const extraConfigDir = findExtraConfigDir(opts.extraConfigDir);
  const hasDistinctExtra = Boolean(extraConfigDir && extraConfigDir !== pileHome);

  const agentsMd: string[] = [];
  const promptSections: Array<{ heading: string; content: string }> = [];

  const pushAgentsMd = (label: string, filePath: string) => {
    const content = readTextIfExists(filePath);
    if (!content) return;
    agentsMd.push(content);
    promptSections.push({ heading: label, content });
  };

  if (hasDistinctExtra) {
    pushAgentsMd("Extra AGENTS.md", join(extraConfigDir!, "AGENTS.md"));
  }
  pushAgentsMd("Global AGENTS.md", join(pileHome, "AGENTS.md"));

  const extraTools = hasDistinctExtra ? readTextIfExists(join(extraConfigDir!, "TOOLS.md")) : undefined;
  const globalTools = readTextIfExists(join(pileHome, "TOOLS.md"));
  const toolsMd = [extraTools, globalTools].filter(Boolean).join("\n\n") || undefined;
  if (toolsMd) {
    promptSections.push({ heading: "TOOLS.md", content: toolsMd });
  }

  if (hasDistinctExtra) {
    const extraAppend = readTextIfExists(join(extraConfigDir!, "APPEND_SYSTEM.md"));
    if (extraAppend) {
      promptSections.push({ heading: "Extra System Append", content: extraAppend });
    }
  }
  const globalAppend = readTextIfExists(join(pileHome, "APPEND_SYSTEM.md"));
  if (globalAppend) {
    promptSections.push({ heading: "System Append", content: globalAppend });
  }

  pushAgentsMd("Project AGENTS.md", join(cwd, "AGENTS.md"));
  pushAgentsMd("Project .pile/AGENTS.md", join(cwd, ".pile", "AGENTS.md"));

  const systemPromptAppend = buildSystemPromptAppend(promptSections);
  const skills = discoverSkills(pileHome, extraConfigDir, cwd);
  const agents = discoverAgents(pileHome, extraConfigDir, cwd);
  const keybindings = loadKeybindings(pileHome, extraConfigDir);
  const projectConfigDir = join(cwd, ".pile");
  const themes = listThemeNames(pileHome, extraConfigDir, projectConfigDir);
  const themeName = resolveThemeName(pileHome, extraConfigDir, opts.themeOverride, cwd);

  return {
    pileHome,
    ...(extraConfigDir ? { extraConfigDir } : {}),
    cwd,
    systemPromptAppend,
    agentsMd,
    toolsMd,
    skills,
    agents,
    themeName,
    themes,
    keybindings,
  };
}
