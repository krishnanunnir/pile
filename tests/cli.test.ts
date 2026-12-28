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
function setupMockAgentEnv(opts: { loadSession?: boolean; requestPermission?: boolean; hangPrompt?: boolean }): {
  homeDir: string;
  cwd: string;
  readyFile: string;
} {
  const homeDir = makeTmp("pi-lite-cli-home-");
  const cwd = makeTmp("pi-lite-cli-cwd-");
  const piLiteDir = path.join(homeDir, ".pi-lite");
  fs.mkdirSync(piLiteDir, { recursive: true });
  const readyFile = path.join(homeDir, "ready.flag");

  const agentScriptPath = path.join(piLiteDir, "mock-acp.mjs");
  const agentSource = `
import fs from "node:fs";
import readline from "node:readline";

const loadSessionCap = ${JSON.stringify(Boolean(opts.loadSession))};
const requestPermission = ${JSON.stringify(Boolean(opts.requestPermission))};
const hangPrompt = ${JSON.stringify(Boolean(opts.hangPrompt))};
const readyFile = ${JSON.stringify(readyFile)};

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
      result: { sessionId: "sess-mock-1" },
    });
  } else if (msg.method === "session/load") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {},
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
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "ok" },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason: "end_turn" },
      });
    }
  }
});
`;
  fs.writeFileSync(agentScriptPath, agentSource, "utf8");

  fs.writeFileSync(
    path.join(piLiteDir, "agents.json"),
    JSON.stringify([
      {
        id: "mock-acp",
        name: "Mock ACP",
        command: process.execPath,
        args: [agentScriptPath],
      },
    ]),
    "utf8",
  );

  return { homeDir, cwd, readyFile };
}

describe("cli", () => {
  it("supports --help, --version, and --list-agents", async () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
      version: string;
    };

    const help = await runCli(["--help"]);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /Usage:/);
    assert.match(help.stdout, /--agent/);

    const version = await runCli(["--version"]);
    assert.equal(version.code, 0);
    assert.equal(version.stdout.trim(), pkg.version);

    const list = await runCli(["--list-agents"]);
    assert.equal(list.code, 0);
    assert.ok(list.stdout.trim().length > 0);
  });

  it("errors clearly when value flags are missing their value", async () => {
    const flags = ["--agent", "-a", "--cwd", "-C", "--model", "-m", "--mode", "--theme", "--prompt", "-p", "--resume", "-r"];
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
    assert.doesNotMatch(res.stderr, /Unknown flag/);

    const emptyAgent = await runCli(["--agent="]);
    assert.equal(emptyAgent.code, 1);
    assert.match(emptyAgent.stderr, /Missing value for --agent/);

    const boolVal = await runCli(["--help=true"]);
    assert.equal(boolVal.code, 1);
    assert.match(boolVal.stderr, /Unexpected value for --help/);
  });

  it("rejects unknown flags cleanly", async () => {
    const res = await runCli(["--unknown-flag"]);
    assert.equal(res.code, 1);
    assert.match(res.stderr, /Unknown flag: --unknown-flag/);
  });

  it("validates --cwd up front before spawning an agent", async () => {
    const missing = path.join(os.tmpdir(), `pi-lite-definitely-missing-${Date.now()}`);
    const res = await runCli(["--cwd", missing]);
    assert.equal(res.code, 1);
    assert.ok(res.stderr.includes(missing), `expected stderr to reference ${missing}, got: ${res.stderr}`);
    assert.doesNotMatch(res.stderr, /spawn .* ENOENT/);

    const tmpDir = makeTmp("pi-lite-cwd-file-");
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

  it("cancels permission requests in non-TTY headless mode unless -y is passed", async () => {
    const { homeDir, cwd } = setupMockAgentEnv({ requestPermission: true });

    const denied = await runCli(["--agent", "mock-acp", "--cwd", cwd], {
      stdin: "hello\n",
      env: { HOME: homeDir, PI_CODING_AGENT_DIR: path.join(homeDir, "empty-pi") },
    });
    assert.equal(denied.code, 0);
    assert.match(denied.stdout, /cancelled/);
    assert.match(denied.stderr, /\[permission denied\]/);
    assert.match(denied.stderr, /--auto-approve/);

    const allowed = await runCli(["--agent", "mock-acp", "--cwd", cwd, "-y"], {
      stdin: "hello\n",
      env: { HOME: homeDir, PI_CODING_AGENT_DIR: path.join(homeDir, "empty-pi") },
    });
    assert.equal(allowed.code, 0);
    assert.match(allowed.stdout, /approved:allow/);
    assert.doesNotMatch(allowed.stderr, /\[permission denied\]/);
  });

  it("checks loadSession capability when --resume is passed", async () => {
    const { homeDir, cwd } = setupMockAgentEnv({ loadSession: false });
    const res = await runCli(["--agent", "mock-acp", "--cwd", cwd, "--resume", "sess-123", "-p", "hi"], {
      env: { HOME: homeDir, PI_CODING_AGENT_DIR: path.join(homeDir, "empty-pi") },
    });
    assert.equal(res.code, 1);
    assert.match(res.stderr, /does not support resuming sessions/);
  });

  it("fails fast on empty piped stdin when agent exists", async () => {
    const { homeDir, cwd } = setupMockAgentEnv({});
    const res = await runCli(["--agent", "mock-acp", "--cwd", cwd], {
      stdin: "   \n",
      env: { HOME: homeDir, PI_CODING_AGENT_DIR: path.join(homeDir, "empty-pi") },
    });
    assert.equal(res.code, 1);
    assert.match(res.stderr, /No prompt provided on stdin/);
  });

  it("handles SIGTERM cleanly in headless mode", async () => {
    const { homeDir, cwd, readyFile } = setupMockAgentEnv({ hangPrompt: true });

    const res = await new Promise<RunResult>((resolve, reject) => {
      const child = spawn(process.execPath, [CLI_PATH, "--agent", "mock-acp", "--cwd", cwd, "-p", "wait"], {
        cwd: REPO_ROOT,
        env: { ...process.env, HOME: homeDir, PI_CODING_AGENT_DIR: path.join(homeDir, "empty-pi") },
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

  it("only includes package.json, README.md, and dist/src/** in npm pack tarball", async () => {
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
