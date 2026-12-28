import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  createFsHandlers,
  isPathAllowedWrite,
  isPathDeniedRead,
  TerminalManager,
} from "../src/acp/handlers.js";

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

  it("denies reading and writing sensitive files with clear errors", async () => {
    const envPath = path.join(tmpDir, ".env");
    fs.writeFileSync(envPath, "API_KEY=secret\n");
    const fsHandlers = createFsHandlers({ cwd: tmpDir, enabled: true });

    await assert.rejects(
      () => fsHandlers.readTextFile({ sessionId: "s1", path: envPath }),
      /denied reading/i,
    );
    await assert.rejects(
      () => fsHandlers.writeTextFile({ sessionId: "s1", path: envPath, content: "NEW=1" }),
      /denied writing/i,
    );
  });

  it("writes files inside cwd (creating parent directories) and blocks outside writes", async () => {
    const fsHandlers = createFsHandlers({ cwd: tmpDir, enabled: true });
    const nested = path.join(tmpDir, "a", "b", "hello.txt");

    await fsHandlers.writeTextFile({ sessionId: "s1", path: nested, content: "hello world" });
    assert.equal(fs.readFileSync(nested, "utf8"), "hello world");

    await assert.rejects(
      () =>
        fsHandlers.writeTextFile({
          sessionId: "s1",
          path: path.join(os.homedir(), "pi-lite-blocked-write.txt"),
          content: "nope",
        }),
      /denied writing/i,
    );
  });
});

describe("TerminalManager", () => {
  const manager = new TerminalManager();

  after(() => {
    manager.cleanup();
  });

  it("creates, reads output, waits for exit, and releases a terminal", async () => {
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
    assert.match(out.output, /err/);
    assert.equal(out.truncated, false);
    assert.equal(out.exitStatus?.exitCode, 0);

    await manager.release({ sessionId: "s1", terminalId });
    await assert.rejects(
      () => manager.output({ sessionId: "s1", terminalId }),
      /unknown terminal/i,
    );
  });

  it("truncates output from the front on a valid UTF-8 boundary", async () => {
    // Each emoji is 4 UTF-8 bytes. Writing 20 emojis = 80 bytes; limit 18 bytes keeps tail cleanly.
    const { terminalId } = await manager.create({
      sessionId: "s1",
      command: process.execPath,
      args: ["-e", 'process.stdout.write("😀".repeat(20))'],
      outputByteLimit: 18,
    });

    await manager.waitForExit({ sessionId: "s1", terminalId });
    const out = await manager.output({ sessionId: "s1", terminalId });

    assert.equal(out.truncated, true);
    assert.ok(Buffer.byteLength(out.output, "utf8") <= 18);
    assert.equal(out.output.includes("\uFFFD"), false);
    assert.equal(out.output, "😀".repeat(4));

    await manager.release({ sessionId: "s1", terminalId });
  });

  it("kills a long-running process cleanly", async () => {
    const { terminalId } = await manager.create({
      sessionId: "s1",
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
    });

    await manager.kill({ sessionId: "s1", terminalId });
    const exit = await manager.waitForExit({ sessionId: "s1", terminalId });
    assert.ok(exit.signal === "SIGTERM" || exit.signal === "SIGKILL" || exit.exitCode !== 0);

    await manager.release({ sessionId: "s1", terminalId });
  });

  it("handles spawn errors gracefully without crashing", async () => {
    const { terminalId } = await manager.create({
      sessionId: "s1",
      command: "pi-lite-definitely-nonexistent-binary-xyz",
    });

    const exit = await manager.waitForExit({ sessionId: "s1", terminalId });
    assert.equal(exit.exitCode, -1);

    const out = await manager.output({ sessionId: "s1", terminalId });
    assert.ok(out.output.length > 0);
    await manager.release({ sessionId: "s1", terminalId });
  });
});
