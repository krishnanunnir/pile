import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { ClaudeStreamClient } from "../src/drivers/claude.js";
import type { AcpEvent, ResolvedAgent, SandboxOptions } from "../src/types.js";

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pile-claude-driver-"));
}

/**
 * Creates a fake `claude` CLI executable written in Node that speaks
 * Claude Code's bidirectional `stream-json` stdio protocol.
 */
function writeMockClaudeScript(dir: string, behavior: string): string {
  const scriptPath = path.join(dir, "mock-claude.mjs");
  const source = `#!/usr/bin/env node
import readline from "node:readline";
import fs from "node:fs";

const args = process.argv.slice(2);
const cwd = process.cwd();
const logFile = process.env.MOCK_CLAUDE_LOG;

function log(entry) {
  if (logFile) {
    fs.appendFileSync(logFile, JSON.stringify(entry) + "\\n");
  }
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

log({ event: "spawn", args, cwd });

const rl = readline.createInterface({ input: process.stdin });

${behavior}
`;
  fs.writeFileSync(scriptPath, source, { mode: 0o755 });
  return scriptPath;
}

function makeAgent(scriptPath: string, extraEnv?: Record<string, string>): ResolvedAgent {
  return {
    id: "claude-acp",
    name: "Claude Code",
    command: process.execPath,
    args: [
      scriptPath,
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--permission-prompt-tool",
      "stdio",
    ],
    ...(extraEnv ? { env: extraEnv } : {}),
    source: "local",
    protocol: "claude-stream-json",
    available: true,
    launchHint: `native: ${scriptPath}`,
  };
}

function readLog(logFile: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(logFile)) return [];
  return fs
    .readFileSync(logFile, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

const DEFAULT_INIT_RESPONSE = `
  send({
    type: "system",
    subtype: "hook_started",
    hook_id: "h1",
    hook_name: "SessionStart:startup",
  });
  send({
    type: "control_response",
    response: {
      subtype: "success",
      request_id: msg.request_id,
      response: {
        claude_code_version: "2.1.358",
        current_permission_mode: "default",
        models: [
          {
            value: "default",
            resolvedModel: "claude-opus-5-6",
            displayName: "Default (recommended)",
            description: "Opus 5.6",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"]
          },
          {
            value: "sonnet",
            resolvedModel: "claude-sonnet-5-6",
            displayName: "Sonnet 5.6",
            description: "Fast model",
            supportsEffort: true,
            supportedEffortLevels: ["low", "medium", "high"]
          },
          {
            value: "claude-haiku-4-5-20251001",
            resolvedModel: "claude-haiku-4-5-20251001",
            displayName: "Haiku 4.5"
          }
        ],
        commands: [
          { name: "review", description: "Review code changes", argumentHint: "[path]" },
          { name: "compact", description: "Compact context", argumentHint: "" }
        ],
        capabilities: ["ui_surface_v1"]
      }
    }
  });
`;

describe("ClaudeStreamClient", () => {
  it("performs initialize handshake, ignores hook noise, parses models/commands/mode, and handles newSession + systemPromptAppend", async () => {
    const dir = makeTempDir();
    const otherDir = makeTempDir();
    const logFile = path.join(dir, "mock.log");

    const script = writeMockClaudeScript(
      dir,
      `
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  log({ event: "stdin", msg });
  if (msg.type === "control_request" && msg.request?.subtype === "initialize") {
    ${DEFAULT_INIT_RESPONSE}
  }
});
`,
    );

    const sandbox: SandboxOptions = { cwd: dir, enabled: true };
    const client = new ClaudeStreamClient(makeAgent(script, { MOCK_CLAUDE_LOG: logFile }), sandbox);
    const events: AcpEvent[] = [];
    client.onEvent((ev) => events.push(ev));

    try {
      const init = await client.start();
      assert.equal(init.protocolVersion, 1);
      assert.equal(init.agentInfo?.version, "2.1.358");
      assert.equal(client.supportsSystemPrompt(), true);
      assert.equal(client.getCapabilities().loadSession, true);
      assert.deepEqual(await client.listSessions(), []);

      // Same cwd + no systemPromptAppend should reuse the initial process (1 spawn).
      const s1 = await client.newSession({ cwd: dir });
      assert.equal(s1.currentModeId, "default");
      assert.equal(s1.agentVersion, "2.1.358");
      assert.equal(s1.availableCommands.length, 2);
      assert.equal(s1.availableCommands[0].name, "review");
      assert.deepEqual(s1.availableCommands[0].input, { hint: "[path]" });
      assert.equal(s1.availableCommands[1].input, undefined);

      const modelOpt = s1.configOptions.find((o) => o.id === "model");
      assert.ok(modelOpt && modelOpt.type === "select");
      assert.equal(modelOpt.currentValue, "default");
      assert.equal(modelOpt.options.length, 3);

      const effortOpt = s1.configOptions.find((o) => o.id === "thought_level");
      assert.ok(effortOpt && effortOpt.type === "select");
      assert.equal(effortOpt.currentValue, "medium");
      assert.equal(effortOpt.options.length, 5);

      let spawns = readLog(logFile).filter((e) => e.event === "spawn");
      assert.equal(spawns.length, 1);

      // Different cwd + systemPromptAppend triggers a clean respawn with --append-system-prompt.
      const s2 = await client.newSession({
        cwd: otherDir,
        systemPromptAppend: "Always be concise.",
      });
      assert.equal(s2.cwd, otherDir);
      spawns = readLog(logFile).filter((e) => e.event === "spawn");
      assert.equal(spawns.length, 2);
      const secondArgs = spawns[1].args as string[];
      const promptFlagIdx = secondArgs.indexOf("--append-system-prompt");
      assert.ok(promptFlagIdx >= 0);
      assert.equal(secondArgs[promptFlagIdx + 1], "Always be concise.");
      assert.equal(fs.realpathSync(spawns[1].cwd as string), fs.realpathSync(otherDir));

      // setTitle updates locally and emits session_info.
      await client.setTitle(s2.sessionId, "My Chat");
      assert.equal(client.getSession(s2.sessionId)?.title, "My Chat");
      assert.ok(events.some((e) => e.type === "session_info" && e.title === "My Chat"));

      // Respawn must not emit a spurious terminal exit event.
      assert.equal(events.filter((e) => e.type === "exit").length, 0);
    } finally {
      await client.close();
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(otherDir, { recursive: true, force: true });
    }
  });

  it("streams text_delta, thinking_delta, tool_use + input_json_delta, tool_result, and result WITHOUT double-emitting assistant text", async () => {
    const dir = makeTempDir();
    const logFile = path.join(dir, "mock.log");

    const script = writeMockClaudeScript(
      dir,
      `
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "control_request" && msg.request?.subtype === "initialize") {
    ${DEFAULT_INIT_RESPONSE}
    return;
  }
  if (msg.type === "user") {
    log({ event: "user", msg });
    send({
      type: "system",
      subtype: "init",
      session_id: "claude-real-id-42",
      model: "claude-opus-5-6",
      permissionMode: "default",
      tools: ["Read", "Bash"]
    });
    send({
      type: "stream_event",
      session_id: "claude-real-id-42",
      event: { type: "message_start", message: { id: "msg_1" } }
    });
    send({
      type: "stream_event",
      session_id: "claude-real-id-42",
      event: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "Let me check " }
      }
    });
    send({
      type: "stream_event",
      session_id: "claude-real-id-42",
      event: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "that file." }
      }
    });
    send({
      type: "stream_event",
      session_id: "claude-real-id-42",
      event: {
        type: "content_block_delta",
        index: 1,
        delta: { type: "text_delta", text: "Hello " }
      }
    });
    send({
      type: "stream_event",
      session_id: "claude-real-id-42",
      event: {
        type: "content_block_delta",
        index: 1,
        delta: { type: "text_delta", text: "world!" }
      }
    });
    send({
      type: "stream_event",
      session_id: "claude-real-id-42",
      event: {
        type: "content_block_start",
        index: 2,
        content_block: { type: "tool_use", id: "tu_1", name: "Read", input: {} }
      }
    });
    send({
      type: "stream_event",
      session_id: "claude-real-id-42",
      event: {
        type: "content_block_delta",
        index: 2,
        delta: { type: "input_json_delta", partial_json: "{\\"file_path\\":" }
      }
    });
    send({
      type: "stream_event",
      session_id: "claude-real-id-42",
      event: {
        type: "content_block_delta",
        index: 2,
        delta: { type: "input_json_delta", partial_json: "\\"src/a.ts\\"}" }
      }
    });
    send({
      type: "stream_event",
      session_id: "claude-real-id-42",
      event: { type: "content_block_stop", index: 2 }
    });
    // Complete assistant message with same id MUST NOT double-emit thinking or text!
    send({
      type: "assistant",
      session_id: "claude-real-id-42",
      message: {
        id: "msg_1",
        content: [
          { type: "thinking", thinking: "Let me check that file." },
          { type: "text", text: "Hello world!" },
          { type: "tool_use", id: "tu_1", name: "Read", input: { file_path: "src/a.ts" } }
        ]
      }
    });
    // Tool result (success)
    send({
      type: "user",
      session_id: "claude-real-id-42",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "tu_1", content: "const x = 1;", is_error: false }
        ]
      }
    });
    // Tool call that only appears in assistant message (no stream_event) + error result
    send({
      type: "assistant",
      session_id: "claude-real-id-42",
      message: {
        id: "msg_2",
        content: [
          { type: "text", text: " Fallback text." },
          { type: "tool_use", id: "tu_2", name: "Bash", input: { command: "false" } }
        ]
      }
    });
    send({
      type: "user",
      session_id: "claude-real-id-42",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "tu_2", content: [{ type: "text", text: "exit 1" }], is_error: true }
        ]
      }
    });
    send({
      type: "result",
      subtype: "success",
      session_id: "claude-real-id-42",
      is_error: false,
      result: "Hello world! Fallback text.",
      total_cost_usd: 0.0425,
      stop_reason: "end_turn",
      usage: {
        input_tokens: 100,
        cache_read_input_tokens: 200,
        cache_creation_input_tokens: 50,
        output_tokens: 25
      },
      modelUsage: {
        "claude-opus-5-6": { contextWindow: 200000 }
      }
    });
  }
});
`,
    );

    const client = new ClaudeStreamClient(makeAgent(script, { MOCK_CLAUDE_LOG: logFile }), {
      cwd: dir,
      enabled: true,
    });
    const events: AcpEvent[] = [];
    client.onEvent((ev) => events.push(ev));

    try {
      await client.start();
      const session = await client.newSession({ cwd: dir });
      const res = await client.prompt(session.sessionId, "hi", [
        { uri: "file:///a.ts", text: "export const a = 1;" },
      ]);
      assert.equal(res.stopReason, "end_turn");
      assert.equal(session.busy, false);

      const userLog = readLog(logFile).find((e) => e.event === "user")?.msg as Record<string, unknown>;
      const userContent = (userLog.message as Record<string, unknown>).content as Array<Record<string, unknown>>;
      assert.equal(userContent.length, 2);
      assert.equal(userContent[0].text, "hi");
      assert.match(String(userContent[1].text), /export const a = 1;/);

      const thoughts = events
        .filter((e): e is Extract<AcpEvent, { type: "thought_chunk" }> => e.type === "thought_chunk")
        .map((e) => e.text)
        .join("");
      assert.equal(thoughts, "Let me check that file.");

      const texts = events
        .filter((e): e is Extract<AcpEvent, { type: "agent_chunk" }> => e.type === "agent_chunk")
        .map((e) => e.text)
        .join("");
      assert.equal(texts, "Hello world! Fallback text.");

      const tu1 = session.tools.get("tu_1");
      assert.ok(tu1);
      assert.equal(tu1.kind, "read");
      assert.equal(tu1.status, "completed");
      assert.deepEqual(tu1.rawInput, { file_path: "src/a.ts" });
      assert.deepEqual(tu1.locations, [{ path: "src/a.ts" }]);
      assert.ok(tu1.finishedAt !== undefined);
      assert.equal((tu1.content[0] as { content: { text: string } }).content.text, "const x = 1;");

      const tu2 = session.tools.get("tu_2");
      assert.ok(tu2);
      assert.equal(tu2.kind, "execute");
      assert.equal(tu2.status, "failed");
      assert.equal((tu2.content[0] as { content: { text: string } }).content.text, "exit 1");

      const usageEvent = events.find((e): e is Extract<AcpEvent, { type: "usage" }> => e.type === "usage");
      assert.ok(usageEvent);
      assert.equal(usageEvent.usage.used, 375);
      assert.equal(usageEvent.usage.size, 200000);
      assert.equal(usageEvent.usage.costAmount, 0.0425);
      assert.equal(usageEvent.usage.costCurrency, "USD");
    } finally {
      await client.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles can_use_tool permissions for allow_once, allow_always, deny, autoApprove, and no-listener", async () => {
    const dir = makeTempDir();
    const logFile = path.join(dir, "mock.log");

    const script = writeMockClaudeScript(
      dir,
      `
let permIdx = 0;
let pendingUser = false;
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "control_request" && msg.request?.subtype === "initialize") {
    ${DEFAULT_INIT_RESPONSE}
    return;
  }
  if (msg.type === "user") {
    pendingUser = true;
    const text = msg.message?.content?.[0]?.text || "";
    const toolName = text === "bash" ? "Bash" : "Write";
    permIdx++;
    send({
      type: "control_request",
      request_id: "perm_" + permIdx,
      request: {
        subtype: "can_use_tool",
        tool_name: toolName,
        input: { command: text, file_path: "x.txt" },
        decision_reason: "Needs approval: " + toolName
      }
    });
    return;
  }
  if (msg.type === "control_response" && pendingUser) {
    log({ event: "perm_decision", request_id: msg.response.request_id, response: msg.response.response });
    pendingUser = false;
    send({
      type: "result",
      subtype: "success",
      session_id: "s1",
      is_error: false,
      stop_reason: "end_turn"
    });
  }
});
`,
    );

    // Case 1: Interactive allow_once, deny, and allow_always (session grant skips re-prompt).
    const client = new ClaudeStreamClient(makeAgent(script, { MOCK_CLAUDE_LOG: logFile }), {
      cwd: dir,
      enabled: true,
    });
    let promptCount = 0;
    const unsub = client.onEvent((ev) => {
      if (ev.type === "permission_request") {
        promptCount++;
        if (promptCount === 1) ev.request.resolve("allow_once");
        else if (promptCount === 2) ev.request.resolve("deny");
        else if (promptCount === 3) ev.request.resolve("allow_always");
      }
    });

    try {
      await client.start();
      const s = await client.newSession({ cwd: dir });
      await client.prompt(s.sessionId, "write1");
      await client.prompt(s.sessionId, "write2");
      await client.prompt(s.sessionId, "bash");
      await client.prompt(s.sessionId, "bash"); // should auto-allow via allow_always

      assert.equal(promptCount, 3);
      const decisions = readLog(logFile).filter((e) => e.event === "perm_decision");
      assert.equal(decisions.length, 4);
      assert.deepEqual(decisions[0].response, {
        behavior: "allow",
        updatedInput: { command: "write1", file_path: "x.txt" },
      });
      assert.deepEqual(decisions[1].response, {
        behavior: "deny",
        message: "Denied by user",
      });
      assert.equal((decisions[2].response as Record<string, unknown>).behavior, "allow");
      assert.equal((decisions[3].response as Record<string, unknown>).behavior, "allow");

      // Case 2: No listeners -> immediate deny.
      unsub();
      await client.prompt(s.sessionId, "write3");
      const afterNoListener = readLog(logFile).filter((e) => e.event === "perm_decision");
      assert.equal(afterNoListener.length, 5);
      assert.equal((afterNoListener[4].response as Record<string, unknown>).behavior, "deny");
    } finally {
      await client.close();
    }

    // Case 3: autoApprove -> immediate allow without emitting permission_request.
    const autoLogFile = path.join(dir, "auto.log");
    const autoClient = new ClaudeStreamClient(
      makeAgent(script, { MOCK_CLAUDE_LOG: autoLogFile }),
      { cwd: dir, enabled: true },
      { autoApprove: true },
    );
    let autoPrompts = 0;
    autoClient.onEvent((ev) => {
      if (ev.type === "permission_request") autoPrompts++;
    });

    try {
      await autoClient.start();
      const s = await autoClient.newSession({ cwd: dir });
      await autoClient.prompt(s.sessionId, "write-auto");
      assert.equal(autoPrompts, 0);
      const decisions = readLog(autoLogFile).filter((e) => e.event === "perm_decision");
      assert.equal(decisions.length, 1);
      assert.equal((decisions[0].response as Record<string, unknown>).behavior, "allow");
    } finally {
      await autoClient.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports cancel (interrupt), setMode, setConfigOption (model + thought_level), and loadSession (--resume)", async () => {
    const dir = makeTempDir();
    const logFile = path.join(dir, "mock.log");

    const script = writeMockClaudeScript(
      dir,
      `
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  log({ event: "stdin", msg });
  if (msg.type === "control_request") {
    const subtype = msg.request?.subtype;
    if (subtype === "initialize") {
      ${DEFAULT_INIT_RESPONSE}
      return;
    }
    if (subtype === "set_model" || subtype === "set_permission_mode" || subtype === "interrupt") {
      send({
        type: "control_response",
        response: { subtype: "success", request_id: msg.request_id, response: {} }
      });
      if (subtype === "interrupt") {
        send({
          type: "result",
          subtype: "error_interrupted",
          session_id: "resumed-123",
          is_error: false,
          stop_reason: "end_turn"
        });
      }
      return;
    }
  }
});
`,
    );

    const client = new ClaudeStreamClient(makeAgent(script, { MOCK_CLAUDE_LOG: logFile }), {
      cwd: dir,
      enabled: true,
    });
    const events: AcpEvent[] = [];
    client.onEvent((ev) => events.push(ev));

    try {
      await client.start();
      const s = await client.newSession({ cwd: dir });

      // setMode
      await client.setMode(s.sessionId, "acceptEdits");
      assert.equal(s.currentModeId, "acceptEdits");
      assert.ok(events.some((e) => e.type === "mode" && e.modeId === "acceptEdits"));

      // setConfigOption model -> updates thought_level levels
      const updatedAfterModel = await client.setConfigOption(s.sessionId, "model", "sonnet");
      const effortAfterSonnet = updatedAfterModel.find((o) => o.id === "thought_level");
      assert.ok(effortAfterSonnet && effortAfterSonnet.type === "select");
      assert.equal(effortAfterSonnet.options.length, 3);

      // setConfigOption thought_level -> validates supported values
      await assert.rejects(() => client.setConfigOption(s.sessionId, "thought_level", "max"), /Unsupported effort/);
      const updatedEffort = await client.setConfigOption(s.sessionId, "thought_level", "high");
      const effortOpt = updatedEffort.find((o) => o.id === "thought_level");
      assert.ok(effortOpt && effortOpt.type === "select");
      assert.equal(effortOpt.currentValue, "high");

      // loadSession passes --resume, --model, --effort, --permission-mode
      const resumed = await client.loadSession({ sessionId: "resumed-123", cwd: dir });
      assert.equal(resumed.sessionId, "resumed-123");

      const spawns = readLog(logFile).filter((e) => e.event === "spawn");
      assert.equal(spawns.length, 2);
      const resumeArgs = spawns[1].args as string[];
      assert.equal(resumeArgs[resumeArgs.indexOf("--resume") + 1], "resumed-123");
      assert.equal(resumeArgs[resumeArgs.indexOf("--model") + 1], "sonnet");
      assert.equal(resumeArgs[resumeArgs.indexOf("--effort") + 1], "high");
      assert.equal(resumeArgs[resumeArgs.indexOf("--permission-mode") + 1], "acceptEdits");

      // cancel sends interrupt and resolves prompt with cancelled stopReason
      const promptPromise = client.prompt(resumed.sessionId, "slow prompt");
      await client.cancel(resumed.sessionId);
      const res = await promptPromise;
      assert.equal(res.stopReason, "cancelled");

      const controls = readLog(logFile)
        .filter((e) => e.event === "stdin")
        .map((e) => e.msg as Record<string, unknown>)
        .filter((m) => m.type === "control_request")
        .map((m) => (m.request as Record<string, unknown>).subtype);
      assert.ok(controls.includes("set_permission_mode"));
      assert.ok(controls.includes("set_model"));
      assert.ok(controls.includes("interrupt"));
    } finally {
      await client.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("captures stderr tail on premature exit and makes close() idempotent", async () => {
    const dir = makeTempDir();
    const script = writeMockClaudeScript(
      dir,
      `
process.stderr.write("fatal: auth token missing\\n");
process.stderr.write("second line of context\\n");
process.exit(42);
`,
    );

    const client = new ClaudeStreamClient(makeAgent(script), { cwd: dir, enabled: true });
    try {
      await assert.rejects(
        () => client.start(),
        (err: Error) => {
          assert.match(err.message, /exited with code 42/i);
          assert.match(err.message, /fatal: auth token missing/);
          assert.match(err.message, /second line of context/);
          return true;
        },
      );
      await client.close();
      await client.close(); // idempotent
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it(
    "live handshake probe (PILE_LIVE_TESTS=1)",
    { skip: process.env.PILE_LIVE_TESTS !== "1" },
    async () => {
      const dir = makeTempDir();
      const localClaude = path.join(os.homedir(), ".local", "bin", "claude");
      const claudeBin = fs.existsSync(localClaude) ? localClaude : "claude";
      const client = new ClaudeStreamClient(
        {
          id: "claude-acp",
          name: "Claude Code",
          command: claudeBin,
          args: [
            "-p",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
            "--include-partial-messages",
            "--permission-prompt-tool",
            "stdio",
          ],
          source: "local",
          protocol: "claude-stream-json",
          available: true,
          launchHint: `native: ${claudeBin}`,
        },
        { cwd: dir, enabled: true },
      );
      try {
        const init = await client.start();
        assert.equal(init.protocolVersion, 1);
        assert.ok(init.agentInfo?.version && init.agentInfo.version !== "unknown");
        const session = await client.newSession({ cwd: dir });
        assert.ok(session.configOptions.some((o) => o.id === "model"));
        assert.ok(session.availableModes.length > 0);
      } finally {
        await client.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
