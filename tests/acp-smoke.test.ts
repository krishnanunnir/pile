import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, describe, it } from "node:test";
import { AcpClient } from "../src/acp/client.js";
import type { AcpEvent, ResolvedAgent } from "../src/types.js";

function findExecutableOnPath(name: string): string | undefined {
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // keep looking
    }
  }
  return undefined;
}

function buildMockAgentSource(sdkUrl: string, readTargetPath: string): string {
  return `
import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import * as acp from ${JSON.stringify(sdkUrl)};

const mode = process.env.MOCK_MODE ?? "full";
const cancelledSessions = new Set();
let seenClientCaps = null;
let seenClientInfo = null;
let lastLoadParams = null;

if (mode === "crash-init") {
  process.stderr.write("OAuth token expired (exit 41)\\n");
  process.exit(41);
}

const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);

acp
  .agent({ name: "mock-agent" })
  .onRequest(acp.methods.agent.initialize, async ({ params }) => {
    seenClientCaps = params.clientCapabilities ?? null;
    seenClientInfo = params.clientInfo ?? null;
    const minimal = mode === "minimal";
    const embedded = mode === "embedded";
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: minimal
        ? { loadSession: false, sessionCapabilities: {} }
        : {
            loadSession: true,
            promptCapabilities: embedded ? { embeddedContext: true } : { embeddedContext: false },
            sessionCapabilities: {
              list: {},
              systemPrompt: {},
              title: {},
            },
          },
      agentInfo: { name: "mock-agent", title: "Mock Agent", version: "1.2.3" },
    };
  })
  .onRequest(acp.methods.agent.session.new, async ({ params, client }) => {
    // Emit session/update BEFORE returning session/new to verify client keys state by sessionId.
    await client.notify(acp.methods.client.session.update, {
      sessionId: "sess-1",
      update: {
        sessionUpdate: "available_commands_update",
        availableCommands: [{ name: "help", description: "Show help" }],
      },
    });
    return {
      sessionId: "sess-1",
      modes: {
        currentModeId: "code",
        availableModes: [
          { id: "code", name: "Code" },
          { id: "ask", name: "Ask" },
        ],
      },
      configOptions: [
        {
          id: "model",
          name: "Model",
          type: "select",
          currentValue: "fast",
          options: [
            { value: "fast", name: "Fast" },
            { value: "smart", name: "Smart" },
          ],
        },
        {
          id: "verbose",
          name: "Verbose",
          type: "boolean",
          currentValue: false,
        },
      ],
    };
  })
  .onRequest(acp.methods.agent.session.load, async ({ params }) => {
    lastLoadParams = params;
    return {
      modes: {
        currentModeId: "code",
        availableModes: [{ id: "code", name: "Code" }],
      },
    };
  })
  .onRequest(acp.methods.agent.session.list, async () => {
    return {
      sessions: [
        { sessionId: "sess-1", cwd: process.cwd(), title: "Mock Session", updatedAt: "2026-01-01T00:00:00Z" },
      ],
    };
  })
  .onRequest(acp.methods.agent.session.setMode, async () => ({}))
  .onRequest(acp.methods.agent.session.setConfigOption, async ({ params }) => {
    if (params.type === "boolean") {
      return {
        configOptions: [
          {
            id: params.configId,
            name: "Verbose",
            type: "boolean",
            currentValue: Boolean(params.value),
          },
        ],
      };
    }
    return {
      configOptions: [
        {
          id: params.configId,
          name: "Model",
          type: "select",
          currentValue: String(params.value),
          options: [
            { value: "fast", name: "Fast" },
            { value: "smart", name: "Smart" },
          ],
        },
      ],
    };
  })
  .onRequest(acp.methods.agent.session.setTitle, async ({ params }) => {
    return { title: params.title.trim() };
  })
  .onNotification(acp.methods.agent.session.cancel, async ({ params }) => {
    cancelledSessions.add(params.sessionId);
  })
  .onRequest(acp.methods.agent.session.prompt, async ({ params, client }) => {
    const promptText = params.prompt
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("");

    if (promptText === "CHECK_CAPS") {
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: JSON.stringify({ caps: seenClientCaps, clientInfo: seenClientInfo, lastLoadParams }),
          },
        },
      });
      return { stopReason: "end_turn" };
    }

    if (params.prompt[0]?.type === "text" && params.prompt[0].text === "ECHO_BLOCKS") {
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: JSON.stringify(params.prompt) },
        },
      });
      return { stopReason: "end_turn" };
    }

    if (promptText === "FS_AND_TERMINAL") {
      const target = ${JSON.stringify(readTargetPath)} + ".written.txt";
      await client.request(acp.methods.client.fs.writeTextFile, {
        sessionId: params.sessionId,
        path: target,
        content: "WRITTEN_OK",
      });
      const term = await client.request(acp.methods.client.terminal.create, {
        sessionId: params.sessionId,
        command: process.execPath,
        args: ["-e", 'process.stdout.write("TERM_OK")'],
      });
      const exit = await client.request(acp.methods.client.terminal.waitForExit, {
        sessionId: params.sessionId,
        terminalId: term.terminalId,
      });
      const out = await client.request(acp.methods.client.terminal.output, {
        sessionId: params.sessionId,
        terminalId: term.terminalId,
      });
      await client.request(acp.methods.client.terminal.release, {
        sessionId: params.sessionId,
        terminalId: term.terminalId,
      });
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: out.output + ":" + exit.exitCode },
        },
      });
      return { stopReason: "end_turn" };
    }

    if (promptText === "SPAWN_GRANDCHILD") {
      const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "ignore",
      });
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "GCPID=" + gc.pid },
        },
      });
      return { stopReason: "end_turn" };
    }

    if (promptText === "HUGE_STDERR_NO_NL") {
      process.stderr.write("X".repeat(70 * 1024));
      process.stderr.write("\\n");
      return { stopReason: "end_turn" };
    }

    if (promptText === "TOOL_REVERT") {
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-rev",
          title: "Revert test",
          status: "completed",
        },
      });
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-rev",
          status: "in_progress",
        },
      });
      return { stopReason: "end_turn" };
    }

    if (promptText === "NOTICE_AND_CLEAR_TITLE") {
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "notice",
          severity: "warning",
          title: "Heads up",
          description: "Something happened",
        },
      });
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "session_info_update",
          title: null,
        },
      });
      return { stopReason: "end_turn" };
    }

    if (promptText === "ASK_PERM_ONLY") {
      const permRes = await client.request(acp.methods.client.session.requestPermission, {
        sessionId: params.sessionId,
        toolCall: { toolCallId: "tc-perm", title: "Need approval" },
        options: [{ optionId: "yes", name: "Yes", kind: "allow_once" }],
      });
      return { stopReason: permRes.outcome.outcome };
    }

    if (promptText === "ASK_PERM_ABORT") {
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 30);
      try {
        const permRes = await client.request(
          acp.methods.client.session.requestPermission,
          {
            sessionId: params.sessionId,
            toolCall: { toolCallId: "tc-abort", title: "Will be aborted" },
            options: [{ optionId: "yes", name: "Yes", kind: "allow_once" }],
          },
          { cancellationSignal: ac.signal },
        );
        return { stopReason: permRes.outcome.outcome };
      } catch {
        return { stopReason: "aborted" };
      }
    }

    if (promptText === "ASK_PERM_CRASH") {
      client.request(acp.methods.client.session.requestPermission, {
        sessionId: params.sessionId,
        toolCall: { toolCallId: "tc-crash", title: "Crash while waiting" },
        options: [{ optionId: "yes", name: "Yes", kind: "allow_once" }],
      }).catch(() => {});
      setTimeout(() => process.exit(2), 50);
      await new Promise(() => {});
    }

    if (promptText.startsWith("DELAY:")) {
      const ms = Number(promptText.slice("DELAY:".length)) || 50;
      await new Promise((r) => setTimeout(r, ms));
      return { stopReason: "end_turn" };
    }

    if (promptText === "SLOW") {
      cancelledSessions.delete(params.sessionId);
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "working..." },
        },
      });
      for (let i = 0; i < 100; i++) {
        if (cancelledSessions.has(params.sessionId)) {
          return { stopReason: "cancelled" };
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      return { stopReason: "end_turn" };
    }

    process.stderr.write("mock-stderr-line\\n");

    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "thinking " },
      },
    });
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: promptText },
      },
    });
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tc-1",
        title: "Read fixture",
        kind: "read",
        status: "in_progress",
        locations: [{ path: ${JSON.stringify(readTargetPath)}, line: 1 }],
      },
    });

    const readRes = await client.request(acp.methods.client.fs.readTextFile, {
      sessionId: params.sessionId,
      path: ${JSON.stringify(readTargetPath)},
    });

    const permRes = await client.request(acp.methods.client.session.requestPermission, {
      sessionId: params.sessionId,
      toolCall: {
        toolCallId: "tc-1",
        title: "Allow echo?",
        kind: "execute",
      },
      options: [
        { optionId: "allow_once_id", name: "Allow once", kind: "allow_once" },
        { optionId: "reject_once_id", name: "Reject", kind: "reject_once" },
      ],
    });

    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-1",
        status: "completed",
        rawOutput: { content: readRes.content, permission: permRes.outcome },
      },
    });
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "plan",
        entries: [{ content: "Done", priority: "medium", status: "completed" }],
      },
    });
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "usage_update",
        used: 120,
        size: 1000,
        cost: { amount: 0.01, currency: "USD" },
      },
    });
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "current_mode_update",
        currentModeId: "ask",
      },
    });
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "config_option_update",
        configOptions: [
          {
            id: "model",
            name: "Model",
            type: "select",
            currentValue: "smart",
            options: [
              { value: "fast", name: "Fast" },
              { value: "smart", name: "Smart" },
            ],
          },
        ],
      },
    });
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "session_info_update",
        title: "Updated Title",
      },
    });

    const outcomeLabel =
      permRes.outcome.outcome === "selected" ? permRes.outcome.optionId : "cancelled";
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "file=" + readRes.content.trim() + " perm=" + outcomeLabel },
      },
    });

    return { stopReason: "end_turn" };
  })
  .connect(stream);
`;
}

describe("AcpClient smoke tests", () => {
  let tmpDir: string;
  let mockAgentPath: string;
  let fixturePath: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pile-acp-smoke-"));
    fixturePath = path.join(tmpDir, "fixture.txt");
    fs.writeFileSync(fixturePath, "HELLO_ACP\n", "utf8");

    const sdkEntry = path.resolve(
      process.cwd(),
      "node_modules/@agentclientprotocol/sdk/dist/v1/stable/acp.js",
    );
    const sdkUrl = pathToFileURL(sdkEntry).href;

    mockAgentPath = path.join(tmpDir, "mock-agent.mjs");
    fs.writeFileSync(mockAgentPath, buildMockAgentSource(sdkUrl, fixturePath), "utf8");
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("completes full initialize -> newSession -> prompt -> fs/read -> permission -> cancel -> close round trip", async () => {
    const resolved: ResolvedAgent = {
      id: "mock",
      name: "Mock Agent",
      command: process.execPath,
      args: [mockAgentPath],
      source: "custom",
      available: true,
      launchHint: "mock",
    };

    const client = new AcpClient(resolved, { cwd: tmpDir, enabled: true });
    const events: AcpEvent[] = [];
    const unsubscribe = client.onEvent((ev) => {
      events.push(ev);
      if (ev.type === "permission_request") {
        ev.request.resolve("allow_once_id");
      }
    });

    try {
      const init = await client.start();
      assert.equal(init.protocolVersion, 1);
      assert.equal(client.supportsSystemPrompt(), true);

      const session = await client.newSession({
        cwd: tmpDir,
        systemPromptAppend: "Be concise.",
      });
      assert.equal(session.sessionId, "sess-1");
      assert.equal(session.agentVersion, "1.2.3");
      // Early session/update arrived before newSession returned and was preserved!
      assert.equal(session.availableCommands.length, 1);
      assert.equal(session.availableCommands[0].name, "help");
      assert.equal(session.currentModeId, "code");

      const sessions = await client.listSessions(tmpDir);
      assert.equal(sessions.length, 1);
      assert.equal(sessions[0].sessionId, "sess-1");

      const result = await client.prompt("sess-1", "Run check");
      assert.equal(result.stopReason, "end_turn");

      const agentText = events
        .filter((e): e is Extract<AcpEvent, { type: "agent_chunk" }> => e.type === "agent_chunk")
        .map((e) => e.text)
        .join("");
      assert.equal(agentText, "file=HELLO_ACP perm=allow_once_id");

      assert.ok(events.some((e) => e.type === "thought_chunk"));
      assert.ok(events.some((e) => e.type === "user_chunk"));
      assert.ok(events.some((e) => e.type === "permission_request"));
      assert.ok(events.some((e) => e.type === "stderr" && e.line === "mock-stderr-line"));

      const updated = client.getSession("sess-1")!;
      assert.equal(updated.tools.get("tc-1")?.status, "completed");
      assert.ok(updated.tools.get("tc-1")?.finishedAt);
      assert.equal(updated.plan.length, 1);
      assert.equal(updated.usage?.used, 120);
      assert.equal(updated.usage?.costAmount, 0.01);
      assert.equal(updated.currentModeId, "ask");
      assert.equal(updated.configOptions[0]?.type === "select" ? updated.configOptions[0].currentValue : undefined, "smart");
      assert.equal(updated.title, "Updated Title");

      await client.setMode("sess-1", "code");
      assert.equal(client.getSession("sess-1")?.currentModeId, "code");

      const newOpts = await client.setConfigOption("sess-1", "model", "fast");
      assert.equal(newOpts[0]?.type === "select" ? newOpts[0].currentValue : undefined, "fast");

      await client.setTitle("sess-1", "  Final Title  ");
      assert.equal(client.getSession("sess-1")?.title, "Final Title");

      // Test cancel notification during an in-flight prompt
      const slowPromise = client.prompt("sess-1", "SLOW");
      await new Promise<void>((resolve) => {
        const stop = client.onEvent((ev) => {
          if (ev.type === "agent_chunk" && ev.text.includes("working")) {
            stop();
            resolve();
          }
        });
      });
      await client.cancel("sess-1");
      const slowResult = await slowPromise;
      assert.equal(slowResult.stopReason, "cancelled");
    } finally {
      unsubscribe();
      await client.close();
    }
  });

  it("auto-approves permission requests when autoApprove is true", async () => {
    const resolved: ResolvedAgent = {
      id: "mock",
      name: "Mock Agent",
      command: process.execPath,
      args: [mockAgentPath],
      source: "custom",
      available: true,
      launchHint: "mock",
    };

    const client = new AcpClient(resolved, { cwd: tmpDir, enabled: true }, { autoApprove: true });
    const events: AcpEvent[] = [];
    client.onEvent((ev) => events.push(ev));

    try {
      await client.start();
      await client.newSession({ cwd: tmpDir });
      const res = await client.prompt("sess-1", "Go");
      assert.equal(res.stopReason, "end_turn");

      assert.equal(events.some((e) => e.type === "permission_request"), false);
      const agentText = events
        .filter((e): e is Extract<AcpEvent, { type: "agent_chunk" }> => e.type === "agent_chunk")
        .map((e) => e.text)
        .join("");
      assert.equal(agentText, "file=HELLO_ACP perm=allow_once_id");
    } finally {
      await client.close();
    }
  });

  it("advertises session capabilities, handles fs/write, terminal/*, loadSession, boolean configOptions, notice, clear title, tool revert, and concurrent prompt busy counter", async () => {
    const resolved: ResolvedAgent = {
      id: "mock",
      name: "Mock Agent",
      command: process.execPath,
      args: [mockAgentPath],
      source: "custom",
      available: true,
      launchHint: "mock",
    };

    const client = new AcpClient(resolved, { cwd: tmpDir, enabled: true });
    const events: AcpEvent[] = [];
    const unsubscribe = client.onEvent((ev) => events.push(ev));

    try {
      await client.start();
      await client.newSession({ cwd: tmpDir });

      // loadSession resends systemPrompt when supported
      await client.loadSession({
        sessionId: "sess-1",
        cwd: tmpDir,
        systemPromptAppend: "Reloaded prompt",
      });

      await client.prompt("sess-1", "CHECK_CAPS");
      const capsRaw = events
        .filter((e): e is Extract<AcpEvent, { type: "agent_chunk" }> => e.type === "agent_chunk")
        .map((e) => e.text)
        .join("");
      const parsed = JSON.parse(capsRaw) as {
        caps: { session?: { notices?: unknown; configOptions?: { boolean?: unknown } } };
        clientInfo?: { name?: string; version?: string };
        lastLoadParams: { systemPrompt?: { mode: string; content: Array<{ text: string }> } };
      };
      assert.deepEqual(parsed.caps.session?.notices, {});
      assert.deepEqual(parsed.caps.session?.configOptions?.boolean, {});
      assert.equal(parsed.clientInfo?.name, "pile");
      assert.equal(parsed.clientInfo?.version, "0.1.0");
      assert.equal(parsed.lastLoadParams.systemPrompt?.mode, "append");
      assert.equal(parsed.lastLoadParams.systemPrompt?.content[0]?.text, "Reloaded prompt");

      // fs/write_text_file & terminal/* round trip via AcpClient
      events.length = 0;
      await client.prompt("sess-1", "FS_AND_TERMINAL");
      const ftText = events
        .filter((e): e is Extract<AcpEvent, { type: "agent_chunk" }> => e.type === "agent_chunk")
        .map((e) => e.text)
        .join("");
      assert.equal(ftText, "TERM_OK:0");
      assert.equal(fs.readFileSync(`${fixturePath}.written.txt`, "utf8"), "WRITTEN_OK");

      // prompt with resources when embeddedContext is false must NOT send type:"resource"
      events.length = 0;
      await client.prompt("sess-1", "ECHO_BLOCKS", [
        { uri: "file:///tmp/a.txt", text: "alpha", mimeType: "text/plain" },
        { uri: "file:///tmp/empty.txt", text: "", mimeType: "text/plain" },
      ]);
      const fallbackBlocks = JSON.parse(
        events
          .filter((e): e is Extract<AcpEvent, { type: "agent_chunk" }> => e.type === "agent_chunk")
          .map((e) => e.text)
          .join(""),
      ) as Array<{ type: string; text?: string; uri?: string }>;
      assert.equal(fallbackBlocks.some((b) => b.type === "resource"), false);
      assert.equal(fallbackBlocks[1]?.type, "text");
      assert.match(fallbackBlocks[1]?.text ?? "", /alpha/);
      assert.equal(fallbackBlocks[2]?.type, "resource_link");
      assert.equal(fallbackBlocks[2]?.uri, "file:///tmp/empty.txt");

      // boolean setConfigOption
      const boolOpts = await client.setConfigOption("sess-1", "verbose", true);
      assert.equal(boolOpts[0]?.type, "boolean");
      assert.equal(boolOpts[0]?.type === "boolean" ? boolOpts[0].currentValue : undefined, true);

      // notice & session_info_update with title: null
      await client.setTitle("sess-1", "Has Title");
      assert.equal(client.getSession("sess-1")?.title, "Has Title");
      await client.prompt("sess-1", "NOTICE_AND_CLEAR_TITLE");
      assert.ok(
        events.some(
          (e) =>
            e.type === "notice" &&
            e.severity === "warning" &&
            e.title === "Heads up" &&
            e.description === "Something happened",
        ),
      );
      assert.equal(client.getSession("sess-1")?.title, undefined);

      // tool_call_update reverting to in_progress clears finishedAt
      await client.prompt("sess-1", "TOOL_REVERT");
      const revTool = client.getSession("sess-1")?.tools.get("tc-rev");
      assert.equal(revTool?.status, "in_progress");
      assert.equal(revTool?.finishedAt, undefined);

      // Concurrent prompts keep busy === true until both complete
      const p1 = client.prompt("sess-1", "DELAY:40");
      const p2 = client.prompt("sess-1", "DELAY:160");
      assert.equal(client.getSession("sess-1")?.busy, true);
      await p1;
      assert.equal(client.getSession("sess-1")?.busy, true);
      await p2;
      assert.equal(client.getSession("sess-1")?.busy, false);

      // Unbounded stderr without newline (>64 KiB) is flushed cleanly in bounded chunks
      events.length = 0;
      const stderrChunks: string[] = [];
      const stopStderr = client.onEvent((ev) => {
        if (ev.type === "stderr") stderrChunks.push(ev.line);
      });
      await client.prompt("sess-1", "HUGE_STDERR_NO_NL");
      for (let i = 0; i < 40; i++) {
        const len = stderrChunks.reduce((acc, s) => acc + s.length, 0);
        if (len >= 70 * 1024) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      stopStderr();
      const stderrLen = stderrChunks.reduce((acc, s) => acc + s.length, 0);
      assert.equal(stderrLen, 70 * 1024);
      assert.ok(stderrChunks.length >= 2, `expected chunked flush, got ${stderrChunks.length}`);
      assert.ok(stderrChunks.every((s) => s.length <= 64 * 1024));
    } finally {
      unsubscribe();
      await client.close();
    }
  });

  it("sends embedded resource blocks when embeddedContext is true", async () => {
    const resolved: ResolvedAgent = {
      id: "mock",
      name: "Mock Agent",
      command: process.execPath,
      args: [mockAgentPath],
      source: "custom",
      available: true,
      launchHint: "mock",
    };

    const client = new AcpClient(resolved, { cwd: tmpDir, enabled: true }, { extraEnv: { MOCK_MODE: "embedded" } });
    const events: AcpEvent[] = [];
    client.onEvent((ev) => events.push(ev));

    try {
      await client.start();
      await client.newSession({ cwd: tmpDir });
      await client.prompt("sess-1", "ECHO_BLOCKS", [
        { uri: "file:///tmp/a.txt", text: "alpha", mimeType: "text/plain" },
      ]);
      const blocks = JSON.parse(
        events
          .filter((e): e is Extract<AcpEvent, { type: "agent_chunk" }> => e.type === "agent_chunk")
          .map((e) => e.text)
          .join(""),
      ) as Array<{ type: string; resource?: { uri: string; text: string } }>;
      assert.equal(blocks[1]?.type, "resource");
      assert.equal(blocks[1]?.resource?.text, "alpha");
    } finally {
      await client.close();
    }
  });

  it("enforces loadSession and setTitle capability checks", async () => {
    const resolved: ResolvedAgent = {
      id: "mock",
      name: "Mock Agent",
      command: process.execPath,
      args: [mockAgentPath],
      source: "custom",
      available: true,
      launchHint: "mock",
    };

    const client = new AcpClient(resolved, { cwd: tmpDir, enabled: true }, { extraEnv: { MOCK_MODE: "minimal" } });
    try {
      await client.start();
      await client.newSession({ cwd: tmpDir });
      await assert.rejects(
        () => client.loadSession({ sessionId: "sess-1", cwd: tmpDir }),
        /does not support session\/load/i,
      );
      await assert.rejects(
        () => client.setTitle("sess-1", "Nope"),
        /does not support session\/set_title/i,
      );
    } finally {
      await client.close();
    }
  });

  it("cancels permission immediately when no event listeners exist", async () => {
    const resolved: ResolvedAgent = {
      id: "mock",
      name: "Mock Agent",
      command: process.execPath,
      args: [mockAgentPath],
      source: "custom",
      available: true,
      launchHint: "mock",
    };

    const client = new AcpClient(resolved, { cwd: tmpDir, enabled: true });
    try {
      await client.start();
      await client.newSession({ cwd: tmpDir });
      const res = await client.prompt("sess-1", "ASK_PERM_ONLY");
      assert.equal(res.stopReason, "cancelled");
    } finally {
      await client.close();
    }
  });

  it("cancels pending permission when agent sends $/cancel_request abort signal", async () => {
    const resolved: ResolvedAgent = {
      id: "mock",
      name: "Mock Agent",
      command: process.execPath,
      args: [mockAgentPath],
      source: "custom",
      available: true,
      launchHint: "mock",
    };

    const client = new AcpClient(resolved, { cwd: tmpDir, enabled: true });
    let sawPermission = false;
    client.onEvent((ev) => {
      if (ev.type === "permission_request") {
        sawPermission = true;
        // Do not resolve; rely on abort signal cancellation.
      }
    });

    try {
      await client.start();
      await client.newSession({ cwd: tmpDir });
      const res = await client.prompt("sess-1", "ASK_PERM_ABORT");
      assert.equal(sawPermission, true);
      assert.ok(res.stopReason === "aborted" || res.stopReason === "cancelled");
    } finally {
      await client.close();
    }
  });

  it("cancels pending permissions when child crashes and rejects start() after close()", async () => {
    const resolved: ResolvedAgent = {
      id: "mock",
      name: "Mock Agent",
      command: process.execPath,
      args: [mockAgentPath],
      source: "custom",
      available: true,
      launchHint: "mock",
    };

    const client = new AcpClient(resolved, { cwd: tmpDir, enabled: true });
    let permResolved: Promise<void> | undefined;
    client.onEvent((ev) => {
      if (ev.type === "permission_request") {
        // Deliberately do not resolve; expect crash teardown to cancel it.
        permResolved = Promise.resolve();
      }
    });

    await client.start();
    await client.newSession({ cwd: tmpDir });
    await assert.rejects(() => client.prompt("sess-1", "ASK_PERM_CRASH"));
    assert.ok(permResolved);
    await client.close();

    await assert.rejects(() => client.start(), /cannot be restarted|closed/i);
  });

  it("includes recent stderr lines when agent exits prematurely during start()", async () => {
    const resolved: ResolvedAgent = {
      id: "mock-crash",
      name: "Mock Crash",
      command: process.execPath,
      args: [mockAgentPath],
      source: "custom",
      available: true,
      launchHint: "mock",
    };

    const client = new AcpClient(
      resolved,
      { cwd: tmpDir, enabled: true },
      { extraEnv: { MOCK_MODE: "crash-init" } },
    );
    await assert.rejects(
      () => client.start(),
      (err: unknown) =>
        err instanceof Error &&
        /exit.*41|code 41/i.test(err.message) &&
        err.message.includes("OAuth token expired"),
    );
    await client.close();
  });

  it("kills grandchild processes spawned by the agent on close()", async () => {
    const resolved: ResolvedAgent = {
      id: "mock",
      name: "Mock Agent",
      command: process.execPath,
      args: [mockAgentPath],
      source: "custom",
      available: true,
      launchHint: "mock",
    };

    const client = new AcpClient(resolved, { cwd: tmpDir, enabled: true });
    const events: AcpEvent[] = [];
    client.onEvent((ev) => events.push(ev));

    await client.start();
    await client.newSession({ cwd: tmpDir });
    await client.prompt("sess-1", "SPAWN_GRANDCHILD");

    const text = events
      .filter((e): e is Extract<AcpEvent, { type: "agent_chunk" }> => e.type === "agent_chunk")
      .map((e) => e.text)
      .join("");
    const match = text.match(/GCPID=(\d+)/);
    assert.ok(match, `expected grandchild pid in: ${text}`);
    const gcPid = Number(match[1]);

    await client.close();

    // Give kernel a brief moment to reap the process group.
    let alive = true;
    for (let i = 0; i < 20; i++) {
      try {
        process.kill(gcPid, 0);
        await new Promise((r) => setTimeout(r, 25));
      } catch {
        alive = false;
        break;
      }
    }
    assert.equal(alive, false, `grandchild PID ${gcPid} should have been killed on close()`);
  });

  it(
    "completes initialize handshake with live vibe-acp if installed",
    { skip: process.env.PILE_LIVE_TESTS !== "1", timeout: 15000 },
    async (t) => {
      const vibePath = findExecutableOnPath("vibe-acp");
      if (!vibePath) {
        t.skip("vibe-acp not found on PATH");
        return;
      }

      const resolved: ResolvedAgent = {
        id: "mistral-vibe",
        name: "Mistral Vibe",
        command: vibePath,
        args: [],
        source: "local",
        available: true,
        launchHint: vibePath,
      };

      const client = new AcpClient(resolved, { cwd: tmpDir, enabled: true });
      try {
        const init = await client.start();
        assert.equal(init.protocolVersion, 1);
        assert.ok(init.agentCapabilities !== undefined);
      } finally {
        await client.close();
      }
    },
  );
});
