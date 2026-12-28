import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CLI_PATH = path.join(REPO_ROOT, "dist", "src", "cli.js");

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

function runCli(
  args: string[],
  opts?: { stdin?: string; env?: Record<string, string | undefined>; cwd?: string; timeoutMs?: number },
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd: opts?.cwd ?? REPO_ROOT,
      env: { ...process.env, ...opts?.env },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let done = false;

    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      child.kill("SIGKILL");
      reject(new Error(`CLI timed out after ${opts?.timeoutMs ?? 10_000}ms (args=${JSON.stringify(args)})`));
    }, opts?.timeoutMs ?? 10_000);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code, signal) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });

    if (opts?.stdin !== undefined) {
      child.stdin.write(opts.stdin);
    }
    child.stdin.end();
  });
}

function runCommand(cmd: string, args: string[], cwd: string): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

/** Write a minimal mock ACP agent script and a custom agents.json in a temp HOME. */
function setupMockAgentEnv(opts: {
  loadSession?: boolean;
  requestPermission?: boolean;
  hangPrompt?: boolean;
  echoPrompt?: boolean;
  stopReason?: string;
  configOptions?: Array<{ id: string; name: string; currentValue: string; options: Array<{ value: string; name: string }> }>;
  agentId?: string;
}): {
  homeDir: string;
  pileHome: string;
  cwd: string;
  readyFile: string;
  setConfigFile: string;
} {
  const homeDir = makeTmp("pile-cli-home-");
  const cwd = makeTmp("pile-cli-cwd-");
  const pileHome = path.join(homeDir, ".pile");
  fs.mkdirSync(pileHome, { recursive: true });
  const readyFile = path.join(homeDir, "ready.flag");
  const setConfigFile = path.join(homeDir, "set-config.json");
  const agentId = opts.agentId ?? "mock-acp";

  const agentScriptPath = path.join(pileHome, "mock-acp.mjs");
  const agentSource = `
import fs from "node:fs";
import readline from "node:readline";

const loadSessionCap = ${JSON.stringify(Boolean(opts.loadSession))};
const requestPermission = ${JSON.stringify(Boolean(opts.requestPermission))};
const hangPrompt = ${JSON.stringify(Boolean(opts.hangPrompt))};
const echoPrompt = ${JSON.stringify(Boolean(opts.echoPrompt))};
const stopReason = ${JSON.stringify(opts.stopReason ?? "end_turn")};
const configOptions = ${JSON.stringify(opts.configOptions ?? [])};
const readyFile = ${JSON.stringify(readyFile)};
const setConfigFile = ${JSON.stringify(setConfigFile)};

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

let nextReqId = 1;
const pending = new Map();

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  if (msg.id !== undefined && msg.method === undefined) {
    const resolver = pending.get(msg.id);
    if (resolver) {
      pending.delete(msg.id);
      resolver(msg);
    }
    return;
  }

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: loadSessionCap },
        agentInfo: { name: "mock-acp", version: "0.0.1" },
      },
    });
  } else if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "sess-mock-1", configOptions },
    });
  } else if (msg.method === "session/load") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { configOptions },
    });
  } else if (msg.method === "session/set_config_option") {
    fs.writeFileSync(setConfigFile, JSON.stringify(msg.params), "utf8");
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { configOptions },
    });
  } else if (msg.method === "session/cancel") {
    // ignore
  } else if (msg.method === "session/prompt") {
    if (hangPrompt) {
      fs.writeFileSync(readyFile, "1", "utf8");
      return;
    }
    if (requestPermission) {
      const permId = nextReqId++;
      pending.set(permId, (resp) => {
        const outcome = resp.result?.outcome;
        const text = outcome?.outcome === "selected" ? "approved:" + outcome.optionId : "cancelled";
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: msg.params.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { stopReason: "end_turn" },
        });
      });
      send({
        jsonrpc: "2.0",
        id: permId,
        method: "session/request_permission",
        params: {
          sessionId: msg.params.sessionId,
          toolCall: { toolCallId: "tc-1", title: "Write secret.txt", kind: "edit" },
          options: [
            { optionId: "allow", name: "Allow once", kind: "allow_once" },
            { optionId: "deny", name: "Reject", kind: "reject_once" },
          ],
        },
      });
    } else {
      const text = echoPrompt
        ? (msg.params.prompt ?? []).map((b) => b.text ?? "").join("")
        : "ok";
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason },
      });
    }
  }
});
`;
  fs.writeFileSync(agentScriptPath, agentSource, "utf8");

  fs.writeFileSync(
    path.join(pileHome, "agents.json"),
    JSON.stringify([
      {
        id: agentId,
        name: "Mock ACP",
        command: process.execPath,
        args: [agentScriptPath],
      },
    ]),
    "utf8",
  );

  return { homeDir, pileHome, cwd, readyFile, setConfigFile };
}

describe("cli", () => {
  it("supports --help, --version, and --list-agents with pile branding", async () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
      version: string;
    };

    const help = await runCli(["--help"]);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /^pile v/);
    assert.match(help.stdout, /Usage:\s+pile \[options\]/);
    assert.match(help.stdout, /--agent/);
    assert.match(help.stdout, /--print/);
    assert.match(help.stdout, /--yolo/);
    assert.match(help.stdout, /--config-dir/);
    assert.match(help.stdout, /--refresh-registry/);
    assert.doesNotMatch(help.stdout, /pi-lite/);

    const loneHelp = await runCli(["help"]);
    assert.equal(loneHelp.code, 0);
    assert.match(loneHelp.stdout, /^pile v/);

    const version = await runCli(["--version"]);
    assert.equal(version.code, 0);
    assert.equal(version.stdout.trim(), pkg.version);

    const loneVersion = await runCli(["version"]);
    assert.equal(loneVersion.code, 0);
    assert.equal(loneVersion.stdout.trim(), pkg.version);

    const list = await runCli(["--list-agents"]);
    assert.equal(list.code, 0);
    assert.ok(list.stdout.trim().length > 0);
  });

  it("errors clearly when value flags are missing their value", async () => {
    const flags = [
      "--agent",
      "-a",
      "--cwd",
      "-C",
      "--model",
      "-m",
      "--mode",
      "--theme",
      "--config-dir",
      "--prompt",
      "-p",
      "--resume",
      "-r",
    ];
    for (const flag of flags) {
      const res = await runCli([flag]);
      assert.equal(res.code, 1, `expected exit 1 for ${flag}`);
      assert.match(res.stderr, new RegExp(`Missing value for ${flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    }
  });

  it("supports --flag=value syntax and rejects inline values on boolean flags", async () => {
    const res = await runCli(["--agent=nonexistent"]);
    assert.equal(res.code, 1);
    assert.match(res.stderr, /Agent 'nonexistent' not found/);
    assert.match(res.stderr, /pile --list-agents/);
    assert.doesNotMatch(res.stderr, /Unknown flag/);

    const emptyAgent = await runCli(["--agent="]);
    assert.equal(emptyAgent.code, 1);
    assert.match(emptyAgent.stderr, /Missing value for --agent/);

    const boolVal = await runCli(["--help=true"]);
    assert.equal(boolVal.code, 1);
    assert.match(boolVal.stderr, /Unexpected value for --help/);

    const refreshVal = await runCli(["--refresh-registry=true"]);
    assert.equal(refreshVal.code, 1);
    assert.match(refreshVal.stderr, /Unexpected value for --refresh-registry/);
  });

  it("rejects unknown flags cleanly", async () => {
    const res = await runCli(["--unknown-flag"]);
    assert.equal(res.code, 1);
    assert.match(res.stderr, /Unknown flag: --unknown-flag/);
  });

  it("validates --cwd up front before spawning an agent", async () => {
    const missing = path.join(os.tmpdir(), `pile-definitely-missing-${Date.now()}`);
    const res = await runCli(["--cwd", missing]);
    assert.equal(res.code, 1);
    assert.ok(res.stderr.includes(missing), `expected stderr to reference ${missing}, got: ${res.stderr}`);
    assert.doesNotMatch(res.stderr, /spawn .* ENOENT/);

    const tmpDir = makeTmp("pile-cwd-file-");
    const regularFile = path.join(tmpDir, "file.txt");
    fs.writeFileSync(regularFile, "hello", "utf8");
    const fileRes = await runCli([`--cwd=${regularFile}`]);
    assert.equal(fileRes.code, 1);
    assert.match(fileRes.stderr, /not a directory/);
    assert.ok(fileRes.stderr.includes(regularFile));
  });

  it("treats arguments after -- as positional prompt", async () => {
    const res = await runCli(["--agent", "nonexistent", "--", "--some-prompt"]);
    assert.equal(res.code, 1);
    assert.doesNotMatch(res.stderr, /Unknown flag/);
    assert.match(res.stderr, /Agent 'nonexistent' not found/);
  });

  it("handles piped stdin cleanly for nonexistent agent", async () => {
    const res = await runCli(["--agent", "nonexistent"], { stdin: "hi\n" });
    assert.equal(res.code, 1);
    assert.match(res.stderr, /Agent 'nonexistent' not found/);
  });

  it("loads extra config only when --config-dir is explicitly passed and warns on invalid path", async () => {
    const { homeDir, pileHome, cwd } = setupMockAgentEnv({ echoPrompt: true });
    const extraDir = makeTmp("pile-cli-extra-");
    fs.writeFileSync(path.join(extraDir, "AGENTS.md"), "EXTRA_CONFIG_MARKER", "utf8");
    fs.writeFileSync(
      path.join(homeDir, "pi-agent-marker"),
      "unused",
      "utf8",
    );

    const withoutFlag = await runCli(["--agent", "mock-acp", "--cwd", cwd, "-p", "hello"], {
      env: {
        HOME: homeDir,
        PILE_HOME: pileHome,
        PILE_EXTRA_CONFIG_DIR: undefined,
        PI_CODING_AGENT_DIR: extraDir,
      },
    });
    assert.equal(withoutFlag.code, 0);
    assert.doesNotMatch(withoutFlag.stdout, /EXTRA_CONFIG_MARKER/);
    assert.match(withoutFlag.stdout, /hello/);

    const withFlag = await runCli(
      ["--agent", "mock-acp", "--cwd", cwd, `--config-dir=${extraDir}`, "-p", "hello"],
      {
        env: {
          HOME: homeDir,
          PILE_HOME: pileHome,
          PILE_EXTRA_CONFIG_DIR: undefined,
        },
      },
    );
    assert.equal(withFlag.code, 0);
    assert.match(withFlag.stdout, /EXTRA_CONFIG_MARKER/);

    const missingConfig = path.join(os.tmpdir(), `pile-missing-config-${Date.now()}`);
    const warned = await runCli(
      ["--agent", "mock-acp", "--cwd", cwd, "--config-dir", missingConfig, "-p", "hello"],
      {
        env: {
          HOME: homeDir,
          PILE_HOME: pileHome,
          PILE_EXTRA_CONFIG_DIR: undefined,
        },
      },
    );
    assert.equal(warned.code, 0);
    assert.match(warned.stderr, /Warning: --config-dir/);
    assert.match(warned.stderr, /ignoring/);
  });

  it("uses defaultAgent from ~/.pile/settings.json when --agent is omitted", async () => {
    const { homeDir, pileHome, cwd } = setupMockAgentEnv({ agentId: "preferred-mock" });
    fs.writeFileSync(
      path.join(pileHome, "settings.json"),
      JSON.stringify({ defaultAgent: "preferred-mock" }),
      "utf8",
    );

    const res = await runCli(["--cwd", cwd, "-p", "hello"], {
      env: { HOME: homeDir, PILE_HOME: pileHome, PILE_EXTRA_CONFIG_DIR: undefined },
    });
    assert.equal(res.code, 0);
    assert.match(res.stdout, /ok/);
  });

  it("cancels permission requests in non-TTY headless mode unless -y is passed", async () => {
    const { homeDir, pileHome, cwd } = setupMockAgentEnv({ requestPermission: true });

    const denied = await runCli(["--agent", "mock-acp", "--cwd", cwd], {
      stdin: "hello\n",
      env: { HOME: homeDir, PILE_HOME: pileHome, PILE_EXTRA_CONFIG_DIR: undefined },
    });
    assert.equal(denied.code, 0);
    assert.match(denied.stdout, /cancelled/);
    assert.match(denied.stderr, /\[permission denied\]/);
    assert.match(denied.stderr, /--auto-approve/);

    const allowed = await runCli(["--agent", "mock-acp", "--cwd", cwd, "-y"], {
      stdin: "hello\n",
      env: { HOME: homeDir, PILE_HOME: pileHome, PILE_EXTRA_CONFIG_DIR: undefined },
    });
    assert.equal(allowed.code, 0);
    assert.match(allowed.stdout, /approved:allow/);
    assert.doesNotMatch(allowed.stderr, /\[permission denied\]/);
  });

  it("checks loadSession capability when --resume is passed", async () => {
    const { homeDir, pileHome, cwd } = setupMockAgentEnv({ loadSession: false });
    const res = await runCli(["--agent", "mock-acp", "--cwd", cwd, "--resume", "sess-123", "-p", "hi"], {
      env: { HOME: homeDir, PILE_HOME: pileHome, PILE_EXTRA_CONFIG_DIR: undefined },
    });
    assert.equal(res.code, 1);
    assert.match(res.stderr, /does not support resuming sessions/);
  });

  it("prepends systemPromptAppend on --resume when agent lacks systemPrompt capability", async () => {
    const { homeDir, pileHome, cwd } = setupMockAgentEnv({ loadSession: true, echoPrompt: true });
    fs.writeFileSync(path.join(pileHome, "AGENTS.md"), "RESUME_SYS_MARKER", "utf8");
    const res = await runCli(["--agent", "mock-acp", "--cwd", cwd, "--resume", "sess-123", "-p", "hi"], {
      env: { HOME: homeDir, PILE_HOME: pileHome, PILE_EXTRA_CONFIG_DIR: undefined },
    });
    assert.equal(res.code, 0);
    assert.match(res.stdout, /RESUME_SYS_MARKER/);
    assert.match(res.stdout, /hi/);
  });

  it("exits 1 in headless mode when turn returns stopReason error", async () => {
    const { homeDir, pileHome, cwd } = setupMockAgentEnv({ stopReason: "error" });
    const res = await runCli(["--agent", "mock-acp", "--cwd", cwd, "-p", "hi"], {
      env: { HOME: homeDir, PILE_HOME: pileHome, PILE_EXTRA_CONFIG_DIR: undefined },
    });
    assert.equal(res.code, 1);
  });

  it("matches --model against config options with id containing 'model'", async () => {
    const { homeDir, pileHome, cwd, setConfigFile } = setupMockAgentEnv({
      configOptions: [
        {
          id: "default_model",
          name: "Default Model",
          currentValue: "old-model",
          options: [
            { value: "old-model", name: "Old" },
            { value: "new-model", name: "New" },
          ],
        },
      ],
    });
    const res = await runCli(["--agent", "mock-acp", "--cwd", cwd, "--model", "new-model", "-p", "hi"], {
      env: { HOME: homeDir, PILE_HOME: pileHome, PILE_EXTRA_CONFIG_DIR: undefined },
    });
    assert.equal(res.code, 0);
    const saved = JSON.parse(fs.readFileSync(setConfigFile, "utf8")) as { configId: string; value: string };
    assert.equal(saved.configId, "default_model");
    assert.equal(saved.value, "new-model");
  });

  it("fails fast on empty piped stdin when agent exists", async () => {
    const { homeDir, pileHome, cwd } = setupMockAgentEnv({});
    const res = await runCli(["--agent", "mock-acp", "--cwd", cwd], {
      stdin: "   \n",
      env: { HOME: homeDir, PILE_HOME: pileHome, PILE_EXTRA_CONFIG_DIR: undefined },
    });
    assert.equal(res.code, 1);
    assert.match(res.stderr, /No prompt provided on stdin/);
  });

  it("handles SIGTERM cleanly in headless mode", async () => {
    const { homeDir, pileHome, cwd, readyFile } = setupMockAgentEnv({ hangPrompt: true });

    const res = await new Promise<RunResult>((resolve, reject) => {
      const child = spawn(process.execPath, [CLI_PATH, "--agent", "mock-acp", "--cwd", cwd, "-p", "wait"], {
        cwd: REPO_ROOT,
        env: { ...process.env, HOME: homeDir, PILE_HOME: pileHome, PILE_EXTRA_CONFIG_DIR: undefined },
        stdio: ["pipe", "pipe", "pipe"],
      });

      let stdout = "";
      let stderr = "";
      let sentTerm = false;
      let done = false;

      const poll = setInterval(() => {
        if (!sentTerm && fs.existsSync(readyFile)) {
          sentTerm = true;
          clearInterval(poll);
          child.kill("SIGTERM");
        }
      }, 20);

      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        clearInterval(poll);
        child.kill("SIGKILL");
        reject(new Error(`SIGTERM test timed out; sentTerm=${sentTerm} stderr=${stderr}`));
      }, 10_000);

      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString("utf8");
      });
      child.on("error", (err) => {
        if (done) return;
        done = true;
        clearInterval(poll);
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", (code, signal) => {
        if (done) return;
        done = true;
        clearInterval(poll);
        clearTimeout(timer);
        resolve({ code, signal, stdout, stderr });
      });
      child.stdin.end();
    });

    assert.equal(res.code, 143);
  });

  it("only includes package.json, README.md, and dist/src/** in npm pack tarball with pile metadata", async () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
      name: string;
      license: string;
      bin: Record<string, string>;
    };
    assert.equal(pkg.name, "pile");
    assert.equal(pkg.license, "MIT");
    assert.equal(pkg.bin.pile, "./dist/src/cli.js");

    const res = await runCommand("npm", ["pack", "--dry-run", "--ignore-scripts", "--json"], REPO_ROOT);
    assert.equal(res.code, 0, `npm pack failed: ${res.stderr}`);
    const parsed = JSON.parse(res.stdout) as Array<{ files: Array<{ path: string }> }>;
    assert.ok(parsed.length >= 1);
    const paths = parsed[0].files.map((f) => f.path);
    assert.ok(paths.includes("package.json"), "missing package.json");
    assert.ok(paths.includes("README.md"), "missing README.md");
    assert.ok(paths.includes("dist/src/cli.js"), "missing dist/src/cli.js");
    for (const p of paths) {
      assert.ok(
        p === "package.json" || p === "README.md" || p.startsWith("dist/src/"),
        `unexpected file in tarball: ${p}`,
      );
    }
  });

  it("renders interactive TUI immediately without blocking on slow agent initialize()", async (t) => {
    try {
      const probe = await runCommand("python3", ["-c", "import pty"], REPO_ROOT);
      if (probe.code !== 0) {
        t.skip("python3 pty unavailable in this environment");
        return;
      }
    } catch {
      t.skip("python3 unavailable in this environment");
      return;
    }

    const homeDir = makeTmp("pile-cli-fastboot-home-");
    const cwd = makeTmp("pile-cli-fastboot-cwd-");
    const pileHome = path.join(homeDir, ".pile");
    fs.mkdirSync(pileHome, { recursive: true });

    const slowAgentPath = path.join(pileHome, "slow-acp.mjs");
    fs.writeFileSync(
      slowAgentPath,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "slow-acp", version: "0.0.1" } },
      }) + "\\n");
    }, 5000);
  }
});
`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(pileHome, "agents.json"),
      JSON.stringify([
        {
          id: "slow-acp",
          name: "Slow ACP",
          command: process.execPath,
          args: [slowAgentPath],
        },
      ]),
      "utf8",
    );

    // Run inside a real PTY via python3 so CLI enters interactive mode.
    const pyScript = `
import fcntl, os, pty, select, struct, subprocess, sys, termios, time
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 120, 0, 0))
start = time.monotonic()
proc = subprocess.Popen(
    [sys.argv[1], sys.argv[2], "--agent", "slow-acp", "--cwd", sys.argv[3]],
    stdin=slave, stdout=slave, stderr=slave, close_fds=True,
    env={**os.environ, "HOME": sys.argv[4], "PILE_HOME": sys.argv[5], "TERM": "xterm-256color"},
)
os.close(slave)
buf = b""
first_render = None
try:
    while time.monotonic() - start < 3.0:
        r, _, _ = select.select([master], [], [], 0.05)
        if r:
            try:
                chunk = os.read(master, 8192)
            except OSError:
                break
            if not chunk:
                break
            buf += chunk
            if b"connecting" in buf:
                first_render = time.monotonic() - start
                break
    os.write(master, b"\\x03")
    deadline = time.monotonic() + 3.0
    while proc.poll() is None and time.monotonic() < deadline:
        r, _, _ = select.select([master], [], [], 0.05)
        if r:
            try:
                os.read(master, 8192)
            except OSError:
                break
finally:
    if proc.poll() is None:
        proc.kill()
        proc.wait()
    os.close(master)
if first_render is None:
    sys.stderr.write("NO_FIRST_RENDER\\n" + buf.decode("utf-8", "replace"))
    sys.exit(2)
if proc.returncode is None:
    sys.stderr.write("DID_NOT_EXIT\\n")
    sys.exit(3)
sys.stdout.write(f"FIRST_RENDER_MS={int(first_render * 1000)}\\nEXIT_CODE={proc.returncode}\\n")
`;

    const res = await runCommand("python3", [
      "-c",
      pyScript,
      process.execPath,
      CLI_PATH,
      cwd,
      homeDir,
      pileHome,
    ], REPO_ROOT);
    assert.equal(res.code, 0, `fastboot PTY check failed: stdout=${res.stdout} stderr=${res.stderr}`);
    const msMatch = /FIRST_RENDER_MS=(\d+)/.exec(res.stdout);
    assert.ok(msMatch, `missing FIRST_RENDER_MS in ${res.stdout}`);
    const firstRenderMs = Number(msMatch[1]);
    assert.ok(firstRenderMs < 2000, `expected first render < 2000ms before 5000ms agent init, got ${firstRenderMs}ms`);
  });

  it("supports --yolo, applies defaultModel only for defaultAgent, and exits 1 on failed tool call", async () => {
    const { homeDir, pileHome, cwd, setConfigFile } = setupMockAgentEnv({
      requestPermission: true,
      agentId: "mock-acp",
      configOptions: [
        {
          id: "model",
          name: "Model",
          currentValue: "old-model",
          options: [
            { value: "old-model", name: "Old" },
            { value: "default-model", name: "Default" },
          ],
        },
      ],
    });
    fs.writeFileSync(
      path.join(pileHome, "settings.json"),
      JSON.stringify({ defaultAgent: "other-agent", defaultModel: "default-model" }),
      "utf8",
    );

    const yolo = await runCli(["--agent", "mock-acp", "--cwd", cwd, "--yolo", "-p", "hi"], {
      env: { HOME: homeDir, PILE_HOME: pileHome, PILE_EXTRA_CONFIG_DIR: undefined },
    });
    assert.equal(yolo.code, 0);
    assert.match(yolo.stdout, /approved:allow/);
    assert.match(yolo.stderr, /connecting to mock-acp…/);
    // defaultModel belongs to other-agent, so it must NOT be applied to mock-acp.
    assert.equal(fs.existsSync(setConfigFile), false);

    // Failed tool call in headless mode must exit 1.
    const failScript = path.join(pileHome, "fail-tool.mjs");
    fs.writeFileSync(
      failScript,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "fail-tool", version: "0.0.1" } } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-fail" } });
  } else if (msg.method === "session/prompt") {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "Boom", status: "failed" } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(pileHome, "agents.json"),
      JSON.stringify([{ id: "fail-tool", name: "Fail Tool", command: process.execPath, args: [failScript] }]),
      "utf8",
    );
    const failed = await runCli(["--agent", "fail-tool", "--cwd", cwd, "-p", "hi"], {
      env: { HOME: homeDir, PILE_HOME: pileHome, PILE_EXTRA_CONFIG_DIR: undefined },
    });
    assert.equal(failed.code, 1);
    assert.match(failed.stderr, /\[tool failed\] Boom/);
  });

  it("exits 1 on TERM=dumb without -p in interactive TTY", async (t) => {
    try {
      const probe = await runCommand("python3", ["-c", "import pty"], REPO_ROOT);
      if (probe.code !== 0) {
        t.skip("python3 pty unavailable in this environment");
        return;
      }
    } catch {
      t.skip("python3 unavailable in this environment");
      return;
    }

    const pyScript = `
import fcntl, os, pty, select, struct, subprocess, sys, termios, time
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 120, 0, 0))
proc = subprocess.Popen(
    [sys.argv[1], sys.argv[2], "--agent", "mock-acp", "--cwd", sys.argv[3]],
    stdin=slave, stdout=slave, stderr=slave, close_fds=True,
    env={**os.environ, "HOME": sys.argv[4], "PILE_HOME": sys.argv[5], "TERM": "dumb"},
)
os.close(slave)
buf = b""
try:
    deadline = time.monotonic() + 5.0
    while time.monotonic() < deadline:
        r, _, _ = select.select([master], [], [], 0.05)
        if r:
            try:
                chunk = os.read(master, 8192)
            except OSError:
                break
            if not chunk:
                break
            buf += chunk
        elif proc.poll() is not None:
            break
finally:
    if proc.poll() is None:
        proc.kill()
        proc.wait()
    os.close(master)
sys.stdout.write(buf.decode("utf-8", "replace"))
sys.exit(proc.returncode if proc.returncode is not None else 99)
`;
    const { homeDir, pileHome, cwd } = setupMockAgentEnv({});
    const res = await runCommand("python3", [
      "-c",
      pyScript,
      process.execPath,
      CLI_PATH,
      cwd,
      homeDir,
      pileHome,
    ], REPO_ROOT);
    assert.equal(res.code, 1, `expected exit 1, got ${res.code}: ${res.stdout} ${res.stderr}`);
    assert.match(res.stdout, /TERM=dumb: use -p "<prompt>" for non-interactive mode/);
  });

  it("exits 130 on second SIGINT in headless mode", async () => {
    const { homeDir, pileHome, cwd, readyFile } = setupMockAgentEnv({ hangPrompt: true });
    const res = await new Promise<RunResult>((resolve, reject) => {
      const child = spawn(process.execPath, [CLI_PATH, "--agent", "mock-acp", "--cwd", cwd, "-p", "wait"], {
        cwd: REPO_ROOT,
        env: { ...process.env, HOME: homeDir, PILE_HOME: pileHome, PILE_EXTRA_CONFIG_DIR: undefined },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let sent = 0;
      let done = false;

      const poll = setInterval(() => {
        if (sent === 0 && fs.existsSync(readyFile)) {
          sent = 1;
          child.kill("SIGINT");
          setTimeout(() => {
            if (!done) {
              sent = 2;
              child.kill("SIGINT");
            }
          }, 150);
          clearInterval(poll);
        }
      }, 20);

      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        clearInterval(poll);
        child.kill("SIGKILL");
        reject(new Error(`SIGINT test timed out; sent=${sent} stderr=${stderr}`));
      }, 10_000);

      child.stdout.on("data", (c) => { stdout += c.toString("utf8"); });
      child.stderr.on("data", (c) => { stderr += c.toString("utf8"); });
      child.on("error", (err) => { if (!done) { done = true; clearInterval(poll); clearTimeout(timer); reject(err); } });
      child.on("close", (code, signal) => { if (!done) { done = true; clearInterval(poll); clearTimeout(timer); resolve({ code, signal, stdout, stderr }); } });
      child.stdin.end();
    });
    assert.equal(res.code, 130);
  });

  it("supports pile swarm --list and --board reading persisted swarm boards", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pile-cli-swarm-"));
    const pileHome = path.join(tmp, ".pile");
    try {
      const swarmDir = path.join(pileHome, "swarms", "20261228-abc123");
      fs.mkdirSync(swarmDir, { recursive: true });
      const ts = Date.now();
      fs.writeFileSync(
        path.join(swarmDir, "board.jsonl"),
        [
          JSON.stringify({ seq: 1, ts, from: "user", to: ["all"], kind: "brief", text: "Kickoff" }),
          JSON.stringify({ seq: 2, ts: ts + 100, from: "worker-1", to: ["worker-2"], kind: "done", text: "Ready @worker-2" }),
        ].join("\n") + "\n",
        "utf8",
      );

      const listRes = await runCli(["swarm", "--list"], {
        env: { PILE_HOME: pileHome },
      });
      assert.equal(listRes.code, 0);
      assert.match(listRes.stdout, /20261228-abc123/);
      assert.match(listRes.stdout, /2 msgs/);

      const boardRes = await runCli(["swarm", "--board"], {
        env: { PILE_HOME: pileHome },
      });
      assert.equal(boardRes.code, 0);
      assert.match(boardRes.stdout, /Swarm Board · 20261228-abc123/);
      assert.match(boardRes.stdout, /Ready @worker-2/);

      const helpRes = await runCli(["--help"], {
        env: { PILE_HOME: pileHome },
      });
      assert.equal(helpRes.code, 0);
      assert.match(helpRes.stdout, /pile swarm --list/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
