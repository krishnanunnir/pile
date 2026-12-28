#!/usr/bin/env node
import path from "node:path";
import process from "node:process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

import type { AcpClient } from "./acp/client.js";
import type { CliOptions, ResolvedAgent, SessionState } from "./types.js";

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
    } else if (arg === "--yes" || arg === "--auto-approve" || arg === "-y") {
      rejectInlineValue(arg);
      opts.autoApprove = true;
    } else if (!rawArg.startsWith("-") && opts.prompt === undefined) {
      opts.prompt = argv.slice(i).join(" ");
      break;
    } else if (rawArg.startsWith("-")) {
      throw new Error(`Unknown flag: ${rawArg}`);
    }
  }

  return opts;
}

function printHelp(): void {
  const version = getVersion();
  process.stdout.write(`pi-lite v${version} — Lightweight Pi-like coding agent powered by ACP v1

Usage:
  pi-lite [options] [prompt...]

Options:
  -a, --agent <id>       ACP agent ID or alias (e.g. vibe, claude, codex, gemini, pi)
  -C, --cwd <dir>        Working directory (default: current directory)
  -m, --model <id>       Preferred model value for session config option
      --mode <id>        Initial agent mode ID
      --theme <name>     Theme name (loads from ~/.pi-lite/themes or ~/pi/agent/themes)
  -p, --prompt <text>    One-shot headless prompt mode (streams to stdout and exits)
  -r, --resume <id>      Resume an existing ACP session ID
      --list-agents      List discovered ACP agents from T3 registry & local PATH
      --no-sandbox       Disable fs read/write sandbox for client handlers
      --no-system-prompt Do not append ~/pi AGENTS.md/TOOLS.md context
  -y, --auto-approve     Auto-approve agent permission requests
  -v, --version          Print version and exit
  -h, --help             Show this help message
`);
}

async function applyInitialOptions(
  client: AcpClient,
  session: SessionState,
  opts: CliOptions,
): Promise<void> {
  if (opts.mode) {
    try {
      await client.setMode(session.sessionId, opts.mode);
    } catch (err) {
      process.stderr.write(`Warning: failed to set mode '${opts.mode}': ${(err as Error).message}\n`);
    }
  }

  if (opts.model) {
    const modelOpt = session.configOptions.find(
      (o) => o.category === "model" || o.id === "model",
    );
    if (modelOpt) {
      try {
        await client.setConfigOption(session.sessionId, modelOpt.id, opts.model);
      } catch (err) {
        process.stderr.write(`Warning: failed to set model '${opts.model}': ${(err as Error).message}\n`);
      }
    } else {
      process.stderr.write(`Warning: agent does not expose a selectable 'model' config option.\n`);
    }
  }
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
  client: AcpClient,
  session: SessionState,
  promptText: string,
  systemPromptPrefix?: string,
): Promise<number> {
  let exitCode = 0;
  let terminating = false;

  const unsub = client.onEvent((ev) => {
    switch (ev.type) {
      case "agent_chunk":
        if (ev.sessionId === session.sessionId) process.stdout.write(ev.text);
        break;
      case "tool_call":
        if (ev.sessionId === session.sessionId && ev.tool.status === "failed") {
          process.stderr.write(`\n[tool failed] ${ev.tool.title}\n`);
        }
        break;
      case "notice":
        if (ev.sessionId === session.sessionId) {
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

  const onSigint = () => {
    void client.cancel(session.sessionId);
  };

  const cleanupSignals = () => {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    process.off("SIGHUP", onSighup);
  };

  const handleFatalSignal = (_sig: "SIGTERM" | "SIGHUP", code: number) => {
    if (terminating) return;
    terminating = true;
    exitCode = code;
    cleanupSignals();
    unsub();
    void client.cancel(session.sessionId).catch(() => {});
    void client.close().catch(() => {}).finally(() => {
      process.exit(code);
    });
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
    return exitCode;
  } finally {
    cleanupSignals();
    unsub();
    await client.close();
  }
}

async function createConnectedSession(
  agent: ResolvedAgent,
  opts: CliOptions,
  systemPromptAppend: string | undefined,
): Promise<{ client: AcpClient; session: SessionState; needsPromptPrefix: boolean }> {
  const { AcpClient: AcpClientImpl } = await import("./acp/client.js");
  const client = new AcpClientImpl(
    agent,
    { cwd: opts.cwd, enabled: !opts.noSandbox },
    { autoApprove: opts.autoApprove },
  );

  try {
    await client.start();

    const shouldAppend = Boolean(systemPromptAppend && !opts.noSystemPrompt);
    let session: SessionState;
    let needsPromptPrefix = false;

    if (opts.resume) {
      if (client.getCapabilities()?.loadSession !== true) {
        throw new Error(
          `Agent '${agent.id}' does not support resuming sessions (loadSession capability missing).`,
        );
      }
      session = await client.loadSession({ sessionId: opts.resume, cwd: opts.cwd });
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

    await applyInitialOptions(client, session, opts);
    return { client, session, needsPromptPrefix };
  } catch (err) {
    await client.close().catch(() => {});
    throw err;
  }
}

async function main(): Promise<void> {
  let opts: CliOptions;
  try {
    opts = parseArgs(process.argv.slice(2));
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
    resolveAgents,
  } = await import("./acp/registry.js");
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

  const selected = opts.agent ? findAgent(opts.agent, agents) : pickDefaultAgent(agents);
  if (!selected) {
    const msg = opts.agent
      ? `Agent '${opts.agent}' not found. Run 'pi-lite --list-agents' to see discovered ACP agents.`
      : `No available ACP agents found. Install vibe-acp or another ACP agent, or configure ~/.pi-lite/agents.json.`;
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

  const [{ loadPiCompatContext }, { loadTheme }] = await Promise.all([
    import("./pi-compat/config.js"),
    import("./pi-compat/theme.js"),
  ]);
  const compat = loadPiCompatContext({ cwd: opts.cwd, themeOverride: opts.theme });
  const theme = loadTheme(compat.themeName, compat.piAgentDir, compat.piLiteDir);
  const sysAppend = compat.systemPromptAppend.trim() || undefined;

  let connected: { client: AcpClient; session: SessionState; needsPromptPrefix: boolean };
  try {
    connected = await createConnectedSession(selected, opts, sysAppend);
  } catch (err) {
    process.stderr.write(`Failed to start agent '${selected.id}': ${(err as Error).message}\n`);
    process.exitCode = 1;
    return;
  }

  if (isHeadless) {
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

  const [{ FileIndex }, { PiLiteApp }] = await Promise.all([
    import("./pi-compat/files.js"),
    import("./tui/app.js"),
  ]);
  const fileIndex = new FileIndex(opts.cwd);
  void fileIndex.refresh();

  let activeClient = connected.client;
  const app = new PiLiteApp({
    client: connected.client,
    session: connected.session,
    compat,
    theme,
    fileIndex,
    availableAgents: agents,
    needsPromptPrefix: connected.needsPromptPrefix,
    systemPromptAppend: opts.noSystemPrompt ? "" : sysAppend,
    onSwitchAgent: async (nextAgent) => {
      const prevClient = activeClient;
      const next = await createConnectedSession(
        nextAgent,
        { ...opts, mode: undefined, model: undefined, resume: undefined },
        sysAppend,
      );
      activeClient = next.client;
      await prevClient.close().catch(() => {});
      return {
        client: next.client,
        session: next.session,
        needsPromptPrefix: next.needsPromptPrefix,
      };
    },
  });

  let shuttingDown = false;
  const handleFatalSignal = (code: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    cleanupSignals();
    void app
      .stop()
      .catch(() => {})
      .then(() => activeClient.close().catch(() => {}))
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
    cleanupSignals();
    await app.stop();
    await activeClient.close();
  }
}

void main().catch((err) => {
  process.stderr.write(`Fatal error: ${(err as Error)?.message ?? String(err)}\n`);
  process.exitCode = 1;
});
