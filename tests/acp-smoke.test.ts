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
import { Readable, Writable } from "node:stream";
import * as acp from ${JSON.stringify(sdkUrl)};

const cancelledSessions = new Set();

const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);

acp
  .agent({ name: "mock-agent" })
  .onRequest(acp.methods.agent.initialize, async () => {
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: true,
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
      ],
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
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lite-acp-smoke-"));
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

  it("completes initialize handshake with live vibe-acp if installed", async (t) => {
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
  });
});
