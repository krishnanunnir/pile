import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import * as acp from "@agentclientprotocol/sdk";
import {
  createFsHandlers,
  isPathAllowedWrite,
  isPathDeniedRead,
  TerminalManager,
} from "../src/acp/handlers.js";
import {
  isPathAllowedWrite as guardIsPathAllowedWrite,
  isPathDeniedRead as guardIsPathDeniedRead,
} from "../src/acp/path-guard.js";

describe("sandbox path guards", () => {
  let tmpRoot: string;
  let workspace: string;
  let extraDir: string;

  before(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lite-handlers-"));
    workspace = path.join(tmpRoot, "workspace");
    extraDir = path.join(tmpRoot, "extra-allowed");
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(extraDir, { recursive: true });
  });

  after(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("isPathDeniedRead denies sensitive home directories", () => {
    const home = os.homedir();
    assert.equal(isPathDeniedRead(path.join(home, ".ssh", "id_rsa")), true);
    assert.equal(isPathDeniedRead(path.join(home, ".ssh", "config")), true);
    assert.equal(isPathDeniedRead(path.join(home, ".ssh", ".env.example")), true);
    assert.equal(isPathDeniedRead(path.join(home, ".aws", "credentials")), true);
    assert.equal(isPathDeniedRead(path.join(home, ".gnupg", "secring.gpg")), true);
  });

  it("isPathDeniedRead and isPathAllowedWrite block uppercase sensitive home dirs on case-insensitive FS", (t) => {
    if (process.platform !== "darwin" && process.platform !== "win32") {
      t.skip("case-insensitive FS check applies on darwin/win32");
      return;
    }
    const home = os.homedir();
    assert.equal(isPathDeniedRead(path.join(home, ".SSH", "config")), true);
    assert.equal(isPathDeniedRead(path.join(home, ".SSH", "nonexistent_key")), true);
    assert.equal(isPathDeniedRead(path.join(home, ".AWS", "credentials")), true);
    assert.equal(isPathDeniedRead(path.join(home, ".GNUPG", "pubring.kbx")), true);
    assert.equal(
      isPathAllowedWrite(path.join(home, ".SSH", "authorized_keys"), {
        cwd: workspace,
        enabled: false,
      }),
      false,
    );
  });

  it("isPathDeniedRead denies sensitive basenames case-insensitively and allows example/sample", () => {
    assert.equal(isPathDeniedRead(path.join(workspace, ".env")), true);
    assert.equal(isPathDeniedRead(path.join(workspace, ".ENV")), true);
    assert.equal(isPathDeniedRead(path.join(workspace, ".env.local")), true);
    assert.equal(isPathDeniedRead(path.join(workspace, ".env.production")), true);
    assert.equal(isPathDeniedRead(path.join(workspace, "cert.pem")), true);
    assert.equal(isPathDeniedRead(path.join(workspace, "private.KEY")), true);
    assert.equal(isPathDeniedRead(path.join(workspace, "id_rsa")), true);
    assert.equal(isPathDeniedRead(path.join(workspace, "id_rsa.pub")), true);
    assert.equal(isPathDeniedRead(path.join(workspace, "id_ed25519_deploy")), true);
    assert.equal(isPathDeniedRead(path.join(workspace, ".npmrc")), true);
    assert.equal(isPathDeniedRead(path.join(workspace, ".pypirc")), true);
    assert.equal(isPathDeniedRead(path.join(workspace, ".netrc")), true);
    assert.equal(isPathDeniedRead(path.join(workspace, "credentials.json")), false);
    assert.equal(isPathDeniedRead(path.join(workspace, "auth.json")), false);
    // SDK-free path-guard module matches handlers re-exports identically.
    assert.equal(guardIsPathDeniedRead(path.join(workspace, ".npmrc")), true);
    assert.equal(
      guardIsPathAllowedWrite(path.join(workspace, "src", "index.ts"), {
        cwd: workspace,
        enabled: true,
      }),
      true,
    );

    assert.equal(isPathDeniedRead(path.join(workspace, ".env.example")), false);
    assert.equal(isPathDeniedRead(path.join(workspace, ".env.sample")), false);
    assert.equal(isPathDeniedRead(path.join(workspace, "src", "index.ts")), false);
  });

  it("isPathDeniedRead catches traversal and symlinks to denied files", () => {
    const realEnv = path.join(workspace, ".env");
    fs.writeFileSync(realEnv, "SECRET=1\n");
    const linkPath = path.join(workspace, "innocent.txt");
    fs.symlinkSync(realEnv, linkPath);

    assert.equal(isPathDeniedRead(path.join(workspace, "sub", "..", ".env")), true);
    assert.equal(isPathDeniedRead(linkPath), true);
  });

  it("fails closed for dangling symlink chains deeper than 16 hops and symlink loops", () => {
    const opts = { cwd: workspace, enabled: true };
    const chainDir = path.join(workspace, "deep-chain");
    fs.mkdirSync(chainDir, { recursive: true });

    // Build an 18-hop dangling symlink chain ending at ~/.ssh/new_evil_key
    let target = path.join(os.homedir(), ".ssh", "new_evil_key");
    for (let i = 0; i < 18; i++) {
      const link = path.join(chainDir, `hop-${i}`);
      fs.symlinkSync(target, link);
      target = link;
    }
    assert.equal(isPathDeniedRead(target), true);
    assert.equal(isPathAllowedWrite(target, opts), false);

    // Build an 18-hop dangling symlink chain ending outside workspace
    let outsideTarget = path.join(os.homedir(), "pi-lite-deep-outside-nonexistent.txt");
    for (let i = 0; i < 18; i++) {
      const link = path.join(chainDir, `out-${i}`);
      fs.symlinkSync(outsideTarget, link);
      outsideTarget = link;
    }
    assert.equal(isPathDeniedRead(outsideTarget), true);
    assert.equal(isPathAllowedWrite(outsideTarget, opts), false);

    // Direct 2-node symlink loop: a -> b -> a
    const loopA = path.join(chainDir, "loop-a");
    const loopB = path.join(chainDir, "loop-b");
    fs.symlinkSync(loopB, loopA);
    fs.symlinkSync(loopA, loopB);
    assert.equal(isPathDeniedRead(loopA), true);
    assert.equal(isPathAllowedWrite(loopA, opts), false);
  });

  it("isPathAllowedWrite enforces cwd, tmp, extraWritableDirs, and sensitive denies", () => {
    const opts = { cwd: workspace, enabled: true, extraWritableDirs: [extraDir] };

    assert.equal(isPathAllowedWrite(path.join(workspace, "src", "app.ts"), opts), true);
    assert.equal(isPathAllowedWrite(path.join(os.tmpdir(), "scratch.txt"), opts), true);
    assert.equal(isPathAllowedWrite("/tmp/pi-lite-check.txt", opts), true);
    assert.equal(isPathAllowedWrite(path.join(extraDir, "out.txt"), opts), true);

    // Sibling prefix must NOT be mistaken for cwd (use a non-tmp path since os.tmpdir() is always writable)
    const fakeCwd = path.join(os.homedir(), "pi-lite-sandbox-ws");
    const fakeSibling = path.join(os.homedir(), "pi-lite-sandbox-ws-sibling");
    assert.equal(
      isPathAllowedWrite(path.join(fakeSibling, "file.txt"), { cwd: fakeCwd, enabled: true }),
      false,
    );
    assert.equal(
      isPathAllowedWrite(path.join(fakeCwd, "..", "escaped.txt"), { cwd: fakeCwd, enabled: true }),
      false,
    );
    assert.equal(
      isPathAllowedWrite(path.join(os.homedir(), "pi-lite-should-not-write.txt"), opts),
      false,
    );

    // Sensitive files are denied even inside cwd
    assert.equal(isPathAllowedWrite(path.join(workspace, ".env"), opts), false);
    assert.equal(isPathAllowedWrite(path.join(workspace, "key.pem"), opts), false);

    // Symlink inside cwd pointing outside allowed roots
    const outsideTarget = path.join(os.homedir(), "pi-lite-nonexistent-target.txt");
    const escapeLink = path.join(workspace, "escape-link.txt");
    fs.symlinkSync(outsideTarget, escapeLink);
    assert.equal(isPathAllowedWrite(escapeLink, opts), false);
    fs.unlinkSync(escapeLink);
  });

  it("isPathAllowedWrite with sandbox disabled allows non-sensitive paths outside cwd", () => {
    const opts = { cwd: workspace, enabled: false };
    assert.equal(isPathAllowedWrite(path.join(os.homedir(), "notes.txt"), opts), true);
    assert.equal(isPathAllowedWrite(path.join(workspace, ".env"), opts), false);
    assert.equal(isPathAllowedWrite(path.join(os.homedir(), ".ssh", "config"), opts), false);
  });
});

describe("createFsHandlers", () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lite-fs-"));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("supports full read and line/limit slicing", async () => {
    const file = path.join(tmpDir, "lines.txt");
    fs.writeFileSync(file, "line1\nline2\nline3\nline4\nline5");
    const fsHandlers = createFsHandlers({ cwd: tmpDir, enabled: true });

    const full = await fsHandlers.readTextFile({ sessionId: "s1", path: file });
    assert.equal(full.content, "line1\nline2\nline3\nline4\nline5");

    const sliced = await fsHandlers.readTextFile({ sessionId: "s1", path: file, line: 2, limit: 2 });
    assert.equal(sliced.content, "line2\nline3");

    const fromLine = await fsHandlers.readTextFile({ sessionId: "s1", path: file, line: 4 });
    assert.equal(fromLine.content, "line4\nline5");

    const onlyLimit = await fsHandlers.readTextFile({ sessionId: "s1", path: file, limit: 2 });
    assert.equal(onlyLimit.content, "line1\nline2");

    const pastEnd = await fsHandlers.readTextFile({ sessionId: "s1", path: file, line: 99, limit: 5 });
    assert.equal(pastEnd.content, "");

    const zeroLimit = await fsHandlers.readTextFile({ sessionId: "s1", path: file, line: 1, limit: 0 });
    assert.equal(zeroLimit.content, "");
  });

  it("denies reading and writing sensitive files with structured RequestError", async () => {
    const envPath = path.join(tmpDir, ".env");
    fs.writeFileSync(envPath, "API_KEY=secret\n");
    const fsHandlers = createFsHandlers({ cwd: tmpDir, enabled: true });

    await assert.rejects(
      () => fsHandlers.readTextFile({ sessionId: "s1", path: envPath }),
      (err: unknown) =>
        err instanceof acp.RequestError &&
        err.code === -32602 &&
        /denied reading/i.test(err.message),
    );
    await assert.rejects(
      () => fsHandlers.writeTextFile({ sessionId: "s1", path: envPath, content: "NEW=1" }),
      (err: unknown) =>
        err instanceof acp.RequestError &&
        err.code === -32602 &&
        /denied writing/i.test(err.message),
    );
  });

  it("rejects files exceeding the 10 MiB read size cap", async () => {
    const bigFile = path.join(tmpDir, "huge.txt");
    const fh = fs.openSync(bigFile, "w");
    fs.ftruncateSync(fh, 10 * 1024 * 1024 + 10);
    fs.closeSync(fh);

    const fsHandlers = createFsHandlers({ cwd: tmpDir, enabled: true });
    await assert.rejects(
      () => fsHandlers.readTextFile({ sessionId: "s1", path: bigFile }),
      (err: unknown) =>
        err instanceof acp.RequestError &&
        err.code === -32602 &&
        /maximum readable size/i.test(err.message),
    );
  });

  it("rejects directories and FIFOs without hanging", async () => {
    const fsHandlers = createFsHandlers({ cwd: tmpDir, enabled: true });
    const subDir = path.join(tmpDir, "a-dir");
    fs.mkdirSync(subDir, { recursive: true });

    await assert.rejects(
      () => fsHandlers.readTextFile({ sessionId: "s1", path: subDir }),
      (err: unknown) =>
        err instanceof acp.RequestError &&
        err.code === -32602 &&
        /non-regular file/i.test(err.message),
    );

    if (process.platform !== "win32") {
      const fifoPath = path.join(tmpDir, "test.fifo");
      const mk = spawnSync("mkfifo", [fifoPath]);
      if (mk.status === 0) {
        await assert.rejects(
          () => fsHandlers.readTextFile({ sessionId: "s1", path: fifoPath }),
          (err: unknown) =>
            err instanceof acp.RequestError &&
            err.code === -32602 &&
            /non-regular file/i.test(err.message),
        );
      }
    }
  });

  it("writes files inside cwd (creating parent directories) and blocks outside writes", async () => {
    const fsHandlers = createFsHandlers({ cwd: tmpDir, enabled: true });
    const nested = path.join(tmpDir, "a", "b", "hello.txt");

    await fsHandlers.writeTextFile({ sessionId: "s1", path: nested, content: "hello world" });
    assert.equal(fs.readFileSync(nested, "utf8"), "hello world");

    // Overwriting with shorter content truncates cleanly.
    await fsHandlers.writeTextFile({ sessionId: "s1", path: nested, content: "hi" });
    assert.equal(fs.readFileSync(nested, "utf8"), "hi");

    // Writing through a symlink is rejected via O_NOFOLLOW.
    if (process.platform !== "win32") {
      const linkPath = path.join(tmpDir, "write-link.txt");
      fs.symlinkSync(nested, linkPath);
      await assert.rejects(
        () => fsHandlers.writeTextFile({ sessionId: "s1", path: linkPath, content: "evil" }),
        (err: unknown) =>
          err instanceof acp.RequestError &&
          err.code === -32602 &&
          /symlink/i.test(err.message),
      );
      fs.unlinkSync(linkPath);
    }

    await assert.rejects(
      () =>
        fsHandlers.writeTextFile({
          sessionId: "s1",
          path: path.join(os.homedir(), "pi-lite-blocked-write.txt"),
          content: "nope",
        }),
      (err: unknown) =>
        err instanceof acp.RequestError &&
        err.code === -32602 &&
        /denied writing/i.test(err.message),
    );
  });
});

describe("TerminalManager", () => {
  it("creates, reads output, waits for exit, and releases a terminal", async () => {
    const manager = new TerminalManager();
    try {
      const { terminalId } = await manager.create({
        sessionId: "s1",
        command: process.execPath,
        args: ["-e", 'console.log("out"); console.error("err");'],
      });

      const exit = await manager.waitForExit({ sessionId: "s1", terminalId });
      assert.equal(exit.exitCode, 0);
      assert.equal(exit.signal, null);

      const out = await manager.output({ sessionId: "s1", terminalId });
      assert.match(out.output, /out/);
      assert.match(out.output, /\[stderr\]\nerr/);
      assert.equal(out.truncated, false);
      assert.equal(out.exitStatus?.exitCode, 0);

      await manager.release({ sessionId: "s1", terminalId });
      await assert.rejects(
        () => manager.output({ sessionId: "s1", terminalId }),
        (err: unknown) =>
          err instanceof acp.RequestError &&
          err.code === -32602 &&
          /unknown terminal/i.test(err.message),
      );
    } finally {
      await manager.cleanupAndWait();
    }
  });

  it("truncates multi-chunk output from the front on a valid UTF-8 boundary", async () => {
    const manager = new TerminalManager();
    try {
      // Emit 4-byte emojis split across separate writes to exercise chunked truncation.
      const script = [
        'const buf = Buffer.from("😀".repeat(20), "utf8");',
        'for (let i = 0; i < buf.length; i += 3) { process.stdout.write(buf.subarray(i, i + 3)); }',
      ].join("\n");
      const { terminalId } = await manager.create({
        sessionId: "s1",
        command: process.execPath,
        args: ["-e", script],
        outputByteLimit: 18,
      });

      await manager.waitForExit({ sessionId: "s1", terminalId });
      const out = await manager.output({ sessionId: "s1", terminalId });

      assert.equal(out.truncated, true);
      assert.ok(Buffer.byteLength(out.output, "utf8") <= 18);
      assert.equal(out.output.includes("\uFFFD"), false);
      assert.equal(out.output, "😀".repeat(4));

      await manager.release({ sessionId: "s1", terminalId });
    } finally {
      await manager.cleanupAndWait();
    }
  });

  it("resolves relative cwd against defaultCwd and validates cwd against sandbox", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lite-term-cwd-"));
    const sub = path.join(root, "sub");
    fs.mkdirSync(sub, { recursive: true });
    const manager = new TerminalManager(root, { cwd: root, enabled: true });

    try {
      const { terminalId } = await manager.create({
        sessionId: "s1",
        cwd: "sub",
        command: process.execPath,
        args: ["-e", "process.stdout.write(process.cwd())"],
      });
      await manager.waitForExit({ sessionId: "s1", terminalId });
      const out = await manager.output({ sessionId: "s1", terminalId });
      assert.equal(fs.realpathSync(out.output), fs.realpathSync(sub));

      await assert.rejects(
        () =>
          manager.create({
            sessionId: "s1",
            cwd: path.join(os.homedir(), ".ssh"),
            command: process.execPath,
            args: ["-e", "process.exit(0)"],
          }),
        (err: unknown) => err instanceof acp.RequestError && /denied terminal cwd/i.test(err.message),
      );

      await assert.rejects(
        () =>
          manager.create({
            sessionId: "s1",
            cwd: os.homedir(),
            command: process.execPath,
            args: ["-e", "process.exit(0)"],
          }),
        (err: unknown) => err instanceof acp.RequestError && /denied terminal cwd/i.test(err.message),
      );
    } finally {
      await manager.cleanupAndWait();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("filters secret env vars from inherited process.env unless explicitly provided", async () => {
    const manager = new TerminalManager();
    const prev = {
      AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      GITHUB_TOKEN: process.env.GITHUB_TOKEN,
      SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
      PI_LITE_CUSTOM_SECRET: process.env.PI_LITE_CUSTOM_SECRET,
      PI_LITE_SAFE_VAR: process.env.PI_LITE_SAFE_VAR,
    };
    process.env.AWS_SECRET_ACCESS_KEY = "aws-secret";
    process.env.OPENAI_API_KEY = "openai-secret";
    process.env.GITHUB_TOKEN = "gh-secret";
    process.env.SSH_AUTH_SOCK = "/tmp/ssh-agent.sock";
    process.env.PI_LITE_CUSTOM_SECRET = "custom-secret";
    process.env.PI_LITE_SAFE_VAR = "safe-value";

    try {
      const { terminalId } = await manager.create({
        sessionId: "s1",
        command: process.execPath,
        args: ["-e", "process.stdout.write(JSON.stringify(process.env))"],
        env: [{ name: "GITHUB_TOKEN", value: "explicit-override" }],
      });
      await manager.waitForExit({ sessionId: "s1", terminalId });
      const out = await manager.output({ sessionId: "s1", terminalId });
      const childEnv = JSON.parse(out.output) as Record<string, string | undefined>;

      assert.equal(childEnv.AWS_SECRET_ACCESS_KEY, undefined);
      assert.equal(childEnv.OPENAI_API_KEY, undefined);
      assert.equal(childEnv.SSH_AUTH_SOCK, undefined);
      assert.equal(childEnv.PI_LITE_CUSTOM_SECRET, undefined);
      assert.equal(childEnv.PI_LITE_SAFE_VAR, "safe-value");
      assert.equal(childEnv.GITHUB_TOKEN, "explicit-override");
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      await manager.cleanupAndWait();
    }
  });

  it("kills a long-running process cleanly", async () => {
    const manager = new TerminalManager();
    try {
      const { terminalId } = await manager.create({
        sessionId: "s1",
        command: process.execPath,
        args: ["-e", "setInterval(() => {}, 1000)"],
      });

      await manager.kill({ sessionId: "s1", terminalId });
      const exit = await manager.waitForExit({ sessionId: "s1", terminalId });
      assert.ok(exit.signal === "SIGTERM" || exit.signal === "SIGKILL" || exit.exitCode !== 0);

      await manager.release({ sessionId: "s1", terminalId });
    } finally {
      await manager.cleanupAndWait();
    }
  });

  it("cleanupAndWait escalates to SIGKILL when a terminal ignores SIGTERM", async () => {
    const manager = new TerminalManager();
    const { terminalId } = await manager.create({
      sessionId: "s1",
      command: process.execPath,
      args: [
        "-e",
        'process.on("SIGTERM", () => {}); console.log("PID=" + process.pid); setInterval(() => {}, 1000);',
      ],
    });

    // Wait until the SIGTERM trap is installed and PID printed.
    let pid = 0;
    for (let i = 0; i < 40; i++) {
      const out = await manager.output({ sessionId: "s1", terminalId });
      const m = out.output.match(/PID=(\d+)/);
      if (m) {
        pid = Number(m[1]);
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(pid > 0, "expected child PID output");

    await manager.cleanupAndWait(150);

    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    assert.equal(alive, false, "process ignoring SIGTERM should be SIGKILLed");
  });

  it("handles spawn errors gracefully without crashing", async () => {
    const manager = new TerminalManager();
    try {
      const { terminalId } = await manager.create({
        sessionId: "s1",
        command: "pi-lite-definitely-nonexistent-binary-xyz",
      });

      const exit = await manager.waitForExit({ sessionId: "s1", terminalId });
      assert.equal(exit.exitCode, -1);

      const out = await manager.output({ sessionId: "s1", terminalId });
      assert.ok(out.output.length > 0);
      await manager.release({ sessionId: "s1", terminalId });
    } finally {
      await manager.cleanupAndWait();
    }
  });
});
