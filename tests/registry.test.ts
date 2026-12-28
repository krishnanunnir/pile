import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
  ACP_REGISTRY_URL,
  DEFAULT_CUSTOM_AGENTS_PATH,
  DEFAULT_REGISTRY_PATH,
  T3_FALLBACK_REGISTRY_PATH,
  findAgent,
  formatAgentTable,
  getPileHome,
  loadCustomAgents,
  loadRegistry,
  pickDefaultAgent,
  refreshRegistry,
  resolveAgents,
  resolveSpawnCommand,
} from "../src/acp/registry.js";
import type { RegistryAgent, ResolvedAgent } from "../src/types.js";

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pile-registry-test-"));
}

async function withHttpServer(
  handler: http.RequestListener,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    server.close();
    throw new Error("Expected TCP address");
  }
  try {
    await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
}

function writeExecutable(dir: string, name: string): string {
  const fullPath = path.join(dir, name);
  fs.writeFileSync(fullPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.chmodSync(fullPath, 0o755);
  return fullPath;
}

function writeNonExecutable(dir: string, name: string): string {
  const fullPath = path.join(dir, name);
  fs.writeFileSync(fullPath, "not executable\n", { mode: 0o644 });
  fs.chmodSync(fullPath, 0o644);
  return fullPath;
}

function writeJson(filePath: string, data: unknown): void {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
}

function currentPlatformKey(): string {
  const platform =
    process.platform === "win32"
      ? "windows"
      : process.platform === "darwin"
        ? "darwin"
        : "linux";
  const arch =
    process.arch === "arm64"
      ? "aarch64"
      : process.arch === "x64"
        ? "x86_64"
        : process.arch;
  return `${platform}-${arch}`;
}

describe("ACP registry", () => {
  it("exports expected default paths and official registry URL", () => {
    assert.equal(
      ACP_REGISTRY_URL,
      "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json",
    );
    const expectedHome = process.env.PILE_HOME || path.join(os.homedir(), ".pile");
    assert.equal(getPileHome(), expectedHome);
    assert.equal(DEFAULT_REGISTRY_PATH, path.join(expectedHome, "registry.json"));
    assert.equal(
      T3_FALLBACK_REGISTRY_PATH,
      path.join(os.homedir(), ".t3", "caches", "acp-registry", "registry.json"),
    );
    assert.equal(
      DEFAULT_CUSTOM_AGENTS_PATH,
      path.join(expectedHome, "agents.json"),
    );
  });

  it("respects PILE_HOME dynamically and falls back read-only to T3 registry when missing", () => {
    const tmpHome = makeTempDir();
    const prevPileHome = process.env.PILE_HOME;
    process.env.PILE_HOME = tmpHome;

    try {
      assert.equal(getPileHome(), tmpHome);

      // When ~/.pile/registry.json is missing, fall back read-only to T3 cache if present.
      const fallbackLoaded = loadRegistry();
      if (fs.existsSync(T3_FALLBACK_REGISTRY_PATH)) {
        const expected = loadRegistry(T3_FALLBACK_REGISTRY_PATH);
        assert.deepEqual(fallbackLoaded, expected);
      } else {
        assert.deepEqual(fallbackLoaded, []);
      }

      // Once $PILE_HOME/registry.json exists, it takes precedence over T3 fallback.
      writeJson(path.join(tmpHome, "registry.json"), {
        agents: [{ id: "pile-only", name: "Pile Only", version: "1.0.0" }],
      });
      writeJson(path.join(tmpHome, "agents.json"), [
        { id: "pile-custom", command: "/bin/echo", args: ["hi"] },
      ]);

      const primaryLoaded = loadRegistry();
      assert.equal(primaryLoaded.length, 1);
      assert.equal(primaryLoaded[0].id, "pile-only");

      const customLoaded = loadCustomAgents();
      assert.equal(customLoaded.length, 1);
      assert.equal(customLoaded[0].id, "pile-custom");

      const resolved = resolveAgents({ envPath: tmpHome });
      assert.ok(resolved.some((a) => a.id === "pile-only"));
      assert.ok(resolved.some((a) => a.id === "pile-custom"));
    } finally {
      if (prevPileHome === undefined) delete process.env.PILE_HOME;
      else process.env.PILE_HOME = prevPileHome;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("loads registry JSON (wrapped object and array), warns on malformed JSON, and ignores ENOENT", () => {
    const dir = makeTempDir();
    const warnings: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: unknown) => {
      warnings.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;

    try {
      const wrappedPath = path.join(dir, "wrapped.json");
      const arrayPath = path.join(dir, "array.json");
      const badPath = path.join(dir, "bad.json");
      const missingPath = path.join(dir, "missing.json");

      const sample: RegistryAgent[] = [
        { id: "mistral-vibe", name: "Mistral Vibe", version: "3.2.8" },
      ];
      writeJson(wrappedPath, { version: 1, agents: sample });
      writeJson(arrayPath, sample);
      fs.writeFileSync(badPath, "{ not json", "utf8");

      assert.equal(loadRegistry(wrappedPath).length, 1);
      assert.equal(loadRegistry(arrayPath).length, 1);
      assert.deepEqual(loadRegistry(missingPath), []);
      assert.equal(warnings.length, 0);

      assert.deepEqual(loadRegistry(badPath), []);
      assert.ok(warnings.some((w) => w.includes("bad.json")));
    } finally {
      process.stderr.write = origWrite;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loads custom agents (array and wrapped), ignores invalid entries, and warns on malformed JSON", () => {
    const dir = makeTempDir();
    const warnings: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: unknown) => {
      warnings.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;

    try {
      const arrayPath = path.join(dir, "custom-array.json");
      const wrappedPath = path.join(dir, "custom-wrapped.json");
      const badCustomPath = path.join(dir, "bad-custom.json");
      const missingPath = path.join(dir, "missing.json");

      writeJson(arrayPath, [
        { id: "my-agent", command: "my-bin", args: ["--acp"] },
        { id: "", command: "bad" },
        { id: "missing-cmd" },
      ]);
      writeJson(wrappedPath, {
        agents: [{ id: "wrapped-agent", command: "/bin/echo" }],
      });
      fs.writeFileSync(badCustomPath, "{ broken", "utf8");

      const fromArray = loadCustomAgents(arrayPath);
      assert.equal(fromArray.length, 1);
      assert.equal(fromArray[0].id, "my-agent");

      const fromWrapped = loadCustomAgents(wrappedPath);
      assert.equal(fromWrapped.length, 1);
      assert.equal(fromWrapped[0].id, "wrapped-agent");

      assert.deepEqual(loadCustomAgents(missingPath), []);
      assert.equal(warnings.length, 2);
      assert.ok(warnings.some((w) => w.includes("index 1")));
      assert.ok(warnings.some((w) => w.includes("index 2")));

      assert.deepEqual(loadCustomAgents(badCustomPath), []);
      assert.ok(warnings.some((w) => w.includes("bad-custom.json")));
    } finally {
      process.stderr.write = origWrite;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves local binaries, npx, uvx, unavailable agents, and sorts properly", () => {
    const dir = makeTempDir();
    const binDir = path.join(dir, "bin");
    fs.mkdirSync(binDir);
    try {
      const vibePath = writeExecutable(binDir, "vibe-acp");
      const geminiPath = writeExecutable(binDir, "gemini");
      const npxPath = writeExecutable(binDir, "npx");
      const uvxPath = writeExecutable(binDir, "uvx");
      const customBin = writeExecutable(binDir, "my-custom-acp");
      const platformBin = writeExecutable(binDir, "custom-plat-bin");
      writeNonExecutable(binDir, "antigravity");
      const claudePath = writeExecutable(binDir, "claude");

      const pKey = currentPlatformKey();
      const registryPath = path.join(dir, "registry.json");
      const customPath = path.join(dir, "agents.json");

      const registry: RegistryAgent[] = [
        {
          id: "mistral-vibe",
          name: "Mistral Vibe",
          version: "3.2.8",
          distribution: {
            binary: { [pKey]: { cmd: "./vibe-acp" } },
          },
        },
        {
          id: "gemini",
          name: "Gemini CLI",
          version: "0.74.1",
          distribution: {
            npx: { package: "@google/gemini-cli@0.74.1", args: ["--acp"] },
          },
        },
        {
          id: "claude-acp",
          name: "Claude Agent",
          version: "0.120.1",
          distribution: {
            npx: { package: "@agentclientprotocol/claude-agent-acp@0.120.1" },
          },
        },
        {
          id: "pi-acp",
          name: "pi ACP",
          version: "0.0.36",
          distribution: {
            npx: { package: "pi-acp@0.0.36" },
          },
        },
        {
          id: "fast-agent",
          name: "Fast Agent",
          version: "0.10.66",
          distribution: {
            uvx: {
              package: "fast-agent-acp==0.10.66",
              args: ["--stdio"],
              env: { FAST_AGENT: "1" },
            },
          },
        },
        {
          id: "plat-agent",
          name: "Platform Agent",
          distribution: {
            binary: {
              [pKey]: { cmd: "./sub/custom-plat-bin", args: ["acp"] },
            },
          },
        },
        {
          id: "antigravity-acp",
          name: "Google Antigravity",
          version: "1.6.2",
          distribution: {
            binary: {
              [pKey]: { cmd: "./antigravity", args: ["acp", "--process-per-session"] },
            },
          },
        },
        {
          id: "ghost-agent",
          name: "Ghost Agent",
          distribution: {
            binary: {
              [pKey]: { cmd: "./does-not-exist" },
            },
          },
        },
      ];

      writeJson(registryPath, { agents: registry });
      writeJson(customPath, [
        {
          id: "alpha-custom",
          name: "Alpha Custom",
          command: "my-custom-acp",
          args: ["--stdio"],
        },
        {
          id: "ghost-agent",
          name: "Ghost Override",
          command: customBin,
          args: ["--override"],
        },
        {
          id: "broken-custom",
          name: "Broken Custom",
          command: path.join(dir, "missing-custom-bin"),
        },
      ]);

      const resolved = resolveAgents({
        registryPath,
        customConfigPath: customPath,
        envPath: binDir,
      });

      const byId = new Map(resolved.map((a) => [a.id, a]));

      // Local known binaries
      assert.equal(byId.get("mistral-vibe")?.available, true);
      assert.equal(byId.get("mistral-vibe")?.source, "local");
      assert.equal(byId.get("mistral-vibe")?.command, vibePath);

      assert.equal(byId.get("gemini")?.available, true);
      assert.equal(byId.get("gemini")?.source, "local");
      assert.equal(byId.get("gemini")?.command, geminiPath);
      assert.deepEqual(byId.get("gemini")?.args, ["--acp"]);

      // Registry platform binary resolved via PATH basename
      assert.equal(byId.get("plat-agent")?.available, true);
      assert.equal(byId.get("plat-agent")?.source, "local");
      assert.equal(byId.get("plat-agent")?.command, platformBin);
      assert.deepEqual(byId.get("plat-agent")?.args, ["acp"]);

      // Non-executable antigravity must NOT be marked available
      assert.equal(byId.get("antigravity-acp")?.available, false);

      // Native Claude stream-json driver preferred when local `claude` CLI exists
      assert.equal(byId.get("claude-acp")?.available, true);
      assert.equal(byId.get("claude-acp")?.source, "local");
      assert.equal(byId.get("claude-acp")?.protocol, "claude-stream-json");
      assert.equal(byId.get("claude-acp")?.command, claudePath);
      assert.deepEqual(byId.get("claude-acp")?.args, [
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--permission-prompt-tool",
        "stdio",
      ]);
      assert.equal(
        byId.get("claude-acp")?.launchHint,
        `native: ${claudePath} (stream-json)`,
      );

      assert.equal(byId.get("pi-acp")?.available, true);
      assert.equal(byId.get("pi-acp")?.command, npxPath);
      assert.deepEqual(byId.get("pi-acp")?.args, ["-y", "pi-acp@0.0.36"]);

      // uvx fallback with env
      assert.equal(byId.get("fast-agent")?.available, true);
      assert.equal(byId.get("fast-agent")?.source, "registry");
      assert.equal(byId.get("fast-agent")?.command, uvxPath);
      assert.deepEqual(byId.get("fast-agent")?.args, [
        "fast-agent-acp==0.10.66",
        "--stdio",
      ]);
      assert.deepEqual(byId.get("fast-agent")?.env, { FAST_AGENT: "1" });

      // Custom overrides same-id registry entry
      assert.equal(byId.get("ghost-agent")?.source, "custom");
      assert.equal(byId.get("ghost-agent")?.available, true);
      assert.equal(byId.get("ghost-agent")?.command, customBin);
      assert.deepEqual(byId.get("ghost-agent")?.args, ["--override"]);
      assert.equal(byId.get("ghost-agent")?.name, "Ghost Override");

      assert.equal(byId.get("broken-custom")?.available, false);
      assert.equal(byId.get("broken-custom")?.source, "custom");

      // Sort order: available local -> available provider -> available custom -> available registry -> unavailable
      const orderGroups = resolved.map((a) =>
        !a.available
          ? 4
          : a.source === "local"
            ? 0
            : a.source === "provider"
              ? 1
              : a.source === "custom"
                ? 2
                : 3,
      );
      const sortedGroups = [...orderGroups].sort((a, b) => a - b);
      assert.deepEqual(orderGroups, sortedGroups);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prefers native codex app-server and claude stream-json drivers over npx when local binaries exist", () => {
    const dir = makeTempDir();
    const binDir = path.join(dir, "bin");
    fs.mkdirSync(binDir);
    try {
      const codexPath = writeExecutable(binDir, "codex");
      const claudePath = writeExecutable(binDir, "claude");
      writeExecutable(binDir, "npx");
      const registryPath = path.join(dir, "registry.json");
      const customPath = path.join(dir, "agents.json");

      writeJson(registryPath, {
        agents: [
          {
            id: "codex-acp",
            name: "Codex",
            version: "0.177.3",
            distribution: { npx: { package: "@agentclientprotocol/codex-acp@0.1.0" } },
          },
          {
            id: "claude-acp",
            name: "Claude Agent",
            version: "2.1.0",
            distribution: { npx: { package: "@agentclientprotocol/claude-agent-acp@0.1.0" } },
          },
        ],
      });
      writeJson(customPath, []);

      const resolved = resolveAgents({
        registryPath,
        customConfigPath: customPath,
        envPath: binDir,
      });

      const codex = resolved.find((a) => a.id === "codex-acp");
      assert.equal(codex?.available, true);
      assert.equal(codex?.source, "local");
      assert.equal(codex?.protocol, "codex-app-server");
      assert.equal(codex?.command, codexPath);
      assert.deepEqual(codex?.args, ["app-server", "--listen", "stdio://"]);
      assert.equal(codex?.launchHint, `native: ${codexPath} app-server --listen stdio://`);

      const claude = resolved.find((a) => a.id === "claude-acp");
      assert.equal(claude?.available, true);
      assert.equal(claude?.source, "local");
      assert.equal(claude?.protocol, "claude-stream-json");
      assert.equal(claude?.command, claudePath);
      assert.deepEqual(claude?.args, [
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--permission-prompt-tool",
        "stdio",
      ]);
      assert.equal(claude?.launchHint, `native: ${claudePath} (stream-json)`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to npx for codex-acp and claude-acp when local binaries are absent", () => {
    const dir = makeTempDir();
    const binDir = path.join(dir, "bin");
    fs.mkdirSync(binDir);
    try {
      const npxPath = writeExecutable(binDir, "npx");
      const registryPath = path.join(dir, "registry.json");
      writeJson(registryPath, {
        agents: [
          {
            id: "codex-acp",
            name: "Codex",
            distribution: { npx: { package: "@agentclientprotocol/codex-acp@0.1.0" } },
          },
          {
            id: "claude-acp",
            name: "Claude Agent",
            distribution: { npx: { package: "@agentclientprotocol/claude-agent-acp@0.1.0" } },
          },
        ],
      });
      const resolved = resolveAgents({
        registryPath,
        customConfigPath: path.join(dir, "none.json"),
        envPath: binDir,
      });

      const codex = resolved.find((a) => a.id === "codex-acp");
      assert.equal(codex?.available, true);
      assert.equal(codex?.source, "registry");
      assert.equal(codex?.protocol, undefined);
      assert.equal(codex?.command, npxPath);
      assert.deepEqual(codex?.args, ["-y", "@agentclientprotocol/codex-acp@0.1.0"]);

      const claude = resolved.find((a) => a.id === "claude-acp");
      assert.equal(claude?.available, true);
      assert.equal(claude?.source, "registry");
      assert.equal(claude?.protocol, undefined);
      assert.equal(claude?.command, npxPath);
      assert.deepEqual(claude?.args, ["-y", "@agentclientprotocol/claude-agent-acp@0.1.0"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("marks npx/uvx agents unavailable when npx/uvx are not on PATH", () => {
    const dir = makeTempDir();
    const emptyBin = path.join(dir, "empty-bin");
    fs.mkdirSync(emptyBin);
    try {
      const registryPath = path.join(dir, "registry.json");
      writeJson(registryPath, {
        agents: [
          {
            id: "codex-acp",
            name: "Codex",
            distribution: { npx: { package: "@agentclientprotocol/codex-acp" } },
          },
          {
            id: "fast-agent",
            name: "Fast Agent",
            distribution: { uvx: { package: "fast-agent-acp" } },
          },
        ],
      });
      const resolved = resolveAgents({
        registryPath,
        customConfigPath: path.join(dir, "none.json"),
        envPath: emptyBin,
      });
      assert.equal(resolved.find((a) => a.id === "codex-acp")?.available, false);
      assert.match(resolved.find((a) => a.id === "codex-acp")?.launchHint ?? "", /npx/);
      assert.equal(resolved.find((a) => a.id === "fast-agent")?.available, false);
      assert.match(resolved.find((a) => a.id === "fast-agent")?.launchHint ?? "", /uvx/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("synthesizes known local binary agents, native codex/claude, and pi-acp npx fallback when registry is missing", () => {
    const dir = makeTempDir();
    const binDir = path.join(dir, "bin");
    fs.mkdirSync(binDir);
    try {
      const vibePath = writeExecutable(binDir, "vibe-acp");
      const agyPath = writeExecutable(binDir, "agy");
      const codexPath = writeExecutable(binDir, "codex");
      const claudePath = writeExecutable(binDir, "claude");
      const npxPath = writeExecutable(binDir, "npx");
      const resolved = resolveAgents({
        registryPath: path.join(dir, "missing.json"),
        customConfigPath: path.join(dir, "missing-custom.json"),
        envPath: binDir,
      });
      assert.equal(resolved.find((a) => a.id === "mistral-vibe")?.command, vibePath);
      const ag = resolved.find((a) => a.id === "antigravity-acp");
      assert.equal(ag?.command, agyPath);
      assert.deepEqual(ag?.args, ["acp", "--process-per-session"]);
      assert.equal(ag?.available, true);

      const codex = resolved.find((a) => a.id === "codex-acp");
      assert.equal(codex?.available, true);
      assert.equal(codex?.source, "local");
      assert.equal(codex?.protocol, "codex-app-server");
      assert.equal(codex?.command, codexPath);
      assert.deepEqual(codex?.args, ["app-server", "--listen", "stdio://"]);
      assert.equal(codex?.launchHint, `native: ${codexPath} app-server --listen stdio://`);

      const claude = resolved.find((a) => a.id === "claude-acp");
      assert.equal(claude?.available, true);
      assert.equal(claude?.source, "local");
      assert.equal(claude?.protocol, "claude-stream-json");
      assert.equal(claude?.command, claudePath);
      assert.equal(claude?.launchHint, `native: ${claudePath} (stream-json)`);

      const pi = resolved.find((a) => a.id === "pi-acp");
      assert.equal(pi?.available, true);
      assert.equal(pi?.source, "registry");
      assert.equal(pi?.command, npxPath);
      assert.deepEqual(pi?.args, ["-y", "pi-acp"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("defaults custom agent protocol to undefined (acp) when omitted", () => {
    const dir = makeTempDir();
    const binDir = path.join(dir, "bin");
    fs.mkdirSync(binDir);
    try {
      writeExecutable(binDir, "codex");
      const customBin = writeExecutable(binDir, "my-codex-acp");
      const customPath = path.join(dir, "agents.json");
      writeJson(customPath, [
        { id: "codex-acp", name: "Custom Codex ACP", command: customBin, args: ["--acp"] },
      ]);
      const resolved = resolveAgents({
        registryPath: path.join(dir, "missing.json"),
        customConfigPath: customPath,
        envPath: binDir,
      });
      const codex = resolved.find((a) => a.id === "codex-acp");
      assert.equal(codex?.source, "custom");
      assert.equal(codex?.protocol, undefined);
      assert.equal(codex?.command, customBin);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prefers known.binaryArgs over registry binSpec/npxSpec args and merges custom env without copying version", () => {
    const dir = makeTempDir();
    const binDir = path.join(dir, "bin");
    fs.mkdirSync(binDir);
    try {
      writeExecutable(binDir, "gemini");
      writeExecutable(binDir, "agy");
      const customBin = writeExecutable(binDir, "custom-gemini");
      const pKey = currentPlatformKey();

      const registryPath = path.join(dir, "registry.json");
      const customPath = path.join(dir, "agents.json");

      writeJson(registryPath, {
        agents: [
          {
            id: "gemini",
            name: "Gemini CLI",
            version: "0.99.0",
            distribution: {
              binary: {
                [pKey]: {
                  cmd: "./gemini",
                  args: ["--wrong-from-registry"],
                  env: { REG_VAR: "from-reg", SHARED_VAR: "reg" },
                },
              },
            },
          },
          {
            id: "antigravity-acp",
            name: "Google Antigravity",
            version: "1.6.2",
            distribution: {
              npx: {
                package: "antigravity-acp",
                args: ["--wrong-npx-flag"],
              },
            },
          },
          {
            id: "custom-target",
            name: "Custom Target",
            version: "2.3.4",
            distribution: {
              binary: {
                [pKey]: {
                  cmd: "./gemini",
                  env: { BASE_ENV: "base", OVERRIDE_ME: "old" },
                },
              },
            },
          },
        ],
      });

      writeJson(customPath, [
        {
          id: "custom-target",
          command: customBin,
          args: ["--custom"],
          env: { CUSTOM_ENV: "custom", OVERRIDE_ME: "new" },
        },
      ]);

      const resolved = resolveAgents({
        registryPath,
        customConfigPath: customPath,
        envPath: binDir,
      });
      const byId = new Map(resolved.map((a) => [a.id, a]));

      assert.deepEqual(byId.get("gemini")?.args, ["--acp"]);
      assert.deepEqual(byId.get("antigravity-acp")?.args, ["acp", "--process-per-session"]);

      const custom = byId.get("custom-target");
      assert.equal(custom?.source, "custom");
      assert.equal(custom?.version, undefined);
      assert.deepEqual(custom?.env, {
        BASE_ENV: "base",
        OVERRIDE_ME: "new",
        CUSTOM_ENV: "custom",
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("trims, expands ~, and resolves PILE_HOME in getPileHome (falling back when blank)", () => {
    const prevPileHome = process.env.PILE_HOME;
    try {
      process.env.PILE_HOME = "   ";
      assert.equal(getPileHome(), path.join(os.homedir(), ".pile"));

      process.env.PILE_HOME = "  ~/my-pile-dir  ";
      assert.equal(getPileHome(), path.resolve(path.join(os.homedir(), "my-pile-dir")));

      process.env.PILE_HOME = " ./relative-pile ";
      assert.equal(getPileHome(), path.resolve("./relative-pile"));
    } finally {
      if (prevPileHome === undefined) delete process.env.PILE_HOME;
      else process.env.PILE_HOME = prevPileHome;
    }
  });

  it("expands leading ~ in envPath entries", () => {
    const tmpSub = fs.mkdtempSync(path.join(os.homedir(), ".pile-test-tilde-"));
    try {
      const baseName = path.basename(tmpSub);
      const binPath = writeExecutable(tmpSub, "tilde-agent-bin");
      const resolved = resolveAgents({
        registryPath: path.join(tmpSub, "missing.json"),
        customConfigPath: path.join(tmpSub, "agents.json"),
        envPath: `~/${baseName}`,
      });
      // Use a custom agent referencing the bare command name so PATH lookup exercises ~ expansion.
      writeJson(path.join(tmpSub, "agents.json"), [
        { id: "tilde-agent", command: "tilde-agent-bin" },
      ]);
      const withCustom = resolveAgents({
        registryPath: path.join(tmpSub, "missing.json"),
        customConfigPath: path.join(tmpSub, "agents.json"),
        envPath: `~/${baseName}`,
      });
      assert.equal(resolved.filter((a) => a.source !== "provider").length, 0);
      assert.equal(withCustom.find((a) => a.id === "tilde-agent")?.available, true);
      assert.equal(withCustom.find((a) => a.id === "tilde-agent")?.command, binPath);
    } finally {
      fs.rmSync(tmpSub, { recursive: true, force: true });
    }
  });

  it("resolves aliases in findAgent and prefers exact ID", () => {
    const agents: ResolvedAgent[] = [
      {
        id: "mistral-vibe",
        name: "Mistral Vibe",
        command: "/bin/vibe-acp",
        args: [],
        source: "local",
        available: true,
        launchHint: "local",
      },
      {
        id: "claude-acp",
        name: "Claude Agent",
        command: "claude-agent-acp",
        args: [],
        source: "local",
        available: true,
        launchHint: "local",
      },
      {
        id: "codex-acp",
        name: "Codex",
        command: "npx",
        args: ["-y", "@agentclientprotocol/codex-acp"],
        source: "registry",
        available: true,
        launchHint: "npx",
      },
      {
        id: "pi-acp",
        name: "pi ACP",
        command: "npx",
        args: ["-y", "pi-acp"],
        source: "registry",
        available: true,
        launchHint: "npx",
      },
      {
        id: "antigravity-acp",
        name: "Google Antigravity",
        command: "agy",
        args: ["acp", "--process-per-session"],
        source: "local",
        available: true,
        launchHint: "local",
      },
    ];

    assert.equal(findAgent("vibe", agents)?.id, "mistral-vibe");
    assert.equal(findAgent("mistral", agents)?.id, "mistral-vibe");
    assert.equal(findAgent("claude", agents)?.id, "claude-acp");
    assert.equal(findAgent("codex", agents)?.id, "codex-acp");
    assert.equal(findAgent("pi", agents)?.id, "pi-acp");
    assert.equal(findAgent("antigravity", agents)?.id, "antigravity-acp");
    assert.equal(findAgent("agy", agents)?.id, "antigravity-acp");
    assert.equal(findAgent("nonexistent", agents), undefined);
  });

  it("picks default agent according to preference order", () => {
    const make = (
      id: string,
      source: ResolvedAgent["source"],
      available: boolean,
    ): ResolvedAgent => ({
      id,
      name: id,
      command: id,
      args: [],
      source,
      available,
      launchHint: id,
    });

    // Fastest native local drivers come first.
    assert.equal(
      pickDefaultAgent([
        make("mistral-vibe", "local", true),
        make("codex-acp", "local", true),
        make("claude-acp", "local", true),
      ])?.id,
      "claude-acp",
    );
    assert.equal(
      pickDefaultAgent([
        make("mistral-vibe", "local", true),
        make("codex-acp", "local", true),
      ])?.id,
      "codex-acp",
    );
    assert.equal(
      pickDefaultAgent([
        make("antigravity-acp", "local", true),
        make("mistral-vibe", "local", true),
      ])?.id,
      "mistral-vibe",
    );
    assert.equal(
      pickDefaultAgent([
        make("antigravity-acp", "local", true),
        make("vibe-acp", "local", true),
      ])?.id,
      "vibe-acp",
    );
    assert.equal(
      pickDefaultAgent([
        make("gemini", "local", true),
        make("antigravity-acp", "local", true),
      ])?.id,
      "antigravity-acp",
    );
    assert.equal(
      pickDefaultAgent([
        make("pi-acp", "local", true),
        make("gemini", "local", true),
      ])?.id,
      "gemini",
    );

    // Local agents are still preferred over non-local agents within the preference order.
    assert.equal(
      pickDefaultAgent([make("claude-acp", "registry", true), make("mistral-vibe", "local", true)])?.id,
      "mistral-vibe",
    );
    assert.equal(
      pickDefaultAgent([make("codex-acp", "registry", true), make("gemini", "local", true)])?.id,
      "gemini",
    );

    // Non-local fallback follows the same preference order.
    assert.equal(
      pickDefaultAgent([make("pi-acp", "registry", true), make("claude-acp", "registry", true)])?.id,
      "claude-acp",
    );
    assert.equal(
      pickDefaultAgent([make("gemini", "registry", true), make("codex-acp", "registry", true)])?.id,
      "codex-acp",
    );

    // Falls back to any available agent, or undefined if none are available.
    assert.equal(
      pickDefaultAgent([make("custom-only", "custom", true), make("claude-acp", "registry", false)])?.id,
      "custom-only",
    );
    assert.equal(pickDefaultAgent([make("claude-acp", "registry", false)]), undefined);
  });

  it("formats agent table cleanly", () => {
    assert.equal(formatAgentTable([]), "No agents found.");

    const table = formatAgentTable([
      {
        id: "mistral-vibe",
        name: "Mistral Vibe",
        version: "3.2.8",
        command: "/usr/local/bin/vibe-acp",
        args: [],
        source: "local",
        available: true,
        launchHint: "local: /usr/local/bin/vibe-acp",
      },
      {
        id: "ghost",
        name: "Ghost",
        command: "ghost",
        args: [],
        source: "registry",
        available: false,
        launchHint: "unavailable: not found",
      },
    ]);

    assert.match(table, /ID/);
    assert.match(table, /✓\s+mistral-vibe/);
    assert.match(table, /✗\s+ghost/);
    assert.match(table, /3\.2\.8/);
    assert.match(table, /local: \/usr\/local\/bin\/vibe-acp/);
  });

  it("refreshRegistry atomically writes valid wrapped and array responses", async () => {
    const dir = makeTempDir();
    const targetPath = path.join(dir, "nested", "registry.json");
    try {
      await withHttpServer(
        (req, res) => {
          res.writeHead(200, { "Content-Type": "application/json" });
          if (req.url === "/wrapped") {
            res.end(
              JSON.stringify({
                version: 1,
                agents: [
                  { id: "agent-a", name: "Agent A" },
                  { id: "agent-b", name: "Agent B" },
                ],
              }),
            );
            return;
          }
          res.end(JSON.stringify([{ id: "array-agent", name: "Array Agent" }]));
        },
        async (baseUrl) => {
          const r1 = await refreshRegistry({ url: `${baseUrl}/wrapped`, targetPath });
          assert.equal(r1.path, targetPath);
          assert.equal(r1.count, 2);
          assert.equal(loadRegistry(targetPath).length, 2);
          assert.deepEqual(fs.readdirSync(path.dirname(targetPath)), ["registry.json"]);

          const r2 = await refreshRegistry({ url: `${baseUrl}/array`, targetPath });
          assert.equal(r2.count, 1);
          assert.equal(loadRegistry(targetPath)[0].id, "array-agent");
          assert.deepEqual(fs.readdirSync(path.dirname(targetPath)), ["registry.json"]);
        },
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refreshRegistry rejects invalid JSON, invalid schema, HTTP errors, and oversize payloads without clobbering existing file", async () => {
    const dir = makeTempDir();
    const targetPath = path.join(dir, "registry.json");
    const sentinel = JSON.stringify({ agents: [{ id: "keep-me", name: "Keep Me" }] });
    fs.writeFileSync(targetPath, sentinel, "utf8");

    try {
      await withHttpServer(
        (req, res) => {
          if (req.url === "/bad-json") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end("{ not valid json");
          } else if (req.url === "/bad-schema") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ nope: true }));
          } else if (req.url === "/bad-entry") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ agents: [{ id: "", name: "Bad" }] }));
          } else if (req.url === "/http-500") {
            res.writeHead(500, { "Content-Type": "text/plain" });
            res.end("boom");
          } else if (req.url === "/too-big-header") {
            const payload = JSON.stringify({
              agents: [{ id: "big", name: "X".repeat(200) }],
            });
            res.writeHead(200, {
              "Content-Type": "application/json",
              "Content-Length": String(Buffer.byteLength(payload)),
            });
            res.end(payload);
          } else if (req.url === "/too-big-stream") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.write('{"agents":[{"id":"big","name":"');
            res.write("Y".repeat(200));
            res.end('"}]}');
          }
        },
        async (baseUrl) => {
          await assert.rejects(
            () => refreshRegistry({ url: `${baseUrl}/bad-json`, targetPath }),
            /not valid JSON/i,
          );
          await assert.rejects(
            () => refreshRegistry({ url: `${baseUrl}/bad-schema`, targetPath }),
            /agents/i,
          );
          await assert.rejects(
            () => refreshRegistry({ url: `${baseUrl}/bad-entry`, targetPath }),
            /index 0/i,
          );
          await assert.rejects(
            () => refreshRegistry({ url: `${baseUrl}/http-500`, targetPath }),
            /HTTP 500/i,
          );
          await assert.rejects(
            () => refreshRegistry({ url: `${baseUrl}/too-big-header`, targetPath, maxBytes: 100 }),
            /maximum size/i,
          );
          await assert.rejects(
            () => refreshRegistry({ url: `${baseUrl}/too-big-stream`, targetPath, maxBytes: 100 }),
            /maximum size/i,
          );

          assert.equal(fs.readFileSync(targetPath, "utf8"), sentinel);
          assert.deepEqual(fs.readdirSync(dir), ["registry.json"]);
        },
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("merges provider agents, sorts local -> provider -> custom -> registry -> unavailable, and resolves provider aliases", () => {
    const dir = makeTempDir();
    const binDir = path.join(dir, "bin");
    const pileHome = path.join(dir, "pile-home");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(pileHome, { recursive: true });

    const prevPileHome = process.env.PILE_HOME;
    const prevOpenRouterKey = process.env.OPENROUTER_API_KEY;
    const prevDeepSeekKey = process.env.DEEPSEEK_API_KEY;
    const prevOpenAiKey = process.env.OPENAI_API_KEY;
    const prevGroqKey = process.env.GROQ_API_KEY;
    process.env.PILE_HOME = pileHome;
    process.env.OPENROUTER_API_KEY = "test-openrouter-placeholder";
    delete process.env.DEEPSEEK_API_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.GROQ_API_KEY;

    try {
      writeExecutable(binDir, "vibe-acp");
      writeExecutable(binDir, "npx");
      const customBin = writeExecutable(binDir, "my-custom");

      const registryPath = path.join(dir, "registry.json");
      const customPath = path.join(dir, "agents.json");
      writeJson(registryPath, {
        agents: [
          {
            id: "mistral-vibe",
            name: "Mistral Vibe",
          },
          {
            id: "codex-acp",
            name: "Codex",
            distribution: { npx: { package: "@agentclientprotocol/codex-acp" } },
          },
        ],
      });
      writeJson(customPath, [
        { id: "my-custom", name: "My Custom", command: customBin },
      ]);
      writeJson(path.join(pileHome, "providers.json"), [
        {
          id: "my-local-llm",
          name: "My Local LLM",
          baseUrl: "http://127.0.0.1:8080/v1",
          defaultModel: "local-coder",
          requiresApiKey: false,
        },
      ]);

      const resolved = resolveAgents({
        registryPath,
        customConfigPath: customPath,
        envPath: binDir,
      });

      const byId = new Map(resolved.map((a) => [a.id, a]));
      assert.equal(byId.get("openrouter")?.source, "provider");
      assert.equal(byId.get("openrouter")?.protocol, "openai-compat");
      assert.equal(byId.get("openrouter")?.available, true);
      assert.equal(byId.get("deepseek")?.source, "provider");
      assert.equal(byId.get("deepseek")?.available, false);
      assert.equal(byId.get("my-local-llm")?.source, "provider");
      assert.equal(byId.get("my-local-llm")?.available, true);

      const tier = (a: ResolvedAgent) =>
        !a.available
          ? 4
          : a.source === "local"
            ? 0
            : a.source === "provider"
              ? 1
              : a.source === "custom"
                ? 2
                : 3;
      const tiers = resolved.map(tier);
      assert.deepEqual(tiers, [...tiers].sort((a, b) => a - b));

      // Verify explicit ordering: local (mistral-vibe) < provider (openrouter) < custom (my-custom) < registry (codex-acp) < unavailable (deepseek)
      const idx = (id: string) => resolved.findIndex((a) => a.id === id);
      assert.ok(idx("mistral-vibe") < idx("openrouter"));
      assert.ok(idx("openrouter") < idx("my-custom"));
      assert.ok(idx("my-custom") < idx("codex-acp"));
      assert.ok(idx("codex-acp") < idx("deepseek"));

      // Provider aliases resolve cleanly
      for (const alias of [
        "openrouter",
        "deepseek",
        "openai",
        "groq",
        "ollama",
        "lmstudio",
        "xai",
        "together",
        "mistral-api",
      ]) {
        assert.equal(findAgent(alias, resolved)?.id, alias);
      }
      assert.equal(findAgent("lm-studio", resolved)?.id, "lmstudio");
      assert.equal(findAgent("grok", resolved)?.id, "xai");
    } finally {
      if (prevPileHome === undefined) delete process.env.PILE_HOME;
      else process.env.PILE_HOME = prevPileHome;
      if (prevOpenRouterKey === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = prevOpenRouterKey;
      if (prevDeepSeekKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevDeepSeekKey;
      if (prevOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevOpenAiKey;
      if (prevGroqKey === undefined) delete process.env.GROQ_API_KEY;
      else process.env.GROQ_API_KEY = prevGroqKey;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("warns with index/shape on malformed agents.json, warns on alias shadowing, labels reg version vs npx download hint, includes repo URL on unavailable entries, and wraps win32 .cmd shims safely", () => {
    const dir = makeTempDir();
    const binDir = path.join(dir, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const warnings: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: unknown) => {
      warnings.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;

    try {
      const badTop = path.join(dir, "bad-top.json");
      writeJson(badTop, { nope: 1 });
      assert.deepEqual(loadCustomAgents(badTop), []);
      assert.ok(warnings.some((w) => w.includes("object{nope}")));

      const shadowPath = path.join(dir, "shadow.json");
      writeJson(shadowPath, [
        { id: "bad-entry" },
        { id: "claude", command: "/bin/echo" },
      ]);
      const loaded = loadCustomAgents(shadowPath);
      assert.equal(loaded.length, 1);
      assert.ok(warnings.some((w) => w.includes("index 0") && w.includes("object{id}")));
      assert.ok(warnings.some((w) => w.includes('shadows built-in alias for "claude-acp"')));

      writeExecutable(binDir, "vibe-acp");
      writeExecutable(binDir, "npx");
      const regPath = path.join(dir, "reg.json");
      writeJson(regPath, [
        { id: "mistral-vibe", name: "Mistral Vibe", version: "3.2.8" },
        {
          id: "codex-acp",
          name: "Codex",
          version: "0.1.0",
          distribution: { npx: { package: "@agentclientprotocol/codex-acp" } },
        },
        {
          id: "missing-agent",
          name: "Missing",
          repository: "https://github.com/example/missing-agent",
        },
      ]);
      const resolved = resolveAgents({
        registryPath: regPath,
        customConfigPath: path.join(dir, "none.json"),
        envPath: binDir,
      });
      assert.equal(resolved.find((a) => a.id === "mistral-vibe")?.version, "reg 3.2.8");
      assert.match(
        resolved.find((a) => a.id === "codex-acp")?.launchHint ?? "",
        /may download on first run/,
      );
      assert.match(
        resolved.find((a) => a.id === "missing-agent")?.launchHint ?? "",
        /https:\/\/github\.com\/example\/missing-agent/,
      );

      const winCmd = resolveSpawnCommand("C:\\tools\\agent.cmd", ["--acp"], "win32");
      assert.equal(winCmd.shell, false);
      assert.equal(winCmd.windowsVerbatimArguments, true);
      assert.deepEqual(winCmd.args, ["/d", "/s", "/c", '"C:\\tools\\agent.cmd --acp"']);
      const winInject = resolveSpawnCommand("C:\\tools\\agent.cmd", ["a&whoami"], "win32");
      assert.equal(winInject.windowsVerbatimArguments, true);
      assert.equal(winInject.args[3], '"C:\\tools\\agent.cmd "a&whoami""');

      const posix = resolveSpawnCommand("/usr/bin/agent", ["--acp"], "darwin");
      assert.equal(posix.shell, false);
      assert.equal(posix.command, "/usr/bin/agent");
      assert.deepEqual(posix.args, ["--acp"]);
    } finally {
      process.stderr.write = origWrite;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loads the real local ACP registry if present without throwing", (t) => {
    if (!fs.existsSync(DEFAULT_REGISTRY_PATH) && !fs.existsSync(T3_FALLBACK_REGISTRY_PATH)) {
      t.skip("local ACP registry cache not present");
      return;
    }
    const resolved = resolveAgents();
    assert.ok(Array.isArray(resolved));
  });
});
