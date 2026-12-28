import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { CodexAppServerClient } from "../src/drivers/codex.js";
import { createAgentDriver } from "../src/drivers/index.js";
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
function makeThread(overrides = {}) {
  const id = overrides.id ?? "thr-default";
  const cwd = overrides.cwd ?? "/repo";
  return {
    id,
    sessionId: id,
    projectId: "proj-1",
    cwd,
    cliVersion: "0.177.3",
    createdAt: 1700000000,
    updatedAt: 1700000000,
    ephemeral: false,
    modelProvider: "openai",
    preview: "",
    source: "cli",
    status: { type: "idle" },
    turns: [],
    ...overrides,
  };
}

function sandboxPolicyFromMode(mode) {
  if (mode === "read-only" || mode === "readOnly") return { type: "readOnly" };
  if (mode === "danger-full-access" || mode === "dangerFullAccess") return { type: "dangerFullAccess" };
  return { type: "workspaceWrite" };
}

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
            thread: {
              id: "t-fallback",
              sessionId: "t-fallback",
              projectId: "proj-1",
              cwd: msg.params.cwd,
              cliVersion: "0.177.3",
              createdAt: 1700000000,
              updatedAt: 1700000000,
              ephemeral: false,
              modelProvider: "openai",
              preview: "",
              source: "cli",
              status: { type: "idle" },
              turns: [],
            },
            cwd: msg.params.cwd,
            model: "gpt-default",
            modelProvider: "openai",
            approvalPolicy: msg.params.approvalPolicy,
            approvalsReviewer: "user",
            sandbox:
              msg.params.sandbox === "read-only"
                ? { type: "readOnly" }
                : msg.params.sandbox === "danger-full-access"
                  ? { type: "dangerFullAccess" }
                  : { type: "workspaceWrite" },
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
            thread: makeThread({ id: "thr-1", cwd: msg.params.cwd, name: "Initial" }),
            cwd: msg.params.cwd,
            model: msg.params.model ?? "gpt-5.4",
            modelProvider: "openai",
            reasoningEffort: "medium",
            approvalPolicy: msg.params.approvalPolicy,
            approvalsReviewer: "user",
            sandbox: sandboxPolicyFromMode(msg.params.sandbox),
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
            thread: makeThread({ id: "thr-stream", cwd: msg.params.cwd }),
            cwd: msg.params.cwd,
            model: "gpt-5.4",
            modelProvider: "openai",
            approvalPolicy: "on-request",
            approvalsReviewer: "user",
            sandbox: { type: "workspaceWrite" },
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
      assert.deepEqual(fileTool.content[0], {
        type: "diff",
        path: "src/a.ts",
        oldText: "old",
        newText: "new",
      });

      assert.deepEqual(session.plan, [
        { content: "Inspect tests", priority: "medium", status: "completed" },
        { content: "Run build", priority: "medium", status: "in_progress" },
      ]);

      assert.deepEqual(session.usage, { used: 250, size: 128000 });
      assert.equal(session.title, "Renamed by server");

      const notice = events.find((e) => e.type === "notice");
      assert.ok(notice && notice.type === "notice");
      assert.equal(notice.severity, "warning");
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
          respond(msg.id, {
            thread: makeThread({ id: "thr-perm", cwd: msg.params.cwd }),
            cwd: msg.params.cwd,
            model: "gpt-5.4",
            modelProvider: "openai",
            approvalPolicy: "on-request",
            approvalsReviewer: "user",
            sandbox: { type: "workspaceWrite" },
          });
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
            parsedCmd: [],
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
          respond(msg.id, {
            thread: makeThread({ id: "thr-ops", cwd: msg.params.cwd }),
            cwd: msg.params.cwd,
            model: "gpt-5.4",
            modelProvider: "openai",
            reasoningEffort: "medium",
            approvalPolicy: "on-request",
            approvalsReviewer: "user",
            sandbox: { type: "workspaceWrite" },
          });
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
              makeThread({ id: "t-old", cwd: msg.params.cwd ?? "/repo", name: "Old session", preview: "First msg", updatedAt: 1700000000 }),
              makeThread({ id: "t-prev", cwd: "/other", name: null, preview: "Fallback preview", updatedAt: 1700000100 }),
            ],
          });
        } else if (msg.method === "thread/resume") {
          respond(msg.id, {
            thread: makeThread({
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
            }),
            cwd: msg.params.cwd,
            model: "gpt-5.4-mini",
            modelProvider: "openai",
            reasoningEffort: "low",
            approvalPolicy: "never",
            approvalsReviewer: "user",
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

  it("rejects start() when child crashes or close() runs during model/list (#1)", async () => {
    const cwd = makeTempDir();
    const crashScript = writeMockCodexServer(`
      function onRequest(msg) {
        if (msg.method === "initialize") {
          respond(msg.id, { userAgent: "codex/0.177.3", codexHome: "/c", platformFamily: "unix", platformOs: "macos" });
        } else if (msg.method === "model/list") {
          process.stderr.write("boom during model/list\\n");
          process.exit(77);
        }
      }
    `);
    const crashClient = new CodexAppServerClient(makeAgent(crashScript), makeSandbox(cwd));
    await assert.rejects(
      () => crashClient.start(),
      (err: Error) => {
        assert.match(err.message, /77|boom during model\/list|exited|closed/i);
        return true;
      },
    );
    await crashClient.close();

    const hangScript = writeMockCodexServer(`
      function onRequest(msg) {
        if (msg.method === "initialize") {
          respond(msg.id, { userAgent: "codex/0.177.3", codexHome: "/c", platformFamily: "unix", platformOs: "macos" });
        }
        // Intentionally never respond to model/list.
      }
    `);
    const hangClient = new CodexAppServerClient(makeAgent(hangScript), makeSandbox(cwd));
    const startPromise = hangClient.start();
    const startRejection = assert.rejects(() => startPromise, /closed/i);
    await new Promise((r) => setTimeout(r, 30));
    await hangClient.close();
    await startRejection;
  });

  it("rejects invalid setMode() values and accepts documented aliases (#2)", async () => {
    const cwd = makeTempDir();
    const script = writeMockCodexServer(`
      ${DEFAULT_MODELS_SCRIPT}
      function onRequest(msg) {
        if (msg.method === "initialize") respond(msg.id, { userAgent: "codex/0.177.3", codexHome: "/c", platformFamily: "unix", platformOs: "macos" });
        else if (msg.method === "model/list") respond(msg.id, { data: MODELS });
        else if (msg.method === "thread/start") {
          respond(msg.id, {
            thread: makeThread({ id: "t-mode", cwd: msg.params.cwd }),
            cwd: msg.params.cwd,
            model: "gpt-5.4",
            modelProvider: "openai",
            approvalPolicy: "on-request",
            approvalsReviewer: "user",
            sandbox: { type: "workspaceWrite" },
          });
        }
      }
    `);
    const client = new CodexAppServerClient(makeAgent(script), makeSandbox(cwd));
    try {
      await client.start();
      const s = await client.newSession({ cwd });
      await client.setMode(s.sessionId, "readOnly");
      assert.equal(s.currentModeId, "read-only");
      await assert.rejects(() => client.setMode(s.sessionId, "read_only"), /Unsupported Codex mode/);
      assert.equal(s.currentModeId, "read-only");
      await client.setMode(s.sessionId, "default");
      assert.equal(s.currentModeId, "workspace-write");
      await client.setMode(s.sessionId, "dangerFullAccess");
      assert.equal(s.currentModeId, "full-access");
    } finally {
      await client.close();
    }
  });

  it("honors cancel() called before turn/start resolves (#3)", async () => {
    const cwd = makeTempDir();
    const script = writeMockCodexServer(`
      ${DEFAULT_MODELS_SCRIPT}
      function onRequest(msg) {
        if (msg.method === "initialize") respond(msg.id, { userAgent: "codex/0.177.3", codexHome: "/c", platformFamily: "unix", platformOs: "macos" });
        else if (msg.method === "model/list") respond(msg.id, { data: MODELS });
        else if (msg.method === "thread/start") {
          respond(msg.id, {
            thread: makeThread({ id: "t-ec", cwd: msg.params.cwd }),
            cwd: msg.params.cwd,
            model: "gpt-5.4",
            modelProvider: "openai",
            approvalPolicy: "on-request",
            approvalsReviewer: "user",
            sandbox: { type: "workspaceWrite" },
          });
        } else if (msg.method === "turn/start") {
          setTimeout(() => {
            respond(msg.id, { turn: { id: "turn-ec", status: "inProgress", items: [] } });
          }, 40);
        } else if (msg.method === "turn/interrupt") {
          respond(msg.id, {});
          notify("turn/completed", { threadId: msg.params.threadId, turn: { id: msg.params.turnId, status: "interrupted", items: [] } });
        }
      }
    `);
    const client = new CodexAppServerClient(makeAgent(script), makeSandbox(cwd));
    try {
      await client.start();
      const s = await client.newSession({ cwd });
      const promptPromise = client.prompt(s.sessionId, "slow start");
      await new Promise((r) => setTimeout(r, 10));
      await client.cancel(s.sessionId);
      const res = await promptPromise;
      assert.equal(res.stopReason, "cancelled");
    } finally {
      await client.close();
    }
  });

  it("tracks concurrent prompts independently and interrupts all on cancel() (#4)", async () => {
    const cwd = makeTempDir();
    const script = writeMockCodexServer(`
      ${DEFAULT_MODELS_SCRIPT}
      const interrupted = [];
      let turnCounter = 0;
      function onRequest(msg) {
        if (msg.method === "initialize") respond(msg.id, { userAgent: "codex/0.177.3", codexHome: "/c", platformFamily: "unix", platformOs: "macos" });
        else if (msg.method === "model/list") respond(msg.id, { data: MODELS });
        else if (msg.method === "thread/start") {
          respond(msg.id, {
            thread: makeThread({ id: "t-conc", cwd: msg.params.cwd }),
            cwd: msg.params.cwd,
            model: "gpt-5.4",
            modelProvider: "openai",
            approvalPolicy: "on-request",
            approvalsReviewer: "user",
            sandbox: { type: "workspaceWrite" },
          });
        } else if (msg.method === "turn/start") {
          const id = "turn-" + (++turnCounter);
          // Respond to turn-2 BEFORE turn-1 to reproduce the clobber bug.
          const delay = id === "turn-1" ? 40 : 10;
          setTimeout(() => {
            respond(msg.id, { turn: { id, status: "inProgress", items: [] } });
          }, delay);
        } else if (msg.method === "turn/interrupt") {
          interrupted.push(msg.params.turnId);
          respond(msg.id, {});
          if (interrupted.length === 2) {
            notify("error", { threadId: msg.params.threadId, turnId: msg.params.turnId, willRetry: false, error: { message: "INTERRUPTED:" + JSON.stringify(interrupted.sort()) } });
          }
          notify("turn/completed", { threadId: msg.params.threadId, turn: { id: msg.params.turnId, status: "interrupted", items: [] } });
        }
      }
    `);
    const client = new CodexAppServerClient(makeAgent(script), makeSandbox(cwd));
    const events = collectEvents(client);
    try {
      await client.start();
      const s = await client.newSession({ cwd });
      const p1 = client.prompt(s.sessionId, "first");
      const p2 = client.prompt(s.sessionId, "second");
      await new Promise((r) => setTimeout(r, 80));
      await client.cancel(s.sessionId);
      const [r1, r2] = await Promise.all([p1, p2]);
      assert.equal(r1.stopReason, "cancelled");
      assert.equal(r2.stopReason, "cancelled");
      const notice = events.find((e) => e.type === "notice" && e.title.startsWith("INTERRUPTED:"));
      assert.ok(notice && notice.type === "notice");
      assert.equal(notice.title, 'INTERRUPTED:["turn-1","turn-2"]');
    } finally {
      await client.close();
    }
  });

  it("emits error notice only once for early failed turn/completed (#5)", async () => {
    const cwd = makeTempDir();
    const script = writeMockCodexServer(`
      ${DEFAULT_MODELS_SCRIPT}
      function onRequest(msg) {
        if (msg.method === "initialize") respond(msg.id, { userAgent: "codex/0.177.3", codexHome: "/c", platformFamily: "unix", platformOs: "macos" });
        else if (msg.method === "model/list") respond(msg.id, { data: MODELS });
        else if (msg.method === "thread/start") {
          respond(msg.id, {
            thread: makeThread({ id: "t-early-fail", cwd: msg.params.cwd }),
            cwd: msg.params.cwd,
            model: "gpt-5.4",
            modelProvider: "openai",
            approvalPolicy: "on-request",
            approvalsReviewer: "user",
            sandbox: { type: "workspaceWrite" },
          });
        } else if (msg.method === "turn/start") {
          notify("turn/completed", {
            threadId: msg.params.threadId,
            turn: { id: "turn-boom", status: "failed", items: [], error: { message: "boom" } },
          });
          setTimeout(() => {
            respond(msg.id, { turn: { id: "turn-boom", status: "failed", items: [] } });
          }, 20);
        }
      }
    `);
    const client = new CodexAppServerClient(makeAgent(script), makeSandbox(cwd));
    const events = collectEvents(client);
    try {
      await client.start();
      const s = await client.newSession({ cwd });
      const res = await client.prompt(s.sessionId, "fail early");
      assert.equal(res.stopReason, "error");
      const notices = events.filter((e) => e.type === "notice" && e.title === "boom");
      assert.equal(notices.length, 1);
    } finally {
      await client.close();
    }
  });

  it("clamps/clears stale defaultSelection.effort when server overrides model (#6)", async () => {
    const cwd = makeTempDir();
    const script = writeMockCodexServer(`
      const MODELS = [
        {
          id: "big",
          model: "big",
          displayName: "Big",
          description: "",
          isDefault: true,
          defaultReasoningEffort: "xhigh",
          supportedReasoningEfforts: [
            { reasoningEffort: "low", description: "" },
            { reasoningEffort: "xhigh", description: "" },
          ],
        },
        {
          id: "small",
          model: "small",
          displayName: "Small",
          description: "",
          isDefault: false,
          defaultReasoningEffort: "low",
          supportedReasoningEfforts: [{ reasoningEffort: "low", description: "" }],
        },
        {
          id: "no-effort",
          model: "no-effort",
          displayName: "No effort",
          description: "",
          isDefault: false,
          supportedReasoningEfforts: [],
        },
      ];
      function makeThread(id, cwd) {
        return {
          id,
          sessionId: id,
          projectId: "proj-1",
          cwd,
          cliVersion: "0.177.3",
          createdAt: 1700000000,
          updatedAt: 1700000000,
          ephemeral: false,
          modelProvider: "openai",
          preview: "",
          source: "cli",
          status: { type: "idle" },
          turns: [],
        };
      }
      function onRequest(msg) {
        if (msg.method === "initialize") respond(msg.id, { userAgent: "codex/0.177.3", codexHome: "/c", platformFamily: "unix", platformOs: "macos" });
        else if (msg.method === "model/list") respond(msg.id, { data: MODELS });
        else if (msg.method === "thread/start") {
          respond(msg.id, {
            thread: makeThread("t-small", msg.params.cwd),
            cwd: msg.params.cwd,
            model: "small",
            modelProvider: "openai",
            reasoningEffort: null,
            approvalPolicy: "on-request",
            approvalsReviewer: "user",
            sandbox: { type: "workspaceWrite" },
          });
        } else if (msg.method === "thread/resume") {
          respond(msg.id, {
            thread: makeThread(msg.params.threadId, msg.params.cwd),
            cwd: msg.params.cwd,
            model: "no-effort",
            modelProvider: "openai",
            reasoningEffort: null,
            approvalPolicy: "on-request",
            approvalsReviewer: "user",
            sandbox: { type: "workspaceWrite" },
          });
        } else if (msg.method === "turn/start") {
          notify("item/agentMessage/delta", { threadId: msg.params.threadId, turnId: "tu-1", itemId: "m1", delta: JSON.stringify({ model: msg.params.model, effort: msg.params.effort ?? null }) });
          respond(msg.id, { turn: { id: "tu-1", status: "inProgress", items: [] } });
          notify("turn/completed", { threadId: msg.params.threadId, turn: { id: "tu-1", status: "completed", items: [] } });
        }
      }
    `);
    const client = new CodexAppServerClient(makeAgent(script), makeSandbox(cwd));
    const events = collectEvents(client);
    try {
      await client.start();
      const s = await client.newSession({ cwd });
      const eff = s.configOptions.find((o) => o.id === "thought_level");
      assert.ok(eff && eff.type === "select" && eff.currentValue === "low");
      await client.prompt(s.sessionId, "hi");
      const sent1 = JSON.parse(
        events
          .filter((e): e is Extract<AcpEvent, { type: "agent_chunk" }> => e.type === "agent_chunk" && e.sessionId === "t-small")
          .map((e) => e.text)
          .join(""),
      ) as { model: string; effort: string | null };
      assert.deepEqual(sent1, { model: "small", effort: "low" });

      const resumed = await client.loadSession({ sessionId: "t-none", cwd });
      assert.equal(resumed.configOptions.find((o) => o.id === "thought_level"), undefined);
      await client.prompt(resumed.sessionId, "hi");
      const sent2 = JSON.parse(
        events
          .filter((e): e is Extract<AcpEvent, { type: "agent_chunk" }> => e.type === "agent_chunk" && e.sessionId === "t-none")
          .map((e) => e.text)
          .join(""),
      ) as { model: string; effort: string | null };
      assert.deepEqual(sent2, { model: "no-effort", effort: null });
    } finally {
      await client.close();
    }
  });

  it("isolates streamed items per session (#7), ignores late outputDelta (#8), cancels session permissions (#9), resets state on loadSession (#10), joins reasoning (#11), labels fileChange diffs (#12), and handles plan (#18)", async () => {
    const cwd = makeTempDir();
    const script = writeMockCodexServer(`
      ${DEFAULT_MODELS_SCRIPT}
      const permReplies = [];
      function onResponse(msg) {
        permReplies.push({ id: msg.id, result: msg.result });
        if (msg.id === "req-dangle") {
          notify("error", {
            threadId: "t-mix",
            turnId: "tu-mix",
            willRetry: false,
            error: { message: "PERM_REPLY:" + JSON.stringify(msg.result) },
          });
        }
      }
      function onRequest(msg) {
        if (msg.method === "initialize") respond(msg.id, { userAgent: "codex/0.177.3", codexHome: "/c", platformFamily: "unix", platformOs: "macos" });
        else if (msg.method === "model/list") respond(msg.id, { data: MODELS });
        else if (msg.method === "thread/start") {
          respond(msg.id, {
            thread: makeThread({ id: "t-mix", cwd: msg.params.cwd }),
            cwd: msg.params.cwd,
            model: "gpt-5.4",
            modelProvider: "openai",
            approvalPolicy: "on-request",
            approvalsReviewer: "user",
            sandbox: { type: "workspaceWrite" },
          });
        } else if (msg.method === "turn/start") {
          respond(msg.id, { turn: { id: "tu-mix", status: "inProgress", items: [] } });
          // #7: Same itemId "shared-1" streamed in session "t-other" must not suppress "t-mix".
          notify("item/agentMessage/delta", { threadId: "t-other", turnId: "tu-o", itemId: "shared-1", delta: "OTHER" });
          notify("item/completed", { threadId: "t-mix", turnId: "tu-mix", item: { type: "agentMessage", id: "shared-1", text: "MIX" } });
          // #11: Reasoning with both summary and content.
          notify("item/completed", { threadId: "t-mix", turnId: "tu-mix", item: { type: "reasoning", id: "rs-both", summary: ["SUM"], content: ["BODY"] } });
          // #18: Live plan item.
          notify("item/completed", { threadId: "t-mix", turnId: "tu-mix", item: { type: "plan", id: "pl-1", text: "Step A then B" } });
          // #8: Late outputDelta after completed commandExecution must be ignored.
          notify("item/completed", { threadId: "t-mix", turnId: "tu-mix", item: { type: "commandExecution", id: "cmd-done", command: "echo ok", cwd: msg.params.cwd, status: "completed", exitCode: 0, aggregatedOutput: "FINAL\\n", commandActions: [] } });
          notify("item/commandExecution/outputDelta", { threadId: "t-mix", turnId: "tu-mix", itemId: "cmd-done", delta: "LATE_TAIL" });
          // #12: Multi-hunk fileChange + move_path.
          notify("item/completed", {
            threadId: "t-mix",
            turnId: "tu-mix",
            item: {
              type: "fileChange",
              id: "fc-move",
              status: "completed",
              changes: [
                {
                  path: "old.ts",
                  kind: { type: "update", move_path: "new.ts" },
                  diff: "@@ -1 +1 @@\\n-a\\n+b\\n@@ -10 +10 @@\\n-c\\n+d",
                },
              ],
            },
          });
          // Seed plan & usage so reload test (#10) can verify reset.
          notify("turn/plan/updated", { threadId: "t-mix", turnId: "tu-mix", plan: [{ step: "Old step", status: "pending" }] });
          notify("thread/tokenUsage/updated", {
            threadId: "t-mix",
            turnId: "tu-mix",
            tokenUsage: { total: { totalTokens: 999 }, last: { totalTokens: 999 }, modelContextWindow: 1000 },
          });
          // #9: Open permission request left dangling until cancel(sessionId).
          request("req-dangle", "item/commandExecution/requestApproval", {
            threadId: "t-mix",
            turnId: "tu-mix",
            itemId: "cmd-p",
            command: "sleep 10",
            startedAtMs: Date.now(),
          });
        } else if (msg.method === "turn/interrupt") {
          respond(msg.id, {});
          notify("turn/completed", { threadId: msg.params.threadId, turn: { id: msg.params.turnId, status: "interrupted", items: [] } });
        } else if (msg.method === "thread/resume") {
          respond(msg.id, {
            thread: makeThread({
              id: msg.params.threadId,
              cwd: msg.params.cwd,
              turns: [
                {
                  id: "h1",
                  status: "completed",
                  items: [
                    { type: "userMessage", id: "u1", content: [{ type: "text", text: "hi" }, { type: "mention", name: "app.ts", path: "/app.ts" }] },
                    { type: "plan", id: "pl-r", text: "Replayed plan" },
                  ],
                },
              ],
            }),
            cwd: msg.params.cwd,
            model: "gpt-5.4",
            modelProvider: "openai",
            approvalPolicy: "on-request",
            approvalsReviewer: "user",
            sandbox: { type: "workspaceWrite" },
          });
        }
      }
    `);
    const client = new CodexAppServerClient(makeAgent(script), makeSandbox(cwd));
    const events: AcpEvent[] = [];
    let permResolvedChoice: string | null | undefined;
    client.onEvent((ev) => {
      events.push(ev);
      if (ev.type === "permission_request") {
        // Deliberately do NOT resolve; cancel() must resolve it with null.
        const origResolve = ev.request.resolve;
        ev.request.resolve = (choice) => {
          permResolvedChoice = choice;
          origResolve(choice);
        };
      }
    });
    try {
      await client.start();
      const s = await client.newSession({ cwd });
      const promptPromise = client.prompt(s.sessionId, "go");
      await new Promise<void>((resolve) => {
        const tick = () => {
          if (events.some((e) => e.type === "permission_request")) resolve();
          else setTimeout(tick, 5);
        };
        tick();
      });
      await client.cancel(s.sessionId);
      const res = await promptPromise;
      assert.equal(res.stopReason, "cancelled");
      assert.equal(permResolvedChoice, undefined); // cancelled directly via stored entry
      // Wait briefly for the declined response to echo back from the mock server.
      await new Promise<void>((resolve) => {
        const deadline = Date.now() + 200;
        const tick = () => {
          if (events.some((e) => e.type === "notice" && e.title.startsWith("PERM_REPLY:")) || Date.now() >= deadline) {
            resolve();
          } else {
            setTimeout(tick, 5);
          }
        };
        tick();
      });
      const permNotice = events.find((e) => e.type === "notice" && e.title.startsWith("PERM_REPLY:"));
      assert.ok(permNotice && permNotice.type === "notice");
      assert.deepEqual(JSON.parse(permNotice.title.slice("PERM_REPLY:".length)), { decision: "decline" });

      // #7
      const mixAgents = events
        .filter((e): e is Extract<AcpEvent, { type: "agent_chunk" }> => e.type === "agent_chunk" && e.sessionId === "t-mix")
        .map((e) => e.text);
      assert.ok(mixAgents.includes("MIX"));
      // #18 live
      assert.ok(mixAgents.includes("Step A then B"));
      // #11
      const mixThoughts = events
        .filter((e): e is Extract<AcpEvent, { type: "thought_chunk" }> => e.type === "thought_chunk" && e.sessionId === "t-mix")
        .map((e) => e.text);
      assert.deepEqual(mixThoughts, ["SUM\nBODY"]);
      // #8
      const cmdDone = s.tools.get("cmd-done");
      assert.ok(cmdDone);
      assert.deepEqual(cmdDone.content[0], {
        type: "content",
        content: { type: "text", text: "FINAL\n" },
      });
      // #12
      const fcMove = s.tools.get("fc-move");
      assert.ok(fcMove);
      assert.deepEqual(fcMove.locations, [{ path: "old.ts" }, { path: "new.ts" }]);
      assert.ok(
        fcMove.content[0] &&
          fcMove.content[0].type === "content" &&
          fcMove.content[0].content.type === "text" &&
          fcMove.content[0].content.text.startsWith("diff -- move old.ts -> new.ts\n"),
      );

      // Verify state before reload (#10)
      assert.equal(s.plan.length, 1);
      assert.ok(s.usage);
      assert.ok(s.tools.has("cmd-done"));

      // #10 reload clears stale tools/plan/usage and replays stored plan items
      const replayEvents: AcpEvent[] = [];
      const unsub = client.onEvent((ev) => replayEvents.push(ev));
      const reloaded = await client.loadSession({ sessionId: "t-mix", cwd });
      unsub();
      assert.equal(reloaded.tools.size, 0);
      assert.deepEqual(reloaded.plan, [
        { content: "Replayed plan", priority: "medium", status: "pending" },
      ]);
      assert.equal(reloaded.usage, undefined);
      assert.ok(replayEvents.some((e) => e.type === "user_chunk" && e.text.includes("@app.ts")));
      assert.ok(replayEvents.some((e) => e.type === "agent_chunk" && e.text === "Replayed plan"));
      assert.ok(replayEvents.some((e) => e.type === "plan" && e.sessionId === "t-mix"));
    } finally {
      await client.close();
    }
  });

  it("paginates model/list and thread/list, resolves extraWritableDirs, strips secret env vars, and guards timestamps (#13,#14,#15,#19)", async () => {
    const cwd = makeTempDir();
    const prevAnthropic = process.env.ANTHROPIC_API_KEY;
    const prevGh = process.env.GITHUB_TOKEN;
    const prevKeep = process.env.GEMINI_API_KEY;
    process.env.ANTHROPIC_API_KEY = "secret-anthropic";
    process.env.GITHUB_TOKEN = "secret-gh";
    process.env.GEMINI_API_KEY = "secret-gemini";

    const script = writeMockCodexServer(`
      const seenEnv = {
        ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? null,
        GITHUB_TOKEN: process.env.GITHUB_TOKEN ?? null,
        GEMINI_API_KEY: process.env.GEMINI_API_KEY ?? null,
      };
      function makeThread(id, updatedAt) {
        return {
          id,
          sessionId: id,
          projectId: "proj-1",
          cwd: ${JSON.stringify(cwd)},
          cliVersion: "0.177.3",
          createdAt: 1700000000,
          updatedAt,
          ephemeral: false,
          modelProvider: "openai",
          preview: id,
          source: "cli",
          status: { type: "idle" },
          turns: [],
        };
      }
      function onRequest(msg) {
        if (msg.method === "initialize") {
          respond(msg.id, { userAgent: "codex/0.177.3", codexHome: "/c", platformFamily: "unix", platformOs: "macos" });
        } else if (msg.method === "model/list") {
          if (!msg.params.cursor) {
            respond(msg.id, {
              data: [{ id: "m1", model: "m1", displayName: "M1", description: "", isDefault: true }],
              nextCursor: "p2",
            });
          } else {
            respond(msg.id, {
              data: [{ id: "m2", model: "m2", displayName: "M2", description: "", isDefault: false }],
              nextCursor: null,
            });
          }
        } else if (msg.method === "thread/list") {
          if (!msg.params.cursor) {
            respond(msg.id, {
              data: [makeThread("t1", 1700000000)],
              nextCursor: "t2-cursor",
            });
          } else {
            respond(msg.id, {
              data: [makeThread("t2", 1e20)],
              nextCursor: null,
            });
          }
        } else if (msg.method === "thread/start") {
          respond(msg.id, {
            thread: makeThread("t-env", 1700000000),
            cwd: msg.params.cwd,
            model: "m1",
            modelProvider: "openai",
            approvalPolicy: "on-request",
            approvalsReviewer: "user",
            sandbox: { type: "workspaceWrite" },
          });
        } else if (msg.method === "turn/start") {
          notify("item/agentMessage/delta", {
            threadId: msg.params.threadId,
            turnId: "tu-1",
            itemId: "m-env",
            delta: JSON.stringify({ seenEnv, sandboxPolicy: msg.params.sandboxPolicy, input: msg.params.input }),
          });
          respond(msg.id, { turn: { id: "tu-1", status: "inProgress", items: [] } });
          notify("turn/completed", { threadId: msg.params.threadId, turn: { id: "tu-1", status: "completed", items: [] } });
        }
      }
    `);

    const client = new CodexAppServerClient(
      makeAgent(script),
      { cwd, enabled: true, extraWritableDirs: ["sub/dir"] },
      { extraEnv: { GEMINI_API_KEY: "explicit-override" } },
    );
    const events = collectEvents(client);
    try {
      await client.start();
      const s = await client.newSession({ cwd });
      const modelOpt = s.configOptions.find((o) => o.id === "model");
      assert.ok(modelOpt && modelOpt.type === "select");
      assert.deepEqual(
        (modelOpt.options as Array<{ value: string }>).map((o) => o.value),
        ["m1", "m2"],
      );

      const list = await client.listSessions(cwd);
      assert.deepEqual(list.map((x) => x.sessionId), ["t1", "t2"]);
      assert.equal(list[1].updatedAt, null);

      await client.prompt(s.sessionId, "check env", [
        { uri: "https://example.com/pic.png", text: "", mimeType: "image/png" },
        { uri: "file:///tmp/local.png", text: "", mimeType: "image/png" },
      ]);
      const info = JSON.parse(
        events.filter((e) => e.type === "agent_chunk").map((e) => e.text).join(""),
      ) as {
        seenEnv: Record<string, string | null>;
        sandboxPolicy: { type: string; writableRoots?: string[] };
        input: unknown[];
      };
      assert.equal(info.seenEnv.ANTHROPIC_API_KEY, null);
      assert.equal(info.seenEnv.GITHUB_TOKEN, null);
      assert.equal(info.seenEnv.GEMINI_API_KEY, "explicit-override");
      assert.deepEqual(info.sandboxPolicy.writableRoots, [cwd, path.resolve(cwd, "sub/dir")]);
      assert.deepEqual(info.input, [
        { type: "text", text: "check env" },
        { type: "image", url: "https://example.com/pic.png" },
        { type: "localImage", path: "/tmp/local.png" },
      ]);
    } finally {
      if (prevAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevAnthropic;
      if (prevGh === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevGh;
      if (prevKeep === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevKeep;
      await client.close();
    }
  });

  it("createAgentDriver fails fast on unknown agent.protocol (#20)", async () => {
    const cwd = makeTempDir();
    const badAgent = {
      id: "bad",
      name: "Bad",
      command: "echo",
      args: [],
      source: "custom" as const,
      protocol: "typo-protocol" as unknown as ResolvedAgent["protocol"],
      available: true,
      launchHint: "bad",
    };
    await assert.rejects(
      () => createAgentDriver(badAgent, makeSandbox(cwd)),
      /Unknown agent protocol "typo-protocol"/,
    );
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

  it("handles fileChange add/delete raw content, Moved to footer, willRetry details, summaryIndex separator, friendly effort labels, default marker, plan replay, stderr on mid-session exit, LRU eviction, and thread/list cap notice", async () => {
    const cwd = makeTempDir();
    const script = writeMockCodexServer(`
      ${DEFAULT_MODELS_SCRIPT}
      let threadCounter = 0;
      function onRequest(msg) {
        if (msg.method === "initialize") {
          respond(msg.id, { userAgent: "codex/0.177.3", codexHome: "/c", platformFamily: "unix", platformOs: "macos" });
        } else if (msg.method === "model/list") {
          respond(msg.id, { data: MODELS });
        } else if (msg.method === "thread/start") {
          const id = "thr-lru-" + (++threadCounter);
          respond(msg.id, {
            thread: makeThread({ id, cwd: msg.params.cwd }),
            cwd: msg.params.cwd,
            model: "gpt-5.4",
            modelProvider: "openai",
            reasoningEffort: "medium",
            approvalPolicy: "on-request",
            approvalsReviewer: "user",
            sandbox: { type: "workspaceWrite" },
          });
        } else if (msg.method === "thread/list") {
          const pageIdx = msg.params.cursor ? Number(msg.params.cursor) : 0;
          const items = [];
          for (let i = 0; i < 50; i++) {
            items.push(makeThread({ id: "cap-" + pageIdx + "-" + i, cwd: msg.params.cwd ?? "/repo" }));
          }
          respond(msg.id, { data: items, nextCursor: String(pageIdx + 1) });
        } else if (msg.method === "thread/resume") {
          respond(msg.id, {
            thread: makeThread({
              id: msg.params.threadId,
              cwd: msg.params.cwd,
              turns: [{
                id: "tp1",
                status: "completed",
                items: [{ type: "plan", id: "pl-item", text: "1. Write tests\\n2. Ship" }],
              }],
            }),
            cwd: msg.params.cwd,
            model: "gpt-5.4",
            modelProvider: "openai",
            approvalPolicy: "on-request",
            approvalsReviewer: "user",
            sandbox: { type: "workspaceWrite" },
          });
        } else if (msg.method === "turn/start") {
          const txt = msg.params.input?.[0]?.text ?? "";
          if (txt === "crash-after-init") {
            process.stderr.write("mid-session boom\\n");
            process.exit(9);
            return;
          }
          respond(msg.id, { turn: { id: "tu-ux", status: "inProgress", items: [] } });
          notify("item/reasoning/summaryTextDelta", { threadId: msg.params.threadId, turnId: "tu-ux", itemId: "r-s", summaryIndex: 0, delta: "Section one" });
          notify("item/reasoning/summaryTextDelta", { threadId: msg.params.threadId, turnId: "tu-ux", itemId: "r-s", summaryIndex: 1, delta: "Section two" });
          notify("item/completed", {
            threadId: msg.params.threadId,
            turnId: "tu-ux",
            item: {
              type: "fileChange",
              id: "fc-raw",
              status: "completed",
              changes: [
                { path: "new.ts", kind: { type: "add" }, diff: "export const a = 1;\\n\\nMoved to: dest.ts" },
                { path: "old.ts", kind: { type: "delete" }, diff: "export const gone = true;" },
              ],
            },
          });
          notify("error", {
            threadId: msg.params.threadId,
            turnId: "tu-ux",
            willRetry: true,
            error: { message: "Rate limited", additionalDetails: "HTTP 429" },
          });
          notify("turn/completed", { threadId: msg.params.threadId, turn: { id: "tu-ux", status: "completed", items: [] } });
        }
      }
    `);

    const client = new CodexAppServerClient(makeAgent(script), makeSandbox(cwd));
    const events = collectEvents(client);
    try {
      await client.start();
      const s = await client.newSession({ cwd });

      // Model default marker + capitalized effort labels with description
      const modelOpt = s.configOptions.find((o) => o.id === "model");
      assert.ok(modelOpt && modelOpt.type === "select");
      const defaultOpt = (modelOpt.options as Array<{ value: string; description?: string }>).find(
        (o) => o.value === "gpt-5.4",
      );
      assert.match(defaultOpt?.description ?? "", /default/i);
      const effortOpt = s.configOptions.find((o) => o.id === "thought_level");
      assert.ok(effortOpt && effortOpt.type === "select");
      const medOpt = (effortOpt.options as Array<{ value: string; name: string; description?: string }>).find(
        (o) => o.value === "medium",
      );
      assert.equal(medOpt?.name, "Medium");
      assert.equal(medOpt?.description, "Balanced");

      // Trigger turn with raw add/delete, Moved to footer, summaryIndex separation, willRetry + details
      await client.prompt(s.sessionId, "ux-checks");
      const thoughts = events
        .filter((e): e is Extract<AcpEvent, { type: "thought_chunk" }> => e.type === "thought_chunk")
        .map((e) => e.text)
        .join("");
      assert.equal(thoughts, "Section one\n\nSection two");

      const fcRaw = s.tools.get("fc-raw");
      assert.ok(fcRaw);
      assert.deepEqual(fcRaw.content[0], {
        type: "diff",
        path: "new.ts",
        oldText: null,
        newText: "export const a = 1;",
      });
      assert.deepEqual(fcRaw.content[1], {
        type: "diff",
        path: "old.ts",
        oldText: "export const gone = true;",
        newText: "",
      });

      const retryNotice = events.find((e) => e.type === "notice" && e.title === "Rate limited");
      assert.ok(retryNotice && retryNotice.type === "notice");
      assert.equal(retryNotice.severity, "warning");
      assert.equal(retryNotice.description, "HTTP 429\nRetrying…");

      // loadSession replays stored plan items into session.plan + plan event
      const resumed = await client.loadSession({ sessionId: "thr-plan-replay", cwd });
      assert.equal(resumed.plan.length, 1);
      assert.equal(resumed.plan[0].content, "1. Write tests\n2. Ship");
      assert.ok(events.some((e) => e.type === "plan" && e.sessionId === "thr-plan-replay"));

      // thread/list hits 500 cap and emits truncation notice
      const list = await client.listSessions(cwd);
      assert.equal(list.length, 500);
      assert.ok(events.some((e) => e.type === "notice" && /truncated/i.test(e.title)));

      // LRU eviction past 8 inactive sessions
      for (let i = 0; i < 10; i++) {
        await client.newSession({ cwd });
      }
      assert.equal(client.getSession("thr-lru-1"), undefined);
      assert.ok(client.getSession("thr-lru-11"));

      // Stderr tail included on premature exit mid-session
      await assert.rejects(
        () => client.prompt("thr-lru-11", "crash-after-init"),
        (err: Error) => {
          assert.match(err.message, /exited with code 9/i);
          assert.match(err.message, /mid-session boom/);
          return true;
        },
      );
    } finally {
      await client.close();
    }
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
