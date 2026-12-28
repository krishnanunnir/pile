# Pile

A standalone, fast-starting terminal coding agent powered by **native stdio drivers** for Codex and Claude Code plus **ACP v1 (Agent Client Protocol)** for everything else — matching T3 Code's exact architecture without bundling provider SDKs.

Pile is not tied to any single coding agent:

- **Codex**: native `codex app-server --listen stdio://` when `codex` is installed locally (falls back to `npx @agentclientprotocol/codex-acp` when absent).
- **Claude Code**: native `claude` bidirectional `stream-json` stdio (`-p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --permission-prompt-tool stdio`) when `claude` is installed locally (falls back to `npx @agentclientprotocol/claude-agent-acp` when absent).
- **Everything else** (`mistral-vibe`, `antigravity-acp`, `gemini`, `opencode`, `cursor`, `goose`, `pi-acp`, custom): ACP v1 over stdio NDJSON.
- **Direct HTTP providers**: OpenAI-compatible APIs (OpenRouter, DeepSeek, OpenAI, Groq, Ollama, LM Studio, xAI, Together, Mistral API, or custom endpoints via `~/.pile/providers.json`).

## Runtime Footprint

- **Runtime dependencies**: **~13.9 MB** — **zero Pi packages** (direct: `5.8 MB` `@agentclientprotocol/sdk`; transitive: `8.1 MB` `zod`; `39 MB` total `node_modules` incl. `typescript` and `@types/node` devDeps).
- **Terminal engine**: Custom zero-dependency `src/tui/{ansi,keys,engine,markdown,editor}.ts` (DEC 2026 synchronized output, Kitty flag 1 keyboard protocol, bracketed paste collapsing, `Intl.Segmenter` grapheme display width, incremental streaming Markdown).
- **Cold start**: **~26–94 ms** for `--version` (`~34–151 ms` for `--list-agents`).

## Features

- **Native Codex & Claude Drivers + ACP v1**: Lazy-loads only the selected driver via `src/drivers/index.ts`. Drives local `codex` (`codex app-server --listen stdio://`) and local `claude` (bidirectional `stream-json` stdio) directly with zero wrapper overhead; everything else runs over `@agentclientprotocol/sdk` v2.16.1 (`client().connect()`) stdio NDJSON. Note: `gemini --acp` requires non-interactive authentication (otherwise it starts interactive OAuth on stdio).
- **ACP Registry Management**: Fetches and caches the official ACP agent registry at `~/.pile/registry.json` via `pile --refresh-registry` or `/registry refresh` inside the TUI (falls back read-only to `~/.t3/caches/acp-registry/registry.json` when `~/.pile/registry.json` does not exist yet).
- **Custom Agents**: Override or add agents in `~/.pile/agents.json`.
- **Sandboxed Client Capabilities (ACP & `@file`)**: Local `fs/readTextFile`, `fs/writeTextFile`, and `terminal/*` handlers enforce a read deny-list (`~/.ssh`, `~/.aws`, `~/.gnupg`, `.env*` except `.env.example`/`.env.sample`, `.npmrc`, `.pypirc`, `.netrc`, `_netrc`, `id_rsa*`, `id_ed25519*`, `*.pem`, `*.key`) and write scoping to `cwd` + `/tmp`. `--no-sandbox` relaxes write scoping to allow writes outside `cwd`/`/tmp` while keeping the sensitive-path deny-list active. Native `claude` and `codex` drivers manage their own tool execution and sandboxing directly rather than calling Pile's ACP handlers.
- **Standalone `~/.pile/` Configuration**: Reads instructions, tools, themes, skills, agent profiles, settings, and keybindings from `~/.pile/` (overridable with `PILE_HOME`) and project `<cwd>/.pile/`. Does not silently read other tools' directories unless explicitly opted in via `--config-dir <dir>` or `PILE_EXTRA_CONFIG_DIR`.
- **Terminal UX**:
  - Compact single-line header (`◆ pile · <agent> · <cwd>  [N skills]`) with zero banner.
  - Custom zero-dependency terminal engine: DEC 2026 synchronized output, Kitty flag 1 protocol, `Intl.Segmenter` grapheme width, bracketed paste collapsing (`[Pasted #N · +L lines]`), and incremental streaming Markdown.
  - Compact tool lines (`✓ read · target · time`, glyphs `○` / `⠋` / `✓` / `✗` / `⊘`) with `Ctrl+O` expand/collapse, inline diffs, and smart failure tail.
  - Collapsible thinking indicator (`◌ Thinking… 2.1s` while streaming → `◇ Thought · 1.4s` on finish, `Ctrl+O` to expand).
  - One-line footer with busy/idle cue (`● ready` / `⠋ busy`), folder, git branch + dirty dot, agent/model, thinking level, context % (amber ≥75%, red ≥90%), and cost.
  - In-memory `@` fuzzy file picker (`git ls-files` + fallback walk).
  - Slash command autocomplete (`/help`, `/agent`, `/agents`, `/registry`, `/model`, `/mode`, `/effort`, `/thinking`, `/config`, `/sessions`, `/resume`, `/new`, `/rename`, `/theme`, `/skills`, `/profiles`, `/subagent`, `/swarm`, `/board`, `/msg`, `/kill`, `/subagents`, `/copy`, `/export`, `/status`, `/usage`, `/default`, `/compact`, `/fork`, `/tools`, `/expand`, `/collapse`, `/clear`, `/quit`) with `requiresArg` completion so arg-requiring commands never prematurely submit.
  - **Interactive dropdown pickers** docked above the footer: run `/model` (or `Ctrl+M`), `/mode`, `/effort`, `/agent`, `/theme` (with live preview and `Esc` rollback), `/config`, `/sessions` / `/resume`, `/skills`, `/profiles`, `/registry`, or `/subagents` without args — plus **`Ctrl+P`** command palette, **`Alt+S`** live swarm board, and **`Shift+Tab`** mode cycling.
  - **First-class Swarm orchestration**: `/swarm [--worktree] [--keep] [--yes] [@name=agent:|@agent:] <task1> | <task2>` runs parallel workers on a persistent shared JSONL board (`~/.pile/swarms/<id>/board.jsonl`) with per-worker logs (`logs/<worker>.log`), bounded concurrency, optional git worktree isolation (`--worktree`, keeping dirty worktrees intact on exit), live/waiting follow-up workers (`--keep`), automatic `@mention` routing across live peers (bounded hops), `/board [limit|swarmId]` (`Alt+S`), `/msg <worker> <message>`, `/kill <worker>`, and `/subagents` actions (view output/log, send follow-up, inspect worktree diff, safe remove worktree, kill/cancel, clear). Headless CLI: `pile swarm --list`, `pile swarm --board [id]`, and `pile swarm [--worktree] [--keep] [--yes] "<task1> | <task2>"` (with `--keep`, waits up to 30 s for routed `@mention` turns to settle before closing). Background subagents deny permission requests by default unless `--yes` / `--auto-approve` / `--yolo` is passed.
  - **Shell escape & Pi-parity utilities**: `!<cmd>` runs shell commands directly without calling the LLM (`Ctrl+C` aborts), persistent prompt history in `~/.pile/history.json`, `/copy` (native clipboard or OSC 52), `/export [path]` (Markdown transcript), `/status` / `/usage` card, `/default [agent|model|theme]` to update `~/.pile/settings.json`, and `/compact` / `/fork` forwarding when supported by the agent.
  - Rounded permission prompt card (`╭─ Permission [1/N] ──╮`, keys `↑`/`↓`, `1`-`9`, `y`/`n`/`a`, `Esc`).
  - Tab title state machine (spinner / `❓` / deterministic emoji, reset on exit) and OSC 777 notification for turns ≥ 60 s.
- **Headless Mode**: `pile -p "summarize src/"` or piped stdin streams straight to stdout. Permission requests are cancelled with a warning on stderr unless `-y` / `--auto-approve` is passed.

## Configuration Layout (`~/.pile/`)

Override the home directory with `PILE_HOME=/path/to/dir`.

| Path | Purpose |
| --- | --- |
| `~/.pile/registry.json` | Cached ACP agent registry (updated with `pile --refresh-registry` or `/registry refresh`) |
| `~/.pile/agents.json` | Custom agent definitions (overrides same-id registry entries) |
| `~/.pile/providers.json` | Direct OpenAI-compatible HTTP provider definitions and API key env vars |
| `~/.pile/settings.json` | `{ "defaultAgent": "...", "defaultModel": "...", "theme": "..." }` |
| `~/.pile/history.json` | Persistent composer prompt history |
| `~/.pile/swarms/<id>/` | Persistent swarm message board (`board.jsonl`, `meta.json`) and worker logs (`logs/<worker>.log`) |
| `~/.pile/worktrees/<id>/` | Isolated git worktrees created by `/swarm --worktree` |
| `~/.pile/AGENTS.md` | Global instructions appended to the session system prompt |
| `~/.pile/TOOLS.md` | Global tool notes appended to the session system prompt |
| `~/.pile/APPEND_SYSTEM.md` | Extra system prompt text |
| `~/.pile/themes/*.json` | Custom terminal color themes |
| `~/.pile/skills/*/SKILL.md` | Reusable skill definitions (also discovered from `<cwd>/.pile/skills/`) |
| `~/.pile/agents/*.md` | Agent profile definitions (also discovered from `<cwd>/.pile/agents/`) |
| `~/.pile/keybindings.json` | Keybinding overrides (honors `app.tools.expand` alongside built-in `Ctrl+O` expand/collapse, `Ctrl+P` palette, `Shift+Tab` mode cycle, `Ctrl+S` stash/swap draft, `Shift+Enter`/`Ctrl+J` newline, `Ctrl+C` cancel/clear draft/quit, `@file` attach, and `!<cmd>` shell escape) |

### Layering an External Config Directory (Optional)

Pile stays independent by default. To layer an external config directory (for example `~/pi/agent`), pass `--config-dir` or set `PILE_EXTRA_CONFIG_DIR`:

```bash
pile --config-dir ~/pi/agent
# or
PILE_EXTRA_CONFIG_DIR=~/pi/agent pile
```

Values in `~/.pile/` take precedence over the extra directory, and `<cwd>/.pile/` takes precedence over both.

## Quick Start

```bash
npm install
npm run build
npm test

# Include the live vibe-acp integration test
PILE_LIVE_TESTS=1 npm test

# Fetch the latest official ACP registry into ~/.pile/registry.json
node dist/src/cli.js --refresh-registry

# List discovered ACP agents
node dist/src/cli.js --list-agents

# Start interactive TUI (uses settings.json defaultAgent or auto-selects an available agent)
node dist/src/cli.js

# Pick a specific agent
node dist/src/cli.js --agent gemini

# One-shot prompt
node dist/src/cli.js -p "Explain the files in this directory"
```

Run `npm link` to install the `pile` command on your `PATH`.

## Custom Agents (`~/.pile/agents.json`)

```json
[
  {
    "id": "my-agent",
    "name": "My ACP Agent",
    "command": "/path/to/agent-acp",
    "args": ["--stdio"],
    "env": {}
  }
]
```
