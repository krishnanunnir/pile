import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { AgentProfile, PiCompatContext, SkillEntry } from "../types.js";
import { listThemeNames } from "./theme.js";

const MAX_SECTION_CHARS = 6_000;
const MAX_SYSTEM_PROMPT_CHARS = 16_000;
const MAX_READ_BYTES = 256 * 1024;

function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}

export function findPiAgentDir(): string {
  const envDir = process.env.PI_CODING_AGENT_DIR?.trim();
  if (envDir) return resolve(expandHome(envDir));

  const home = homedir();
  const preferred = join(home, "pi", "agent");
  if (existsSync(preferred)) return preferred;

  const fallback = join(home, ".pi", "agent");
  if (existsSync(fallback)) return fallback;

  return preferred;
}

export function findPiLiteDir(): string {
  return join(homedir(), ".pi-lite");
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

function readJsonIfExists<T>(filePath: string): T | undefined {
  const text = readTextIfExists(filePath);
  if (!text) return undefined;
  try {
    return JSON.parse(text) as T;
  } catch {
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

function discoverSkills(piAgentDir: string, piLiteDir: string, cwd: string): SkillEntry[] {
  const sources: Array<{ dir: string; source: SkillEntry["source"] }> = [
    { dir: join(piAgentDir, "skills"), source: "pi" },
    { dir: join(piLiteDir, "skills"), source: "pi-lite" },
    { dir: join(cwd, ".pi", "skills"), source: "project" },
  ];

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
        // statSync follows symlinks (real ~/pi/agent/skills/* are symlinks).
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

function discoverAgents(piAgentDir: string, piLiteDir: string, cwd: string): AgentProfile[] {
  const dirs = [
    join(piAgentDir, "agents"),
    join(piLiteDir, "agents"),
    join(cwd, ".pi", "agents"),
  ];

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

function loadKeybindings(piAgentDir: string, piLiteDir: string): Record<string, string[]> {
  const merged: Record<string, string[]> = {};
  for (const dir of [piAgentDir, piLiteDir]) {
    const raw = readJsonIfExists<Record<string, unknown>>(join(dir, "keybindings.json"));
    if (!raw || typeof raw !== "object") continue;
    for (const [action, binding] of Object.entries(raw)) {
      if (Array.isArray(binding)) {
        merged[action] = binding.filter((b): b is string => typeof b === "string");
      } else if (typeof binding === "string") {
        merged[action] = [binding];
      }
    }
  }
  return merged;
}

function resolveThemeName(
  piAgentDir: string,
  piLiteDir: string,
  themeOverride?: string,
): string {
  const override = themeOverride?.trim();
  if (override) return override;

  const piLiteSettings = readJsonIfExists<{ theme?: unknown }>(join(piLiteDir, "settings.json"));
  if (typeof piLiteSettings?.theme === "string" && piLiteSettings.theme.trim()) {
    return piLiteSettings.theme.trim();
  }

  const piSettings = readJsonIfExists<{ theme?: unknown }>(join(piAgentDir, "settings.json"));
  if (typeof piSettings?.theme === "string" && piSettings.theme.trim()) {
    return piSettings.theme.trim();
  }

  return "minimal";
}

function buildSystemPromptAppend(sections: Array<{ heading: string; content: string }>): string {
  if (sections.length === 0) return "";
  const parts: string[] = [];
  let total = 0;

  for (const section of sections) {
    const header = `## ${section.heading}\n\n`;
    const remaining = MAX_SYSTEM_PROMPT_CHARS - total - header.length;
    if (remaining <= 64) break;
    const body = truncateText(section.content, Math.min(MAX_SECTION_CHARS, remaining));
    const chunk = `${header}${body}`;
    parts.push(chunk);
    total += chunk.length + 2;
  }

  return parts.join("\n\n");
}

export function loadPiCompatContext(opts: { cwd: string; themeOverride?: string }): PiCompatContext {
  const cwd = resolve(opts.cwd);
  const piAgentDir = findPiAgentDir();
  const piLiteDir = findPiLiteDir();

  const agentsMd: string[] = [];
  const promptSections: Array<{ heading: string; content: string }> = [];

  const pushAgentsMd = (label: string, filePath: string) => {
    const content = readTextIfExists(filePath);
    if (!content) return;
    agentsMd.push(content);
    promptSections.push({ heading: label, content });
  };

  pushAgentsMd("Global AGENTS.md", join(piAgentDir, "AGENTS.md"));
  if (piLiteDir !== piAgentDir) {
    pushAgentsMd("pi-lite AGENTS.md", join(piLiteDir, "AGENTS.md"));
  }

  const globalTools = readTextIfExists(join(piAgentDir, "TOOLS.md"));
  const liteTools = piLiteDir !== piAgentDir ? readTextIfExists(join(piLiteDir, "TOOLS.md")) : undefined;
  const toolsMd = [globalTools, liteTools].filter(Boolean).join("\n\n") || undefined;
  if (toolsMd) {
    promptSections.push({ heading: "TOOLS.md", content: toolsMd });
  }

  const globalAppend = readTextIfExists(join(piAgentDir, "APPEND_SYSTEM.md"));
  if (globalAppend) {
    promptSections.push({ heading: "System Append", content: globalAppend });
  }
  if (piLiteDir !== piAgentDir) {
    const liteAppend = readTextIfExists(join(piLiteDir, "APPEND_SYSTEM.md"));
    if (liteAppend) {
      promptSections.push({ heading: "pi-lite System Append", content: liteAppend });
    }
  }

  pushAgentsMd("Project AGENTS.md", join(cwd, "AGENTS.md"));
  pushAgentsMd("Project .pi/AGENTS.md", join(cwd, ".pi", "AGENTS.md"));

  const systemPromptAppend = buildSystemPromptAppend(promptSections);
  const skills = discoverSkills(piAgentDir, piLiteDir, cwd);
  const agents = discoverAgents(piAgentDir, piLiteDir, cwd);
  const keybindings = loadKeybindings(piAgentDir, piLiteDir);
  const themes = listThemeNames(piAgentDir, piLiteDir);
  const themeName = resolveThemeName(piAgentDir, piLiteDir, opts.themeOverride);

  return {
    piAgentDir,
    piLiteDir,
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
