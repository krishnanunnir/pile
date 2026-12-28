#!/usr/bin/env node
import path from "node:path";
import process from "node:process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

import type { AcpEvent, AgentDriver, CliOptions, ResolvedAgent, SessionState } from "./types.js";

process.stdout.on("error", (err) => {
  if ((err as NodeJS.ErrnoException).code === "EPIPE") {
    process.exit(0);
  }
});

function getVersion(): string {
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const pkgPath = path.resolve(dir, "..", "..", "package.json");
    const fallbackPath = path.resolve(dir, "..", "package.json");
    const target = fs.existsSync(pkgPath) ? pkgPath : fallbackPath;
    const raw = JSON.parse(fs.readFileSync(target, "utf8")) as { version?: string };
    return raw.version ?? "0.1.0";
  } catch {
    return "0.1.0";
  }
}

function requireValue(argv: string[], index: number, flag: string): string {
  const val = argv[index];
  if (index >= argv.length || val === undefined) {
    throw new Error(`Missing value for ${flag}`);
  }
  return val;
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    cwd: process.cwd(),
    listAgents: false,
    refreshRegistry: false,
    noSandbox: false,
    noSystemPrompt: false,
    autoApprove: false,
    showVersion: false,
    showHelp: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const rawArg = argv[i];
    if (rawArg === "--") {
      const rest = argv.slice(i + 1);
      if (rest.length > 0 && opts.prompt === undefined) {
        opts.prompt = rest.join(" ");
      }
      break;
    }

    let arg = rawArg;
    let inlineValue: string | undefined;
    if (rawArg.startsWith("--")) {
      const eqIdx = rawArg.indexOf("=");
      if (eqIdx !== -1) {
        arg = rawArg.slice(0, eqIdx);
        inlineValue = rawArg.slice(eqIdx + 1);
      }
    }

    const takeValue = (flag: string): string => {
      if (inlineValue !== undefined) {
        if (inlineValue === "" && flag !== "--prompt" && flag !== "-p" && flag !== "--print") {
          throw new Error(`Missing value for ${flag}`);
        }
        return inlineValue;
      }
      return requireValue(argv, ++i, flag);
    };

    const rejectInlineValue = (flag: string): void => {
      if (inlineValue !== undefined) {
        throw new Error(`Unexpected value for ${flag}`);
      }
    };

    if (arg === "-h" || arg === "--help") {
      rejectInlineValue(arg);
      opts.showHelp = true;
    } else if (arg === "-v" || arg === "--version") {
      rejectInlineValue(arg);
      opts.showVersion = true;
    } else if (arg === "--list-agents" || arg === "--agents") {
      rejectInlineValue(arg);
      opts.listAgents = true;
    } else if (arg === "--refresh-registry") {
      rejectInlineValue(arg);
      opts.refreshRegistry = true;
    } else if (arg === "-a" || arg === "--agent") {
      opts.agent = takeValue(arg);
    } else if (arg === "--cwd" || arg === "-C") {
      opts.cwd = path.resolve(takeValue(arg));
    } else if (arg === "-m" || arg === "--model") {
      opts.model = takeValue(arg);
    } else if (arg === "--mode") {
      opts.mode = takeValue(arg);
    } else if (arg === "--theme") {
      opts.theme = takeValue(arg);
    } else if (arg === "--config-dir") {
      opts.configDir = path.resolve(takeValue(arg));
    } else if (arg === "-p" || arg === "--prompt" || arg === "--print") {
      opts.prompt = takeValue(arg);
    } else if (arg === "-r" || arg === "--resume") {
      opts.resume = takeValue(arg);
    } else if (arg === "--no-sandbox") {
      rejectInlineValue(arg);
      opts.noSandbox = true;
    } else if (arg === "--no-system-prompt") {
      rejectInlineValue(arg);
      opts.noSystemPrompt = true;
    } else if (arg === "--yes" || arg === "--auto-approve" || arg === "--yolo" || arg === "-y") {
      rejectInlineValue(arg);
      opts.autoApprove = true;
    } else if (!rawArg.startsWith("-") && opts.prompt === undefined) {
      const rest = argv.slice(i);
      if (rest.length === 1 && rawArg === "help") {
        opts.showHelp = true;
      } else if (rest.length === 1 && rawArg === "version") {
        opts.showVersion = true;
      } else {
        opts.prompt = rest.join(" ");
      }
      break;
    } else if (rawArg.startsWith("-")) {
      throw new Error(`Unknown flag: ${rawArg}`);
    }
  }

  return opts;
}

function printHelp(): void {
  const version = getVersion();
  process.stdout.write(`pile v${version} — Standalone terminal coding agent powered by ACP v1

Usage:
  pile [options] [prompt...]
  pile swarm [options] "<task1> | <task2>"
  pile swarm --list | --board [swarmId]

Options:
  -a, --agent <id>       ACP agent ID or alias (e.g. vibe, claude, codex, gemini, agy, pi)
  -C, --cwd <dir>        Working directory (default: current directory)
  -m, --model <id>       Preferred model value for session config option
      --mode <id>        Initial agent mode ID
      --theme <name>     Theme name (loads from ~/.pile/themes or --config-dir)
      --config-dir <dir> Optional extra config dir (AGENTS.md, skills, agents, themes)
  -p, --prompt, --print <text>
                         One-shot headless prompt mode (streams to stdout and exits)
  -r, --resume <id>      Resume an existing ACP session ID
      --list-agents      List discovered ACP agents from registry & local PATH
      --refresh-registry Fetch latest ACP agent registry into ~/.pile/registry.json
      --no-sandbox       Disable fs read/write sandbox for client handlers
      --no-system-prompt Do not append AGENTS.md/TOOLS.md context
  -y, --auto-approve, --yolo
                         Auto-approve agent permission requests
  -v, --version          Print version and exit
  -h, --help             Show this help message

Swarm subcommand:
  pile swarm --list      List saved swarm boards from ~/.pile/swarms/
  pile swarm --board [id] Show messages from a swarm board (default: latest)
  pile swarm [--worktree] [--keep] [--yes] [-a <id>] "<task1> | <task2>"
                         Run parallel workers on a shared board (supports @name=agent: task)
`);
}

async function applyInitialOptions(
  client: AgentDriver,
  session: SessionState,
  opts: CliOptions,
  defaultModel?: string,
): Promise<void> {
  if (opts.mode) {
    try {
      await client.setMode(session.sessionId, opts.mode);
    } catch (err) {
      process.stderr.write(`Warning: failed to set mode '${opts.mode}': ${(err as Error).message}\n`);
    }
  }

  const desiredModel = opts.model ?? defaultModel;
  const isExplicitModel = opts.model !== undefined;
  if (desiredModel) {
    const modelOpt = session.configOptions.find((o) => {
      const id = o.id.toLowerCase();
      const cat = ("category" in o && typeof o.category === "string" ? o.category : "").toLowerCase();
      return cat === "model" || id === "model" || id.includes("model");
    });
    if (modelOpt) {
      try {
        await client.setConfigOption(session.sessionId, modelOpt.id, desiredModel);
      } catch (err) {
        process.stderr.write(`Warning: failed to set model '${desiredModel}': ${(err as Error).message}\n`);
      }
    } else if (isExplicitModel) {
      process.stderr.write(`Warning: agent does not expose a selectable 'model' config option.\n`);
    }
  }
}

function validateConfigDir(dir: string | undefined): string | undefined {
  if (!dir) return undefined;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    const detail = code === "ENOENT" ? `does not exist` : (err as Error).message;
    process.stderr.write(`Warning: --config-dir '${dir}' ${detail}; ignoring.\n`);
    return undefined;
  }
  if (!stat.isDirectory()) {
    process.stderr.write(`Warning: --config-dir '${dir}' is not a directory; ignoring.\n`);
    return undefined;
  }
  return dir;
}

function validateCwd(cwd: string): string | null {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(cwd);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "ENOENT"
      ? `Working directory does not exist: ${cwd}`
      : `Cannot access working directory '${cwd}': ${(err as Error).message}`;
  }
  if (!stat.isDirectory()) {
    return `Working directory is not a directory: ${cwd}`;
  }
  return null;
}

async function runHeadless(
  client: AgentDriver,
  session: SessionState,
  promptText: string,
  systemPromptPrefix?: string,
): Promise<number> {
  let exitCode = 0;
  let terminating = false;
  let sigintCount = 0;
  let closePromise: Promise<void> | undefined;

  const closeOnce = (): Promise<void> => {
    if (!closePromise) {
      closePromise = client.close().catch(() => {});
    }
    return closePromise;
  };

  const unsub = client.onEvent((ev) => {
    switch (ev.type) {
      case "agent_chunk":
        if (ev.sessionId === session.sessionId) process.stdout.write(ev.text);
        break;
      case "tool_call":
        if (ev.sessionId === session.sessionId && ev.tool.status === "failed") {
          exitCode = 1;
          process.stderr.write(`\n[tool failed] ${ev.tool.title}\n`);
        }
        break;
      case "notice":
        if (ev.sessionId === session.sessionId) {
          if (ev.severity === "error") exitCode = 1;
          process.stderr.write(`\n[${ev.severity}] ${ev.title}${ev.description ? `: ${ev.description}` : ""}\n`);
        }
        break;
      case "permission_request":
        if (ev.request.sessionId === session.sessionId) {
          process.stderr.write(
            `\n[permission denied] ${ev.request.title} (pass -y/--auto-approve to allow)\n`,
          );
        }
        ev.request.resolve(null);
        break;
      case "error":
        exitCode = 1;
        process.stderr.write(`\n[error] ${ev.error.message}\n`);
        break;
      default:
        break;
    }
  });

  const handleFatalSignal = (_sig: "SIGINT" | "SIGTERM" | "SIGHUP", code: number) => {
    if (terminating) return;
    terminating = true;
    exitCode = code;
    unsub();
    void client.cancel(session.sessionId).catch(() => {});
    void closeOnce().finally(() => {
      process.exit(code);
    });
  };

  const onSigint = () => {
    sigintCount++;
    if (sigintCount >= 2) {
      handleFatalSignal("SIGINT", 130);
      return;
    }
    process.stderr.write("\n[cancelling… press Ctrl+C again to quit]\n");
    void client.cancel(session.sessionId).catch(() => {});
  };

  const cleanupSignals = () => {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    process.off("SIGHUP", onSighup);
  };

  const onSigterm = () => handleFatalSignal("SIGTERM", 143);
  const onSighup = () => handleFatalSignal("SIGHUP", 129);

  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  process.on("SIGHUP", onSighup);

  try {
    const finalPrompt = systemPromptPrefix
      ? `${systemPromptPrefix}\n\n${promptText}`
      : promptText;
    const res = await client.prompt(session.sessionId, finalPrompt);
    process.stdout.write("\n");
    if (res.stopReason === "cancelled") exitCode = 130;
    else if (res.stopReason === "error") exitCode = 1;
    return exitCode;
  } finally {
    cleanupSignals();
    unsub();
    await closeOnce();
  }
}

const HEADLESS_CONNECT_TIMEOUT_MS = 60_000;

async function createConnectedSession(
  agent: ResolvedAgent,
  opts: CliOptions,
  systemPromptAppend: string | undefined,
  defaultModel?: string,
  hooks?: {
    onClientCreated?: (client: AgentDriver) => void;
    signal?: AbortSignal;
    collectReplay?: boolean;
  },
): Promise<{
  client: AgentDriver;
  session: SessionState;
  needsPromptPrefix: boolean;
  replayEvents?: AcpEvent[];
}> {
  const { createAgentDriver } = await import("./drivers/index.js");
  if (hooks?.signal?.aborted) {
    throw new Error("Connection aborted");
  }
  const client = await createAgentDriver(
    agent,
    { cwd: opts.cwd, enabled: !opts.noSandbox },
    { autoApprove: opts.autoApprove },
  );
  hooks?.onClientCreated?.(client);

  if (hooks?.signal?.aborted) {
    await client.close().catch(() => {});
    throw new Error("Connection aborted");
  }

  try {
    await client.start();
    if (hooks?.signal?.aborted) {
      throw new Error("Connection aborted");
    }

    const shouldAppend = Boolean(systemPromptAppend && !opts.noSystemPrompt);
    let session: SessionState;
    let needsPromptPrefix = false;
    let replayEvents: AcpEvent[] | undefined;

    if (opts.resume) {
      if (client.getCapabilities()?.loadSession !== true) {
        throw new Error(
          `Agent '${agent.id}' does not support resuming sessions (loadSession capability missing).`,
        );
      }
      if (shouldAppend && !client.supportsSystemPrompt()) {
        needsPromptPrefix = true;
      }
      let unsubReplay: (() => void) | undefined;
      if (hooks?.collectReplay) {
        const collected: AcpEvent[] = [];
        replayEvents = collected;
        unsubReplay = client.onEvent((ev) => {
          if (
            ev.type === "agent_chunk" ||
            ev.type === "thought_chunk" ||
            ev.type === "user_chunk" ||
            ev.type === "tool_call" ||
            ev.type === "usage" ||
            ev.type === "mode" ||
            ev.type === "config_options" ||
            ev.type === "commands" ||
            ev.type === "session_info" ||
            ev.type === "notice"
          ) {
            if (ev.sessionId === opts.resume) {
              collected.push(ev);
            }
          }
        });
      }
      try {
        session = await client.loadSession({
          sessionId: opts.resume,
          cwd: opts.cwd,
          systemPromptAppend: shouldAppend && client.supportsSystemPrompt() ? systemPromptAppend : undefined,
        });
      } finally {
        unsubReplay?.();
      }
    } else {
      if (shouldAppend && !client.supportsSystemPrompt()) {
        needsPromptPrefix = true;
      }
      session = await client.newSession({
        cwd: opts.cwd,
        systemPromptAppend: shouldAppend && client.supportsSystemPrompt() ? systemPromptAppend : undefined,
        mcpServers: [],
      });
    }

    if (hooks?.signal?.aborted) {
      throw new Error("Connection aborted");
    }
    await applyInitialOptions(client, session, opts, defaultModel);
    if (hooks?.signal?.aborted) {
      throw new Error("Connection aborted");
    }
    return { client, session, needsPromptPrefix, replayEvents };
  } catch (err) {
    await client.close().catch(() => {});
    throw err;
  }
}

function requireNonFlagValue(argv: string[], index: number, flag: string): string {
  const val = argv[index];
  if (index >= argv.length || val === undefined || val === "" || val.startsWith("-")) {
    throw new Error(`Missing value for ${flag}`);
  }
  return val;
}

function extractSwarmSubcommand(
  rawArgv: string[],
): { swarmArgv: string[] } | { error: string } | null {
  const forwarded: string[] = [];
  const swarmSupportedBool = new Set(["-y", "--yes", "--auto-approve", "--yolo", "--no-sandbox"]);
  const swarmSupportedValue = new Set(["-a", "--agent", "-C", "--cwd"]);
  const singleValueFlags = new Set(["-m", "--model", "--mode", "--theme", "--config-dir", "-p", "--prompt", "--print", "-r", "--resume"]);
  const unsupportedBeforeSwarm: string[] = [];

  for (let i = 0; i < rawArgv.length; i++) {
    const rawArg = rawArgv[i];
    if (rawArg === "--") return null;

    let arg = rawArg;
    let inlineValue: string | undefined;
    if (rawArg.startsWith("--")) {
      const eqIdx = rawArg.indexOf("=");
      if (eqIdx !== -1) {
        arg = rawArg.slice(0, eqIdx);
        inlineValue = rawArg.slice(eqIdx + 1);
      }
    }

    if (swarmSupportedBool.has(arg)) {
      if (inlineValue !== undefined) return null;
      forwarded.push(arg);
      continue;
    }

    if (swarmSupportedValue.has(arg)) {
      if (inlineValue !== undefined) {
        if (inlineValue === "") return null;
        forwarded.push(arg, inlineValue);
      } else {
        const next = rawArgv[i + 1];
        if (next === undefined || next === "" || next.startsWith("-")) return null;
        forwarded.push(arg, next);
        i++;
      }
      continue;
    }

    if (singleValueFlags.has(arg)) {
      unsupportedBeforeSwarm.push(arg);
      if (inlineValue === undefined) {
        if (i + 1 >= rawArgv.length) return null;
        i++;
      }
      continue;
    }

    if (rawArg.startsWith("-")) {
      unsupportedBeforeSwarm.push(arg);
      continue;
    }

    if (rawArg === "swarm") {
      if (unsupportedBeforeSwarm.length > 0) {
        return {
          error: `Flag '${unsupportedBeforeSwarm[0]}' cannot be combined with 'pile swarm'. Pass swarm options after 'swarm'.`,
        };
      }
      return { swarmArgv: [...forwarded, ...rawArgv.slice(i + 1)] };
    }

    return null;
  }

  return null;
}

async function runSwarmCli(argv: string[]): Promise<number> {
  let list = false;
  let showBoard = false;
  let boardId: string | undefined;
  let worktree = false;
  let keepAlive = false;
  let autoApprove = false;
  let noSandbox = false;
  let agentOverride: string | undefined;
  let cwd = process.cwd();
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      process.stdout.write(`Usage:
  pile swarm --list
  pile swarm --board [swarmId]
  pile swarm [--worktree|-w] [--keep|-k] [--yes|-y] [-a <agent>] [-C <dir>] "<task1> | <task2>"
`);
      return 0;
    } else if (arg === "--list" || arg === "-l") {
      list = true;
    } else if (arg === "--board" || arg === "-b") {
      showBoard = true;
      const next = argv[i + 1];
      if (next && !next.startsWith("-") && !next.includes("|")) {
        boardId = next;
        i++;
      }
    } else if (arg === "--worktree" || arg === "-w") {
      worktree = true;
    } else if (arg === "--keep" || arg === "-k") {
      keepAlive = true;
    } else if (arg === "--yes" || arg === "-y" || arg === "--auto-approve" || arg === "--yolo") {
      autoApprove = true;
    } else if (arg === "--no-sandbox") {
      noSandbox = true;
    } else if (arg === "-a" || arg === "--agent") {
      agentOverride = requireNonFlagValue(argv, ++i, arg);
    } else if (arg === "-C" || arg === "--cwd") {
      cwd = path.resolve(requireNonFlagValue(argv, ++i, arg));
    } else if (arg.startsWith("-")) {
      process.stderr.write(`Unknown swarm flag: ${arg}\n`);
      return 1;
    } else {
      positional.push(arg);
    }
  }

  const [{ findPileHome, loadPileContext, loadSettings }, { loadTheme }, boardMod] = await Promise.all([
    import("./env/config.js"),
    import("./env/theme.js"),
    import("./swarm/board.js"),
  ]);
  const pileHome = findPileHome();

  if (list) {
    const swarms = boardMod.listSwarms({ pileHome });
    if (swarms.length === 0) {
      process.stdout.write("No swarms found.\n");
      return 0;
    }
    for (const s of swarms) {
      const when = s.updatedAt > 0 ? new Date(s.updatedAt).toISOString().replace("T", " ").slice(0, 19) : "unknown";
      process.stdout.write(
        `${s.id}  ${s.messageCount} msgs  ${when}${s.title ? `  ${s.title}` : ""}${s.lastPreview ? `  — ${s.lastPreview}` : ""}\n`,
      );
    }
    return 0;
  }

  if (showBoard) {
    const targetId = boardId ?? boardMod.listSwarms({ pileHome, limit: 1 })[0]?.id;
    if (!targetId) {
      process.stdout.write("No swarm boards found.\n");
      return 0;
    }
    const board = boardMod.openSwarmBoard(targetId, { pileHome });
    if (!board) {
      process.stderr.write(`Swarm board not found: ${targetId}\n`);
      return 1;
    }
    const theme = loadTheme("minimal", pileHome);
    const cols = process.stdout.isTTY && process.stdout.columns ? process.stdout.columns : 100;
    const lines = boardMod.formatBoardLines(board.read({ limit: 50 }), theme, cols, {
      title: `Swarm Board · ${board.swarmId} (${board.getMessageCount()} msgs)`,
    });
    process.stdout.write(lines.join("\n") + "\n");
    return 0;
  }

  const rawPrompt = positional.join(" ").trim();
  const { SwarmManager, parseSwarmSegments } = await import("./swarm/manager.js");
  const segments = parseSwarmSegments(rawPrompt);
  if (segments.length === 0) {
    process.stderr.write("Usage: pile swarm [--worktree] [--keep] [--yes] \"<task1> | <task2>\"\n");
    return 1;
  }

  const cwdErr = validateCwd(cwd);
  if (cwdErr) {
    process.stderr.write(`${cwdErr}\n`);
    return 1;
  }

  const { findAgent, pickDefaultAgent, resolveAgents } = await import("./acp/registry.js");
  const agents = resolveAgents();
  const settings = loadSettings(pileHome);
  const defaultAgent = agentOverride
    ? findAgent(agentOverride, agents)
    : settings.defaultAgent
      ? findAgent(settings.defaultAgent, agents) ?? pickDefaultAgent(agents)
      : pickDefaultAgent(agents);

  const specs = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const workerName = seg.name ?? `worker-${i + 1}`;
    const agent = seg.agentId ? findAgent(seg.agentId, agents) : defaultAgent;
    const taskPrompt = seg.prompt;
    if (!agent) {
      const requested = seg.agentId ?? agentOverride ?? settings.defaultAgent;
      const detail = requested ? ` '${requested}'` : "";
      process.stderr.write(
        `Unknown agent${detail} for swarm task ${i + 1}. Run 'pile --list-agents' to see discovered ACP agents.\n`,
      );
      return 1;
    }
    if (!agent.available) {
      process.stderr.write(`Agent '${agent.id}' unavailable (${agent.launchHint}).\n`);
      return 1;
    }
    specs.push({
      name: workerName,
      title: taskPrompt.length > 48 ? `${taskPrompt.slice(0, 47)}…` : taskPrompt,
      prompt: taskPrompt,
      agent,
      cwd,
      autoApprove,
      worktree,
      keepAlive,
    });
  }

  const compat = loadPileContext({ cwd });
  const manager = new SwarmManager();
  let interrupted = false;
  let signalCode: number | undefined;
  const onSignal = (code: number) => {
    if (interrupted) {
      process.exit(code);
    }
    interrupted = true;
    signalCode = code;
    void manager
      .cancelAll()
      .then(() => manager.close())
      .catch(() => {})
      .finally(() => {
        process.exit(code);
      });
  };
  const onSigint = () => onSignal(130);
  const onSigterm = () => onSignal(143);
  const onSighup = () => onSignal(129);
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  process.on("SIGHUP", onSighup);

  const offBoard = manager.onBoardMessage((msg) => {
    const target = msg.to.length > 0 ? ` -> ${msg.to.map((t) => `@${t}`).join(" ")}` : "";
    const firstLine = msg.text.split(/\r?\n/)[0] ?? "";
    process.stderr.write(`[#${msg.seq} ${msg.kind}] ${msg.from}${target}: ${firstLine}\n`);
  });

  try {
    const results = await manager.runSwarm(specs, {
      sandbox: { cwd, enabled: !noSandbox },
      systemPromptAppend: compat.systemPromptAppend.trim() || undefined,
      pileHome,
      worktree,
      keepAlive,
    });
    if (keepAlive && !interrupted) {
      await manager.waitForRouting(30_000);
    }
    const swarmId = manager.getActiveSwarmId();
    if (swarmId) {
      process.stdout.write(`swarm ${swarmId} (${results.length} workers)\n`);
    }
    let allOk = true;
    for (const r of results) {
      const latest = manager.getWorker(r.id) ?? r;
      const ok = (latest.status === "completed" || latest.status === "waiting") && !latest.error;
      if (!ok) allOk = false;
      const wt = latest.branch ? ` [${latest.branch}]` : "";
      process.stdout.write(
        `${ok ? "✓" : "✗"} @${latest.name ?? latest.id} (${latest.agentId})${wt} [${latest.status}]${latest.error ? `: ${latest.error}` : ""}\n`,
      );
      if (latest.output.trim()) {
        process.stdout.write(latest.output.trim() + "\n");
      }
    }
    return signalCode ?? (allOk ? 0 : 1);
  } catch (err) {
    process.stderr.write(`Swarm failed: ${(err as Error).message}\n`);
    return signalCode ?? 1;
  } finally {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    process.off("SIGHUP", onSighup);
    offBoard();
    await manager.close().catch(() => {});
  }
}

async function main(): Promise<void> {
  const rawArgv = process.argv.slice(2);
  const swarmDispatch = extractSwarmSubcommand(rawArgv);
  if (swarmDispatch) {
    if ("error" in swarmDispatch) {
      process.stderr.write(`${swarmDispatch.error}\n`);
      process.exitCode = 1;
      return;
    }
    try {
      process.exitCode = await runSwarmCli(swarmDispatch.swarmArgv);
    } catch (err) {
      process.stderr.write(`${(err as Error).message}\n`);
      process.exitCode = 1;
    }
    return;
  }

  let opts: CliOptions;
  try {
    opts = parseArgs(rawArgv);
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n`);
    process.exitCode = 1;
    return;
  }

  if (opts.showVersion) {
    process.stdout.write(`${getVersion()}\n`);
    return;
  }

  if (opts.showHelp) {
    printHelp();
    return;
  }

  const {
    findAgent,
    formatAgentTable,
    pickDefaultAgent,
    refreshRegistry,
    resolveAgents,
  } = await import("./acp/registry.js");

  if (opts.refreshRegistry) {
    try {
      const updated = await refreshRegistry();
      process.stdout.write(`Updated ACP registry: ${updated.count} agents -> ${updated.path}\n`);
    } catch (err) {
      process.stderr.write(`Failed to refresh ACP registry: ${(err as Error).message}\n`);
      process.exitCode = 1;
    }
    return;
  }

  const agents = resolveAgents();

  if (opts.listAgents) {
    process.stdout.write(formatAgentTable(agents) + "\n");
    return;
  }

  const cwdError = validateCwd(opts.cwd);
  if (cwdError) {
    process.stderr.write(`${cwdError}\n`);
    process.exitCode = 1;
    return;
  }

  const [{ findPileHome, loadPileContext, loadSettings }, { loadTheme }] = await Promise.all([
    import("./env/config.js"),
    import("./env/theme.js"),
  ]);
  const settings = loadSettings(findPileHome());

  let selected: ResolvedAgent | undefined;
  let resolvedDefaultAgent: ResolvedAgent | undefined;
  if (settings.defaultAgent) {
    resolvedDefaultAgent = findAgent(settings.defaultAgent, agents);
  }
  if (opts.agent) {
    selected = findAgent(opts.agent, agents);
  } else if (settings.defaultAgent) {
    selected = resolvedDefaultAgent;
    if (!selected) {
      process.stderr.write(
        `Warning: defaultAgent '${settings.defaultAgent}' from settings.json not found; using auto-detected default.\n`,
      );
      selected = pickDefaultAgent(agents);
    }
  } else {
    selected = pickDefaultAgent(agents);
  }

  if (!selected) {
    const msg = opts.agent
      ? `Agent '${opts.agent}' not found. Run 'pile --list-agents' to see discovered ACP agents.`
      : `No available ACP agents found. Install vibe-acp or another ACP agent, or configure ~/.pile/agents.json.`;
    process.stderr.write(msg + "\n");
    process.exitCode = 1;
    return;
  }

  if (!selected.available) {
    process.stderr.write(
      `Agent '${selected.id}' is not currently available (${selected.launchHint}).\n`,
    );
    process.exitCode = 1;
    return;
  }

  const effectiveDefaultModel =
    resolvedDefaultAgent && selected.id === resolvedDefaultAgent.id
      ? settings.defaultModel
      : undefined;

  if (!process.stdout.isTTY && process.stdin.isTTY && opts.prompt === undefined) {
    process.stderr.write(
      `No prompt provided. Use -p "<prompt>" or pipe input via stdin.\n`,
    );
    process.exitCode = 1;
    return;
  }

  if (process.env.TERM === "dumb" && opts.prompt === undefined && process.stdin.isTTY && process.stdout.isTTY) {
    process.stderr.write(`TERM=dumb: use -p "<prompt>" for non-interactive mode\n`);
    process.exitCode = 1;
    return;
  }

  const isHeadless = opts.prompt !== undefined || !process.stdin.isTTY || !process.stdout.isTTY;
  let headlessPrompt = opts.prompt;
  if (isHeadless && headlessPrompt === undefined) {
    let stdinText = "";
    for await (const chunk of process.stdin) {
      stdinText += chunk.toString();
    }
    const trimmed = stdinText.trim();
    if (!trimmed) {
      process.stderr.write("No prompt provided on stdin and terminal is not interactive.\n");
      process.exitCode = 1;
      return;
    }
    headlessPrompt = trimmed;
  }

  const extraConfigDir = validateConfigDir(opts.configDir);
  const compat = loadPileContext({
    cwd: opts.cwd,
    themeOverride: opts.theme,
    extraConfigDir,
  });
  const theme = loadTheme(compat.themeName, compat.pileHome, compat.extraConfigDir);
  const sysAppend = compat.systemPromptAppend.trim() || undefined;

  if (isHeadless) {
    let connected: { client: AgentDriver; session: SessionState; needsPromptPrefix: boolean };
    const connectTimeout = new AbortController();
    const timer = setTimeout(() => {
      connectTimeout.abort();
    }, HEADLESS_CONNECT_TIMEOUT_MS);
    timer.unref?.();
    let pendingHeadlessClient: AgentDriver | undefined;
    let connectInterrupted = false;
    let connectSignalCode: number | undefined;
    const onConnectSignal = (code: number) => {
      if (connectInterrupted) {
        process.exit(code);
      }
      connectInterrupted = true;
      connectSignalCode = code;
      connectTimeout.abort();
      void (pendingHeadlessClient?.close().catch(() => {}) ?? Promise.resolve()).finally(() => {
        process.exit(code);
      });
    };
    const onConnectSigint = () => onConnectSignal(130);
    const onConnectSigterm = () => onConnectSignal(143);
    const onConnectSighup = () => onConnectSignal(129);
    process.on("SIGINT", onConnectSigint);
    process.on("SIGTERM", onConnectSigterm);
    process.on("SIGHUP", onConnectSighup);
    process.stderr.write(`connecting to ${selected.id}…\n`);
    try {
      connected = await Promise.race([
        createConnectedSession(selected, opts, sysAppend, effectiveDefaultModel, {
          signal: connectTimeout.signal,
          onClientCreated: (c) => {
            pendingHeadlessClient = c;
          },
        }),
        new Promise<never>((_, reject) => {
          connectTimeout.signal.addEventListener(
            "abort",
            () => {
              reject(new Error(`Timed out after ${HEADLESS_CONNECT_TIMEOUT_MS}ms connecting to '${selected!.id}'`));
            },
            { once: true },
          );
        }),
      ]);
    } catch (err) {
      await pendingHeadlessClient?.close().catch(() => {});
      if (connectInterrupted) {
        process.exitCode = connectSignalCode ?? 130;
        return;
      }
      process.stderr.write(`Failed to start agent '${selected.id}': ${(err as Error).message}\n`);
      process.exitCode = 1;
      return;
    } finally {
      clearTimeout(timer);
      process.off("SIGINT", onConnectSigint);
      process.off("SIGTERM", onConnectSigterm);
      process.off("SIGHUP", onConnectSighup);
    }

    const prefix = connected.needsPromptPrefix ? sysAppend : undefined;
    const code = await runHeadless(
      connected.client,
      connected.session,
      headlessPrompt ?? "",
      prefix,
    );
    process.exitCode = code;
    return;
  }

  const [{ FileIndex }, { PileApp }] = await Promise.all([
    import("./env/files.js"),
    import("./tui/app.js"),
  ]);
  const fileIndex = new FileIndex(opts.cwd);

  let activeClient: AgentDriver | undefined;
  let pendingClient: AgentDriver | undefined;
  let pendingInitialClient: AgentDriver | undefined;
  let shuttingDown = false;
  let initialSuperseded = false;
  let closePromise: Promise<void> | undefined;
  const connectAbort = new AbortController();
  const initialConnectAbort = new AbortController();

  const closeTrackedClients = (): Promise<void> => {
    if (closePromise) return closePromise;
    initialConnectAbort.abort();
    connectAbort.abort();
    const clients = new Set<AgentDriver>();
    if (pendingInitialClient) clients.add(pendingInitialClient);
    if (pendingClient) clients.add(pendingClient);
    if (activeClient) clients.add(activeClient);
    pendingInitialClient = undefined;
    pendingClient = undefined;
    activeClient = undefined;
    closePromise = Promise.all(Array.from(clients, (c) => c.close().catch(() => {}))).then(() => {});
    return closePromise;
  };

  const app = new PileApp({
    initialAgent: selected,
    connect: async () => {
      const connected = await createConnectedSession(
        selected,
        opts,
        sysAppend,
        effectiveDefaultModel,
        {
          signal: initialConnectAbort.signal,
          collectReplay: Boolean(opts.resume),
          onClientCreated: (c) => {
            pendingInitialClient = c;
          },
        },
      );
      if (pendingInitialClient === connected.client) {
        pendingInitialClient = undefined;
      }
      if (initialSuperseded || initialConnectAbort.signal.aborted || shuttingDown) {
        await connected.client.close().catch(() => {});
        throw new Error("Connection aborted");
      }
      activeClient = connected.client;
      return connected;
    },
    compat,
    theme,
    fileIndex,
    availableAgents: agents,
    systemPromptAppend: opts.noSystemPrompt ? "" : sysAppend,
    sandboxEnabled: !opts.noSandbox,
    onSwitchAgent: async (nextAgent) => {
      const next = await createConnectedSession(
        nextAgent,
        { ...opts, mode: undefined, model: undefined, resume: undefined },
        sysAppend,
        undefined,
        {
          signal: connectAbort.signal,
          onClientCreated: (c) => {
            pendingClient = c;
          },
        },
      );
      if (pendingClient === next.client) {
        pendingClient = undefined;
      }
      if (connectAbort.signal.aborted || shuttingDown) {
        await next.client.close().catch(() => {});
        throw new Error("Connection aborted");
      }
      initialSuperseded = true;
      initialConnectAbort.abort();
      if (pendingInitialClient) {
        const stale = pendingInitialClient;
        pendingInitialClient = undefined;
        await stale.close().catch(() => {});
      }
      activeClient = next.client;
      return {
        client: next.client,
        session: next.session,
        needsPromptPrefix: next.needsPromptPrefix,
      };
    },
  });

  const handleFatalSignal = (code: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    void app
      .stop()
      .catch(() => {})
      .then(() => closeTrackedClients())
      .finally(() => {
        process.exit(code);
      });
  };
  const onSigterm = () => handleFatalSignal(143);
  const onSighup = () => handleFatalSignal(129);
  const cleanupSignals = () => {
    process.off("SIGTERM", onSigterm);
    process.off("SIGHUP", onSighup);
  };
  process.on("SIGTERM", onSigterm);
  process.on("SIGHUP", onSighup);

  try {
    await app.start();
  } finally {
    shuttingDown = true;
    cleanupSignals();
    await app.stop();
    await closeTrackedClients();
    if (process.stdin.isTTY) {
      process.stdin.pause();
    }
  }
}

void main().catch((err) => {
  process.stderr.write(`Fatal error: ${(err as Error)?.message ?? String(err)}\n`);
  process.exitCode = 1;
});
