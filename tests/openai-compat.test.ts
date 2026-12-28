import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { OpenAiCompatClient } from "../src/drivers/openai-compat.js";
import {
  BUILTIN_PROVIDER_PRESETS,
  loadCustomProviders,
  resolveProviderAgents,
} from "../src/drivers/providers.js";
import type { AcpEvent, ResolvedAgent, SandboxOptions, ToolCallState } from "../src/types.js";

interface MockRequest {
  url: string;
  method: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
}

interface MockServer {
  baseUrl: string;
  requests: MockRequest[];
  close: () => Promise<void>;
}

function startMockServer(
  handler: (req: MockRequest, res: http.ServerResponse, index: number) => void | Promise<void>,
): Promise<MockServer> {
  const requests: MockRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const parsed: Record<string, unknown> = raw ? JSON.parse(raw) : {};
      const record: MockRequest = {
        url: req.url ?? "",
        method: req.method ?? "",
        headers: req.headers,
        body: parsed,
      };
      const idx = requests.length;
      requests.push(record);
      void handler(record, res, idx);
    });
  });

  return new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Failed to get mock server address"));
        return;
      }
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        requests,
        close: () =>
          new Promise<void>((resClose, rejClose) => {
            server.close((err) => (err ? rejClose(err) : resClose()));
          }),
      });
    });
    server.on("error", reject);
  });
}

function sseLine(obj: unknown): string {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

function makeAgent(baseUrl: string, overrides?: Partial<Record<string, string>>): ResolvedAgent {
  return {
    id: "mock-provider",
    name: "Mock Provider",
    command: "http",
    args: [baseUrl],
    env: {
      PILE_PROVIDER_ID: "mock-provider",
      PILE_PROVIDER_BASE_URL: baseUrl,
      PILE_PROVIDER_MODEL: "mock-model-1",
      PILE_PROVIDER_MODELS: JSON.stringify(["mock-model-1", "mock-model-2"]),
      PILE_PROVIDER_API_KEY_ENV: "MOCK_PILE_API_KEY",
      PILE_PROVIDER_SUPPORTS_REASONING: "true",
      PILE_PROVIDER_CONTEXT_WINDOW: "64000",
      ...overrides,
    },
    source: "provider" as ResolvedAgent["source"],
    protocol: "openai-compat" as ResolvedAgent["protocol"],
    available: true,
    launchHint: `http: ${baseUrl}`,
  };
}

describe("providers.ts", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pile-providers-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("includes expected built-in presets", () => {
    const ids = BUILTIN_PROVIDER_PRESETS.map((p) => p.id);
    for (const required of [
      "openai",
      "openrouter",
      "deepseek",
      "mistral-api",
      "groq",
      "xai",
      "together",
      "ollama",
      "lmstudio",
    ]) {
      assert.ok(ids.includes(required), `missing preset ${required}`);
    }
    const ollama = BUILTIN_PROVIDER_PRESETS.find((p) => p.id === "ollama");
    const lmstudio = BUILTIN_PROVIDER_PRESETS.find((p) => p.id === "lmstudio");
    assert.equal(ollama?.requiresApiKey, false);
    assert.equal(lmstudio?.requiresApiKey, false);
  });

  it("detects API key presence without exposing secret values", () => {
    const secret = "sk-super-secret-value-12345";
    const agents = resolveProviderAgents({
      configPath: path.join(tmpDir, "missing.json"),
      env: {
        OPENAI_API_KEY: secret,
        DEEPSEEK_API_KEY: "   ",
      },
    });

    const openai = agents.find((a) => a.id === "openai");
    const deepseek = agents.find((a) => a.id === "deepseek");
    const ollama = agents.find((a) => a.id === "ollama");

    assert.equal(openai?.available, true);
    assert.equal(openai?.protocol, "openai-compat");
    assert.equal(openai?.source, "provider");
    assert.equal(openai?.command, "http");
    assert.equal(openai?.env?.PILE_PROVIDER_API_KEY_ENV, "OPENAI_API_KEY");
    assert.ok(!JSON.stringify(openai).includes(secret), "secret leaked into ResolvedAgent");

    assert.equal(deepseek?.available, false);
    assert.match(deepseek?.launchHint ?? "", /DEEPSEEK_API_KEY/);

    // Built-in local server stays unavailable until configured in providers.json
    assert.equal(ollama?.available, false);
    assert.match(ollama?.launchHint ?? "", /providers\.json/);
  });

  it("loads custom providers (array and object forms) and overrides built-ins", () => {
    const configPath = path.join(tmpDir, "providers.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        providers: [
          {
            id: "ollama",
            name: "Local Ollama",
            baseUrl: "http://127.0.0.1:11434/v1/",
            defaultModel: "qwen2.5-coder:14b",
            requiresApiKey: false,
          },
          {
            id: "my-proxy",
            name: "My Proxy",
            baseUrl: "https://proxy.example.com/v1",
            apiKeyEnv: "MY_PROXY_KEY",
            defaultModel: "custom-model",
            models: ["custom-model", "custom-fast"],
          },
        ],
      }),
      "utf8",
    );

    const agents = resolveProviderAgents({
      configPath,
      env: { MY_PROXY_KEY: "secret-proxy-token" },
    });
    const ollama = agents.find((a) => a.id === "ollama");
    const proxy = agents.find((a) => a.id === "my-proxy");

    assert.equal(ollama?.available, true);
    assert.equal(ollama?.env?.PILE_PROVIDER_BASE_URL, "http://127.0.0.1:11434/v1");
    assert.equal(ollama?.env?.PILE_PROVIDER_MODEL, "qwen2.5-coder:14b");

    assert.equal(proxy?.available, true);
    assert.equal(proxy?.env?.PILE_PROVIDER_MODEL, "custom-model");
    assert.ok(!JSON.stringify(proxy).includes("secret-proxy-token"));

    // Also verify top-level array form
    fs.writeFileSync(
      configPath,
      JSON.stringify([
        {
          id: "arr-provider",
          name: "Array Provider",
          baseUrl: "http://127.0.0.1:8080/v1",
          defaultModel: "m1",
          requiresApiKey: false,
        },
      ]),
      "utf8",
    );
    const loaded = loadCustomProviders(configPath);
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].id, "arr-provider");
  });

  it("ignores ENOENT and warns on stderr for malformed JSON", () => {
    const missing = loadCustomProviders(path.join(tmpDir, "does-not-exist.json"));
    assert.deepEqual(missing, []);

    const badPath = path.join(tmpDir, "providers.json");
    fs.writeFileSync(badPath, "{ not valid json", "utf8");

    const warnings: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: unknown) => {
      warnings.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;

    try {
      const loaded = loadCustomProviders(badPath);
      assert.deepEqual(loaded, []);
    } finally {
      process.stderr.write = origWrite;
    }
    assert.ok(warnings.some((w) => w.includes("Malformed JSON")));
  });
});

describe("OpenAiCompatClient", () => {
  let tmpDir: string;
  let sandbox: SandboxOptions;
  let server: MockServer | null = null;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pile-openai-compat-test-"));
    sandbox = { cwd: tmpDir, enabled: true };
  });

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("streams text, reasoning_content, and usage with split SSE chunks", async () => {
    server = await startMockServer(async (req, res) => {
      assert.equal(req.url, "/v1/chat/completions");
      assert.equal(req.headers.authorization, "Bearer sk-test-key-xyz");
      res.writeHead(200, { "Content-Type": "text/event-stream" });

      const part1 = sseLine({
        choices: [{ delta: { reasoning_content: "Think " } }],
      });
      const part2 = sseLine({
        choices: [{ delta: { reasoning_content: "deeply." } }],
      });
      const part3 = sseLine({
        choices: [{ delta: { content: "Hello " } }],
      });
      const part4 = sseLine({
        choices: [{ delta: { content: "world! 🌍" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
      });
      const combined = Buffer.from(part1 + part2 + part3 + part4 + "data: [DONE]\n\n", "utf8");
      // Split right through lines and multi-byte UTF-8 bytes
      for (let i = 0; i < combined.length; i += 7) {
        res.write(combined.subarray(i, Math.min(i + 7, combined.length)));
        await new Promise((r) => setTimeout(r, 1));
      }
      res.end();
    });

    const client = new OpenAiCompatClient(makeAgent(server.baseUrl), sandbox, {
      extraEnv: { MOCK_PILE_API_KEY: "sk-test-key-xyz" },
    });
    const events: AcpEvent[] = [];
    client.onEvent((ev) => events.push(ev));

    const init = await client.start();
    assert.equal(init.agentInfo?.name, "Mock Provider");
    assert.equal(client.supportsSystemPrompt(), true);
    assert.deepEqual(await client.listSessions(), []);
    await assert.rejects(() => client.loadSession({ sessionId: "x", cwd: tmpDir }));

    const session = await client.newSession({
      cwd: tmpDir,
      systemPromptAppend: "You are concise.",
    });
    const result = await client.prompt(session.sessionId, "Say hi");
    assert.equal(result.stopReason, "end_turn");

    const thoughts = events
      .filter((e): e is Extract<AcpEvent, { type: "thought_chunk" }> => e.type === "thought_chunk")
      .map((e) => e.text)
      .join("");
    const text = events
      .filter((e): e is Extract<AcpEvent, { type: "agent_chunk" }> => e.type === "agent_chunk")
      .map((e) => e.text)
      .join("");
    const usage = events.find((e): e is Extract<AcpEvent, { type: "usage" }> => e.type === "usage");

    assert.equal(thoughts, "Think deeply.");
    assert.equal(text, "Hello world! 🌍");
    assert.equal(usage?.usage.used, 20);
    assert.equal(usage?.usage.size, 64_000);

    const messages = server.requests[0].body.messages as Array<{ role: string; content: string }>;
    assert.equal(messages[0].role, "system");
    assert.equal(messages[0].content, "You are concise.");
    assert.equal(messages[1].role, "user");
    assert.equal(messages[1].content, "Say hi");

    await client.close();
  });

  it("runs multi-step tool loop: read_file -> edit_file (emitting diff) -> final text", async () => {
    const targetFile = path.join(tmpDir, "greeting.txt");
    fs.writeFileSync(targetFile, "hello old world\nline two\n", "utf8");

    server = await startMockServer((req, res, idx) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (idx === 0) {
        // Stream tool_call for read_file split across chunks
        res.write(
          sseLine({
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: "call_read", function: { name: "read_file", arguments: '{"pa' } },
                  ],
                },
              },
            ],
          }),
        );
        res.write(
          sseLine({
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, function: { arguments: 'th":"greeting.txt"}' } },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          }),
        );
      } else if (idx === 1) {
        const msgs = req.body.messages as Array<{ role: string; content?: string }>;
        const toolMsg = msgs[msgs.length - 1];
        assert.equal(toolMsg.role, "tool");
        assert.match(toolMsg.content ?? "", /hello old world/);

        res.write(
          sseLine({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_edit",
                      function: {
                        name: "edit_file",
                        arguments: JSON.stringify({
                          path: "greeting.txt",
                          old_text: "old world",
                          new_text: "new world",
                        }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          }),
        );
      } else {
        res.write(sseLine({ choices: [{ delta: { content: "Updated greeting.txt." }, finish_reason: "stop" }] }));
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });

    const client = new OpenAiCompatClient(makeAgent(server.baseUrl), sandbox, {
      autoApprove: true,
      extraEnv: { MOCK_PILE_API_KEY: "sk-test-key" },
    });
    const toolEvents: ToolCallState[] = [];
    const textChunks: string[] = [];
    client.onEvent((ev) => {
      if (ev.type === "tool_call") toolEvents.push(ev.tool);
      if (ev.type === "agent_chunk") textChunks.push(ev.text);
    });

    const session = await client.newSession({ cwd: tmpDir });
    const res = await client.prompt(session.sessionId, "Update greeting.txt");
    assert.equal(res.stopReason, "end_turn");
    assert.equal(textChunks.join(""), "Updated greeting.txt.");
    assert.equal(fs.readFileSync(targetFile, "utf8"), "hello new world\nline two\n");

    const completedEdit = toolEvents.find(
      (t) => t.name === "edit_file" && t.status === "completed",
    );
    assert.ok(completedEdit, "expected completed edit_file tool event");
    const diff = completedEdit.content.find((c) => c.type === "diff");
    assert.deepEqual(diff, {
      type: "diff",
      path: "greeting.txt",
      oldText: "old world",
      newText: "new world",
    });

    await client.close();
  });

  it("blocks writes and bash in read-only mode", async () => {
    const blockedPath = path.join(tmpDir, "blocked.txt");
    const markerPath = path.join(tmpDir, "ran-bash.txt");

    server = await startMockServer((req, res, idx) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (idx === 0) {
        res.write(
          sseLine({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "c1",
                      function: {
                        name: "write_file",
                        arguments: JSON.stringify({ path: "blocked.txt", content: "nope" }),
                      },
                    },
                    {
                      index: 1,
                      id: "c2",
                      function: {
                        name: "bash",
                        arguments: JSON.stringify({ command: `echo hi > ${JSON.stringify(markerPath)}` }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          }),
        );
      } else {
        const msgs = req.body.messages as Array<{ role: string; tool_call_id?: string; content?: string }>;
        const toolResults = msgs.filter((m) => m.role === "tool");
        assert.equal(toolResults.length, 2);
        assert.match(toolResults[0].content ?? "", /read-only/i);
        assert.match(toolResults[1].content ?? "", /read-only/i);
        res.write(sseLine({ choices: [{ delta: { content: "Blocked as expected." }, finish_reason: "stop" }] }));
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });

    const client = new OpenAiCompatClient(makeAgent(server.baseUrl), sandbox, {
      autoApprove: true,
      extraEnv: { MOCK_PILE_API_KEY: "sk-test" },
    });
    const session = await client.newSession({ cwd: tmpDir });
    await client.setMode(session.sessionId, "read-only");

    const res = await client.prompt(session.sessionId, "Try writing and running bash");
    assert.equal(res.stopReason, "end_turn");
    assert.equal(fs.existsSync(blockedPath), false);
    assert.equal(fs.existsSync(markerPath), false);
    await client.close();
  });

  it("respects permission deny, allow_once, and autoApprove", async () => {
    const fileA = path.join(tmpDir, "a.txt");
    const fileB = path.join(tmpDir, "b.txt");

    server = await startMockServer((_req, res, idx) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (idx === 0) {
        res.write(
          sseLine({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "c_deny",
                      function: {
                        name: "write_file",
                        arguments: JSON.stringify({ path: "a.txt", content: "denied" }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          }),
        );
      } else if (idx === 1) {
        res.write(sseLine({ choices: [{ delta: { content: "First done." }, finish_reason: "stop" }] }));
      } else if (idx === 2) {
        res.write(
          sseLine({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "c_allow",
                      function: {
                        name: "write_file",
                        arguments: JSON.stringify({ path: "b.txt", content: "allowed!" }),
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          }),
        );
      } else {
        res.write(sseLine({ choices: [{ delta: { content: "Second done." }, finish_reason: "stop" }] }));
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });

    const client = new OpenAiCompatClient(makeAgent(server.baseUrl), sandbox, {
      autoApprove: false,
      extraEnv: { MOCK_PILE_API_KEY: "sk-test" },
    });

    let permDecision = "deny";
    let permPrompts = 0;
    client.onEvent((ev) => {
      if (ev.type === "permission_request") {
        permPrompts++;
        ev.request.resolve(permDecision);
      }
    });

    const session = await client.newSession({ cwd: tmpDir });
    await client.prompt(session.sessionId, "Write a.txt");
    assert.equal(fs.existsSync(fileA), false);
    assert.equal(permPrompts, 1);

    permDecision = "allow_once";
    await client.prompt(session.sessionId, "Write b.txt");
    assert.equal(fs.readFileSync(fileB, "utf8"), "allowed!");
    assert.equal(permPrompts, 2);

    await client.close();
  });

  it("aborts cleanly mid-stream when cancel() is called", async () => {
    server = await startMockServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(sseLine({ choices: [{ delta: { content: "part1 " } }] }));
      const timer = setInterval(() => {
        if (!res.writableEnded && !res.destroyed) {
          res.write(sseLine({ choices: [{ delta: { content: "more " } }] }));
        } else {
          clearInterval(timer);
        }
      }, 40);
      res.on("close", () => clearInterval(timer));
    });

    const client = new OpenAiCompatClient(makeAgent(server.baseUrl), sandbox, {
      extraEnv: { MOCK_PILE_API_KEY: "sk-test" },
    });
    const session = await client.newSession({ cwd: tmpDir });

    let gotFirstChunk = false;
    client.onEvent((ev) => {
      if (ev.type === "agent_chunk" && !gotFirstChunk) {
        gotFirstChunk = true;
        void client.cancel(session.sessionId);
      }
    });

    const result = await client.prompt(session.sessionId, "Stream forever");
    assert.equal(result.stopReason, "cancelled");
    assert.equal(gotFirstChunk, true);
    await client.close();
  });

  it("updates model and reasoning_effort via setConfigOption", async () => {
    server = await startMockServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(sseLine({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }));
      res.write("data: [DONE]\n\n");
      res.end();
    });

    const client = new OpenAiCompatClient(makeAgent(server.baseUrl), sandbox, {
      extraEnv: { MOCK_PILE_API_KEY: "sk-test" },
    });
    const session = await client.newSession({ cwd: tmpDir });

    const updated = await client.setConfigOption(session.sessionId, "model", "custom-o3");
    assert.equal(updated.find((o) => o.id === "model")?.currentValue, "custom-o3");
    await client.setConfigOption(session.sessionId, "thought_level", "high");
    await client.setTitle(session.sessionId, "My chat");
    assert.equal(client.getSession(session.sessionId)?.title, "My chat");

    await client.prompt(session.sessionId, "Ping");
    assert.equal(server.requests[0].body.model, "custom-o3");
    assert.equal(server.requests[0].body.reasoning_effort, "high");
    await client.close();
  });

  it("returns stopReason error on HTTP 401/500 without leaking the API key", async () => {
    const secret = "sk-ultra-secret-do-not-leak-999";
    let statusCode = 401;
    server = await startMockServer((_req, res) => {
      res.writeHead(statusCode, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: { message: `Invalid key provided: ${secret} (Bearer ${secret})` },
        }),
      );
    });

    const client = new OpenAiCompatClient(makeAgent(server.baseUrl), sandbox, {
      extraEnv: { MOCK_PILE_API_KEY: secret },
    });
    const events: AcpEvent[] = [];
    client.onEvent((ev) => events.push(ev));

    const session = await client.newSession({ cwd: tmpDir });
    const res401 = await client.prompt(session.sessionId, "hi");
    assert.equal(res401.stopReason, "error");

    statusCode = 500;
    const res500 = await client.prompt(session.sessionId, "hi again");
    assert.equal(res500.stopReason, "error");

    const serialized = JSON.stringify(events);
    assert.ok(!serialized.includes(secret), "API key leaked into emitted events!");
    assert.ok(serialized.includes("[REDACTED]"));
    await client.close();
  });

  it("supports list_files, bash, and sandbox denial on .env", async () => {
    fs.writeFileSync(path.join(tmpDir, "a.ts"), "export const a = 1;\n", "utf8");
    fs.writeFileSync(path.join(tmpDir, ".env"), "SECRET=1\n", "utf8");

    server = await startMockServer((req, res, idx) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (idx === 0) {
        res.write(
          sseLine({
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: "t_ls", function: { name: "list_files", arguments: "{}" } },
                    {
                      index: 1,
                      id: "t_env",
                      function: { name: "read_file", arguments: '{"path":".env"}' },
                    },
                    {
                      index: 2,
                      id: "t_sh",
                      function: { name: "bash", arguments: '{"command":"echo pile-ok"}' },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          }),
        );
      } else {
        const msgs = req.body.messages as Array<{ role: string; tool_call_id?: string; content?: string }>;
        const lsMsg = msgs.find((m) => m.tool_call_id === "t_ls");
        const envMsg = msgs.find((m) => m.tool_call_id === "t_env");
        const shMsg = msgs.find((m) => m.tool_call_id === "t_sh");

        assert.ok(lsMsg?.content?.includes("a.ts"));
        assert.ok(!lsMsg?.content?.includes(".env"));
        assert.match(envMsg?.content ?? "", /denied/i);
        assert.match(shMsg?.content ?? "", /pile-ok/);

        res.write(sseLine({ choices: [{ delta: { content: "All checked." }, finish_reason: "stop" }] }));
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });

    const client = new OpenAiCompatClient(makeAgent(server.baseUrl), sandbox, {
      autoApprove: true,
      extraEnv: { MOCK_PILE_API_KEY: "sk-test" },
    });
    const session = await client.newSession({ cwd: tmpDir });
    const res = await client.prompt(session.sessionId, "Check files and run echo");
    assert.equal(res.stopReason, "end_turn");
    await client.close();
  });

  it("returns stopReason error on SSE error event, accepts delta.reasoning, repairs minor tool JSON glitches, labels allow_always per tool, formats org/model names with default marker, and enriches network errors", async () => {
    const secret = "sk-net-secret-777";
    server = await startMockServer((_req, res, idx) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (idx === 0) {
        // delta.reasoning + tool_call with trailing comma and raw newline inside JSON string
        res.write(sseLine({ choices: [{ delta: { reasoning: "Using reasoning field." } }] }));
        res.write(
          sseLine({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_rep",
                      function: {
                        name: "write_file",
                        arguments: '{"path":"repaired.txt","content":"line1\nline2",}',
                      },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          }),
        );
      } else if (idx === 1) {
        res.write(sseLine({ choices: [{ delta: { content: "Repaired ok." }, finish_reason: "stop" }] }));
      } else {
        // SSE error event followed by [DONE] MUST return stopReason "error"
        res.write(sseLine({ error: { message: "Upstream overloaded" } }));
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });

    const client = new OpenAiCompatClient(
      makeAgent(server.baseUrl, {
        PILE_PROVIDER_MODEL: "anthropic/claude-sonnet-4",
        PILE_PROVIDER_MODELS: JSON.stringify(["anthropic/claude-sonnet-4", "openai/gpt-4.1"]),
      }),
      sandbox,
      { extraEnv: { MOCK_PILE_API_KEY: secret } },
    );
    const events: AcpEvent[] = [];
    let allowAlwaysLabel = "";
    client.onEvent((ev) => {
      events.push(ev);
      if (ev.type === "permission_request") {
        allowAlwaysLabel =
          ev.request.options.find((o) => o.optionId === "allow_always")?.name ?? "";
        ev.request.resolve("allow_once");
      }
    });

    const session = await client.newSession({ cwd: tmpDir });
    const modelOpt = session.configOptions.find((o) => o.id === "model");
    assert.ok(modelOpt && modelOpt.type === "select");
    const opts = modelOpt.options as Array<{ value: string; name: string; description?: string }>;
    assert.equal(opts[0].value, "anthropic/claude-sonnet-4");
    assert.equal(opts[0].name, "claude-sonnet-4");
    assert.match(opts[0].description ?? "", /default/i);
    assert.match(opts[0].description ?? "", /anthropic\/claude-sonnet-4/);

    const r1 = await client.prompt(session.sessionId, "write repaired");
    assert.equal(r1.stopReason, "end_turn");
    assert.equal(fs.readFileSync(path.join(tmpDir, "repaired.txt"), "utf8"), "line1\nline2");
    assert.equal(allowAlwaysLabel, "Allow all write_file this session");
    assert.ok(events.some((e) => e.type === "thought_chunk" && e.text === "Using reasoning field."));

    const r2 = await client.prompt(session.sessionId, "trigger sse error");
    assert.equal(r2.stopReason, "error");
    assert.ok(events.some((e) => e.type === "notice" && e.title === "Stream error"));
    await client.close();

    // Network error includes sanitized endpoint + providers.json hint (never leaking query/key)
    const deadPort = server.baseUrl.replace(/:\d+/, ":1").replace("/v1", "/v1?token=leak");
    const deadClient = new OpenAiCompatClient(
      makeAgent(`http://user:pass@127.0.0.1:1/v1?api_key=${secret}`),
      sandbox,
      { extraEnv: { MOCK_PILE_API_KEY: secret } },
    );
    assert.ok(deadPort);
    const netEvents: AcpEvent[] = [];
    deadClient.onEvent((ev) => netEvents.push(ev));
    const ds = await deadClient.newSession({ cwd: tmpDir });
    const rNet = await deadClient.prompt(ds.sessionId, "ping");
    assert.equal(rNet.stopReason, "error");
    const netNotice = netEvents.find((e) => e.type === "notice");
    assert.ok(netNotice && netNotice.type === "notice");
    assert.match(netNotice.description ?? "", /providers\.json/);
    assert.ok(!(netNotice.description ?? "").includes(secret));
    assert.ok(!(netNotice.description ?? "").includes("user:pass"));
    await deadClient.close();
  });
});
