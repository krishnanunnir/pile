# pi-lite

A lightweight, fast-starting Pi-like terminal coding agent powered by **ACP v1 (Agent Client Protocol)** instead of bundling provider SDKs.

## Why pi-lite?

| Metric | `@earendil-works/pi-coding-agent` | `pi-lite` |
| --- | --- | --- |
| Runtime dependencies | ~164 MB | **~8.8 MB** (`@agentclientprotocol/sdk` + `@earendil-works/pi-tui`) |
| Cold `--version` start | ~3.0–4.6 s | **< 200 ms** |
| Backends | Built-in provider SDKs | Any ACP v1 agent (`vibe-acp`, `claude-acp`, `codex-acp`, `gemini`, `pi-acp`, T3 Code registry) |

## Features

- **ACP v1 Native Client**: Uses `@agentclientprotocol/sdk` v2.16.1 (`client().connect()`) over stdio NDJSON — works directly with `vibe-acp` and the 46 agents in T3 Code's cached registry (`~/.t3/caches/acp-registry/registry.json`).
- **Custom Agents**: Override or add agents in `~/.pi-lite/agents.json`.
- **Sandboxed Client Capabilities**: Local `fs/readTextFile`, `fs/writeTextFile`, and `terminal/*` handlers with read deny-list (`~/.ssh`, `~/.aws`, `~/.gnupg`, `.env*`, `*.pem`, `*.key`) and write scoping to `cwd` + `/tmp`. Disable with `--no-sandbox`.
- **Reuses Your `~/pi` Setup**: Reads `AGENTS.md`, `TOOLS.md`, `APPEND_SYSTEM.md`, `themes/*.json`, `keybindings.json`, `skills/*/SKILL.md`, and `agents/*.md` from `$PI_CODING_AGENT_DIR` / `~/pi/agent` / `~/.pi/agent` plus `~/.pi-lite/`.
- **Familiar Pi UX**:
  - Compact `pi-look` tool lines (`▸ verb · target · status · time`) with `Ctrl+O` expand/collapse and inline diffs.
  - One-line `minimal-footer` with folder, git branch + dirty dot, agent/model, thinking level, context %, and cost.
  - In-memory `@` fuzzy file picker (`git ls-files` + fallback walk).
  - Slash command autocomplete (`/help`, `/agent`, `/agents`, `/model`, `/mode`, `/config`, `/sessions`, `/resume`, `/new`, `/rename`, `/theme`, `/skills`, `/tools`, `/expand`, `/collapse`, `/clear`, `/quit`).
  - Interactive permission request modal (`↑`/`↓`, `1`-`9`, `y`/`n`/`a`, `Esc`).
  - Tab title state machine (spinner / `❓` / deterministic emoji) and OSC 777 notification for turns ≥ 60 s.
- **Headless Mode**: `pi-lite -p "summarize src/"` or piped stdin streams straight to stdout.

## Quick Start

```bash
npm install
npm run build
npm test

# List discovered ACP agents
node dist/src/cli.js --list-agents

# Start interactive TUI (auto-selects vibe-acp if installed)
node dist/src/cli.js

# Pick a specific agent
node dist/src/cli.js --agent gemini

# One-shot prompt
node dist/src/cli.js -p "Explain the files in this directory"
```

Optionally install globally with `npm link` to run `pi-lite` anywhere.

## Custom Agents (`~/.pi-lite/agents.json`)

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
