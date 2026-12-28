import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { AgentCapabilities } from "@agentclientprotocol/sdk";
import { stripTerminalSequences } from "../src/tui/ansi.js";
import type { Terminal } from "../src/tui/engine.js";
import type { AcpClient } from "../src/acp/client.js";
import type { FileIndex } from "../src/env/files.js";
import { PileApp } from "../src/tui/app.js";
import type {
  AcpEvent,
  AgentDriver,
  PermissionRequestEvent,
  PileContext,
  ResolvedAgent,
  SessionState,
  SessionSummary,
  ThemeFns,
} from "../src/types.js";

const testTheme: ThemeFns = {
  name: "minimal",
  palette: {
    name: "minimal",
    accent: "#7aa2f7",
    muted: "#9a9a9a",
    dim: "#666666",
    text: "#c8c8c8",
    success: "#8fbf7f",
    warning: "#c9a86a",
    error: "#e07a7a",
    border: "#3a3a3a",
    diffAdd: "#8fbf7f",
    diffRemove: "#e07a7a",
  },
  accent: (s) => `\x1b[34m${s}\x1b[0m`,
  muted: (s) => `\x1b[37m${s}\x1b[0m`,
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  text: (s) => s,
  success: (s) => `\x1b[32m${s}\x1b[0m`,
  warning: (s) => `\x1b[33m${s}\x1b[0m`,
  error: (s) => `\x1b[31m${s}\x1b[0m`,
  border: (s) => `\x1b[90m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
  italic: (s) => `\x1b[3m${s}\x1b[0m`,
  diffAdd: (s) => `\x1b[32m${s}\x1b[0m`,
  diffRemove: (s) => `\x1b[31m${s}\x1b[0m`,
};

class StubTerminal implements Terminal {
  columns = 100;
  rows = 30;
  kittyProtocolActive = false;
  writes: string[] = [];
  onInput?: (data: string) => void;
  onResize?: () => void;

  start(onInput: (data: string) => void, onResize: () => void): void {
    this.onInput = onInput;
    this.onResize = onResize;
  }
  stop(): void {}
  async drainInput(): Promise<void> {}
  write(data: string): void {
    this.writes.push(data);
  }
  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(): void {}
  setProgress(): void {}
  setProgramStatus(): void {}
}

class MockAcpClient extends EventEmitter {
  capabilities: AgentCapabilities | undefined = {
    loadSession: true,
    sessionCapabilities: { list: {}, title: {} },
  };
  prompts: Array<{
    sessionId: string;
    text: string;
    resources?: Array<{ uri: string; text: string; mimeType?: string }>;
  }> = [];
  cancelled: string[] = [];
  newSessionCalls: Array<{ cwd: string; systemPromptAppend?: string }> = [];
  loadSessionImpl?: (params: {
    sessionId: string;
    cwd: string;
    systemPromptAppend?: string;
  }) => Promise<SessionState>;
  loadSessionCalls: Array<{ sessionId: string; cwd: string; systemPromptAppend?: string }> = [];
  listSessionsImpl?: (cwd?: string) => Promise<SessionSummary[]>;
  promptImpl?: (
    sessionId: string,
    text: string,
    resources?: Array<{ uri: string; text: string; mimeType?: string }>,
  ) => Promise<{ stopReason: string }>;
  closed = false;
  supportsSysPrompt = false;

  emitEvent(ev: AcpEvent): void {
    this.emit("event", ev);
  }

  onEvent(cb: (ev: AcpEvent) => void): () => void {
    this.on("event", cb);
    return () => this.off("event", cb);
  }

  getCapabilities(): AgentCapabilities | undefined {
    return this.capabilities;
  }

  supportsSystemPrompt(): boolean {
    return this.supportsSysPrompt;
  }

  async prompt(
    sessionId: string,
    text: string,
    resources?: Array<{ uri: string; text: string; mimeType?: string }>,
  ): Promise<{ stopReason: string }> {
    this.prompts.push({ sessionId, text, resources });
    if (this.promptImpl) return this.promptImpl(sessionId, text, resources);
    return { stopReason: "end_turn" };
  }

  async cancel(sessionId: string): Promise<void> {
    this.cancelled.push(sessionId);
  }

  async newSession(params: { cwd: string; systemPromptAppend?: string }): Promise<SessionState> {
    this.newSessionCalls.push(params);
    return makeSession("sess-new", params.cwd);
  }

  async loadSession(params: {
    sessionId: string;
    cwd: string;
    systemPromptAppend?: string;
  }): Promise<SessionState> {
    this.loadSessionCalls.push(params);
    if (this.loadSessionImpl) return this.loadSessionImpl(params);
    return makeSession(params.sessionId, params.cwd);
  }

  async listSessions(cwd?: string): Promise<SessionSummary[]> {
    if (this.listSessionsImpl) return this.listSessionsImpl(cwd);
    return [];
  }

  async start(): Promise<{ protocolVersion: number; agentCapabilities: AgentCapabilities }> {
    return { protocolVersion: 1, agentCapabilities: this.capabilities ?? {} };
  }

  async setMode(_sessionId?: string, _modeId?: string): Promise<void> {}
  async setConfigOption(
    _sessionId?: string,
    _configId?: string,
    _value?: string | boolean,
  ): Promise<SessionState["configOptions"]> {
    return [];
  }
  async setTitle(): Promise<void> {}
  async close(): Promise<void> {
    this.closed = true;
  }
}

function makeSession(sessionId: string, cwd: string, agentId = "mock-agent"): SessionState {
  return {
    sessionId,
    cwd,
    agentId,
    agentName: "Mock Agent",
    availableModes: [],
    configOptions: [],
    availableCommands: [],
    plan: [],
    tools: new Map(),
    busy: false,
  };
}

function makeCompat(cwd: string, sysAppend = "DEFAULT SYSTEM PROMPT"): PileContext {
  const emptyDir = path.join(cwd, ".empty-pile");
  return {
    pileHome: emptyDir,
    cwd,
    systemPromptAppend: sysAppend,
    agentsMd: [],
    skills: [],
    agents: [],
    themeName: "minimal",
    themes: ["minimal", "tokyonight", "tokyonight-day"],
    keybindings: {},
  };
}

function makeFileIndex(files: string[] = []): FileIndex {
  return {
    size: files.length,
    async refresh() {},
    search(query: string, limit = 12) {
      return files.filter((f) => f.includes(query)).slice(0, limit);
    },
  } as unknown as FileIndex;
}

function makePermission(
  id: string,
  sessionId: string,
  title: string,
  resolved: Array<string | null>,
): PermissionRequestEvent {
  return {
    id,
    sessionId,
    title,
    kind: "execute",
    options: [
      { optionId: `allow-${id}`, name: "Allow once", kind: "allow_once" },
      { optionId: `deny-${id}`, name: "Deny", kind: "reject_once" },
    ],
    resolve: (choice) => resolved.push(choice),
  };
}

async function flushAsync(ms = 20): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

function renderedText(app: PileApp, width = 100): string {
  const tui = (app as unknown as { tui: { render(w: number): string[] } }).tui;
  return tui
    .render(width)
    .map((l) => stripTerminalSequences(l))
    .join("\n");
}

function rawTranscript(app: PileApp, width = 100): string {
  const transcript = (app as unknown as { transcript: { render(w: number): string[] } }).transcript;
  return transcript.render(width).join("\n");
}

describe("PileApp: @file attachment security", () => {
  it("attaches valid text files and blocks .env, key files, symlink escape, traversal, binary, dirs, and oversize files", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pile-app-attach-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "pile-app-outside-"));
    try {
      const okFile = path.join(tmp, "ok.txt");
      fs.writeFileSync(okFile, "hello world\n");
      fs.writeFileSync(path.join(tmp, ".env"), "SECRET=123\n");
      fs.writeFileSync(path.join(tmp, "server.key"), "PRIVATE KEY\n");
      fs.writeFileSync(path.join(tmp, "bin.dat"), Buffer.from([0x41, 0x00, 0x42, 0x43]));
      fs.writeFileSync(path.join(tmp, "huge.txt"), "x".repeat(205 * 1024));
      fs.mkdirSync(path.join(tmp, "subdir"));

      const outsideSecret = path.join(outside, "secret.txt");
      fs.writeFileSync(outsideSecret, "TOP SECRET");
      fs.symlinkSync(outsideSecret, path.join(tmp, "escape.txt"));

      const client = new MockAcpClient();
      const term = new StubTerminal();
      const app = new PileApp({
        client: client as unknown as AcpClient,
        session: makeSession("s1", tmp),
        compat: makeCompat(tmp, ""),
        theme: testTheme,
        fileIndex: makeFileIndex(),
        availableAgents: [],
        terminal: term,
      });

      const handleSubmit = (app as unknown as { handleSubmit(t: string): Promise<void> }).handleSubmit.bind(app);
      await handleSubmit(
        "read @ok.txt @.env @server.key @escape.txt @../outside.txt @bin.dat @huge.txt @subdir",
      );

      assert.equal(client.prompts.length, 1);
      const resources = client.prompts[0].resources ?? [];
      assert.equal(resources.length, 1);
      assert.equal(resources[0].text, "hello world\n");

      const transcript = renderedText(app);
      assert.ok(transcript.includes("skipped @.env"));
      assert.ok(transcript.includes("skipped @server.key"));
      assert.ok(transcript.includes("skipped @escape.txt"));
      assert.ok(transcript.includes("skipped @../outside.txt"));
      assert.ok(transcript.includes("skipped @bin.dat"));
      assert.ok(transcript.includes("skipped @huge.txt"));
      assert.ok(transcript.includes("skipped @subdir"));

      await app.stop();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("PileApp: permission queue & session scoping", () => {
  it("queues multiple permissions FIFO, filters foreign sessionId, and drains on /new", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pile-app-perm-"));
    try {
      const client = new MockAcpClient();
      const term = new StubTerminal();
      const app = new PileApp({
        client: client as unknown as AcpClient,
        session: makeSession("s1", tmp),
        compat: makeCompat(tmp, ""),
        theme: testTheme,
        fileIndex: makeFileIndex(),
        availableAgents: [],
        terminal: term,
      });
      void app.start();

      const foreignResolved: Array<string | null> = [];
      client.emitEvent({
        type: "permission_request",
        request: makePermission("foreign", "other-session", "Foreign", foreignResolved),
      });
      assert.deepEqual(foreignResolved, [null]);

      const r1: Array<string | null> = [];
      const r2: Array<string | null> = [];
      const r3: Array<string | null> = [];
      client.emitEvent({
        type: "permission_request",
        request: makePermission("1", "s1", "First perm", r1),
      });
      client.emitEvent({
        type: "permission_request",
        request: makePermission("2", "s1", "Second perm", r2),
      });
      client.emitEvent({
        type: "permission_request",
        request: makePermission("3", "s1", "Third perm", r3),
      });

      const view1 = renderedText(app);
      assert.ok(view1.includes("[1/3]"));
      assert.ok(view1.includes("First perm"));

      // During the 500ms approval grace period, 'y' must be ignored.
      term.onInput?.("y");
      assert.deepEqual(r1, []);
      await flushAsync(530);

      // After grace period, pressing 'y' resolves first and advances to second.
      term.onInput?.("y");
      assert.deepEqual(r1, ["allow-1"]);
      assert.deepEqual(r2, []);
      assert.deepEqual(r3, []);

      const view2 = renderedText(app);
      assert.ok(view2.includes("[1/2]"));
      assert.ok(view2.includes("Second perm"));

      // 'n' / Esc stays immediate even during the grace period for the second prompt.
      term.onInput?.("n");
      assert.deepEqual(r2, ["deny-2"]);

      // /new cancels remaining queued permission requests.
      const handleSubmit = (app as unknown as { handleSubmit(t: string): Promise<void> }).handleSubmit.bind(app);
      await handleSubmit("/new");
      assert.deepEqual(r3, [null]);

      await app.stop();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("PileApp: /resume history replay", () => {
  it("renders replay events for loadingSessionId and ignores stale session events", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pile-app-resume-"));
    try {
      const client = new MockAcpClient();
      client.loadSessionImpl = async ({ sessionId, cwd }) => {
        // Stray event from previous session must be ignored during load.
        client.emitEvent({ type: "agent_chunk", sessionId: "s1", text: "STALE_OLD_SESSION_TEXT" });
        // Replay events for target session must render in order.
        client.emitEvent({ type: "user_chunk", sessionId, text: "replayed user question" });
        client.emitEvent({ type: "agent_chunk", sessionId, text: "replayed assistant answer" });
        client.emitEvent({
          type: "tool_call",
          sessionId,
          tool: {
            toolCallId: "t-replay",
            title: "Read replayed.ts",
            kind: "read",
            status: "completed",
            content: [],
            locations: [{ path: path.join(cwd, "replayed.ts") }],
            startedAt: 1000,
            finishedAt: 1100,
          },
        });
        return makeSession(sessionId, cwd);
      };

      const term = new StubTerminal();
      const app = new PileApp({
        client: client as unknown as AcpClient,
        session: makeSession("s1", tmp),
        compat: makeCompat(tmp, ""),
        theme: testTheme,
        fileIndex: makeFileIndex(),
        availableAgents: [],
        terminal: term,
      });

      const handleSubmit = (app as unknown as { handleSubmit(t: string): Promise<void> }).handleSubmit.bind(app);
      await handleSubmit("/resume s-old");

      const text = renderedText(app);
      assert.ok(text.includes("replayed user question"));
      assert.ok(text.includes("replayed assistant answer"));
      assert.ok(text.includes("replayed.ts"));
      assert.ok(text.includes("resumed session s-old"));
      assert.ok(!text.includes("STALE_OLD_SESSION_TEXT"));

      await app.stop();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("PileApp: system prompt prefix & --no-system-prompt", () => {
  it("prepends needsPromptPrefix once per session and respects empty systemPromptAppend on /new", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pile-app-sys-"));
    try {
      const client = new MockAcpClient();
      const term = new StubTerminal();
      const app = new PileApp({
        client: client as unknown as AcpClient,
        session: makeSession("s1", tmp),
        compat: makeCompat(tmp, "COMPAT_RULES"),
        theme: testTheme,
        fileIndex: makeFileIndex(),
        availableAgents: [],
        needsPromptPrefix: true,
        systemPromptAppend: "OVERRIDE_RULES",
        terminal: term,
      });

      const handleSubmit = (app as unknown as { handleSubmit(t: string): Promise<void> }).handleSubmit.bind(app);
      await handleSubmit("first msg");
      await handleSubmit("second msg");

      assert.equal(client.prompts.length, 2);
      assert.ok(client.prompts[0].text.startsWith("OVERRIDE_RULES\n\n---\n\nfirst msg"));
      assert.equal(client.prompts[1].text, "second msg");
      // Transcript should not leak the system prompt prefix.
      assert.ok(!renderedText(app).includes("OVERRIDE_RULES"));

      // /new resets prefixPending so next prompt gets it once again.
      await handleSubmit("/new");
      assert.equal(client.newSessionCalls[0].systemPromptAppend, "OVERRIDE_RULES");
      await handleSubmit("after new");
      assert.ok(client.prompts[2].text.startsWith("OVERRIDE_RULES\n\n---\n\nafter new"));
      await app.stop();

      // Explicit empty string (--no-system-prompt) must override compat.systemPromptAppend.
      const noSysClient = new MockAcpClient();
      const noSysApp = new PileApp({
        client: noSysClient as unknown as AcpClient,
        session: makeSession("s2", tmp),
        compat: makeCompat(tmp, "SHOULD_NOT_BE_USED"),
        theme: testTheme,
        fileIndex: makeFileIndex(),
        availableAgents: [],
        needsPromptPrefix: true,
        systemPromptAppend: "",
        terminal: new StubTerminal(),
      });
      const submitNoSys = (noSysApp as unknown as { handleSubmit(t: string): Promise<void> }).handleSubmit.bind(noSysApp);
      await submitNoSys("plain msg");
      assert.equal(noSysClient.prompts[0].text, "plain msg");
      await submitNoSys("/new");
      assert.equal(noSysClient.newSessionCalls[0].systemPromptAppend, undefined);
      await noSysApp.stop();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("PileApp: /agent switch, /theme validation, /sessions capability, and turnToken", () => {
  it("keeps old client alive when /agent switch fails and swaps cleanly when it succeeds", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pile-app-agent-"));
    try {
      const oldClient = new MockAcpClient();
      const newClient = new MockAcpClient();
      const targetAgent: ResolvedAgent = {
        id: "codex-acp",
        name: "Codex ACP",
        command: "codex-acp",
        args: [],
        source: "local",
        available: true,
        launchHint: "local binary",
      };

      let shouldFail = true;
      const app = new PileApp({
        client: oldClient as unknown as AcpClient,
        session: makeSession("s1", tmp, "mock-agent"),
        compat: makeCompat(tmp, "SYS"),
        theme: testTheme,
        fileIndex: makeFileIndex(),
        availableAgents: [targetAgent],
        onSwitchAgent: async () => {
          if (shouldFail) throw new Error("spawn boom");
          return {
            client: newClient as unknown as AcpClient,
            session: makeSession("s2", tmp, "codex-acp"),
            needsPromptPrefix: true,
          };
        },
        terminal: new StubTerminal(),
      });

      const handleSubmit = (app as unknown as { handleSubmit(t: string): Promise<void> }).handleSubmit.bind(app);
      await handleSubmit("/agent codex-acp");

      assert.equal(oldClient.closed, false);
      oldClient.emitEvent({ type: "agent_chunk", sessionId: "s1", text: "still alive" });
      assert.ok(renderedText(app).includes("switch failed: spawn boom"));
      assert.ok(renderedText(app).includes("still alive"));

      shouldFail = false;
      await handleSubmit("/agent codex-acp");
      assert.equal(oldClient.closed, true);
      assert.ok(renderedText(app).includes("connected to Codex ACP"));

      await handleSubmit("hello codex");
      assert.equal(newClient.prompts.length, 1);
      assert.ok(newClient.prompts[0].text.startsWith("SYS\n\n---\n\nhello codex"));

      await app.stop();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rejects nonexistent themes and updates existing Markdown on valid /theme switch", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pile-app-theme-"));
    try {
      const client = new MockAcpClient();
      const app = new PileApp({
        client: client as unknown as AcpClient,
        session: makeSession("s1", tmp),
        compat: makeCompat(tmp, ""),
        theme: testTheme,
        fileIndex: makeFileIndex(),
        availableAgents: [],
        terminal: new StubTerminal(),
      });

      const prevColorTerm = process.env.COLORTERM;
      const prevNoColor = process.env.NO_COLOR;
      const prevTerm = process.env.TERM;
      process.env.TERM = "xterm-256color";
      process.env.COLORTERM = "truecolor";
      delete process.env.NO_COLOR;
      try {
        client.emitEvent({ type: "agent_chunk", sessionId: "s1", text: "# Heading" });
        const beforeRaw = rawTranscript(app);
        const before = stripTerminalSequences(beforeRaw);
        assert.ok(before.includes("Heading"));
        assert.ok(!beforeRaw.includes("187;154;247"));

        const handleSubmit = (app as unknown as { handleSubmit(t: string): Promise<void> }).handleSubmit.bind(app);
        await handleSubmit("/theme does-not-exist");
        assert.ok(renderedText(app).includes("unknown theme: does-not-exist"));
        assert.equal((app as unknown as { theme: ThemeFns }).theme.name, "minimal");

        await handleSubmit("/theme tokyonight");
        assert.equal((app as unknown as { theme: ThemeFns }).theme.name, "tokyonight");
        const after = rawTranscript(app);
        // tokyonight accent is #bb9af7 -> RGB(187, 154, 247)
        assert.ok(after.includes("187;154;247"), "existing Markdown should re-theme live");
      } finally {
        if (prevTerm === undefined) delete process.env.TERM;
        else process.env.TERM = prevTerm;
        if (prevColorTerm === undefined) delete process.env.COLORTERM;
        else process.env.COLORTERM = prevColorTerm;
        if (prevNoColor !== undefined) process.env.NO_COLOR = prevNoColor;
        await app.stop();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("reports clearly when /sessions is unsupported", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pile-app-sess-"));
    try {
      const client = new MockAcpClient();
      client.capabilities = { sessionCapabilities: {} };
      const app = new PileApp({
        client: client as unknown as AcpClient,
        session: makeSession("s1", tmp),
        compat: makeCompat(tmp, ""),
        theme: testTheme,
        fileIndex: makeFileIndex(),
        availableAgents: [],
        terminal: new StubTerminal(),
      });

      const handleSubmit = (app as unknown as { handleSubmit(t: string): Promise<void> }).handleSubmit.bind(app);
      await handleSubmit("/sessions");
      const text = renderedText(app);
      assert.ok(text.includes("does not support listing sessions"));
      assert.ok(!text.includes("no saved sessions"));
      await app.stop();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("uses turnToken so a stale runPrompt finally cannot clobber a new session", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pile-app-turn-"));
    try {
      let rejectOld!: (err: Error) => void;
      let resolveNew!: (res: { stopReason: string }) => void;

      const client = new MockAcpClient();
      client.promptImpl = async (sessionId) => {
        if (sessionId === "s1") {
          return new Promise((_, rej) => {
            rejectOld = rej;
          });
        }
        return new Promise((res) => {
          resolveNew = res;
        });
      };

      const app = new PileApp({
        client: client as unknown as AcpClient,
        session: makeSession("s1", tmp),
        compat: makeCompat(tmp, ""),
        theme: testTheme,
        fileIndex: makeFileIndex(),
        availableAgents: [],
        terminal: new StubTerminal(),
      });

      const handleSubmit = (app as unknown as { handleSubmit(t: string): Promise<void> }).handleSubmit.bind(app);
      const oldTurn = handleSubmit("old prompt");
      await flushAsync();
      assert.equal((app as unknown as { session: SessionState }).session.busy, true);

      // Simulate turn boundary advancing (turnToken incremented + idle) before /new.
      (app as unknown as { turnToken: number; session: SessionState }).turnToken++;
      (app as unknown as { session: SessionState }).session.busy = false;
      await handleSubmit("/new");
      assert.equal((app as unknown as { session: SessionState }).session.busy, false);

      const newTurn = handleSubmit("new prompt");
      await flushAsync();
      assert.equal((app as unknown as { session: SessionState }).session.busy, true);

      // Fail old turn now; it must NOT clear busy on new session or append an error.
      rejectOld(new Error("old turn boom"));
      await oldTurn;
      await flushAsync();

      assert.equal((app as unknown as { session: SessionState }).session.busy, true);
      assert.ok(!renderedText(app).includes("old turn boom"));

      resolveNew({ stopReason: "end_turn" });
      await newTurn;
      assert.equal((app as unknown as { session: SessionState }).session.busy, false);

      await app.stop();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("sanitizes untrusted terminal sequences in agent_chunk, thought_chunk, notice, error, and session_info", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pile-app-san-"));
    try {
      const client = new MockAcpClient();
      const app = new PileApp({
        client: client as unknown as AcpClient,
        session: makeSession("s1", tmp),
        compat: makeCompat(tmp, ""),
        theme: testTheme,
        fileIndex: makeFileIndex(),
        availableAgents: [],
        terminal: new StubTerminal(),
      });

      try {
        client.emitEvent({
          type: "agent_chunk",
          sessionId: "s1",
          text: "hello\x1b]52;c;abcd\x07\x1b[2J\x9b31mworld",
        });
        client.emitEvent({
          type: "thought_chunk",
          sessionId: "s1",
          text: "thinking\x1bPfoo\x1b\\ok",
        });
        client.emitEvent({
          type: "notice",
          sessionId: "s1",
          severity: "warning",
          title: "warn\x07\x1b[3J",
          description: "desc\x9b1m",
        });
        client.emitEvent({
          type: "error",
          error: new Error("bad\x1b]0;hack\x07"),
        });
        client.emitEvent({
          type: "session_info",
          sessionId: "s1",
          title: "safe\x1b]0;evil\x07title",
        });

        const raw = rawTranscript(app);
        assert.ok(!raw.includes("52;c;abcd"));
        assert.ok(!raw.includes("\x1b[2J"));
        assert.ok(!raw.includes("\x1b[3J"));
        assert.ok(!raw.includes("\x9b"));
        assert.ok(!raw.includes("\x07"));
        assert.ok(!raw.includes("evil"));
        assert.ok(!raw.includes("hack"));
        assert.ok(!raw.includes("foo"));
        assert.ok(renderedText(app).includes("helloworld"));
        assert.equal((app as unknown as { session: SessionState }).session.title, "safetitle");
      } finally {
        await app.stop();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("keeps autocomplete open on Enter for commands requiring args and submits bare commands", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pile-app-ac-"));
    try {
      const client = new MockAcpClient();
      const term = new StubTerminal();
      const app = new PileApp({
        client: client as unknown as AcpClient,
        session: makeSession("s1", tmp),
        compat: makeCompat(tmp, ""),
        theme: testTheme,
        fileIndex: makeFileIndex(),
        availableAgents: [],
        terminal: term,
      });
      void app.start();

      // Type "/resume" so autocomplete opens, then press Enter.
      for (const ch of "/resume") {
        term.onInput?.(ch);
      }
      await flushAsync(40);
      term.onInput?.("\r");
      await flushAsync(40);

      const editor = (app as unknown as { editor: { getText(): string } }).editor;
      assert.equal(editor.getText(), "/resume ");
      assert.ok(!renderedText(app).includes("usage: /resume"));

      await app.stop();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("renders /tools dynamically to terminal width without outer dim wrapping", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pile-app-tools-"));
    try {
      const client = new MockAcpClient();
      const session = makeSession("s1", tmp);
      session.tools.set("t1", {
        toolCallId: "t1",
        title: "Read very/long/nested/path/to/some/deeply/buried/source/file.ts",
        kind: "read",
        status: "completed",
        content: [],
        locations: [{ path: "/very/long/nested/path/to/some/deeply/buried/source/file.ts", line: 12 }],
        startedAt: 1000,
        finishedAt: 1250,
      });

      const app = new PileApp({
        client: client as unknown as AcpClient,
        session,
        compat: makeCompat(tmp, ""),
        theme: testTheme,
        fileIndex: makeFileIndex(),
        availableAgents: [],
        terminal: new StubTerminal(),
      });

      try {
        const handleSubmit = (app as unknown as { handleSubmit(t: string): Promise<void> }).handleSubmit.bind(app);
        await handleSubmit("/tools");

        const narrow = renderedText(app, 42);
        const toolLine = narrow.split("\n").find((l) => l.includes("read"));
        assert.ok(toolLine, "expected rendered tool line");
        assert.ok(toolLine.length <= 42, `expected width <= 42, got ${toolLine.length}: ${toolLine}`);
      } finally {
        await app.stop();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("PileApp: /registry command & branding", () => {
  it("renders pile branding in header and reports /registry status and usage", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pile-app-reg-status-"));
    try {
      const pileHome = path.join(tmp, ".pile");
      fs.mkdirSync(pileHome, { recursive: true });
      const regFile = path.join(pileHome, "registry.json");
      fs.writeFileSync(regFile, JSON.stringify({ agents: [{ id: "a1", name: "Agent 1" }] }));

      const agents: ResolvedAgent[] = [
        {
          id: "a1",
          name: "Agent 1",
          command: "a1",
          args: [],
          source: "local",
          available: true,
          launchHint: "local: /bin/a1",
        },
        {
          id: "a2",
          name: "Agent 2",
          command: "a2",
          args: [],
          source: "registry",
          available: false,
          launchHint: "unavailable",
        },
      ];

      const compat: PileContext = {
        ...makeCompat(tmp, ""),
        pileHome,
      };
      const app = new PileApp({
        client: new MockAcpClient() as unknown as AcpClient,
        session: makeSession("s1", tmp),
        compat,
        theme: testTheme,
        fileIndex: makeFileIndex(),
        availableAgents: agents,
        terminal: new StubTerminal(),
      });

      try {
        const header = renderedText(app);
        assert.ok(header.includes("pile"));
        assert.ok(!header.includes("pi-lite"));

        const handleSubmit = (app as unknown as { handleSubmit(t: string): Promise<void> }).handleSubmit.bind(app);
        await handleSubmit("/registry");
        const dropdownView = renderedText(app, 240);
        assert.ok(dropdownView.includes("Registry"));
        assert.ok(dropdownView.includes("Refresh official registry"));
        assert.ok(dropdownView.includes("Show status"));
        assert.ok(dropdownView.includes("Switch agent"));

        await handleSubmit("/registry status");
        const statusView = renderedText(app, 240);
        assert.ok(statusView.includes(regFile), `expected ${regFile} in:\n${statusView}`);
        assert.ok(statusView.includes("2 total (1 in registry) · 1 available"));
        assert.ok(statusView.includes("/registry refresh"));

        await handleSubmit("/registry invalid-arg");
        assert.ok(renderedText(app).includes("usage: /registry [refresh|status]"));
      } finally {
        await app.stop();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("refreshes registry cache on /registry refresh and reports errors cleanly", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pile-app-reg-refresh-"));
    const prevPileHome = process.env.PILE_HOME;
    const prevFetch = globalThis.fetch;
    try {
      const pileHome = path.join(tmp, ".pile");
      fs.mkdirSync(pileHome, { recursive: true });
      process.env.PILE_HOME = pileHome;

      const payload = {
        agents: [
          { id: "demo-one", name: "Demo One", version: "1.0.0" },
          { id: "demo-two", name: "Demo Two", version: "2.0.0" },
        ],
      };

      globalThis.fetch = (async () =>
        new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch;

      const app = new PileApp({
        client: new MockAcpClient() as unknown as AcpClient,
        session: makeSession("s1", tmp),
        compat: { ...makeCompat(tmp, ""), pileHome },
        theme: testTheme,
        fileIndex: makeFileIndex(),
        availableAgents: [],
        terminal: new StubTerminal(),
      });

      try {
        const handleSubmit = (app as unknown as { handleSubmit(t: string): Promise<void> }).handleSubmit.bind(app);
        await handleSubmit("/registry refresh");

        const okView = renderedText(app);
        assert.ok(okView.includes("updated ACP registry: 2 agents ->"));
        const updatedAgents = (app as unknown as { availableAgents: ResolvedAgent[] }).availableAgents;
        assert.ok(updatedAgents.some((a) => a.id === "demo-one"));
        assert.ok(updatedAgents.some((a) => a.id === "demo-two"));

        globalThis.fetch = (async () => {
          throw new Error("network down");
        }) as typeof fetch;
        await handleSubmit("/registry refresh");
        assert.ok(renderedText(app).includes("registry refresh failed: network down"));
      } finally {
        await app.stop();
      }
    } finally {
      globalThis.fetch = prevFetch;
      if (prevPileHome === undefined) delete process.env.PILE_HOME;
      else process.env.PILE_HOME = prevPileHome;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("renders compact single-line header and inline wrapped /skills, /agents, and /theme", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pile-app-compact-"));
    try {
      const compat: PileContext = {
        ...makeCompat(tmp, ""),
        skills: [
          { name: "alpha", description: "Alpha skill", path: "/s/alpha", source: "pile" },
          { name: "beta", description: "Beta skill", path: "/s/beta", source: "project" },
          { name: "gamma", description: "Gamma skill", path: "/s/gamma", source: "extra" },
        ],
      };
      const agents: ResolvedAgent[] = [
        {
          id: "mock-agent",
          name: "Mock Agent",
          command: "mock-agent",
          args: [],
          source: "local",
          available: true,
          launchHint: "local: /bin/mock-agent",
        },
        {
          id: "unavail-one",
          name: "Unavailable One",
          command: "u1",
          args: [],
          source: "registry",
          available: false,
          launchHint: "unavailable",
        },
        {
          id: "unavail-two",
          name: "Unavailable Two",
          command: "u2",
          args: [],
          source: "registry",
          available: false,
          launchHint: "unavailable",
        },
      ];

      const app = new PileApp({
        client: new MockAcpClient() as unknown as AcpClient,
        session: makeSession("s1", tmp),
        compat,
        theme: testTheme,
        fileIndex: makeFileIndex(),
        availableAgents: agents,
        terminal: new StubTerminal(),
      });

      try {
        // Header is strictly 1 summary line + 1 blank spacer (no stacked divider rule).
        const headerComp = (app as unknown as { header: { render(w: number): string[] } }).header;
        const headerLines = headerComp.render(140).map((l) => stripTerminalSequences(l));
        assert.equal(headerLines.length, 2);
        assert.ok(headerLines[0].includes("◆ pile"));
        assert.ok(headerLines[0].includes("3 skills"));
        assert.ok(!headerLines[0].includes("alpha"));
        assert.equal(headerLines[1], "");

        // Zero-skills header omits skills count.
        const noSkillsApp = new PileApp({
          client: new MockAcpClient() as unknown as AcpClient,
          session: makeSession("s2", tmp),
          compat: makeCompat(tmp, ""),
          theme: testTheme,
          fileIndex: makeFileIndex(),
          availableAgents: agents,
          terminal: new StubTerminal(),
        });
        const noSkillsHeader = (noSkillsApp as unknown as { header: { render(w: number): string[] } }).header
          .render(140)
          .map((l) => stripTerminalSequences(l));
        assert.ok(!noSkillsHeader[0].includes("skill"));
        await noSkillsApp.stop();

        const handleSubmit = (app as unknown as { handleSubmit(t: string): Promise<void> }).handleSubmit.bind(app);

        // /skills opens searchable dropdown when no filter arg is given, and supports inline filtering.
        await handleSubmit("/skills");
        const skillsDropdown = renderedText(app, 140);
        assert.ok(skillsDropdown.includes("Skills"), "expected Skills dropdown");
        assert.ok(skillsDropdown.includes("alpha"));
        assert.ok(skillsDropdown.includes("beta"));
        assert.ok(skillsDropdown.includes("gamma"));

        await handleSubmit("/skills beta");
        assert.ok(renderedText(app).includes("beta (project) — Beta skill"));

        // /agents groups available and unavailable inline.
        await handleSubmit("/agents");
        const transcriptPlain = renderedText(app);
        assert.ok(transcriptPlain.includes("agents (1 available / 3 total):"));
        assert.ok(transcriptPlain.includes("available: ▸ mock-agent (local)"));
        assert.ok(transcriptPlain.includes("unavailable (2): unavail-one · unavail-two"));

        // /theme opens Theme dropdown with active marker.
        await handleSubmit("/theme");
        const themeDropdown = renderedText(app, 140);
        assert.ok(themeDropdown.includes("Theme"));
        assert.ok(themeDropdown.includes("minimal"));
        assert.ok(themeDropdown.includes("●"));
      } finally {
        await app.stop();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("PileApp: audit #58 regression fixes & UX polish", () => {
  it("/resume passes systemPromptAppend, guards undefined loadSession, preserves transcript on failure, and finishes replayed thoughts", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pile-app-resume-fix-"));
    try {
      const client = new MockAcpClient();
      const app = new PileApp({
        client: client as unknown as AcpClient,
        session: makeSession("s1", tmp),
        compat: makeCompat(tmp, "RESUME_SYS"),
        theme: testTheme,
        fileIndex: makeFileIndex(),
        availableAgents: [],
        systemPromptAppend: "RESUME_SYS",
        terminal: new StubTerminal(),
      });
      const submit = (app as unknown as { handleSubmit(t: string): Promise<void> }).handleSubmit.bind(app);

      // Existing transcript must survive a failed /resume.
      client.emitEvent({ type: "agent_chunk", sessionId: "s1", text: "KEEP_ME_ON_FAIL" });
      client.loadSessionImpl = async () => {
        throw new Error("not found");
      };
      await submit("/resume missing-session");
      assert.equal(client.loadSessionCalls[0].systemPromptAppend, "RESUME_SYS");
      assert.ok(renderedText(app).includes("KEEP_ME_ON_FAIL"));
      assert.ok(renderedText(app).includes("resume failed: not found"));

      // capabilities.loadSession === undefined must be rejected cleanly.
      client.capabilities = {};
      await submit("/resume blocked-session");
      assert.ok(renderedText(app).includes("does not support resuming sessions"));
      assert.equal(client.loadSessionCalls.length, 1);

      // Successful replay ending with a thought_chunk must finish it (◇ Thought, not ◌ Thinking…).
      client.capabilities = { loadSession: true };
      client.loadSessionImpl = async ({ sessionId, cwd }) => {
        client.emitEvent({ type: "thought_chunk", sessionId, text: "replayed reasoning" });
        return makeSession(sessionId, cwd);
      };
      await submit("/resume good-session");
      const view = renderedText(app);
      assert.ok(view.includes("◇ Thought"), `expected finished thought in:\n${view}`);
      assert.ok(!view.includes("◌ Thinking…"));

      await app.stop();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("calls editor.resetPaste() when permission modal opens", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pile-app-paste-reset-"));
    try {
      const client = new MockAcpClient();
      const app = new PileApp({
        client: client as unknown as AcpClient,
        session: makeSession("s1", tmp),
        compat: makeCompat(tmp, ""),
        theme: testTheme,
        fileIndex: makeFileIndex(),
        availableAgents: [],
        terminal: new StubTerminal(),
      });
      let resetCalls = 0;
      const editor = (app as unknown as { editor: { resetPaste?: () => void } }).editor;
      const origReset = editor.resetPaste?.bind(editor);
      editor.resetPaste = () => {
        resetCalls++;
        origReset?.();
      };

      const resolved: Array<string | null> = [];
      client.emitEvent({
        type: "permission_request",
        request: makePermission("p1", "s1", "Run cmd", resolved),
      });
      assert.equal(resetCalls, 1);

      await app.stop();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("/mode keeps driver-normalized currentModeId instead of raw input", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pile-app-mode-"));
    try {
      const client = new MockAcpClient();
      client.setMode = async () => {
        client.emitEvent({ type: "mode", sessionId: "s1", modeId: "workspace-write" });
      };
      const app = new PileApp({
        client: client as unknown as AcpClient,
        session: makeSession("s1", tmp),
        compat: makeCompat(tmp, ""),
        theme: testTheme,
        fileIndex: makeFileIndex(),
        availableAgents: [],
        terminal: new StubTerminal(),
      });
      const submit = (app as unknown as { handleSubmit(t: string): Promise<void> }).handleSubmit.bind(app);
      await submit("/mode bogus-mode");

      assert.equal((app as unknown as { session: SessionState }).session.currentModeId, "workspace-write");
      assert.ok(renderedText(app).includes("mode set to workspace-write"));
      assert.ok(!renderedText(app).includes("mode set to bogus-mode"));

      await app.stop();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("finishes active thought on agent exit event", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pile-app-exit-thought-"));
    try {
      const client = new MockAcpClient();
      const app = new PileApp({
        client: client as unknown as AcpClient,
        session: makeSession("s1", tmp),
        compat: makeCompat(tmp, ""),
        theme: testTheme,
        fileIndex: makeFileIndex(),
        availableAgents: [],
        terminal: new StubTerminal(),
      });
      client.emitEvent({ type: "thought_chunk", sessionId: "s1", text: "still thinking" });
      assert.ok(renderedText(app).includes("◌ Thinking…"));

      client.emitEvent({ type: "exit", code: 1, signal: null });
      const view = renderedText(app);
      assert.ok(view.includes("◇ Thought"));
      assert.ok(!view.includes("◌ Thinking…"));

      await app.stop();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("/new refuses when previous session is busy", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pile-app-new-order-"));
    try {
      const calls: string[] = [];
      const client = new MockAcpClient();
      client.cancel = async (sid: string) => {
        calls.push(`cancel:${sid}`);
      };
      client.newSession = async ({ cwd }) => {
        calls.push("newSession");
        return makeSession("s2", cwd);
      };
      const session = makeSession("s1", tmp);
      session.busy = true;
      const app = new PileApp({
        client: client as unknown as AcpClient,
        session,
        compat: makeCompat(tmp, ""),
        theme: testTheme,
        fileIndex: makeFileIndex(),
        availableAgents: [],
        terminal: new StubTerminal(),
      });
      const submit = (app as unknown as { handleSubmit(t: string): Promise<void> }).handleSubmit.bind(app);
      await submit("/new");

      assert.deepEqual(calls, []);
      assert.ok(renderedText(app).includes("agent is busy — press Ctrl+C to cancel first"));
      await app.stop();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("returns immediately from start() when called after stop()", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pile-app-start-after-stop-"));
    try {
      let startCalls = 0;
      const term = new StubTerminal();
      const origStart = term.start.bind(term);
      term.start = (onInput, onResize) => {
        startCalls++;
        origStart(onInput, onResize);
      };
      const app = new PileApp({
        client: new MockAcpClient() as unknown as AcpClient,
        session: makeSession("s1", tmp),
        compat: makeCompat(tmp, ""),
        theme: testTheme,
        fileIndex: makeFileIndex(),
        availableAgents: [],
        terminal: term,
      });
      await app.stop();
      await app.start();
      assert.equal(startCalls, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("shows empty-session hint until first content and restores it on /clear", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pile-app-empty-hint-"));
    try {
      const client = new MockAcpClient();
      const app = new PileApp({
        client: client as unknown as AcpClient,
        session: makeSession("s1", tmp),
        compat: makeCompat(tmp, ""),
        theme: testTheme,
        fileIndex: makeFileIndex(),
        availableAgents: [],
        terminal: new StubTerminal(),
      });
      assert.ok(renderedText(app, 100).includes("Ask anything · / commands · @ files · Ctrl+P palette · Ctrl+O details"));

      client.emitEvent({ type: "agent_chunk", sessionId: "s1", text: "Hello!" });
      assert.ok(!renderedText(app, 100).includes("Ask anything · / commands"));

      const submit = (app as unknown as { handleSubmit(t: string): Promise<void> }).handleSubmit.bind(app);
      await submit("/clear");
      assert.ok(renderedText(app, 100).includes("Ask anything · / commands · @ files · Ctrl+P palette · Ctrl+O details"));

      await app.stop();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("PileApp: Phase 2 dropdown pickers, swarm, and Pi-parity features", () => {
  it("opens /model (and Ctrl+M), /mode, /effort, /agent, /config, /sessions, and /registry dropdowns", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pile-app-p2-dd-"));
    try {
      const configCalls: Array<{ id: string; value: string | boolean }> = [];
      const modeCalls: string[] = [];
      const client = new MockAcpClient();
      client.setConfigOption = async (_sid: string, configId: string, value: string | boolean) => {
        configCalls.push({ id: configId, value });
        return session.configOptions.map((opt) =>
          opt.id === configId ? { ...opt, currentValue: value } : opt,
        ) as SessionState["configOptions"];
      };
      client.setMode = async (_sid: string, modeId: string) => {
        modeCalls.push(modeId);
      };
      client.listSessionsImpl = async (cwd) => [
        {
          sessionId: "abcdef123456",
          cwd: cwd ?? tmp,
          title: "Auth refactor",
          updatedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
        },
      ];

      const session = makeSession("s1", tmp, "claude-acp");
      session.availableModes = [
        { id: "ask", name: "Ask", description: "Confirm edits" },
        { id: "auto", name: "Auto", description: "Run automatically" },
      ];
      session.currentModeId = "ask";
      session.configOptions = [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "claude-sonnet",
          options: [
            { value: "claude-sonnet", name: "Claude Sonnet" },
            { value: "claude-opus", name: "Claude Opus" },
          ],
        },
        {
          id: "effort",
          name: "Effort",
          category: "thought_level",
          type: "select",
          currentValue: "medium",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
          ],
        },
        {
          id: "fast_mode",
          name: "Fast mode",
          type: "boolean",
          currentValue: false,
        } as unknown as SessionState["configOptions"][number],
      ];

      const agents: ResolvedAgent[] = [
        {
          id: "claude-acp",
          name: "Claude Code",
          command: "claude",
          args: [],
          source: "local",
          protocol: "claude-stream-json",
          available: true,
          launchHint: "native",
        },
        {
          id: "openrouter",
          name: "OpenRouter",
          command: "",
          args: [],
          source: "provider",
          protocol: "openai-compat",
          available: true,
          launchHint: "http",
        },
        {
          id: "missing-agent",
          name: "Missing Agent",
          command: "missing",
          args: [],
          source: "registry",
          protocol: "acp",
          available: false,
          launchHint: "not installed",
        },
      ];

      const term = new StubTerminal();
      const app = new PileApp({
        client: client as unknown as AcpClient,
        session,
        compat: makeCompat(tmp, ""),
        theme: testTheme,
        fileIndex: makeFileIndex(),
        availableAgents: agents,
        terminal: term,
      });
      void app.start();

      const submit = (app as unknown as { handleSubmit(t: string): Promise<void> }).handleSubmit.bind(app);
      const send = (seq: string) => term.onInput?.(seq);

      // Plain '\r' (Enter) must NOT trigger Ctrl+M model picker!
      send("\r");
      await flushAsync(20);
      assert.ok(!renderedText(app).includes("Filter models…"));

      // Kitty Ctrl+M opens model picker; down + enter selects second model.
      send("\x1b[109;5u");
      await flushAsync(20);
      const modelView = renderedText(app);
      assert.ok(modelView.includes("Model"));
      assert.ok(modelView.includes("Claude Sonnet"));
      assert.ok(modelView.includes("Claude Opus"));
      send("\x1b[B");
      send("\r");
      await flushAsync(20);
      assert.deepEqual(configCalls[0], { id: "model", value: "claude-opus" });

      // /mode dropdown & Shift+Tab cycling
      await submit("/mode");
      assert.ok(renderedText(app).includes("Mode"));
      send("\x1b"); // Esc closes without quitting
      await flushAsync(20);
      assert.equal((app as unknown as { stopped: boolean }).stopped, false);
      send("\x1b[Z"); // Shift+Tab cycles mode
      await flushAsync(20);
      assert.equal(modeCalls[0], "auto");

      // /effort dropdown
      await submit("/effort");
      assert.ok(renderedText(app).includes("Effort / Thinking"));
      send("\x1b[B"); // medium -> high
      send("\r");
      await flushAsync(20);
      assert.deepEqual(configCalls[1], { id: "effort", value: "high" });

      // /agent grouped dropdown
      await submit("/agent");
      const agentView = renderedText(app, 120);
      assert.ok(agentView.includes("Native"));
      assert.ok(agentView.includes("Providers"));
      assert.ok(agentView.includes("Unavailable"));
      assert.ok(agentView.includes("claude-stream-json"));
      send("\x03"); // Ctrl+C closes dropdown without stopping app
      await flushAsync(20);
      assert.equal((app as unknown as { stopped: boolean }).stopped, false);

      // /config toggles boolean immediately
      await submit("/config");
      const cfgView = renderedText(app, 120);
      assert.ok(cfgView.includes("Fast mode"));
      send("\x1b[B");
      send("\x1b[B"); // highlight Fast mode
      send("\r");
      await flushAsync(20);
      assert.deepEqual(configCalls[2], { id: "fast_mode", value: true });

      // /sessions dropdown shows relative time + short ID
      await submit("/sessions");
      await flushAsync(20);
      const sessView = renderedText(app, 120);
      assert.ok(sessView.includes("Auth refactor"));
      assert.ok(sessView.includes("5m ago"));
      assert.ok(sessView.includes("abcdef12"));
      send("\x1b");

      // Ctrl+P Command Palette + fuzzy search for Swarm
      send("\x10");
      await flushAsync(20);
      const paletteView = renderedText(app, 120);
      assert.ok(paletteView.includes("Command Palette"));
      assert.ok(paletteView.includes("Quick Actions"));
      assert.ok(paletteView.includes("Model"));
      send("s");
      send("w");
      send("a");
      send("r");
      send("m");
      await flushAsync(20);
      assert.ok(renderedText(app, 120).includes("Swarm"));
      send("\x1b");

      await app.stop();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("previews themes live on /theme highlight and rolls back on Esc", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pile-app-theme-live-"));
    try {
      const term = new StubTerminal();
      const app = new PileApp({
        client: new MockAcpClient() as unknown as AcpClient,
        session: makeSession("s1", tmp),
        compat: makeCompat(tmp, ""),
        theme: testTheme,
        fileIndex: makeFileIndex(),
        availableAgents: [],
        terminal: term,
      });
      void app.start();

      const submit = (app as unknown as { handleSubmit(t: string): Promise<void> }).handleSubmit.bind(app);
      await submit("/theme");
      assert.equal((app as unknown as { theme: ThemeFns }).theme.name, "minimal");

      // Arrow down previews next theme live
      term.onInput?.("\x1b[B");
      await flushAsync(20);
      const previewed = (app as unknown as { theme: ThemeFns }).theme.name;
      assert.notEqual(previewed, "minimal");

      // Esc restores original theme cleanly
      term.onInput?.("\x1b");
      await flushAsync(20);
      assert.equal((app as unknown as { theme: ThemeFns }).theme.name, "minimal");

      // Open again, arrow down, Enter commits the theme
      await submit("/theme");
      term.onInput?.("\x1b[B");
      await flushAsync(20);
      const committed = (app as unknown as { theme: ThemeFns }).theme.name;
      term.onInput?.("\r");
      await flushAsync(20);
      assert.equal((app as unknown as { theme: ThemeFns }).theme.name, committed);
      assert.ok(renderedText(app).includes(`theme set to ${committed}`));

      await app.stop();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("lets permission modal take priority over an open dropdown", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pile-app-perm-dd-"));
    try {
      const client = new MockAcpClient();
      const term = new StubTerminal();
      const app = new PileApp({
        client: client as unknown as AcpClient,
        session: makeSession("s1", tmp),
        compat: makeCompat(tmp, ""),
        theme: testTheme,
        fileIndex: makeFileIndex(),
        availableAgents: [],
        terminal: term,
      });
      void app.start();

      const submit = (app as unknown as { handleSubmit(t: string): Promise<void> }).handleSubmit.bind(app);
      await submit("/theme");
      assert.ok(renderedText(app).includes("Theme"));

      const resolved: Array<string | null> = [];
      client.emitEvent({
        type: "permission_request",
        request: makePermission("p-pri", "s1", "Urgent permission", resolved),
      });
      assert.ok(renderedText(app).includes("Urgent permission"));

      // Wait past 500ms approval grace period, then press 'y' (not typed into dropdown search).
      await flushAsync(530);
      term.onInput?.("y");
      assert.deepEqual(resolved, ["allow-p-pri"]);

      await app.stop();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("runs /subagent and /swarm in parallel via SwarmManager and renders swarm bar + /subagents dropdown", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pile-app-swarm-"));
    try {
      const agents: ResolvedAgent[] = [
        {
          id: "alpha",
          name: "Alpha",
          command: "alpha",
          args: [],
          source: "local",
          available: true,
          launchHint: "local",
        },
        {
          id: "beta",
          name: "Beta",
          command: "beta",
          args: [],
          source: "local",
          available: true,
          launchHint: "local",
        },
      ];

      const mockDriverFactory = async (agent: ResolvedAgent) => {
        const sub = new MockAcpClient();
        sub.promptImpl = async (sid, text) => {
          sub.emitEvent({ type: "agent_chunk", sessionId: sid, text: `[${agent.id}] done: ${text}` });
          return { stopReason: "end_turn" };
        };
        return sub as unknown as AcpClient;
      };

      const term = new StubTerminal();
      const app = new PileApp({
        client: new MockAcpClient() as unknown as AcpClient,
        session: makeSession("s1", tmp, "alpha"),
        compat: makeCompat(tmp, ""),
        theme: testTheme,
        fileIndex: makeFileIndex(),
        availableAgents: agents,
        swarmDriverFactory: mockDriverFactory,
        terminal: term,
      });
      void app.start();

      const submit = (app as unknown as { handleSubmit(t: string): Promise<void> }).handleSubmit.bind(app);
      await submit("/swarm @alpha: review auth | @beta: write tests");
      await flushAsync(80);

      const view = renderedText(app, 120);
      assert.ok(view.includes("◆ swarm"), `expected swarm bar in:\n${view}`);
      assert.ok(view.includes("swarm finished (2/2 completed)"), `expected swarm summary in:\n${view}`);

      await submit("/subagent beta summarize docs");
      await flushAsync(80);
      assert.ok(renderedText(app, 120).includes("subagent Beta [completed]"));

      await submit("/subagents");
      const subView = renderedText(app, 120);
      assert.ok(subView.includes("Subagents & Swarm"));
      assert.ok(subView.includes("Clear finished tasks"));
      term.onInput?.("\x1b");

      await app.stop();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("supports !<cmd> shell escape, persistent history, /copy, /export, /status, /default, /compact, and /fork", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pile-app-parity-"));
    try {
      const pileHome = path.join(tmp, ".pile");
      fs.mkdirSync(pileHome, { recursive: true });
      fs.writeFileSync(path.join(pileHome, "history.json"), JSON.stringify(["prior prompt"]));

      const oscChunks: string[] = [];
      const fakeOut = {
        isTTY: true,
        write: (chunk: string) => {
          oscChunks.push(chunk);
          return true;
        },
      } as unknown as NodeJS.WriteStream;

      const client = new MockAcpClient();
      const session = makeSession("sess-1234", tmp, "claude-acp");
      session.usage = { used: 25_000, size: 100_000, costAmount: 0.1234, costCurrency: "USD" };
      session.availableCommands = [{ name: "compact", description: "Compact context" }];
      session.configOptions = [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "claude-sonnet",
          options: [{ value: "claude-sonnet", name: "Claude Sonnet" }],
        },
      ];

      const compat: PileContext = {
        ...makeCompat(tmp, ""),
        pileHome,
        skills: [{ name: "s1", description: "d1", path: "/s1", source: "pile" }],
        agents: [{ name: "reviewer", description: "Code reviewer", path: "/a/rev.md", body: "" }],
      };

      const term = new StubTerminal();
      const app = new PileApp({
        client: client as unknown as AcpClient,
        session,
        compat,
        theme: testTheme,
        fileIndex: makeFileIndex(),
        availableAgents: [
          {
            id: "claude-acp",
            name: "Claude Code",
            command: "claude",
            args: [],
            source: "local",
            protocol: "claude-stream-json",
            available: true,
            launchHint: "native",
          },
        ],
        outputStream: fakeOut,
        terminal: term,
      });
      void app.start();

      // Persistent history loaded on start()
      const editorHistory = (
        app as unknown as { editor: { history: Array<string | { lines: string[] }> } }
      ).editor.history.map((entry) => (typeof entry === "string" ? entry : entry.lines.join("\n")));
      assert.deepEqual(editorHistory, ["prior prompt"]);

      const submit = (app as unknown as { handleSubmit(t: string): Promise<void> }).handleSubmit.bind(app);

      // !<cmd> shell escape does not call the LLM
      await submit("!echo PILE_SHELL_OK");
      assert.equal(client.prompts.length, 0);
      const shellView = renderedText(app, 120);
      assert.ok(shellView.includes("PILE_SHELL_OK"));
      assert.ok(shellView.includes("exit 0"));

      // Turn + /copy
      await submit("hello");
      client.emitEvent({ type: "agent_chunk", sessionId: "sess-1234", text: "assistant reply text" });
      await submit("/copy");
      const copyView = renderedText(app, 120);
      assert.ok(copyView.includes("copied last assistant message"));

      // /export
      await submit("/export out/session.md");
      const exportPath = path.join(tmp, "out", "session.md");
      assert.ok(fs.existsSync(exportPath));
      const md = fs.readFileSync(exportPath, "utf8");
      assert.ok(md.includes("assistant reply text"));
      assert.ok(md.includes("hello"));

      // /status card
      await submit("/status");
      const statusView = renderedText(app, 120);
      assert.ok(statusView.includes("Session Status"));
      assert.ok(statusView.includes("native claude"));
      assert.ok(statusView.includes("claude-sonnet"));
      assert.ok(statusView.includes("25%"));
      assert.ok(statusView.includes("sess-1234"));
      assert.ok(statusView.includes("sandbox"));

      // /default persists to settings.json
      await submit("/default all");
      const saved = JSON.parse(fs.readFileSync(path.join(pileHome, "settings.json"), "utf8")) as Record<
        string,
        string
      >;
      assert.equal(saved.defaultAgent, "claude-acp");
      assert.equal(saved.defaultModel, "claude-sonnet");
      assert.equal(saved.theme, "minimal");

      // /compact forwarded when advertised, /fork shows clear notice when unsupported
      await submit("/compact");
      assert.equal(client.prompts[client.prompts.length - 1]?.text, "/compact");
      await submit("/fork");
      assert.ok(renderedText(app, 120).includes("does not advertise /fork"));

      // Submitted prompts were appended to history.json
      const persisted = JSON.parse(fs.readFileSync(path.join(pileHome, "history.json"), "utf8")) as string[];
      assert.ok(persisted.includes("prior prompt"));
      assert.ok(persisted.includes("hello"));
      assert.ok(persisted.includes("!echo PILE_SHELL_OK"));

      await app.stop();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("PileApp: instant boot & deferred connect", () => {
  const initialAgent: ResolvedAgent = {
    id: "slow-agent",
    name: "Slow Agent",
    command: "slow-agent",
    args: [],
    source: "local",
    available: true,
    launchHint: "local binary",
  };

  it("renders immediately while connecting, runs local commands, guards agent commands, and auto-sends queued prompts", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pile-app-instant-"));
    try {
      fs.writeFileSync(path.join(tmp, "note.txt"), "queued file content\n");

      let resolveConnect!: (res: {
        client: AcpClient;
        session: SessionState;
        needsPromptPrefix?: boolean;
      }) => void;

      const realClient = new MockAcpClient();
      const term = new StubTerminal();
      const app = new PileApp({
        initialAgent,
        connect: () =>
          new Promise((resolve) => {
            resolveConnect = resolve;
          }),
        compat: makeCompat(tmp, "BOOT_SYS"),
        theme: testTheme,
        fileIndex: makeFileIndex(),
        availableAgents: [initialAgent],
        terminal: term,
      });

      const done = app.start();
      // Immediately rendered with connecting cue (no blocking on connect()).
      const initialView = renderedText(app, 120);
      assert.ok(initialView.includes("Slow Agent"), `expected agent name in:\n${initialView}`);
      assert.ok(initialView.includes("connecting"), `expected connecting cue in:\n${initialView}`);

      const submit = (app as unknown as { handleSubmit(t: string): Promise<void> }).handleSubmit.bind(app);

      // Local commands work immediately while connecting.
      await submit("/help");
      assert.ok(renderedText(app, 120).includes("Commands & Shortcuts"));
      await submit("/status");
      assert.ok(renderedText(app, 120).includes("connecting…"));

      // Agent-only commands show concise connecting notice instead of throwing.
      for (const cmd of ["/model", "/mode", "/effort", "/config", "/sessions", "/resume s1", "/new", "/rename hi", "/compact", "/fork"]) {
        await submit(cmd);
      }
      assert.ok(renderedText(app, 120).includes("still connecting to Slow Agent…"));

      // Normal prompt with @file is queued cleanly.
      await submit("summarize @note.txt");
      assert.ok(renderedText(app, 120).includes("queued — connecting to Slow Agent…"));
      assert.equal(realClient.prompts.length, 0);

      // Resolve connection: footer switches to ready and queued prompt auto-sends once.
      resolveConnect({
        client: realClient as unknown as AcpClient,
        session: makeSession("s-live", tmp, "slow-agent"),
        needsPromptPrefix: true,
      });
      await flushAsync(40);

      const readyView = renderedText(app, 120);
      assert.ok(readyView.includes("● ready"), `expected ready cue in:\n${readyView}`);
      assert.equal(realClient.prompts.length, 1);
      assert.ok(realClient.prompts[0].text.startsWith("BOOT_SYS\n\n---\n\nsummarize @note.txt"));
      assert.equal(realClient.prompts[0].resources?.length, 1);
      assert.equal(realClient.prompts[0].resources?.[0].text, "queued file content\n");

      await app.stop();
      await done;
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("handles connect() failure gracefully with offline footer and /agent hint", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pile-app-connfail-"));
    try {
      let rejectConnect!: (err: Error) => void;
      const app = new PileApp({
        initialAgent,
        connect: () =>
          new Promise((_, reject) => {
            rejectConnect = reject;
          }),
        compat: makeCompat(tmp, ""),
        theme: testTheme,
        fileIndex: makeFileIndex(),
        availableAgents: [initialAgent],
        terminal: new StubTerminal(),
      });

      const done = app.start();
      const submit = (app as unknown as { handleSubmit(t: string): Promise<void> }).handleSubmit.bind(app);
      await submit("hello offline");
      assert.ok(renderedText(app, 120).includes("queued — connecting"));

      rejectConnect(new Error("spawn ENOENT"));
      await flushAsync(30);

      const view = renderedText(app, 120);
      assert.ok(view.includes("failed to connect to Slow Agent: spawn ENOENT"));
      assert.ok(view.includes("run /agent to switch or /quit to exit"));
      assert.ok(view.includes("dropped 1 queued prompt"));
      assert.ok(view.includes("✗ offline"), `expected offline footer in:\n${view}`);

      await submit("retry later");
      assert.ok(renderedText(app, 120).includes("not connected to an agent"));

      await app.stop();
      await done;
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("exits immediately on Ctrl+C while connecting and closes late-arriving client", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pile-app-ctrlc-conn-"));
    try {
      let resolveConnect!: (res: { client: AcpClient; session: SessionState }) => void;
      const lateClient = new MockAcpClient();
      const term = new StubTerminal();

      const app = new PileApp({
        initialAgent,
        connect: () =>
          new Promise((resolve) => {
            resolveConnect = resolve;
          }),
        compat: makeCompat(tmp, ""),
        theme: testTheme,
        fileIndex: makeFileIndex(),
        availableAgents: [initialAgent],
        terminal: term,
      });

      const done = app.start();
      assert.ok(renderedText(app, 120).includes("connecting"));

      // Single Ctrl+C exits immediately while connecting.
      term.onInput?.("\x03");
      await done;

      // Late connect resolution closes the orphaned client cleanly.
      resolveConnect({
        client: lateClient as unknown as AcpClient,
        session: makeSession("s-late", tmp, "slow-agent"),
      });
      await flushAsync(20);
      assert.equal(lateClient.closed, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("supersedes in-flight connect() when /agent switches and closes the stale client on arrival", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pile-app-switch-conn-"));
    try {
      const fastAgent: ResolvedAgent = {
        id: "fast-agent",
        name: "Fast Agent",
        command: "fast-agent",
        args: [],
        source: "local",
        available: true,
        launchHint: "local binary",
      };

      let resolveStale!: (res: { client: AcpClient; session: SessionState }) => void;
      const staleClient = new MockAcpClient();
      const fastClient = new MockAcpClient();

      const app = new PileApp({
        initialAgent,
        connect: () =>
          new Promise((resolve) => {
            resolveStale = resolve;
          }),
        onSwitchAgent: async () => ({
          client: fastClient as unknown as AcpClient,
          session: makeSession("s-fast", tmp, "fast-agent"),
        }),
        compat: makeCompat(tmp, ""),
        theme: testTheme,
        fileIndex: makeFileIndex(),
        availableAgents: [initialAgent, fastAgent],
        terminal: new StubTerminal(),
      });

      const done = app.start();
      const submit = (app as unknown as { handleSubmit(t: string): Promise<void> }).handleSubmit.bind(app);
      await submit("queued for slow");
      await submit("/agent fast-agent");

      assert.ok(renderedText(app, 120).includes("connected to Fast Agent"));
      assert.ok(renderedText(app, 120).includes("cleared 1 queued prompt"));
      assert.ok(renderedText(app, 120).includes("● ready"));

      // Stale initial connect arrives later: must close without overwriting Fast Agent.
      resolveStale({
        client: staleClient as unknown as AcpClient,
        session: makeSession("s-stale", tmp, "slow-agent"),
      });
      await flushAsync(20);

      assert.equal(staleClient.closed, true);
      assert.equal(fastClient.closed, false);
      assert.equal((app as unknown as { session: SessionState }).session.agentId, "fast-agent");

      await app.stop();
      await done;
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("PileApp: UX audit fixes", () => {
  it("ignores approvals during 500ms grace period and never defaults to allow_always", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pile-app-grace-"));
    try {
      const client = new MockAcpClient();
      const term = new StubTerminal();
      const app = new PileApp({
        client: client as unknown as AcpClient,
        session: makeSession("s1", tmp),
        compat: makeCompat(tmp, ""),
        theme: testTheme,
        fileIndex: makeFileIndex(),
        availableAgents: [],
        terminal: term,
      });
      void app.start();

      const resolved: Array<string | null> = [];
      client.emitEvent({
        type: "permission_request",
        request: {
          id: "perm-g",
          sessionId: "s1",
          title: "Dangerous cmd",
          kind: "execute",
          options: [
            { optionId: "always-opt", name: "Allow always", kind: "allow_always" },
            { optionId: "once-opt", name: "Allow once", kind: "allow_once" },
            { optionId: "deny-opt", name: "Deny", kind: "reject_once" },
          ],
          resolve: (choice) => resolved.push(choice),
        },
      });

      // Default index must be allow_once (1), never allow_always (0).
      assert.equal((app as unknown as { permissionIndex: number }).permissionIndex, 1);

      // All approval keys ignored inside grace period.
      term.onInput?.("\r");
      term.onInput?.("y");
      term.onInput?.("a");
      term.onInput?.("1");
      assert.deepEqual(resolved, []);

      await flushAsync(530);
      term.onInput?.("\r");
      assert.deepEqual(resolved, ["once-opt"]);

      await app.stop();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("queues follow-ups while busy and flushes automatically when the turn completes", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pile-app-queue-"));
    try {
      let resolveFirst!: (res: { stopReason: string }) => void;
      const client = new MockAcpClient();
      client.promptImpl = async (_sid, text) => {
        if (text === "first") {
          return new Promise((res) => {
            resolveFirst = res;
          });
        }
        return { stopReason: "end_turn" };
      };
      const app = new PileApp({
        client: client as unknown as AcpClient,
        session: makeSession("s1", tmp),
        compat: makeCompat(tmp, ""),
        theme: testTheme,
        fileIndex: makeFileIndex(),
        availableAgents: [],
        terminal: new StubTerminal(),
      });
      const submit = (app as unknown as { handleSubmit(t: string): Promise<void> }).handleSubmit.bind(app);
      const firstPromise = submit("first");
      await flushAsync(20);

      await submit("second follow-up");
      assert.equal(client.prompts.length, 1);
      assert.ok(renderedText(app).includes("queued (1 pending"));

      resolveFirst({ stopReason: "end_turn" });
      await firstPromise;
      await flushAsync(40);

      assert.equal(client.prompts.length, 2);
      assert.equal(client.prompts[1].text, "second follow-up");
      await app.stop();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("protects drafts and requires double Ctrl+C while idle", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pile-app-ctrlc-safety-"));
    try {
      const term = new StubTerminal();
      const app = new PileApp({
        client: new MockAcpClient() as unknown as AcpClient,
        session: makeSession("s1", tmp),
        compat: makeCompat(tmp, ""),
        theme: testTheme,
        fileIndex: makeFileIndex(),
        availableAgents: [],
        terminal: term,
      });
      const done = app.start();
      const editor = (app as unknown as { editor: { setText(t: string): void; getText(): string } }).editor;

      editor.setText("multiline draft");
      term.onInput?.("\x03");
      assert.equal(editor.getText(), "");
      assert.equal((app as unknown as { stopped: boolean }).stopped, false);
      assert.ok(renderedText(app).includes("draft cleared"));

      // First Ctrl+C while empty & idle warns instead of quitting.
      term.onInput?.("\x03");
      assert.equal((app as unknown as { stopped: boolean }).stopped, false);
      assert.ok(renderedText(app).includes("press Ctrl+C again to quit"));

      // Second Ctrl+C quits cleanly.
      term.onInput?.("\x03");
      await done;
      assert.equal((app as unknown as { stopped: boolean }).stopped, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("handles agent exit offline state, stderr tail, tool cancellation, /clear preservation, and /copy tabs", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pile-app-exit-copy-"));
    try {
      const client = new MockAcpClient();
      const app = new PileApp({
        client: client as unknown as AcpClient,
        session: makeSession("s1", tmp),
        compat: makeCompat(tmp, ""),
        theme: testTheme,
        fileIndex: makeFileIndex(),
        availableAgents: [],
        terminal: new StubTerminal(),
      });
      const submit = (app as unknown as { handleSubmit(t: string): Promise<void> }).handleSubmit.bind(app);

      client.emitEvent({ type: "agent_chunk", sessionId: "s1", text: "col1\tcol2" });
      await submit("/clear");
      assert.equal((app as unknown as { lastAssistantMessage: string }).lastAssistantMessage, "col1\tcol2");
      assert.ok((app as unknown as { conversationLog: unknown[] }).conversationLog.length > 0);

      client.emitEvent({
        type: "tool_call",
        sessionId: "s1",
        tool: {
          toolCallId: "t-hang",
          title: "Run tests",
          kind: "execute",
          status: "in_progress",
          content: [],
          locations: [],
          startedAt: Date.now() - 200,
        },
      });
      for (let i = 1; i <= 6; i++) {
        client.emitEvent({ type: "stderr", line: `stderr line ${i}` });
      }
      client.emitEvent({ type: "exit", code: 1, signal: null });

      const view = renderedText(app, 120);
      assert.ok(view.includes("✗ offline"));
      assert.ok(view.includes("run /agent to reconnect or /quit"));
      assert.ok(!view.includes("stderr line 1"));
      assert.ok(view.includes("stderr line 6"));
      const tool = (app as unknown as { session: SessionState }).session.tools.get("t-hang");
      assert.equal(tool?.status, "cancelled");
      assert.ok(tool?.finishedAt !== undefined);

      await app.stop();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("supports quoted @\"file with spaces\" attachments and escaped pipes in /swarm", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pile-app-quoted-swarm-"));
    try {
      fs.writeFileSync(path.join(tmp, "my file.md"), "SPACED_CONTENT");
      const seenPrompts: string[] = [];
      const agents: ResolvedAgent[] = [
        {
          id: "alpha",
          name: "Alpha",
          command: "alpha",
          args: [],
          source: "local",
          available: true,
          launchHint: "local",
        },
      ];
      const client = new MockAcpClient();
      const app = new PileApp({
        client: client as unknown as AcpClient,
        session: makeSession("s1", tmp, "alpha"),
        compat: makeCompat(tmp, ""),
        theme: testTheme,
        fileIndex: makeFileIndex(["my file.md"]),
        availableAgents: agents,
        swarmDriverFactory: async () => {
          const sub = new MockAcpClient();
          sub.promptImpl = async (sid, text) => {
            seenPrompts.push(text);
            sub.emitEvent({ type: "agent_chunk", sessionId: sid, text: "done" });
            return { stopReason: "end_turn" };
          };
          return sub as unknown as AcpClient;
        },
        terminal: new StubTerminal(),
      });
      const submit = (app as unknown as { handleSubmit(t: string): Promise<void> }).handleSubmit.bind(app);
      await submit('read @"my file.md"');
      assert.equal(client.prompts[0].resources?.[0]?.text, "SPACED_CONTENT");

      await submit(String.raw`/swarm grep foo\|bar | second task`);
      await flushAsync(80);
      assert.equal(seenPrompts.length, 2);
      assert.ok(seenPrompts[0].endsWith("grep foo|bar"), `got: ${seenPrompts[0]}`);
      assert.ok(seenPrompts[1].endsWith("second task"), `got: ${seenPrompts[1]}`);

      await app.stop();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("guards same-agent switch, notes empty /resume replay, notes model effort adjustment, and omits <100ms Thought duration", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pile-app-polish-"));
    try {
      const sameAgent: ResolvedAgent = {
        id: "mock-agent",
        name: "Mock Agent",
        command: "mock-agent",
        args: [],
        source: "local",
        available: true,
        launchHint: "local",
      };
      const client = new MockAcpClient();
      client.setConfigOption = async () => [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "new-model",
          options: [{ value: "new-model", name: "New Model" }],
        },
        {
          id: "effort",
          name: "Effort",
          category: "thought_level",
          type: "select",
          currentValue: "low",
          options: [{ value: "low", name: "Low" }],
        },
      ];
      const session = makeSession("s1", tmp, "mock-agent");
      session.configOptions = [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "old-model",
          options: [{ value: "old-model", name: "Old Model" }],
        },
        {
          id: "effort",
          name: "Effort",
          category: "thought_level",
          type: "select",
          currentValue: "high",
          options: [{ value: "high", name: "High" }],
        },
      ];
      const app = new PileApp({
        client: client as unknown as AcpClient,
        session,
        compat: makeCompat(tmp, ""),
        theme: testTheme,
        fileIndex: makeFileIndex(),
        availableAgents: [sameAgent],
        onSwitchAgent: async () => {
          throw new Error("should not be called");
        },
        terminal: new StubTerminal(),
      });
      const submit = (app as unknown as { handleSubmit(t: string): Promise<void> }).handleSubmit.bind(app);
      await submit("/agent mock-agent");
      assert.ok(renderedText(app).includes("already using Mock Agent"));

      await submit("/model new-model");
      assert.ok(renderedText(app).includes("effort adjusted: high → low"));

      await submit("/resume empty-sess");
      assert.ok(renderedText(app).includes("earlier messages aren't shown; the agent keeps them"));

      client.emitEvent({ type: "thought_chunk", sessionId: "empty-sess", text: "quick thought" });
      client.emitEvent({ type: "agent_chunk", sessionId: "empty-sess", text: "done" });
      const view = renderedText(app);
      assert.ok(view.includes("◇ Thought  (Ctrl+O)"), `expected no 0ms in:\n${view}`);
      assert.ok(!view.includes("◇ Thought · 0ms"));

      await app.stop();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("supports first-class /swarm --keep, /board, Alt+S, /msg, and /kill", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pile-app-swarm-fc-"));
    const pileHome = path.join(tmp, ".pile");
    try {
      const client = new MockAcpClient();
      const session = makeSession("s-swarm", tmp);
      const mockAgent: ResolvedAgent = {
        id: "mock-agent",
        name: "Mock Agent",
        command: "mock",
        args: [],
        source: "local",
        available: true,
        launchHint: "local",
      };
      const compat: PileContext = {
        ...makeCompat(tmp, ""),
        pileHome,
      };
      const term = new StubTerminal();
      const app = new PileApp({
        client: client as unknown as AcpClient,
        session,
        compat,
        theme: testTheme,
        fileIndex: makeFileIndex(),
        availableAgents: [mockAgent],
        terminal: term,
        swarmDriverFactory: async (agent) => {
          const listeners: Array<(ev: AcpEvent) => void> = [];
          const fake = {
            emitEvent: () => {},
            onEvent: (cb: (ev: AcpEvent) => void) => {
              listeners.push(cb);
              return () => {};
            },
            getCapabilities: () => ({}),
            supportsSystemPrompt: () => true,
            getSession: () => undefined,
            start: async () => ({ protocolVersion: 1, agentCapabilities: {} }),
            newSession: async ({ cwd }: { cwd: string }) => ({
              sessionId: `w-${Math.random()}`,
              cwd,
              agentId: agent.id,
              agentName: agent.name,
              availableModes: [],
              configOptions: [],
              availableCommands: [],
              plan: [],
              tools: new Map(),
              busy: false,
            }),
            loadSession: async () => {
              throw new Error("unsupported");
            },
            listSessions: async () => [],
            prompt: async (sessionId: string, text: string) => {
              for (const cb of listeners) {
                cb({
                  type: "agent_chunk",
                  sessionId,
                  text: text.includes("from @user") ? "got follow-up" : "initial ready",
                });
              }
              return { stopReason: "end_turn" };
            },
            cancel: async () => {},
            setMode: async () => {},
            setConfigOption: async () => [],
            setTitle: async () => {},
            close: async () => {},
          };
          return fake as unknown as AgentDriver;
        },
      });
      void app.start();
      const submit = (app as unknown as { handleSubmit(t: string): Promise<void> }).handleSubmit.bind(app);

      await submit("/swarm --keep @alpha=mock-agent: do part one | @beta=mock-agent: do part two");
      await new Promise((r) => setTimeout(r, 80));
      let view = renderedText(app, 120);
      assert.ok(view.includes("alpha"), `expected alpha in:\n${view}`);
      assert.ok(view.includes("beta"), `expected beta in:\n${view}`);
      assert.ok(view.includes("waiting"), `expected waiting status in:\n${view}`);

      await submit("/msg alpha ping from user");
      await new Promise((r) => setTimeout(r, 60));

      await submit("/board");
      view = renderedText(app, 120);
      assert.ok(view.includes("Swarm Board"), `expected board card in:\n${view}`);
      assert.ok(view.includes("got follow-up"), `expected follow-up reply in:\n${view}`);

      // Alt+S shortcut opens the board card too
      term.onInput?.("\x1bs");
      await new Promise((r) => setTimeout(r, 20));
      view = renderedText(app, 120);
      assert.ok(view.includes("msgs"), `expected msgs count in:\n${view}`);

      await submit("/kill alpha");
      await new Promise((r) => setTimeout(r, 30));
      view = renderedText(app, 120);
      assert.ok(view.includes("killed worker @alpha"), `expected kill notice in:\n${view}`);

      await app.stop();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
