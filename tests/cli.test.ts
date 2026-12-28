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
    assert.match(help.stdout, /--config-dir/);
    assert.match(help.stdout, /--refresh-registry/);
    assert.doesNotMatch(help.stdout, /pi-lite/);

    const version = await runCli(["--version"]);
    assert.equal(version.code, 0);
    assert.equal(version.stdout.trim(), pkg.version);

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
});
