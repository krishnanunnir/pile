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

  async setMode(): Promise<void> {}
  async setConfigOption(): Promise<[]> {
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

      // Pressing 'y' resolves first and advances to second.
      term.onInput?.("y");
      assert.deepEqual(r1, ["allow-1"]);
      assert.deepEqual(r2, []);
      assert.deepEqual(r3, []);

      const view2 = renderedText(app);
      assert.ok(view2.includes("[1/2]"));
      assert.ok(view2.includes("Second perm"));

      // /new cancels remaining queued permission requests.
      const handleSubmit = (app as unknown as { handleSubmit(t: string): Promise<void> }).handleSubmit.bind(app);
      await handleSubmit("/new");
      assert.deepEqual(r2, [null]);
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
        const statusView = renderedText(app, 240);
        assert.ok(statusView.includes(regFile), `expected ${regFile} in:\n${statusView}`);
        assert.ok(statusView.includes("2 total · 1 available"));
        assert.ok(statusView.includes("/registry refresh"));

        await handleSubmit("/registry invalid-arg");
        assert.ok(renderedText(app).includes("usage: /registry [refresh]"));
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
        // Header is strictly 1 summary line + 1 divider rule.
        const headerComp = (app as unknown as { header: { render(w: number): string[] } }).header;
        const headerLines = headerComp.render(140).map((l) => stripTerminalSequences(l));
        assert.equal(headerLines.length, 2);
        assert.ok(headerLines[0].includes("◆ pile"));
        assert.ok(headerLines[0].includes("[3 skills]"));
        assert.ok(!headerLines[0].includes("alpha"));
        assert.ok(headerLines[1].startsWith("─"));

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

        // /skills renders inline instead of one per line, and supports filtering.
        await handleSubmit("/skills");
        const skillsLine = rawTranscript(app)
          .split("\n")
          .map((l) => stripTerminalSequences(l))
          .find((l) => l.includes("skills (3):"));
        assert.ok(skillsLine, "expected inline skills summary");
        assert.ok(skillsLine.includes("alpha · beta [project] · gamma [extra]"));

        await handleSubmit("/skills beta");
        assert.ok(renderedText(app).includes("beta (project) — Beta skill"));

        // /agents groups available and unavailable inline.
        await handleSubmit("/agents");
        const transcriptPlain = renderedText(app);
        assert.ok(transcriptPlain.includes("agents (1 available / 3 total):"));
        assert.ok(transcriptPlain.includes("available: ▸ mock-agent (local)"));
        assert.ok(transcriptPlain.includes("unavailable (2): unavail-one · unavail-two"));

        // /theme renders inline with active marker.
        await handleSubmit("/theme");
        assert.ok(renderedText(app).includes("themes ("));
        assert.ok(renderedText(app).includes("▸ minimal · "));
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

  it("/new cancels busy previous session before calling newSession()", async () => {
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

      assert.deepEqual(calls, ["cancel:s1", "newSession"]);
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
      assert.ok(renderedText(app, 100).includes("Ask anything · / commands · @ files · Ctrl+O details"));

      client.emitEvent({ type: "agent_chunk", sessionId: "s1", text: "Hello!" });
      assert.ok(!renderedText(app, 100).includes("Ask anything · / commands"));

      const submit = (app as unknown as { handleSubmit(t: string): Promise<void> }).handleSubmit.bind(app);
      await submit("/clear");
      assert.ok(renderedText(app, 100).includes("Ask anything · / commands · @ files · Ctrl+O details"));

      await app.stop();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
