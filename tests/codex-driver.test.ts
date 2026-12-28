import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { CodexAppServerClient } from "../src/drivers/codex.js";
import type { AcpEvent, PermissionRequestEvent, ResolvedAgent, SandboxOptions } from "../src/types.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pile-codex-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeMockCodexServer(scriptBody: string): string {
  const dir = makeTempDir();
  const scriptPath = path.join(dir, "mock-codex.mjs");
  const source = `
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const state = {
  requests: [],
  notifications: [],
  responses: [],
};

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

function respond(id, result) {
  send({ id, result });
}

function respondError(id, code, message) {
  send({ id, error: { code, message } });
}

function notify(method, params) {
  send({ method, params });
}

function request(id, method, params) {
  send({ id, method, params });
}

${scriptBody}

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (typeof msg.method === "string" && msg.id !== undefined) {
    state.requests.push(msg);
    onRequest(msg);
  } else if (typeof msg.method === "string") {
    state.notifications.push(msg);
    if (typeof onNotification === "function") onNotification(msg);
  } else if (msg.id !== undefined) {
    state.responses.push(msg);
    if (typeof onResponse === "function") onResponse(msg);
  }
});
`;
  writeFileSync(scriptPath, source, "utf8");
  return scriptPath;
}

function makeAgent(scriptPath: string): ResolvedAgent {
  return {
    id: "codex-acp",
    name: "Codex",
    command: process.execPath,
    args: [scriptPath],
    source: "local",
    protocol: "codex-app-server",
    available: true,
    launchHint: `mock: ${scriptPath}`,
  };
}

function makeSandbox(cwd: string): SandboxOptions {
  return { cwd, enabled: true };
}

function collectEvents(client: CodexAppServerClient): AcpEvent[] {
  const events: AcpEvent[] = [];
  client.onEvent((ev) => events.push(ev));
  return events;
}

const DEFAULT_MODELS_SCRIPT = `
const MODELS = [
  {
    id: "gpt-5.4",
    model: "gpt-5.4",
    displayName: "GPT-5.4",
    description: "Flagship coding model",
    hidden: false,
    isDefault: true,
    defaultReasoningEffort: "medium",
    supportedReasoningEfforts: [
      { reasoningEffort: "low", description: "Fast" },
      { reasoningEffort: "medium", description: "Balanced" },
      { reasoningEffort: "high", description: "Deep" },
    ],
  },
  {
    id: "gpt-5.4-mini",
    model: "gpt-5.4-mini",
    displayName: "GPT-5.4 Mini",
    description: "Lightweight model",
    hidden: false,
    isDefault: false,
    defaultReasoningEffort: "low",
    supportedReasoningEfforts: [
      { reasoningEffort: "low", description: "Fast" },
      { reasoningEffort: "medium", description: "Balanced" },
    ],
  },
  {
    id: "internal-hidden",
    model: "internal-hidden",
    displayName: "Hidden",
    description: "Hidden model",
    hidden: true,
    isDefault: false,
    defaultReasoningEffort: "low",
    supportedReasoningEfforts: [{ reasoningEffort: "low", description: "Fast" }],
  },
];
`;

describe("CodexAppServerClient", () => {
  it("performs initialize + initialized + model/list and advertises capabilities", async () => {
    const cwd = makeTempDir();
    const script = writeMockCodexServer(`
      ${DEFAULT_MODELS_SCRIPT}
      let sawInitialized = false;
      function onNotification(msg) {
        if (msg.method === "initialized") sawInitialized = true;
      }
      function onRequest(msg) {
        if (msg.method === "initialize") {
          respond(msg.id, {
            userAgent: "codex-cli/0.177.3 (macOS)",
            codexHome: "/tmp/.codex",
            platformFamily: "unix",
            platformOs: "macos",
          });
        } else if (msg.method === "model/list") {
          if (!sawInitialized) {
            respondError(msg.id, -32000, "missing initialized notification");
            return;
          }
          respond(msg.id, { data: MODELS });
        }
      }
    `);

    const client = new CodexAppServerClient(makeAgent(script), makeSandbox(cwd));
    try {
      assert.equal(client.supportsSystemPrompt(), true);
      assert.equal(client.getCapabilities(), undefined);

      const init = await client.start();
      assert.equal(init.protocolVersion, 1);
      assert.equal(init.agentInfo?.name, "codex");
      assert.equal(init.agentInfo?.version, "0.177.3");

      const caps = client.getCapabilities();
      assert.equal(caps?.loadSession, true);
      assert.equal(caps?.promptCapabilities?.embeddedContext, true);
      assert.deepEqual(caps?.sessionCapabilities, {
        list: {},
        title: {},
        resume: {},
        systemPrompt: {},
      });

      const session = await (async () => {
        // Trigger ensure via setMode not needed; test via model/list in newSession below.
        return client.getSession("none");
      })();
      assert.equal(session, undefined);
    } finally {
      await client.close();
    }
  });

  it("treats model/list failure as non-fatal during start()", async () => {
    const cwd = makeTempDir();
    const script = writeMockCodexServer(`
      function onRequest(msg) {
        if (msg.method === "initialize") {
          respond(msg.id, {
            userAgent: "codex/0.177.3",
            codexHome: "/tmp/.codex",
            platformFamily: "unix",
            platformOs: "macos",
          });
        } else if (msg.method === "model/list") {
          respondError(msg.id, -32601, "Method not found");
        } else if (msg.method === "thread/start") {
          respond(msg.id, {
            thread: { id: "t-fallback", cwd: msg.params.cwd, turns: [] },
            model: "gpt-default",
            approvalPolicy: msg.params.approvalPolicy,
            sandbox: msg.params.sandbox,
          });
        }
      }
    `);

    const client = new CodexAppServerClient(makeAgent(script), makeSandbox(cwd));
    try {
      const init = await client.start();
      assert.equal(init.agentInfo?.version, "0.177.3");
      const session = await client.newSession({ cwd });
      assert.equal(session.sessionId, "t-fallback");
      assert.equal(session.configOptions.length, 1);
      assert.equal(session.configOptions[0].id, "model");
    } finally {
      await client.close();
    }
  });

  it("starts thread with developerInstructions and mode-derived policies", async () => {
    const cwd = makeTempDir();
    const script = writeMockCodexServer(`
      ${DEFAULT_MODELS_SCRIPT}
      function onRequest(msg) {
        if (msg.method === "initialize") {
          respond(msg.id, { userAgent: "codex/0.177.3", codexHome: "/c", platformFamily: "unix", platformOs: "macos" });
        } else if (msg.method === "model/list") {
          respond(msg.id, { data: MODELS });
        } else if (msg.method === "thread/start") {
          // Echo received params back via a notice before responding so it arrives deterministically.
          notify("error", {
            threadId: "thr-1",
            turnId: "t0",
            willRetry: false,
            error: { message: "ECHO:" + JSON.stringify(msg.params) },
          });
          notify("thread/started", { thread: { id: "thr-1" } });
          respond(msg.id, {
            thread: { id: "thr-1", cwd: msg.params.cwd, name: "Initial", turns: [] },
            model: msg.params.model ?? "gpt-5.4",
            reasoningEffort: "medium",
            approvalPolicy: msg.params.approvalPolicy,
            sandbox: msg.params.sandbox,
          });
        }
      }
    `);

    const client = new CodexAppServerClient(makeAgent(script), makeSandbox(cwd));
    const events = collectEvents(client);
    try {
      await client.start();
      const session = await client.newSession({
        cwd,
        systemPromptAppend: "Follow strict TypeScript rules.",
      });
      assert.equal(session.sessionId, "thr-1");
      assert.equal(session.cwd, cwd);
      assert.equal(session.title, "Initial");
      assert.equal(session.currentModeId, "workspace-write");
      assert.deepEqual(
        session.availableModes.map((m) => m.id),
        ["read-only", "workspace-write", "full-access"],
      );
      assert.equal(session.configOptions.length, 2);
      const modelOpt = session.configOptions.find((o) => o.id === "model");
      const effortOpt = session.configOptions.find((o) => o.id === "thought_level");
      assert.ok(modelOpt && modelOpt.type === "select");
      assert.equal(modelOpt.currentValue, "gpt-5.4");
      assert.equal((modelOpt.options as Array<{ value: string }>).length, 2);
      assert.ok(effortOpt && effortOpt.type === "select");
      assert.equal(effortOpt.currentValue, "medium");

      const echo = events.find((e) => e.type === "notice" && e.title.startsWith("ECHO:"));
      assert.ok(echo && echo.type === "notice");
      const sentParams = JSON.parse(echo.title.slice(5)) as Record<string, unknown>;
      assert.equal(sentParams.cwd, cwd);
      assert.equal(sentParams.approvalPolicy, "on-request");
      assert.equal(sentParams.sandbox, "workspace-write");
      assert.equal(sentParams.developerInstructions, "Follow strict TypeScript rules.");
      assert.equal(sentParams.model, "gpt-5.4");
    } finally {
      await client.close();
    }
  });

  it("streams deltas, tool calls, outputDelta, plan, usage, title, and error on prompt()", async () => {
    const cwd = makeTempDir();
    const script = writeMockCodexServer(`
      ${DEFAULT_MODELS_SCRIPT}
      function onRequest(msg) {
        if (msg.method === "initialize") {
          respond(msg.id, { userAgent: "codex/0.177.3", codexHome: "/c", platformFamily: "unix", platformOs: "macos" });
        } else if (msg.method === "model/list") {
          respond(msg.id, { data: MODELS });
        } else if (msg.method === "thread/start") {
          respond(msg.id, {
            thread: { id: "thr-stream", cwd: msg.params.cwd, turns: [] },
            model: "gpt-5.4",
            approvalPolicy: "on-request",
            sandbox: "workspace-write",
          });
        } else if (msg.method === "turn/start") {
          const { threadId, input } = msg.params;
          respond(msg.id, { turn: { id: "turn-1", status: "inProgress", items: [] } });
          notify("turn/started", { threadId, turn: { id: "turn-1", status: "inProgress", items: [] } });
          notify("item/reasoning/summaryTextDelta", { threadId, turnId: "turn-1", itemId: "r-1", summaryIndex: 0, delta: "Checking files... " });
          notify("item/reasoning/textDelta", { threadId, turnId: "turn-1", itemId: "r-1", contentIndex: 0, delta: "done." });
          notify("turn/plan/updated", {
            threadId,
            turnId: "turn-1",
            plan: [
              { step: "Inspect tests", status: "completed" },
              { step: "Run build", status: "inProgress" },
            ],
          });
          notify("item/started", {
            threadId,
            turnId: "turn-1",
            item: { type: "commandExecution", id: "cmd-1", command: "echo hi", cwd: ${JSON.stringify(cwd)}, status: "inProgress", commandActions: [] },
          });
          notify("item/commandExecution/outputDelta", { threadId, turnId: "turn-1", itemId: "cmd-1", delta: "hi\\n" });
          notify("item/commandExecution/outputDelta", { threadId, turnId: "turn-1", itemId: "cmd-1", delta: "bye\\n" });
          notify("item/completed", {
            threadId,
            turnId: "turn-1",
            item: { type: "commandExecution", id: "cmd-1", command: "echo hi", cwd: ${JSON.stringify(cwd)}, status: "completed", exitCode: 0, durationMs: 42, aggregatedOutput: null, commandActions: [] },
          });
          notify("item/completed", {
            threadId,
            turnId: "turn-1",
            item: {
              type: "fileChange",
              id: "fc-1",
              status: "completed",
              changes: [{ path: "src/a.ts", kind: { type: "update", move_path: null }, diff: "@@ -1 +1 @@\\n-old\\n+new" }],
            },
          });
          notify("item/agentMessage/delta", { threadId, turnId: "turn-1", itemId: "am-1", delta: "Hello " });
          notify("item/agentMessage/delta", { threadId, turnId: "turn-1", itemId: "am-1", delta: "world (" + input.length + ")" });
          // Should NOT double-emit because deltas were already streamed for am-1.
          notify("item/completed", {
            threadId,
            turnId: "turn-1",
            item: { type: "agentMessage", id: "am-1", text: "Hello world (" + input.length + ")" },
          });
          notify("thread/tokenUsage/updated", {
            threadId,
            turnId: "turn-1",
            tokenUsage: {
              total: { totalTokens: 500, inputTokens: 400, outputTokens: 100, cachedInputTokens: 0, reasoningOutputTokens: 20 },
              last: { totalTokens: 250, inputTokens: 200, outputTokens: 50, cachedInputTokens: 0, reasoningOutputTokens: 10 },
              modelContextWindow: 128000,
            },
          });
          notify("thread/name/updated", { threadId, threadName: "Renamed by server" });
          notify("error", { threadId, turnId: "turn-1", willRetry: true, error: { message: "Transient warning" } });
          notify("turn/completed", { threadId, turn: { id: "turn-1", status: "completed", items: [] } });
        }
      }
    `);

    const client = new CodexAppServerClient(makeAgent(script), makeSandbox(cwd));
    const events = collectEvents(client);
    try {
      await client.start();
      const session = await client.newSession({ cwd });
      const res = await client.prompt(session.sessionId, "hi", [
        { uri: "file:///a.ts", text: "const x = 1;" },
      ]);
      assert.equal(res.stopReason, "end_turn");
      assert.equal(session.busy, false);

      const agentText = events
        .filter((e) => e.type === "agent_chunk")
        .map((e) => e.text)
        .join("");
      assert.equal(agentText, "Hello world (2)");

      const thoughtText = events
        .filter((e) => e.type === "thought_chunk")
        .map((e) => e.text)
        .join("");
      assert.equal(thoughtText, "Checking files... done.");

      const cmdTool = session.tools.get("cmd-1");
      assert.ok(cmdTool);
      assert.equal(cmdTool.status, "completed");
      assert.equal(cmdTool.kind, "execute");
      const cmdContent = cmdTool.content[0];
      assert.ok(cmdContent && cmdContent.type === "content" && cmdContent.content.type === "text");
      assert.equal(cmdContent.content.text, "hi\nbye\n");

      const fileTool = session.tools.get("fc-1");
      assert.ok(fileTool);
      assert.equal(fileTool.kind, "edit");
      assert.equal(fileTool.title, "src/a.ts");
      assert.equal(fileTool.status, "completed");
      assert.deepEqual(fileTool.locations, [{ path: "src/a.ts" }]);

      assert.deepEqual(session.plan, [
        { content: "Inspect tests", priority: "medium", status: "completed" },
        { content: "Run build", priority: "medium", status: "in_progress" },
      ]);

      assert.deepEqual(session.usage, { used: 250, size: 128000 });
      assert.equal(session.title, "Renamed by server");

      const notice = events.find((e) => e.type === "notice");
      assert.ok(notice && notice.type === "notice");
      assert.equal(notice.severity, "error");
      assert.equal(notice.title, "Transient warning");
      assert.equal(notice.description, "Retrying…");
    } finally {
      await client.close();
    }
  });

  it("handles v2 and legacy approval requests (allow, deny, autoApprove, no-listener)", async () => {
    const cwd = makeTempDir();
    const script = writeMockCodexServer(`
      ${DEFAULT_MODELS_SCRIPT}
      const decisions = [];
      function onResponse(msg) {
        decisions.push({ id: msg.id, result: msg.result, error: msg.error });
        if (decisions.length === 6) {
          notify("item/agentMessage/delta", {
            threadId: "thr-perm",
            turnId: "t-perm",
            itemId: "m-d",
            delta: JSON.stringify(decisions),
          });
          notify("turn/completed", { threadId: "thr-perm", turn: { id: "t-perm", status: "completed", items: [] } });
        }
      }
      function onRequest(msg) {
        if (msg.method === "initialize") {
          respond(msg.id, { userAgent: "codex/0.177.3", codexHome: "/c", platformFamily: "unix", platformOs: "macos" });
        } else if (msg.method === "model/list") {
          respond(msg.id, { data: MODELS });
        } else if (msg.method === "thread/start") {
          respond(msg.id, { thread: { id: "thr-perm", cwd: msg.params.cwd, turns: [] }, model: "gpt-5.4" });
        } else if (msg.method === "turn/start") {
          respond(msg.id, { turn: { id: "t-perm", status: "inProgress", items: [] } });
          request("req-cmd", "item/commandExecution/requestApproval", {
            threadId: "thr-perm",
            turnId: "t-perm",
            itemId: "c1",
            command: "rm -rf tmp",
            cwd: msg.params.cwd,
            startedAtMs: Date.now(),
          });
          request("req-fc", "item/fileChange/requestApproval", {
            threadId: "thr-perm",
            turnId: "t-perm",
            itemId: "f1",
            grantRoot: "/tmp/out",
            startedAtMs: Date.now(),
          });
          request("req-perms", "item/permissions/requestApproval", {
            threadId: "thr-perm",
            turnId: "t-perm",
            itemId: "p1",
            cwd: msg.params.cwd,
            permissions: { network: { enabled: true } },
            startedAtMs: Date.now(),
          });
          request("req-exec", "execCommandApproval", {
            conversationId: "thr-perm",
            callId: "e1",
            command: ["ls", "-la"],
            cwd: msg.params.cwd,
          });
          request("req-patch", "applyPatchApproval", {
            conversationId: "thr-perm",
            callId: "pa1",
            fileChanges: { "a.ts": { type: "add", content: "hi" } },
          });
          request("req-unknown", "unknown/method", {});
        }
      }
    `);

    const client = new CodexAppServerClient(makeAgent(script), makeSandbox(cwd));
    let collectedJson = "";
    const seenPerms: PermissionRequestEvent[] = [];
    client.onEvent((ev) => {
      if (ev.type === "agent_chunk") {
        collectedJson += ev.text;
      } else if (ev.type === "permission_request") {
        seenPerms.push(ev.request);
        switch (ev.request.toolCallId) {
          case "c1":
            ev.request.resolve("accept");
            break;
          case "f1":
            ev.request.resolve(null); // -> decline
            break;
          case "p1":
            ev.request.resolve("acceptForSession");
            break;
          case "e1":
            ev.request.resolve("acceptForSession");
            break;
          case "pa1":
            ev.request.resolve("decline");
            break;
          default:
            ev.request.resolve("decline");
        }
      }
    });

    try {
      await client.start();
      const session = await client.newSession({ cwd });
      await client.prompt(session.sessionId, "run approvals");
      assert.equal(seenPerms.length, 5);
      const decisions = JSON.parse(collectedJson) as Array<{
        id: string;
        result?: Record<string, unknown>;
        error?: { code: number };
      }>;
      const byId = new Map(decisions.map((d) => [d.id, d]));
      assert.deepEqual(byId.get("req-cmd")?.result, { decision: "accept" });
      assert.deepEqual(byId.get("req-fc")?.result, { decision: "decline" });
      assert.deepEqual(byId.get("req-perms")?.result, {
        permissions: { network: { enabled: true } },
        scope: "session",
      });
      assert.deepEqual(byId.get("req-exec")?.result, { decision: "approved_for_session" });
      assert.deepEqual(byId.get("req-patch")?.result, {
        decision: { denied: { rejection: "Denied by user" } },
      });
      assert.equal(byId.get("req-unknown")?.error?.code, -32601);
    } finally {
      await client.close();
    }

    // autoApprove mode
    const autoScript = writeMockCodexServer(`
      function onResponse(msg) {
        notify("item/agentMessage/delta", { threadId: "t-a", turnId: "tu-a", itemId: "m1", delta: JSON.stringify(msg.result) });
        notify("turn/completed", { threadId: "t-a", turn: { id: "tu-a", status: "completed", items: [] } });
      }
      function onRequest(msg) {
        if (msg.method === "initialize") respond(msg.id, { userAgent: "codex/0.177.3", codexHome: "/c", platformFamily: "unix", platformOs: "macos" });
        else if (msg.method === "model/list") respond(msg.id, { data: [] });
        else if (msg.method === "thread/start") respond(msg.id, { thread: { id: "t-a", cwd: msg.params.cwd, turns: [] } });
        else if (msg.method === "turn/start") {
          respond(msg.id, { turn: { id: "tu-a", status: "inProgress", items: [] } });
          request("r1", "item/commandExecution/requestApproval", { threadId: "t-a", turnId: "tu-a", itemId: "c1", command: "echo ok", startedAtMs: Date.now() });
        }
      }
    `);
    const autoClient = new CodexAppServerClient(makeAgent(autoScript), makeSandbox(cwd), {
      autoApprove: true,
    });
    let autoReply = "";
    autoClient.onEvent((ev) => {
      if (ev.type === "agent_chunk") autoReply += ev.text;
      if (ev.type === "permission_request") assert.fail("should not emit permission_request in autoApprove");
    });
    try {
      await autoClient.start();
      const s = await autoClient.newSession({ cwd });
      await autoClient.prompt(s.sessionId, "go");
      assert.deepEqual(JSON.parse(autoReply), { decision: "accept" });
    } finally {
      await autoClient.close();
    }

    // No-listener fallback -> decline
    const outFile = path.join(cwd, "decision.json");
    const noListenerFileScript = writeMockCodexServer(`
      import { writeFileSync } from "node:fs";
      function onResponse(msg) {
        writeFileSync(${JSON.stringify(outFile)}, JSON.stringify(msg.result), "utf8");
        notify("turn/completed", { threadId: "t-n", turn: { id: "tu-n", status: "completed", items: [] } });
      }
      function onRequest(msg) {
        if (msg.method === "initialize") respond(msg.id, { userAgent: "codex/0.177.3", codexHome: "/c", platformFamily: "unix", platformOs: "macos" });
        else if (msg.method === "model/list") respond(msg.id, { data: [] });
        else if (msg.method === "thread/start") respond(msg.id, { thread: { id: "t-n", cwd: msg.params.cwd, turns: [] } });
        else if (msg.method === "turn/start") {
          respond(msg.id, { turn: { id: "tu-n", status: "inProgress", items: [] } });
          request("r1", "item/commandExecution/requestApproval", { threadId: "t-n", turnId: "tu-n", itemId: "c1", command: "echo no", startedAtMs: Date.now() });
        }
      }
    `);
    const nlClient = new CodexAppServerClient(makeAgent(noListenerFileScript), makeSandbox(cwd));
    try {
      await nlClient.start();
      const s = await nlClient.newSession({ cwd });
      await nlClient.prompt(s.sessionId, "go");
      const { readFileSync } = await import("node:fs");
      assert.deepEqual(JSON.parse(readFileSync(outFile, "utf8")), { decision: "decline" });
    } finally {
      await nlClient.close();
    }
  });

  it("supports cancel (turn/interrupt), setMode, setConfigOption, listSessions, loadSession replay, and setTitle", async () => {
    const cwd = makeTempDir();
    const script = writeMockCodexServer(`
      ${DEFAULT_MODELS_SCRIPT}
      let lastTurnParams = null;
      let lastTitle = null;
      function onRequest(msg) {
        if (msg.method === "initialize") {
          respond(msg.id, { userAgent: "codex/0.177.3", codexHome: "/c", platformFamily: "unix", platformOs: "macos" });
        } else if (msg.method === "model/list") {
          respond(msg.id, { data: MODELS });
        } else if (msg.method === "thread/start") {
          respond(msg.id, { thread: { id: "thr-ops", cwd: msg.params.cwd, turns: [] }, model: "gpt-5.4", reasoningEffort: "medium" });
        } else if (msg.method === "turn/start") {
          lastTurnParams = msg.params;
          respond(msg.id, { turn: { id: "turn-cancel", status: "inProgress", items: [] } });
          notify("item/agentMessage/delta", { threadId: msg.params.threadId, turnId: "turn-cancel", itemId: "m", delta: JSON.stringify(lastTurnParams) });
        } else if (msg.method === "turn/interrupt") {
          respond(msg.id, {});
          notify("turn/completed", { threadId: msg.params.threadId, turn: { id: msg.params.turnId, status: "interrupted", items: [] } });
        } else if (msg.method === "thread/list") {
          respond(msg.id, {
            data: [
              { id: "t-old", cwd: msg.params.cwd ?? "/repo", name: "Old session", preview: "First msg", updatedAt: 1700000000 },
              { id: "t-prev", cwd: "/other", name: null, preview: "Fallback preview", updatedAt: 1700000100 },
            ],
          });
        } else if (msg.method === "thread/resume") {
          respond(msg.id, {
            thread: {
              id: msg.params.threadId,
              cwd: msg.params.cwd,
              name: "Resumed title",
              turns: [
                {
                  id: "h1",
                  status: "completed",
                  items: [
                    { type: "userMessage", id: "u1", content: [{ type: "text", text: "Hello?" }] },
                    { type: "reasoning", id: "rs1", summary: ["Thinking..."], content: [] },
                    { type: "agentMessage", id: "a1", text: "Hi back!" },
                    { type: "commandExecution", id: "c1", command: "pwd", cwd: msg.params.cwd, status: "completed", exitCode: 0, aggregatedOutput: msg.params.cwd + "\\n", commandActions: [] },
                  ],
                },
              ],
            },
            model: "gpt-5.4-mini",
            reasoningEffort: "low",
            approvalPolicy: "never",
            sandbox: { type: "dangerFullAccess" },
          });
        } else if (msg.method === "thread/name/set") {
          lastTitle = msg.params.name;
          respond(msg.id, {});
        }
      }
    `);

    const client = new CodexAppServerClient(makeAgent(script), makeSandbox(cwd));
    const events = collectEvents(client);
    try {
      await client.start();
      const session = await client.newSession({ cwd });

      await client.setMode(session.sessionId, "full-access");
      assert.equal(session.currentModeId, "full-access");

      // Invalid effort for gpt-5.4 rejected.
      await assert.rejects(
        () => client.setConfigOption(session.sessionId, "thought_level", "ultra"),
        /Unsupported reasoning effort/,
      );

      // Switching model to gpt-5.4-mini clamps unsupported effort "high" -> default "low".
      await client.setConfigOption(session.sessionId, "thought_level", "high");
      const updated = await client.setConfigOption(session.sessionId, "model", "gpt-5.4-mini");
      const modelOpt = updated.find((o) => o.id === "model");
      const effortOpt = updated.find((o) => o.id === "thought_level");
      assert.ok(modelOpt && modelOpt.type === "select" && modelOpt.currentValue === "gpt-5.4-mini");
      assert.ok(effortOpt && effortOpt.type === "select" && effortOpt.currentValue === "low");

      // Start a turn, verify updated mode/model/effort sent, then interrupt it.
      const promptPromise = client.prompt(session.sessionId, "long task");
      await new Promise<void>((resolve) => {
        const check = () => {
          if (events.some((e) => e.type === "agent_chunk")) resolve();
          else setTimeout(check, 5);
        };
        check();
      });
      await client.cancel(session.sessionId);
      const res = await promptPromise;
      assert.equal(res.stopReason, "cancelled");

      const sentTurn = JSON.parse(
        events.filter((e) => e.type === "agent_chunk").map((e) => e.text).join(""),
      ) as Record<string, unknown>;
      assert.equal(sentTurn.approvalPolicy, "never");
      assert.deepEqual(sentTurn.sandboxPolicy, { type: "dangerFullAccess" });
      assert.equal(sentTurn.model, "gpt-5.4-mini");
      assert.equal(sentTurn.effort, "low");

      // listSessions
      const list = await client.listSessions(cwd);
      assert.equal(list.length, 2);
      assert.equal(list[0].sessionId, "t-old");
      assert.equal(list[0].title, "Old session");
      assert.equal(list[0].updatedAt, new Date(1700000000 * 1000).toISOString());
      assert.equal(list[1].title, "Fallback preview");

      // setTitle
      await client.setTitle(session.sessionId, "Renamed thread");
      assert.equal(session.title, "Renamed thread");

      // loadSession replay
      const replayEvents: AcpEvent[] = [];
      const unsub = client.onEvent((ev) => replayEvents.push(ev));
      const resumed = await client.loadSession({ sessionId: "t-old", cwd });
      unsub();

      assert.equal(resumed.sessionId, "t-old");
      assert.equal(resumed.title, "Resumed title");
      assert.equal(resumed.currentModeId, "full-access");
      assert.ok(replayEvents.some((e) => e.type === "user_chunk" && e.text === "Hello?"));
      assert.ok(replayEvents.some((e) => e.type === "thought_chunk" && e.text === "Thinking..."));
      assert.ok(replayEvents.some((e) => e.type === "agent_chunk" && e.text === "Hi back!"));
      assert.ok(replayEvents.some((e) => e.type === "tool_call" && e.tool.toolCallId === "c1"));
    } finally {
      await client.close();
    }
  });

  it("captures stderr on premature exit before initialize", async () => {
    const cwd = makeTempDir();
    const script = writeMockCodexServer(`
      process.stderr.write("fatal: bad codex config\\n");
      process.exit(42);
      function onRequest() {}
    `);
    const client = new CodexAppServerClient(makeAgent(script), makeSandbox(cwd));
    await assert.rejects(
      () => client.start(),
      (err: Error) => {
        assert.match(err.message, /code 42/);
        assert.match(err.message, /bad codex config/);
        return true;
      },
    );
    await client.close(); // idempotent
  });

  it("close() is idempotent and rejects pending requests cleanly", async () => {
    const cwd = makeTempDir();
    const script = writeMockCodexServer(`
      function onRequest(msg) {
        if (msg.method === "initialize") {
          respond(msg.id, { userAgent: "codex/0.177.3", codexHome: "/c", platformFamily: "unix", platformOs: "macos" });
        } else if (msg.method === "model/list") {
          respond(msg.id, { data: [] });
        }
        // Intentionally never respond to thread/start.
      }
    `);
    const client = new CodexAppServerClient(makeAgent(script), makeSandbox(cwd));
    await client.start();
    const pending = client.newSession({ cwd });
    const assertion = assert.rejects(() => pending, /closed/i);
    await Promise.all([client.close(), client.close()]);
    await assertion;
  });

  it(
    "live probe: codex app-server initialize + model/list + close",
    { skip: process.env.PILE_LIVE_TESTS !== "1" },
    async () => {
      const cwd = makeTempDir();
      const agent: ResolvedAgent = {
        id: "codex-acp",
        name: "Codex",
        command: "codex",
        args: ["app-server", "--listen", "stdio://"],
        source: "local",
        protocol: "codex-app-server",
        available: true,
        launchHint: "native: codex app-server --listen stdio://",
      };
      const client = new CodexAppServerClient(agent, makeSandbox(cwd));
      try {
        const init = await client.start();
        assert.equal(init.protocolVersion, 1);
        assert.equal(init.agentInfo?.name, "codex");
        assert.ok(init.agentInfo?.version);
        assert.equal(client.supportsSystemPrompt(), true);
        const list = await client.listSessions(cwd);
        assert.ok(Array.isArray(list));
      } finally {
        await client.close();
      }
    },
  );
});
