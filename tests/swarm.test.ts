import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { EventEmitter } from "node:events";
import type {
  AgentCapabilities,
  InitializeResponse,
  PermissionOption,
  SessionConfigOption,
} from "@agentclientprotocol/sdk";
import {
  SwarmManager,
  renderSwarmBar,
  type SwarmRunOptions,
  type SwarmTaskResult,
  type SwarmTaskSpec,
} from "../src/swarm/manager.js";
import { visibleWidth } from "../src/tui/ansi.js";
import type {
  AcpEvent,
  AgentDriver,
  AgentDriverOptions,
  AgentProfile,
  ResolvedAgent,
  SandboxOptions,
  SessionState,
  SessionSummary,
  ThemeFns,
} from "../src/types.js";

const MOCK_AGENT: ResolvedAgent = {
  id: "mock-agent",
  name: "MockAgent",
  command: "mock",
  args: [],
  source: "custom",
  protocol: "acp",
  available: true,
  launchHint: "mock",
};

const DEFAULT_SANDBOX: SandboxOptions = {
  cwd: "/tmp/pile-swarm-test",
  enabled: false,
};

function makeTheme(): ThemeFns {
  const wrap = (code: string) => (s: string) => `\x1b[${code}m${s}\x1b[0m`;
  return {
    name: "test",
    palette: {
      name: "test",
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
    accent: wrap("34"),
    muted: wrap("37"),
    dim: wrap("2"),
    text: wrap("39"),
    success: wrap("32"),
    warning: wrap("33"),
    error: wrap("31"),
    border: wrap("90"),
    bold: wrap("1"),
    italic: wrap("3"),
    diffAdd: wrap("32"),
    diffRemove: wrap("31"),
  };
}

function makeDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface MockDriverHooks {
  configOptions?: SessionConfigOption[];
  onStart?: (driver: MockDriver) => Promise<void> | void;
  onNewSession?: (params: {
    cwd: string;
    systemPromptAppend?: string;
    mcpServers?: [];
  }) => Promise<void> | void;
  onPrompt?: (
    driver: MockDriver,
    sessionId: string,
    text: string,
  ) => Promise<{ stopReason: string }> | { stopReason: string };
  onCancel?: (driver: MockDriver, sessionId: string) => Promise<void> | void;
  onSetConfigOption?: (
    sessionId: string,
    configId: string,
    value: string | boolean,
  ) => Promise<SessionConfigOption[]> | SessionConfigOption[];
  onClose?: (driver: MockDriver) => Promise<void> | void;
}

class MockDriver extends EventEmitter implements AgentDriver {
  readonly sessionId: string;
  readonly agent: ResolvedAgent;
  readonly driverOpts?: AgentDriverOptions;
  readonly hooks: MockDriverHooks;

  started = false;
  closed = false;
  closeCount = 0;
  cancelCount = 0;
  lastSystemPromptAppend?: string;
  receivedPrompts: string[] = [];
  configCalls: Array<{ configId: string; value: string | boolean }> = [];
  sessions = new Map<string, SessionState>();

  constructor(
    agent: ResolvedAgent,
    sessionId: string,
    hooks: MockDriverHooks = {},
    driverOpts?: AgentDriverOptions,
  ) {
    super();
    this.agent = agent;
    this.sessionId = sessionId;
    this.hooks = hooks;
    this.driverOpts = driverOpts;
  }

  emitEvent(ev: AcpEvent): void {
    this.emit("event", ev);
  }

  onEvent(cb: (ev: AcpEvent) => void): () => void {
    this.on("event", cb);
    return () => {
      this.off("event", cb);
    };
  }

  getCapabilities(): AgentCapabilities | undefined {
    return undefined;
  }

  supportsSystemPrompt(): boolean {
    return true;
  }

  getSession(sessionId: string): SessionState | undefined {
    return this.sessions.get(sessionId);
  }

  async start(): Promise<InitializeResponse> {
    this.started = true;
    await this.hooks.onStart?.(this);
    return { protocolVersion: 1 } as InitializeResponse;
  }

  async newSession(params: {
    cwd: string;
    systemPromptAppend?: string;
    mcpServers?: [];
  }): Promise<SessionState> {
    this.lastSystemPromptAppend = params.systemPromptAppend;
    await this.hooks.onNewSession?.(params);
    const state: SessionState = {
      sessionId: this.sessionId,
      cwd: params.cwd,
      agentId: this.agent.id,
      agentName: this.agent.name,
      availableModes: [],
      configOptions: this.hooks.configOptions ? [...this.hooks.configOptions] : [],
      availableCommands: [],
      plan: [],
      tools: new Map(),
      busy: false,
    };
    this.sessions.set(this.sessionId, state);
    return state;
  }

  async loadSession(params: {
    sessionId: string;
    cwd: string;
    systemPromptAppend?: string;
  }): Promise<SessionState> {
    return this.newSession({ cwd: params.cwd, systemPromptAppend: params.systemPromptAppend });
  }

  async listSessions(): Promise<SessionSummary[]> {
    return [];
  }

  async prompt(sessionId: string, text: string): Promise<{ stopReason: string }> {
    this.receivedPrompts.push(text);
    if (this.hooks.onPrompt) {
      return this.hooks.onPrompt(this, sessionId, text);
    }
    this.emitEvent({ type: "agent_chunk", sessionId, text: `done:${text}` });
    return { stopReason: "end_turn" };
  }

  async cancel(sessionId: string): Promise<void> {
    this.cancelCount++;
    await this.hooks.onCancel?.(this, sessionId);
  }

  async setMode(): Promise<void> {}

  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string | boolean,
  ): Promise<SessionConfigOption[]> {
    this.configCalls.push({ configId, value });
    if (this.hooks.onSetConfigOption) {
      return this.hooks.onSetConfigOption(sessionId, configId, value);
    }
    return this.sessions.get(sessionId)?.configOptions ?? [];
  }

  async setTitle(): Promise<void> {}

  async close(): Promise<void> {
    this.closed = true;
    this.closeCount++;
    await this.hooks.onClose?.(this);
  }
}

function makeSelectConfig(id: string, category: string, value: string): SessionConfigOption {
  return {
    type: "select",
    id,
    name: id,
    category,
    currentValue: value,
    options: [{ value, name: value }],
  } as SessionConfigOption;
}

describe("SwarmManager", () => {
  it("runs a single subagent, tracks tools/usage/lastLine, strips ANSI, and closes driver", async () => {
    const manager = new SwarmManager();
    const snapshots: SwarmTaskResult[][] = [];
    const unsubscribe = manager.onUpdate((tasks) => snapshots.push(tasks));

    let driver!: MockDriver;
    const opts: SwarmRunOptions = {
      sandbox: DEFAULT_SANDBOX,
      systemPromptAppend: "Base prompt",
      driverFactory: async (agent, _sandbox, driverOpts) => {
        driver = new MockDriver(
          agent,
          "sess-1",
          {
            onPrompt: async (d, sessionId) => {
              d.emitEvent({
                type: "tool_call",
                sessionId,
                tool: {
                  toolCallId: "t1",
                  title: "Read file",
                  status: "in_progress",
                  content: [],
                  locations: [],
                  startedAt: Date.now(),
                },
              });
              // Same toolCallId updated again should NOT increment toolCount.
              d.emitEvent({
                type: "tool_call",
                sessionId,
                tool: {
                  toolCallId: "t1",
                  title: "Read file",
                  status: "completed",
                  content: [],
                  locations: [],
                  startedAt: Date.now(),
                },
              });
              d.emitEvent({
                type: "tool_call",
                sessionId,
                tool: {
                  toolCallId: "t2",
                  title: "Run tests",
                  status: "completed",
                  content: [],
                  locations: [],
                  startedAt: Date.now(),
                },
              });
              d.emitEvent({
                type: "usage",
                sessionId,
                usage: { used: 1200, size: 8000, costAmount: 0.02, costCurrency: "USD" },
              });
              d.emitEvent({
                type: "agent_chunk",
                sessionId,
                text: "First line\n\x1b[31mFinal\x1b[0m\x1b]0;spoof\x07 line\r\n\n",
              });
              // Ignore events from unrelated sessionId.
              d.emitEvent({
                type: "agent_chunk",
                sessionId: "other-session",
                text: "should not appear",
              });
              return { stopReason: "end_turn" };
            },
          },
          driverOpts,
        );
        return driver;
      },
    };

    const result = await manager.runSubagent(
      {
        id: "task-1",
        title: "Inspect repo",
        prompt: "Check src/",
        agent: MOCK_AGENT,
        cwd: "/tmp/pile-swarm-test",
      },
      opts,
    );

    unsubscribe();

    assert.equal(result.id, "task-1");
    assert.equal(result.status, "completed");
    assert.equal(result.stopReason, "end_turn");
    assert.equal(result.agentId, MOCK_AGENT.id);
    assert.equal(result.agentName, MOCK_AGENT.name);
    assert.equal(result.toolCount, 2);
    assert.deepEqual(result.usage, {
      used: 1200,
      size: 8000,
      costAmount: 0.02,
      costCurrency: "USD",
    });
    assert.equal(result.lastLine, "Final line");
    assert.ok(result.output.includes("First line"));
    assert.ok(!result.output.includes("should not appear"));
    assert.equal(result.error, undefined);
    assert.ok(typeof result.finishedAt === "number");
    assert.equal(driver.lastSystemPromptAppend, "Base prompt");
    assert.equal(driver.closeCount, 1);
    assert.ok(snapshots.length >= 2);
    assert.equal(manager.hasRunning(), false);

    // Returned snapshots must not mutate internal state.
    result.output = "mutated";
    assert.notEqual(manager.getTask("task-1")?.output, "mutated");

    manager.clearFinished();
    assert.equal(manager.listTasks().length, 0);
  });

  it("applies AgentProfile body, model, and thinking when exposed", async () => {
    const manager = new SwarmManager();
    let driver!: MockDriver;

    const profile: AgentProfile = {
      name: "reviewer",
      description: "Code reviewer",
      model: "claude-opus-4",
      thinking: "high",
      path: "/tmp/reviewer.md",
      body: "Focus on correctness and edge cases.",
    };

    const result = await manager.runSubagent(
      {
        title: "Review PR",
        prompt: "Review diff",
        agent: MOCK_AGENT,
        profile,
        cwd: "/tmp/pile-swarm-test",
      },
      {
        sandbox: DEFAULT_SANDBOX,
        systemPromptAppend: "Global instructions.",
        driverFactory: async (agent) => {
          driver = new MockDriver(agent, "sess-profile", {
            configOptions: [
              makeSelectConfig("model_id", "model", "default-model"),
              makeSelectConfig("reasoning_effort", "thought_level", "medium"),
            ],
          });
          return driver;
        },
      },
    );

    assert.equal(result.status, "completed");
    assert.equal(
      driver.lastSystemPromptAppend,
      "Global instructions.\n\nFocus on correctness and edge cases.",
    );
    assert.deepEqual(driver.configCalls, [
      { configId: "model_id", value: "claude-opus-4" },
      { configId: "reasoning_effort", value: "high" },
    ]);
    assert.equal(driver.closeCount, 1);
  });

  it("enforces bounded parallel concurrency and preserves result order", async () => {
    const manager = new SwarmManager();
    let active = 0;
    let maxActive = 0;
    const drivers: MockDriver[] = [];

    const specs: SwarmTaskSpec[] = Array.from({ length: 7 }, (_, i) => ({
      id: `p-${i}`,
      title: `Task ${i}`,
      prompt: `work ${i}`,
      agent: MOCK_AGENT,
      cwd: "/tmp/pile-swarm-test",
    }));

    const results = await manager.runSwarm(specs, {
      concurrency: 2,
      sandbox: DEFAULT_SANDBOX,
      driverFactory: async (agent) => {
        const idx = drivers.length;
        const d = new MockDriver(agent, `sess-${idx}`, {
          onPrompt: async (drv, sessionId, text) => {
            active++;
            maxActive = Math.max(maxActive, active);
            await new Promise((r) => setTimeout(r, idx % 2 === 0 ? 25 : 10));
            drv.emitEvent({ type: "agent_chunk", sessionId, text: `ok:${text}` });
            active--;
            return { stopReason: "end_turn" };
          },
        });
        drivers.push(d);
        return d;
      },
    });

    assert.equal(results.length, 7);
    assert.ok(maxActive <= 2, `expected maxActive <= 2, got ${maxActive}`);
    assert.equal(maxActive, 2);
    for (let i = 0; i < 7; i++) {
      assert.equal(results[i].id, `p-${i}`);
      assert.equal(results[i].status, "completed");
      assert.equal(results[i].output, `ok:work ${i}`);
    }
    assert.equal(
      drivers.every((d) => d.closeCount === 1),
      true,
    );
  });

  it("clamps concurrency to 1..8", async () => {
    const manager = new SwarmManager();
    let active = 0;
    let maxActiveLow = 0;
    const specs: SwarmTaskSpec[] = Array.from({ length: 4 }, (_, i) => ({
      title: `Low ${i}`,
      prompt: `${i}`,
      agent: MOCK_AGENT,
      cwd: "/tmp/pile-swarm-test",
    }));

    await manager.runSwarm(specs, {
      concurrency: 0,
      sandbox: DEFAULT_SANDBOX,
      driverFactory: async (agent) =>
        new MockDriver(agent, `low-${Math.random()}`, {
          onPrompt: async () => {
            active++;
            maxActiveLow = Math.max(maxActiveLow, active);
            await new Promise((r) => setTimeout(r, 10));
            active--;
            return { stopReason: "end_turn" };
          },
        }),
    });
    assert.equal(maxActiveLow, 1);

    let maxActiveHigh = 0;
    const manySpecs: SwarmTaskSpec[] = Array.from({ length: 12 }, (_, i) => ({
      title: `High ${i}`,
      prompt: `${i}`,
      agent: MOCK_AGENT,
      cwd: "/tmp/pile-swarm-test",
    }));

    await manager.runSwarm(manySpecs, {
      concurrency: 99,
      sandbox: DEFAULT_SANDBOX,
      driverFactory: async (agent) =>
        new MockDriver(agent, `high-${Math.random()}`, {
          onPrompt: async () => {
            active++;
            maxActiveHigh = Math.max(maxActiveHigh, active);
            await new Promise((r) => setTimeout(r, 20));
            active--;
            return { stopReason: "end_turn" };
          },
        }),
    });
    assert.ok(maxActiveHigh <= 8, `expected maxActiveHigh <= 8, got ${maxActiveHigh}`);
  });

  it("isolates partial failures in runSwarm and still closes every driver", async () => {
    const manager = new SwarmManager();
    const createdDrivers: MockDriver[] = [];

    const specs: SwarmTaskSpec[] = [
      { id: "ok-1", title: "OK 1", prompt: "a", agent: MOCK_AGENT, cwd: "/tmp" },
      { id: "boom-prompt", title: "Boom prompt", prompt: "b", agent: MOCK_AGENT, cwd: "/tmp" },
      { id: "boom-factory", title: "Boom factory", prompt: "c", agent: MOCK_AGENT, cwd: "/tmp" },
      { id: "ok-2", title: "OK 2", prompt: "d", agent: MOCK_AGENT, cwd: "/tmp" },
    ];

    let callCount = 0;
    const results = await manager.runSwarm(specs, {
      concurrency: 2,
      sandbox: DEFAULT_SANDBOX,
      driverFactory: async (agent) => {
        const index = callCount++;
        // Task 2 fails inside prompt(); third invocation throws in factory.
        if (specs[index]?.id === "boom-factory") {
          throw new Error("spawn failed");
        }
        const d = new MockDriver(agent, `sess-${index}`, {
          onPrompt: async (drv, sessionId, text) => {
            if (text === "b") {
              throw new Error("agent crashed");
            }
            drv.emitEvent({ type: "agent_chunk", sessionId, text: `out:${text}` });
            return { stopReason: "end_turn" };
          },
        });
        createdDrivers.push(d);
        return d;
      },
    });

    assert.equal(results.length, 4);
    assert.equal(results[0].status, "completed");
    assert.equal(results[1].status, "failed");
    assert.match(results[1].error ?? "", /agent crashed/);
    const failedCount = results.filter((r) => r.status === "failed").length;
    const completedCount = results.filter((r) => r.status === "completed").length;
    assert.equal(failedCount, 2);
    assert.equal(completedCount, 2);
    assert.equal(
      createdDrivers.every((d) => d.closeCount === 1),
      true,
    );
  });

  it("executes runChain sequentially with {previous} substitution and stops on failure", async () => {
    const manager = new SwarmManager();
    const seenPrompts: string[] = [];

    const results = await manager.runChain(
      [
        { id: "s1", title: "Plan", prompt: "start:{previous}", agent: MOCK_AGENT, cwd: "/tmp" },
        {
          id: "s2",
          title: "Implement",
          prompt: "prev=[{previous}] again=[{previous}]",
          agent: MOCK_AGENT,
          cwd: "/tmp",
        },
        { id: "s3", title: "Verify", prompt: "check:{previous}", agent: MOCK_AGENT, cwd: "/tmp" },
      ],
      {
        sandbox: DEFAULT_SANDBOX,
        driverFactory: async (agent) =>
          new MockDriver(agent, `chain-${seenPrompts.length}`, {
            onPrompt: async (drv, sessionId, text) => {
              seenPrompts.push(text);
              const reply = seenPrompts.length === 1 ? "price $& 10" : `step${seenPrompts.length}`;
              drv.emitEvent({ type: "agent_chunk", sessionId, text: reply });
              return { stopReason: "end_turn" };
            },
          }),
      },
    );

    assert.deepEqual(seenPrompts, [
      "start:",
      "prev=[price $& 10] again=[price $& 10]",
      "check:step2",
    ]);
    assert.equal(results.every((r) => r.status === "completed"), true);

    const failResults = await manager.runChain(
      [
        { id: "f1", title: "Fail", prompt: "go", agent: MOCK_AGENT, cwd: "/tmp" },
        { id: "f2", title: "Skipped", prompt: "after {previous}", agent: MOCK_AGENT, cwd: "/tmp" },
      ],
      {
        sandbox: DEFAULT_SANDBOX,
        driverFactory: async (agent) =>
          new MockDriver(agent, "fail-chain", {
            onPrompt: async () => {
              throw new Error("boom");
            },
          }),
      },
    );

    assert.equal(failResults[0].status, "failed");
    assert.equal(failResults[1].status, "cancelled");
    assert.match(failResults[1].error ?? "", /previous step failed/i);
  });

  it("handles permission requests: auto-denies by default and approves only when autoApprove=true", async () => {
    const manager = new SwarmManager();
    const deniedDecisions: Array<string | null> = [];
    const approvedDecisions: Array<string | null> = [];
    const options: PermissionOption[] = [
      { optionId: "reject", name: "Deny", kind: "reject_once" },
      { optionId: "once", name: "Allow once", kind: "allow_once" },
      { optionId: "always", name: "Allow always", kind: "allow_always" },
    ];

    const deniedRes = await manager.runSubagent(
      {
        id: "perm-deny",
        title: "Write file",
        prompt: "write",
        agent: MOCK_AGENT,
        cwd: "/tmp",
      },
      {
        sandbox: DEFAULT_SANDBOX,
        driverFactory: async (agent) =>
          new MockDriver(agent, "sess-deny", {
            onPrompt: async (drv, sessionId) => {
              const decision = await new Promise<string | null>((resolve) => {
                drv.emitEvent({
                  type: "permission_request",
                  request: {
                    id: "req-1",
                    sessionId,
                    title: "rm -rf build\x1b[31m",
                    options,
                    resolve,
                  },
                });
              });
              deniedDecisions.push(decision);
              return { stopReason: "end_turn" };
            },
          }),
      },
    );

    assert.deepEqual(deniedDecisions, [null]);
    assert.equal(deniedRes.status, "completed");
    assert.match(deniedRes.error ?? "", /Permission denied/i);
    assert.ok(!deniedRes.lastLine?.includes("\x1b["));

    const approvedRes = await manager.runSubagent(
      {
        id: "perm-approve",
        title: "Write file",
        prompt: "write",
        agent: MOCK_AGENT,
        cwd: "/tmp",
        autoApprove: true,
      },
      {
        sandbox: DEFAULT_SANDBOX,
        driverFactory: async (agent) =>
          new MockDriver(agent, "sess-approve", {
            onPrompt: async (drv, sessionId) => {
              const decision = await new Promise<string | null>((resolve) => {
                drv.emitEvent({
                  type: "permission_request",
                  request: {
                    id: "req-2",
                    sessionId,
                    title: "Edit file",
                    options,
                    resolve,
                  },
                });
              });
              approvedDecisions.push(decision);
              return { stopReason: "end_turn" };
            },
          }),
      },
    );

    assert.deepEqual(approvedDecisions, ["once"]);
    assert.equal(approvedRes.status, "completed");
    assert.equal(approvedRes.error, undefined);
  });

  it("supports cancel(id), cancelAll(), and close() with driver cleanup", async () => {
    const manager = new SwarmManager();
    const promptStarted1 = makeDeferred<void>();
    const promptStarted2 = makeDeferred<void>();
    const gate1 = makeDeferred<{ stopReason: string }>();
    const gate2 = makeDeferred<{ stopReason: string }>();
    let driver1!: MockDriver;
    let driver2!: MockDriver;

    const runPromise = manager.runSwarm(
      [
        { id: "c1", title: "Long 1", prompt: "1", agent: MOCK_AGENT, cwd: "/tmp" },
        { id: "c2", title: "Long 2", prompt: "2", agent: MOCK_AGENT, cwd: "/tmp" },
        { id: "c3", title: "Queued 3", prompt: "3", agent: MOCK_AGENT, cwd: "/tmp" },
      ],
      {
        concurrency: 2,
        sandbox: DEFAULT_SANDBOX,
        driverFactory: async (agent) => {
          if (!driver1) {
            driver1 = new MockDriver(agent, "sess-c1", {
              onPrompt: async () => {
                promptStarted1.resolve();
                return gate1.promise;
              },
              onCancel: async () => {
                gate1.resolve({ stopReason: "cancelled" });
              },
            });
            return driver1;
          }
          if (!driver2) {
            driver2 = new MockDriver(agent, "sess-c2", {
              onPrompt: async () => {
                promptStarted2.resolve();
                return gate2.promise;
              },
              onCancel: async () => {
                gate2.resolve({ stopReason: "cancelled" });
              },
            });
            return driver2;
          }
          return new MockDriver(agent, "sess-c3", {
            onPrompt: async () => ({ stopReason: "cancelled" }),
          });
        },
      },
    );

    await Promise.all([promptStarted1.promise, promptStarted2.promise]);
    assert.equal(manager.hasRunning(), true);

    assert.equal(await manager.cancel("non-existent"), false);
    assert.equal(await manager.cancel("c1"), true);
    assert.equal(await manager.cancel("c1"), false);
    assert.equal(driver1.cancelCount, 1);

    await manager.cancelAll();
    const results = await runPromise;

    assert.equal(results[0].status, "cancelled");
    assert.equal(results[1].status, "cancelled");
    assert.equal(results[2].status, "cancelled");
    assert.equal(driver1.closeCount, 1);
    assert.equal(driver2.closeCount, 1);
    assert.equal(driver2.cancelCount, 1);
    assert.equal(manager.hasRunning(), false);

    // close() on an already idle manager resolves cleanly and blocks new tasks.
    await manager.close();
    const postClose = await manager.runSubagent(
      { id: "after", title: "After close", prompt: "x", agent: MOCK_AGENT, cwd: "/tmp" },
      {
        sandbox: DEFAULT_SANDBOX,
        driverFactory: async () => {
          throw new Error("should not be called");
        },
      },
    );
    assert.equal(postClose.status, "cancelled");
  });

  it("always calls driver.close() in finally even when start/newSession/prompt fail", async () => {
    const manager = new SwarmManager();
    const closedDrivers: MockDriver[] = [];

    for (const stage of ["start", "newSession", "prompt"] as const) {
      const res = await manager.runSubagent(
        { title: `Fail ${stage}`, prompt: "go", agent: MOCK_AGENT, cwd: "/tmp" },
        {
          sandbox: DEFAULT_SANDBOX,
          driverFactory: async (agent) => {
            const d = new MockDriver(agent, `fail-${stage}`, {
              onStart: () => {
                if (stage === "start") throw new Error("start boom");
              },
              onNewSession: () => {
                if (stage === "newSession") throw new Error("session boom");
              },
              onPrompt: () => {
                if (stage === "prompt") throw new Error("prompt boom");
                return { stopReason: "end_turn" };
              },
            });
            closedDrivers.push(d);
            return d;
          },
        },
      );
      assert.equal(res.status, "failed");
      assert.match(res.error ?? "", new RegExp(`${stage === "newSession" ? "session" : stage} boom`));
    }

    assert.equal(closedDrivers.length, 3);
    assert.equal(
      closedDrivers.every((d) => d.closeCount === 1),
      true,
    );
  });

  it("caps captured output at 256 KiB without splitting multibyte UTF-8 characters", async () => {
    const manager = new SwarmManager();
    const chunk = "🚀日本語abcdef0123456789\n".repeat(6000);

    const res = await manager.runSubagent(
      { title: "Big output", prompt: "spam", agent: MOCK_AGENT, cwd: "/tmp" },
      {
        sandbox: DEFAULT_SANDBOX,
        driverFactory: async (agent) =>
          new MockDriver(agent, "sess-big", {
            onPrompt: async (drv, sessionId) => {
              drv.emitEvent({ type: "agent_chunk", sessionId, text: chunk });
              drv.emitEvent({ type: "agent_chunk", sessionId, text: chunk });
              drv.emitEvent({ type: "agent_chunk", sessionId, text: "final clean line\n" });
              return { stopReason: "end_turn" };
            },
          }),
      },
    );

    const bytes = Buffer.byteLength(res.output, "utf8");
    assert.ok(bytes <= 256 * 1024, `expected <= 262144 bytes, got ${bytes}`);
    assert.ok(res.output.includes("output truncated at 256 KiB"));
    assert.ok(!res.output.includes("\uFFFD"));
    assert.equal(res.lastLine, "final clean line");
  });
});

describe("renderSwarmBar", () => {
  it("renders calm compact header, caps rows to 6 + more, and respects width at 40/80/120 cols", () => {
    const theme = makeTheme();
    const now = Date.now();
    const tasks: SwarmTaskResult[] = Array.from({ length: 9 }, (_, i) => ({
      id: `t-${i}`,
      title: `Analyze module ${i} 🚀 日本語 super long task title with\x1b[31mANSI\x1b[0m`,
      agentId: "mistral-vibe",
      agentName: i % 2 === 0 ? "vibe" : "claude",
      status:
        i < 2 ? "completed" : i === 2 ? "running" : i === 3 ? "failed" : i === 4 ? "cancelled" : "pending",
      output: "",
      startedAt: now - (i + 1) * 4000,
      finishedAt: i < 2 || i === 3 || i === 4 ? now - 1000 : undefined,
      toolCount: i * 2,
    }));

    assert.deepEqual(renderSwarmBar([], theme, 80), []);
    assert.deepEqual(renderSwarmBar(tasks, theme, 0), []);

    for (const width of [15, 40, 80, 120]) {
      const lines = renderSwarmBar(tasks, theme, width, 3);
      // 1 header + 6 visible rows + 1 "… +3 more" line
      assert.equal(lines.length, 8);
      for (const line of lines) {
        assert.ok(
          visibleWidth(line) <= width,
          `line overflowed width ${width}: visibleWidth=${visibleWidth(line)} line=${JSON.stringify(line)}`,
        );
      }
      assert.ok(lines[0].includes("swarm"));
      if (width >= 40) {
        assert.ok(lines[0].includes("2/9 done"));
        assert.ok(lines[0].includes("1 running"));
      }
      assert.ok(lines[7].includes("+3 more"));
      // Running task uses spinner frame 3 ("⠸") and appears first among rows.
      assert.ok(lines[1].includes("⠸"));
    }

    // Verify sorting: running -> failed -> pending -> completed -> cancelled
    // and lastLine / error previews when width allows.
    const orderedTasks: SwarmTaskResult[] = [
      { id: "d1", title: "Done", agentId: "a", agentName: "a", status: "completed", output: "", startedAt: now - 5000, finishedAt: now, toolCount: 0 },
      { id: "x1", title: "Cancel", agentId: "a", agentName: "a", status: "cancelled", output: "", startedAt: now - 5000, finishedAt: now, toolCount: 0 },
      { id: "p1", title: "Pend", agentId: "a", agentName: "a", status: "pending", output: "", startedAt: now - 5000, toolCount: 0 },
      { id: "f1", title: "Fail", agentId: "a", agentName: "a", status: "failed", output: "", error: "boom error", startedAt: now - 5000, finishedAt: now, toolCount: 0 },
      { id: "r1", title: "Run", agentId: "a", agentName: "a", status: "running", output: "", lastLine: "reading file.ts", startedAt: now - 5000, toolCount: 0 },
    ];
    const ordered = renderSwarmBar(orderedTasks, theme, 100, 0);
    assert.ok(ordered[1].includes("Run"));
    assert.ok(ordered[1].includes("reading file.ts"));
    assert.ok(ordered[2].includes("Fail"));
    assert.ok(ordered[2].includes("boom error"));
    assert.ok(ordered[3].includes("Pend"));
    assert.ok(ordered[4].includes("Done"));
    assert.ok(ordered[5].includes("Cancel"));
  });

  it("close() force-closes drivers immediately without hanging on stalled cancel/prompt", async () => {
    const manager = new SwarmManager();
    const started = makeDeferred<void>();
    const neverResolves = new Promise<{ stopReason: string }>(() => {});
    let closedDriver = false;
    let driver!: MockDriver;

    const taskPromise = manager.runSubagent(
      { id: "hang-1", title: "Stalled", prompt: "go", agent: MOCK_AGENT, cwd: "/tmp" },
      {
        sandbox: DEFAULT_SANDBOX,
        driverFactory: async (agent) => {
          const gate = makeDeferred<{ stopReason: string }>();
          driver = new MockDriver(agent, "sess-hang", {
            onPrompt: async () => {
              started.resolve();
              return gate.promise;
            },
            onCancel: async () => {
              // Simulate a driver whose cancel() hangs forever.
              await neverResolves;
            },
            onClose: async () => {
              closedDriver = true;
              gate.resolve({ stopReason: "cancelled" });
            },
          });
          return driver;
        },
      },
    );

    await started.promise;
    const startClose = Date.now();
    await manager.close();
    const elapsed = Date.now() - startClose;
    assert.equal(closedDriver, true);
    assert.equal(driver.closeCount, 1);
    assert.ok(elapsed < 1000, `close() took too long: ${elapsed}ms`);
    await taskPromise;
  });

  it("supports keepAlive waiting workers, persistent board + logs, @mention routing with hop cap, and killWorker", async () => {
    const pileHome = mkdtempSync(path.join(os.tmpdir(), "pile-swarm-live-"));
    const manager = new SwarmManager();
    const seenPrompts = new Map<string, string[]>();
    const bobGotMention = makeDeferred<string>();
    let bobFollowUps = 0;
    let aliceFollowUps = 0;
    const bobFollowUpReply = makeDeferred<void>();

    try {
      const results = await manager.runSwarm(
        [
          { name: "alice", title: "Analyze", prompt: "check api", agent: MOCK_AGENT, cwd: "/tmp" },
          { name: "bob", title: "Review", prompt: "stand by", agent: MOCK_AGENT, cwd: "/tmp" },
        ],
        {
          pileHome,
          keepAlive: true,
          maxHops: 2,
          sandbox: DEFAULT_SANDBOX,
          driverFactory: async (agent) =>
            new MockDriver(agent, `sess-${Math.random()}`, {
              onPrompt: async (drv, sessionId, text) => {
                const who = text.includes("you are @alice")
                  ? "alice"
                  : text.includes("you are @bob")
                    ? "bob"
                    : text.includes("from @alice")
                      ? "bob"
                      : text.includes("from @bob")
                        ? "alice"
                        : "user-target";
                const list = seenPrompts.get(who) ?? [];
                list.push(text);
                seenPrompts.set(who, list);

                if (text.includes("from @alice")) {
                  bobFollowUps++;
                  bobGotMention.resolve(text);
                  drv.emitEvent({ type: "agent_chunk", sessionId, text: "ack @alice loop-check" });
                  bobFollowUpReply.resolve();
                  return { stopReason: "end_turn" };
                }
                if (text.includes("from @bob")) {
                  aliceFollowUps++;
                  drv.emitEvent({ type: "agent_chunk", sessionId, text: "ping @bob again" });
                  return { stopReason: "end_turn" };
                }
                if (text.includes("from @user")) {
                  drv.emitEvent({ type: "agent_chunk", sessionId, text: "follow-up received" });
                  return { stopReason: "end_turn" };
                }
                if (who === "alice") {
                  drv.emitEvent({ type: "agent_chunk", sessionId, text: "found issue, cc @bob" });
                } else {
                  drv.emitEvent({ type: "agent_chunk", sessionId, text: "ready" });
                }
                return { stopReason: "end_turn" };
              },
            }),
        },
      );

      assert.equal(results.length, 2);
      assert.equal(results[0].name, "alice");
      assert.ok(results[0].status === "waiting" || results[0].status === "running");
      assert.equal(results[1].name, "bob");
      assert.ok(results[1].status === "waiting" || results[1].status === "running");
      assert.equal(manager.hasLive(), true);
      assert.ok(results[0].logPath && existsSync(results[0].logPath));
      assert.match(readFileSync(results[0].logPath!, "utf8"), /found issue/);

      // Wait for automatic @mention routing alice -> bob (hop 1) -> alice (hop 2, stops because maxHops=2)
      const mentionText = await bobGotMention.promise;
      assert.match(mentionText, /found issue, cc @bob/);
      await bobFollowUpReply.promise;
      await new Promise((r) => setTimeout(r, 40));

      assert.equal(manager.getWorker("alice")?.status, "waiting");
      assert.equal(manager.getWorker("bob")?.status, "waiting");
      assert.equal(bobFollowUps, 1);
      assert.equal(aliceFollowUps, 1);

      // Direct user follow-up via sendMessage
      assert.equal(await manager.sendMessage("bob", "final check", { from: "user", hop: 0 }), true);
      await new Promise((r) => setTimeout(r, 40));
      const board = manager.getBoard();
      assert.ok(board);
      assert.ok(board.getMessageCount() >= 5);
      assert.ok(board.read({ limit: 50 }).some((m) => m.text.includes("follow-up received")));

      // renderSwarmBar shows [wt], waiting count, and #msgs badge
      const barLines = renderSwarmBar(
        [
          {
            ...results[0],
            status: "waiting",
            worktreePath: "/tmp/wt/alice",
          },
        ],
        makeTheme(),
        120,
        0,
        { boardCount: board.getMessageCount() },
      );
      assert.ok(barLines[0].includes("1 waiting"));
      assert.ok(barLines[0].includes(`#${board.getMessageCount()} msgs`));
      assert.ok(barLines[1].includes("alice"));
      assert.ok(barLines[1].includes("[wt]"));

      // killWorker closes waiting worker cleanly
      assert.equal(await manager.killWorker("alice"), true);
      assert.equal(manager.getWorker("alice")?.status, "cancelled");
      assert.equal(await manager.sendMessage("alice", "too late"), false);

      await manager.close();
      assert.equal(manager.hasLive(), false);
    } finally {
      rmSync(pileHome, { recursive: true, force: true });
    }
  });

  it("creates isolated git worktrees for --worktree workers and keeps dirty worktrees on close", async () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), "pile-swarm-wt-repo-"));
    const pileHome = mkdtempSync(path.join(os.tmpdir(), "pile-swarm-wt-home-"));
    const manager = new SwarmManager();
    try {
      execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, stdio: "ignore" });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: repo, stdio: "ignore" });
      writeFileSync(path.join(repo, "file.txt"), "base\n", "utf8");
      execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "ignore" });

      const seenCwds: string[] = [];
      const results = await manager.runSwarm(
        [
          { name: "w1", title: "Edit 1", prompt: "edit 1", agent: MOCK_AGENT, cwd: repo },
          { name: "w2", title: "Edit 2", prompt: "edit 2", agent: MOCK_AGENT, cwd: repo },
        ],
        {
          pileHome,
          worktree: true,
          sandbox: { cwd: repo, enabled: true },
          driverFactory: async (agent, sandbox) => {
            seenCwds.push(sandbox.cwd);
            return new MockDriver(agent, `wt-${Math.random()}`, {
              onPrompt: async () => {
                writeFileSync(path.join(sandbox.cwd, "file.txt"), `edited by ${path.basename(sandbox.cwd)}\n`, "utf8");
                return { stopReason: "end_turn" };
              },
            });
          },
        },
      );

      assert.equal(results.length, 2);
      assert.ok(results[0].worktreePath && results[1].worktreePath);
      assert.notEqual(results[0].worktreePath, results[1].worktreePath);
      assert.equal(seenCwds.length, 2);
      assert.notEqual(seenCwds[0], repo);
      assert.equal(readFileSync(path.join(repo, "file.txt"), "utf8"), "base\n");

      await manager.close();
      // Dirty worktrees must remain intact on close().
      assert.equal(existsSync(results[0].worktreePath!), true);
      assert.equal(existsSync(results[1].worktreePath!), true);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(pileHome, { recursive: true, force: true });
    }
  });
});
