import { fuzzyFilter } from "./ansi.js";
import type { AvailableCommand } from "../types.js";

export interface SlashCommandDef {
  name: string;
  description: string;
  hint?: string;
}

export const BUILTIN_COMMANDS: SlashCommandDef[] = [
  { name: "help", description: "Show available commands and shortcuts" },
  { name: "agent", description: "Switch active ACP agent", hint: "<id>" },
  { name: "agents", description: "List detected ACP agents" },
  { name: "registry", description: "Show ACP registry status or refresh from official CDN", hint: "[refresh]" },
  { name: "model", description: "Show or change the active model", hint: "[model]" },
  { name: "mode", description: "Show or switch session mode", hint: "[mode]" },
  { name: "effort", description: "Show or change reasoning effort level", hint: "[level]" },
  { name: "thinking", description: "Alias for /effort", hint: "[level]" },
  { name: "config", description: "Show or update session config options", hint: "[id value]" },
  { name: "sessions", description: "List saved sessions for this directory" },
  { name: "resume", description: "Resume a previous session by id", hint: "<sessionId>" },
  { name: "new", description: "Start a fresh session" },
  { name: "rename", description: "Rename the current session", hint: "<title>" },
  { name: "theme", description: "Show or switch color theme", hint: "[name]" },
  { name: "skills", description: "List discovered Pile skills (or filter)", hint: "[filter]" },
  { name: "profiles", description: "Browse or filter subagent profiles", hint: "[filter]" },
  { name: "subagent", description: "Run an isolated subagent task", hint: "[agent] <task>" },
  {
    name: "swarm",
    description: "Run parallel subagent workers on a shared board",
    hint: "[--worktree] [--keep] [--yes] [@agent:] <task1> | <task2>",
  },
  { name: "board", description: "View the live swarm message board", hint: "[limit|swarmId]" },
  { name: "msg", description: "Send a follow-up message to a live swarm worker", hint: "<worker> <message>" },
  { name: "kill", description: "Stop and close a swarm worker cleanly", hint: "<worker>" },
  { name: "subagents", description: "Inspect, message, diff, or cancel swarm workers" },
  { name: "copy", description: "Copy the last assistant message to clipboard" },
  { name: "export", description: "Export conversation transcript as Markdown", hint: "[path]" },
  { name: "status", description: "Show session status, context, cost, and environment" },
  { name: "usage", description: "Show token usage and cost" },
  { name: "default", description: "Save default agent, model, or theme to settings.json", hint: "[agent|model|theme]" },
  { name: "compact", description: "Forward compact command to agent if supported" },
  { name: "fork", description: "Forward fork command to agent if supported" },
  { name: "tools", description: "List tool calls in this session" },
  { name: "expand", description: "Expand tool call and thought details" },
  { name: "collapse", description: "Collapse tool call and thought details" },
  { name: "clear", description: "Clear the transcript view" },
  { name: "quit", description: "Exit pile" },
  { name: "exit", description: "Alias for /quit" },
];

/**
 * Returns `true` when a slash command requires an argument (hint contains any `<required>` token).
 */
export function commandRequiresArg(cmd: SlashCommandDef): boolean {
  return Boolean(cmd.hint && /<[^>]+>/.test(cmd.hint));
}

const SLASH_COMMAND_RE = /^\/([a-zA-Z][\w:-]*)(?:\s+([\s\S]*))?$/;

/**
 * Parse a leading slash command such as `/model gpt-5` into `{ name, args }`.
 * Returns `null` for plain text, bare `/`, or path-like strings such as `/usr/bin`.
 */
export function parseSlashCommand(input: string): { name: string; args: string } | null {
  const trimmed = input.trim();
  if (!trimmed.startsWith("/")) return null;
  const match = SLASH_COMMAND_RE.exec(trimmed);
  if (!match) return null;
  return {
    name: match[1].toLowerCase(),
    args: (match[2] ?? "").trim(),
  };
}

/**
 * Merge built-in slash commands with ACP-provided `availableCommands` and filter by prefix.
 * Built-in definitions take precedence when names collide.
 */
export function matchSlashCommands(
  prefix: string,
  extra?: AvailableCommand[],
): SlashCommandDef[] {
  const seen = new Set<string>();
  const merged: SlashCommandDef[] = [];

  for (const cmd of BUILTIN_COMMANDS) {
    const key = cmd.name.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(cmd);
    }
  }

  if (extra) {
    for (const cmd of extra) {
      const cleanName = cmd.name.replace(/^\/+/, "").trim();
      if (!cleanName) continue;
      const key = cleanName.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const hint =
        cmd.input && typeof cmd.input === "object" && "hint" in cmd.input && typeof cmd.input.hint === "string"
          ? cmd.input.hint
          : undefined;
      merged.push({
        name: cleanName,
        description: cmd.description || "Agent command",
        hint,
      });
    }
  }

  const normalized = prefix.trim().replace(/^\/+/, "").toLowerCase();
  if (!normalized) return merged;

  const exactMatches = merged.filter((cmd) => cmd.name.toLowerCase() === normalized);
  const exactSet = new Set(exactMatches.map((c) => c.name.toLowerCase()));
  const prefixMatches = merged.filter(
    (cmd) => !exactSet.has(cmd.name.toLowerCase()) && cmd.name.toLowerCase().startsWith(normalized),
  );
  const prefixSet = new Set([...exactSet, ...prefixMatches.map((c) => c.name.toLowerCase())]);
  const rest = merged.filter((cmd) => !prefixSet.has(cmd.name.toLowerCase()));
  const fuzzyMatches = fuzzyFilter(rest, normalized, (cmd) => cmd.name);

  return [...exactMatches, ...prefixMatches, ...fuzzyMatches];
}
