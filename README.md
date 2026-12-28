# Pile

A standalone, fast-starting terminal coding agent powered directly by **ACP v1 (Agent Client Protocol)** — inspired by T3 Code's agent-agnostic ACP model instead of bundling provider SDKs.

Pile is not tied to any single coding agent. It drives any ACP v1 server directly over stdio NDJSON (`vibe-acp`, `agy acp`, `gemini --acp`, `claude-acp`, `codex-acp`, `opencode`, `cursor`, `goose`, `pi-acp`, or your own custom agent).

## Runtime Footprint

- **Runtime dependencies**: **~13.9 MB** — **zero Pi packages** (direct: `5.8 MB` `@agentclientprotocol/sdk`; transitive: `8.1 MB` `zod`; `39 MB` total `node_modules` incl. `typescript` and `@types/node` devDeps).
- **Terminal engine**: Custom zero-dependency `src/tui/{ansi,keys,engine,markdown,editor}.ts` (DEC 2026 synchronized output, Kitty flag 1 keyboard protocol, bracketed paste collapsing, `Intl.Segmenter` grapheme display width, incremental streaming Markdown).
- **Cold start**: **~26–94 ms** for `--version` (`~34–151 ms` for `--list-agents`).

## Features

- **ACP v1 Native Client**: Uses `@agentclientprotocol/sdk` v2.16.1 (`client().connect()`) over stdio NDJSON. Note: `gemini --acp` requires non-interactive authentication (otherwise it starts interactive OAuth on stdio).
- **ACP Registry Management**: Fetches and caches the official ACP agent registry at `~/.pile/registry.json` via `pile --refresh-registry` or `/registry refresh` inside the TUI (falls back read-only to `~/.t3/caches/acp-registry/registry.json` when `~/.pile/registry.json` does not exist yet).
- **Custom Agents**: Override or add agents in `~/.pile/agents.json`.
- **Sandboxed Client Capabilities**: Local `fs/readTextFile`, `fs/writeTextFile`, and `terminal/*` handlers with read deny-list (`~/.ssh`, `~/.aws`, `~/.gnupg`, `.env*`, `*.pem`, `*.key`) and write scoping to `cwd` + `/tmp`. Disable with `--no-sandbox`.
- **Standalone `~/.pile/` Configuration**: Reads instructions, tools, themes, skills, agent profiles, settings, and keybindings from `~/.pile/` (overridable with `PILE_HOME`) and project `<cwd>/.pile/`. Does not silently read other tools' directories unless explicitly opted in via `--config-dir <dir>` or `PILE_EXTRA_CONFIG_DIR`.
- **Terminal UX**:
  - Compact single-line header (`◆ pile · <agent> · <cwd>  [N skills]`) with zero banner.
  - Custom zero-dependency terminal engine: DEC 2026 synchronized output, Kitty flag 1 protocol, `Intl.Segmenter` grapheme width, bracketed paste collapsing (`[Pasted #N · +L lines]`), and incremental streaming Markdown.
  - Compact tool lines (`✓ read · target · time`, glyphs `○` / `⠋` / `✓` / `✗` / `⊘`) with `Ctrl+O` expand/collapse, inline diffs, and smart failure tail.
  - Collapsible thinking indicator (`◌ Thinking… 2.1s` while streaming → `◇ Thought · 1.4s` on finish, `Ctrl+O` to expand).
  - One-line footer with busy/idle cue (`● ready` / `⠋ busy`), folder, git branch + dirty dot, agent/model, thinking level, context % (amber ≥75%, red ≥90%), and cost.
  - In-memory `@` fuzzy file picker (`git ls-files` + fallback walk).
  - Slash command autocomplete (`/help`, `/agent`, `/agents`, `/registry`, `/model`, `/mode`, `/config`, `/sessions`, `/resume`, `/new`, `/rename`, `/theme`, `/skills`, `/tools`, `/expand`, `/collapse`, `/clear`, `/quit`) with `requiresArg` completion so arg-requiring commands never prematurely submit.
  - Rounded permission prompt card (`╭─ Permission [1/N] ──╮`, keys `↑`/`↓`, `1`-`9`, `y`/`n`/`a`, `Esc`).
  - Tab title state machine (spinner / `❓` / deterministic emoji, reset on exit) and OSC 777 notification for turns ≥ 60 s.
- **Headless Mode**: `pile -p "summarize src/"` or piped stdin streams straight to stdout. Permission requests are cancelled with a warning on stderr unless `-y` / `--auto-approve` is passed.

## Configuration Layout (`~/.pile/`)

Override the home directory with `PILE_HOME=/path/to/dir`.

| Path | Purpose |
| --- | --- |
| `~/.pile/registry.json` | Cached ACP agent registry (updated with `pile --refresh-registry` or `/registry refresh`) |
| `~/.pile/agents.json` | Custom agent definitions (overrides same-id registry entries) |
| `~/.pile/settings.json` | `{ "defaultAgent": "...", "theme": "..." }` |
| `~/.pile/AGENTS.md` | Global instructions appended to the session system prompt |
| `~/.pile/TOOLS.md` | Global tool notes appended to the session system prompt |
| `~/.pile/APPEND_SYSTEM.md` | Extra system prompt text |
| `~/.pile/themes/*.json` | Custom terminal color themes |
| `~/.pile/skills/*/SKILL.md` | Reusable skill definitions (also discovered from `<cwd>/.pile/skills/`) |
| `~/.pile/agents/*.md` | Agent profile definitions (also discovered from `<cwd>/.pile/agents/`) |
| `~/.pile/keybindings.json` | Parsed into context (active shortcuts use built-in defaults such as `Ctrl+O` expand/collapse and `Ctrl+C` cancel/quit) |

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

# Start interactive TUI (uses settings.json defaultAgent or auto-selects local binary)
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
