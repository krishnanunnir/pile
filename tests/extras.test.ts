import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { loadSettings, saveSettings } from "../src/env/config.js";
import {
  appendPromptHistory,
  copyToClipboard,
  exportTranscriptMarkdown,
  loadPromptHistory,
  redactSecrets,
  runShellCommand,
} from "../src/env/extras.js";

function makeTempDir(prefix = "pile-extras-test-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMockStream(isTTY: boolean): {
  stream: NodeJS.WriteStream;
  chunks: string[];
} {
  const chunks: string[] = [];
  const stream = {
    isTTY,
    write(chunk: string | Uint8Array): boolean {
      chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    },
  } as unknown as NodeJS.WriteStream;
  return { stream, chunks };
}

describe("saveSettings / loadSettings", () => {
  it("merges partial patches, preserves unknown keys, trims values, deletes empty/undefined, and writes 0600 atomically", () => {
    const dir = makeTempDir();
    try {
      const settingsPath = path.join(dir, "nested", "settings.json");
      const home = path.dirname(settingsPath);
      fs.mkdirSync(home, { recursive: true });
      fs.writeFileSync(
        settingsPath,
        JSON.stringify({ defaultAgent: "claude-acp", customFlag: 42 }),
        "utf8",
      );

      const outPath = saveSettings({ defaultModel: "  gpt-4.1  ", theme: "nord" }, home);
      assert.equal(outPath, settingsPath);
      assert.deepEqual(loadSettings(home), {
        defaultAgent: "claude-acp",
        defaultModel: "gpt-4.1",
        theme: "nord",
      });

      const raw = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
      assert.equal(raw.customFlag, 42);
      assert.deepEqual(fs.readdirSync(home), ["settings.json"]);

      if (process.platform !== "win32") {
        const mode = fs.statSync(settingsPath).mode & 0o777;
        assert.equal(mode, 0o600);
      }

      saveSettings({ defaultModel: undefined, theme: "   " }, home);
      assert.deepEqual(loadSettings(home), { defaultAgent: "claude-acp" });

      // Refuses to overwrite malformed existing settings.json.
      fs.writeFileSync(settingsPath, "{broken json", "utf8");
      assert.throws(() => saveSettings({ theme: "minimal" }, home), /malformed/i);
      assert.equal(fs.readFileSync(settingsPath, "utf8"), "{broken json");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("prompt history", () => {
  it("persists entries, dedupes consecutive duplicates, skips empty/whitespace, and respects limit", () => {
    const dir = makeTempDir();
    try {
      assert.deepEqual(loadPromptHistory(dir), []);

      appendPromptHistory("", dir);
      appendPromptHistory("   \n\t  ", dir);
      appendPromptHistory("first prompt", dir);
      appendPromptHistory("first prompt", dir);
      appendPromptHistory("second prompt", dir);
      appendPromptHistory("first prompt", dir); // non-consecutive duplicate IS kept
      assert.deepEqual(loadPromptHistory(dir), [
        "first prompt",
        "second prompt",
        "first prompt",
      ]);

      appendPromptHistory("third prompt", dir, 2);
      assert.deepEqual(loadPromptHistory(dir, 10), ["first prompt", "third prompt"]);
      assert.deepEqual(loadPromptHistory(dir, 1), ["third prompt"]);
      assert.deepEqual(loadPromptHistory(dir, 0), []);
      assert.deepEqual(fs.readdirSync(dir), ["history.json"]);

      if (process.platform !== "win32") {
        const mode = fs.statSync(path.join(dir, "history.json")).mode & 0o777;
        assert.equal(mode, 0o600);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("caps individual entry length at 16 KiB without splitting UTF-8 codepoints", () => {
    const dir = makeTempDir();
    try {
      const longEmoji = "🚀".repeat(5_000); // 20,000 bytes
      appendPromptHistory(longEmoji, dir);
      const loaded = loadPromptHistory(dir);
      assert.equal(loaded.length, 1);
      assert.ok(Buffer.byteLength(loaded[0], "utf8") <= 16 * 1024);
      assert.equal(loaded[0].includes("\uFFFD"), false);
      assert.ok(loaded[0].startsWith("🚀"));
      assert.ok(loaded[0].endsWith("🚀"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("redacts secrets in redactSecrets and appendPromptHistory", () => {
    const dir = makeTempDir();
    try {
      const sample = [
        "openai=sk-1234567890abcdef",
        "gh=ghp_1234567890abcdef",
        "gho=gho_1234567890abcdef",
        "aws=AKIAIOSFODNN7EXAMPLE",
        "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload",
        "password=supersecret",
        "token=mysecrettoken",
        "api_key=mysecretapikey",
      ].join(" ");
      const redacted = redactSecrets(sample);
      assert.ok(!redacted.includes("sk-1234567890abcdef"));
      assert.ok(!redacted.includes("ghp_1234567890abcdef"));
      assert.ok(!redacted.includes("gho_1234567890abcdef"));
      assert.ok(!redacted.includes("AKIAIOSFODNN7EXAMPLE"));
      assert.ok(!redacted.includes("eyJhbGciOiJIUzI1NiJ9"));
      assert.ok(!redacted.includes("supersecret"));
      assert.ok(!redacted.includes("mysecrettoken"));
      assert.ok(!redacted.includes("mysecretapikey"));
      assert.ok(redacted.includes("[REDACTED]"));

      appendPromptHistory("use key sk-abcdefgh12345678 please", dir);
      const loaded = loadPromptHistory(dir);
      assert.deepEqual(loaded, ["use key [REDACTED] please"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ignores malformed or non-array history.json cleanly", () => {
    const dir = makeTempDir();
    try {
      fs.writeFileSync(path.join(dir, "history.json"), "{broken json", "utf8");
      assert.deepEqual(loadPromptHistory(dir), []);

      fs.writeFileSync(path.join(dir, "history.json"), JSON.stringify({ not: "array" }), "utf8");
      assert.deepEqual(loadPromptHistory(dir), []);

      appendPromptHistory("recovered", dir);
      assert.deepEqual(loadPromptHistory(dir), ["recovered"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("copyToClipboard", () => {
  it("falls back to OSC 52 on a TTY stream when native clipboard tools are unavailable", async () => {
    const emptyBin = makeTempDir("pile-empty-bin-");
    const prevPath = process.env.PATH;
    process.env.PATH = emptyBin;
    try {
      const { stream, chunks } = makeMockStream(true);
      const mode = await copyToClipboard("hello clipboard", stream);
      assert.equal(mode, "osc52");
      const expectedB64 = Buffer.from("hello clipboard", "utf8").toString("base64");
      assert.equal(chunks.join(""), `\x1b]52;c;${expectedB64}\x07`);
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      fs.rmSync(emptyBin, { recursive: true, force: true });
    }
  });

  it("returns none for non-TTY stream or oversized OSC 52 payload without throwing", async () => {
    const emptyBin = makeTempDir("pile-empty-bin-");
    const prevPath = process.env.PATH;
    process.env.PATH = emptyBin;
    try {
      const nonTty = makeMockStream(false);
      assert.equal(await copyToClipboard("secret", nonTty.stream), "none");
      assert.equal(nonTty.chunks.length, 0);

      const tty = makeMockStream(true);
      const huge = "x".repeat(90 * 1024); // > 100 KB when base64-encoded
      assert.equal(await copyToClipboard(huge, tty.stream), "none");
      assert.equal(tty.chunks.length, 0);

      const throwingStream = {
        isTTY: true,
        write() {
          throw new Error("broken pipe");
        },
      } as unknown as NodeJS.WriteStream;
      assert.equal(await copyToClipboard("hi", throwingStream), "none");
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      fs.rmSync(emptyBin, { recursive: true, force: true });
    }
  });
});

describe("exportTranscriptMarkdown", () => {
  it("writes a default timestamped markdown transcript inside cwd with metadata and fenced tool blocks", () => {
    const cwd = makeTempDir();
    try {
      const outPath = exportTranscriptMarkdown({
        title: "Debug Session",
        agentName: "OpenAI",
        model: "gpt-4.1",
        cwd,
        entries: [
          { role: "user", text: "Check the logs" },
          { role: "tool", text: "```sh\necho hi\n```" },
          { role: "tool", text: "run: echo hi", detail: "```sh\necho hi\n```", fence: "sh" },
          { role: "assistant", text: "Everything looks healthy." },
          { role: "note", text: "Line one\nLine two" },
        ],
      });

      assert.equal(path.dirname(outPath), cwd);
      assert.match(path.basename(outPath), /^pile-session-\d{8}-\d{6}\.md$/);

      const md = fs.readFileSync(outPath, "utf8");
      assert.match(md, /^# Debug Session/m);
      assert.match(md, /- \*\*Agent:\*\* OpenAI/);
      assert.match(md, /- \*\*Model:\*\* gpt-4\.1/);
      assert.match(md, /## User\n\nCheck the logs/);
      assert.match(md, /## Tool\n\n````\n```sh\necho hi\n```\n````/);
      assert.match(md, /## Tool\n\nrun: echo hi\n\n````sh\n```sh\necho hi\n```\n````/);
      assert.match(md, /## Assistant\n\nEverything looks healthy\./);
      assert.match(md, /> \*\*Note\*\*\n>\n> Line one\n> Line two/);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("allows relative subdirectory outPath and rejects path traversal or symlink escape outside cwd", () => {
    const base = makeTempDir();
    const cwd = path.join(base, "work");
    const outside = path.join(base, "outside");
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    try {
      const nested = exportTranscriptMarkdown({
        agentName: "DeepSeek",
        cwd,
        outPath: "exports/session.md",
        entries: [{ role: "user", text: "hi" }],
      });
      assert.equal(nested, path.join(cwd, "exports", "session.md"));
      assert.ok(fs.existsSync(nested));

      assert.throws(() =>
        exportTranscriptMarkdown({
          agentName: "DeepSeek",
          cwd,
          outPath: "../outside/escape.md",
          entries: [],
        }),
      );
      assert.throws(() =>
        exportTranscriptMarkdown({
          agentName: "DeepSeek",
          cwd,
          outPath: path.join(outside, "abs.md"),
          entries: [],
        }),
      );
      assert.throws(() =>
        exportTranscriptMarkdown({
          agentName: "DeepSeek",
          cwd,
          outPath: ".",
          entries: [],
        }),
      );

      if (process.platform !== "win32") {
        fs.symlinkSync(outside, path.join(cwd, "escape-link"));
        assert.throws(() =>
          exportTranscriptMarkdown({
            agentName: "DeepSeek",
            cwd,
            outPath: "escape-link/via-symlink.md",
            entries: [],
          }),
        );
      }
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("runShellCommand", () => {
  it("captures stdout, stderr, and non-zero exit codes without rejecting", async () => {
    const cwd = makeTempDir();
    try {
      const ok = await runShellCommand("printf 'out'; printf 'err' >&2", { cwd });
      assert.equal(ok.exitCode, 0);
      assert.equal(ok.stdout, "out");
      assert.equal(ok.stderr, "err");
      assert.equal(ok.truncated, false);
      assert.equal(ok.timedOut, false);
      assert.equal(ok.aborted, false);

      const fail = await runShellCommand("printf 'oops' >&2; exit 7", { cwd });
      assert.equal(fail.exitCode, 7);
      assert.equal(fail.stderr, "oops");
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("strips secret environment variables from the child process", async () => {
    const cwd = makeTempDir();
    const injected: Record<string, string> = {
      AWS_SECRET_ACCESS_KEY: "aws-secret",
      ANTHROPIC_API_KEY: "ant-secret",
      OPENAI_API_KEY: "oai-secret",
      MISTRAL_API_KEY: "mis-secret",
      GEMINI_API_KEY: "gem-secret",
      GITHUB_TOKEN: "gh-secret",
      GH_TOKEN: "gh2-secret",
      NPM_TOKEN: "npm-secret",
      SSH_AUTH_SOCK: "/tmp/ssh-secret",
      SAFE_PILE_TEST_VAR: "visible-ok",
    };
    const prev = new Map<string, string | undefined>();
    for (const [k, v] of Object.entries(injected)) {
      prev.set(k, process.env[k]);
      process.env[k] = v;
    }
    try {
      const res = await runShellCommand("env", { cwd });
      assert.equal(res.exitCode, 0);
      assert.match(res.stdout, /SAFE_PILE_TEST_VAR=visible-ok/);
      for (const secretKey of Object.keys(injected)) {
        if (secretKey === "SAFE_PILE_TEST_VAR") continue;
        assert.equal(
          res.stdout.includes(`${secretKey}=`),
          false,
          `expected ${secretKey} to be stripped`,
        );
      }
    } finally {
      for (const [k, v] of prev.entries()) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("caps combined stdout+stderr output at maxBytes and flags truncated", async () => {
    const cwd = makeTempDir();
    try {
      const res = await runShellCommand(
        "printf '%0.sA' $(seq 1 100); printf '%0.sB' $(seq 1 100) >&2",
        { cwd, maxBytes: 120 },
      );
      assert.equal(res.exitCode, 0);
      assert.equal(res.truncated, true);
      const total = Buffer.byteLength(res.stdout, "utf8") + Buffer.byteLength(res.stderr, "utf8");
      assert.equal(total, 120);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("enforces timeoutMs and kills subprocesses", async () => {
    const cwd = makeTempDir();
    try {
      const start = Date.now();
      const res = await runShellCommand("sleep 10", { cwd, timeoutMs: 150 });
      const elapsed = Date.now() - start;
      assert.equal(res.timedOut, true);
      assert.equal(res.aborted, false);
      assert.ok(elapsed < 5_000, `timeout took too long: ${elapsed}ms`);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("handles AbortSignal both before start and mid-execution", async () => {
    const cwd = makeTempDir();
    try {
      const preAborted = new AbortController();
      preAborted.abort();
      const immediate = await runShellCommand("echo should-not-run", {
        cwd,
        signal: preAborted.signal,
      });
      assert.equal(immediate.aborted, true);
      assert.equal(immediate.stdout, "");

      const controller = new AbortController();
      const promise = runShellCommand("sleep 10", { cwd, signal: controller.signal });
      setTimeout(() => controller.abort(), 120);
      const res = await promise;
      assert.equal(res.aborted, true);
      assert.equal(res.timedOut, false);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("blocks interactive commands and omits binary output", async () => {
    const cwd = makeTempDir();
    try {
      for (const cmd of ["vim", "nvim src/app.ts", "less README.md", "top", "htop", "nano", "emacs", "man git", "ssh user@host"]) {
        const res = await runShellCommand(cmd, { cwd });
        assert.equal(res.exitCode, 1, `expected ${cmd} to be rejected`);
        assert.match(res.stderr, /non-interactive/i);
      }

      // ssh with remote command is allowed to proceed (we test detection using a fake command that fails fast or exits).
      const bin = await runShellCommand("printf 'a\\0b\\0c'", { cwd });
      assert.equal(bin.stdout, "(binary output omitted)");
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
