import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import type { PermissionRequestEvent, ThemeFns, ToolCallState } from "../src/types.js";
import {
  BUILTIN_COMMANDS,
  matchSlashCommands,
  parseSlashCommand,
} from "../src/tui/commands.js";
import { FooterBar, getGitStatus, renderFooterLine } from "../src/tui/footer.js";
import {
  formatDuration,
  renderDiffLines,
  renderPermissionPrompt,
  renderToolLine,
  summarizeToolCall,
} from "../src/tui/tool-view.js";

const identityTheme: ThemeFns = {
  name: "plain",
  palette: {
    name: "plain",
    accent: "#7aa2f7",
    muted: "#9aa5ce",
    dim: "#565f89",
    text: "#c0caf5",
    success: "#9ece6a",
    warning: "#e0af68",
    error: "#f7768e",
    border: "#3b4261",
    diffAdd: "#9ece6a",
    diffRemove: "#f7768e",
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

function makeTool(overrides: Partial<ToolCallState> = {}): ToolCallState {
  return {
    toolCallId: "t1",
    title: "Read file",
    name: "read_file",
    kind: "read",
    status: "completed",
    content: [],
    locations: [{ path: "/repo/src/tui/app.ts", line: 42 }],
    startedAt: 1000,
    finishedAt: 1420,
    ...overrides,
  };
}

describe("tool-view: formatDuration", () => {
  it("formats sub-second, seconds, and minutes", () => {
    assert.equal(formatDuration(0), "0ms");
    assert.equal(formatDuration(-50), "0ms");
    assert.equal(formatDuration(420), "420ms");
    assert.equal(formatDuration(999), "999ms");
    assert.equal(formatDuration(1000), "1.0s");
    assert.equal(formatDuration(1240), "1.2s");
    assert.equal(formatDuration(59900), "59.9s");
    assert.equal(formatDuration(60000), "1m 00s");
    assert.equal(formatDuration(65000), "1m 05s");
    assert.equal(formatDuration(125400), "2m 05s");
  });
});

describe("tool-view: summarizeToolCall", () => {
  it("summarizes read, edit, run, failed, and pending tool calls", () => {
    const read = summarizeToolCall(makeTool());
    assert.equal(read.verb, "read");
    assert.equal(read.statusGlyph, "✓");
    assert.ok(read.target.includes("src/tui/app.ts:42"));

    const failed = summarizeToolCall(
      makeTool({
        kind: "execute",
        name: "bash",
        title: "Run tests",
        locations: [],
        rawInput: { command: "npm test\n--watch" },
        status: "failed",
      }),
    );
    assert.equal(failed.verb, "run");
    assert.equal(failed.statusGlyph, "✗");
    assert.equal(failed.target, "npm test --watch");

    const pending = summarizeToolCall(makeTool({ status: "pending" }));
    assert.equal(pending.statusGlyph, "○");

    const running = summarizeToolCall(makeTool({ status: "in_progress" }));
    assert.equal(running.statusGlyph, "⋯");
  });
});

describe("tool-view: renderDiffLines", () => {
  it("renders inline unified diff lines with additions, removals, and truncation", () => {
    const oldText = "line1\nline2\nline3\nline4\nline5";
    const newText = "line1\nline2-updated\nline3\nline4\nline5\nline6";
    const lines = renderDiffLines(oldText, newText, identityTheme, 80, 16);
    const plain = lines.map((l) => stripTerminalSequences(l));
    assert.ok(plain.some((l) => l.includes("- line2")));
    assert.ok(plain.some((l) => l.includes("+ line2-updated")));
    assert.ok(plain.some((l) => l.includes("+ line6")));
    for (const l of lines) {
      assert.ok(visibleWidth(l) <= 80);
    }
  });

  it("renders new file additions and caps maxLines within width", () => {
    const newText = Array.from({ length: 20 }, (_, i) => `added line ${i + 1} with extra text`).join("\n");
    const lines = renderDiffLines(null, newText, identityTheme, 32, 6);
    assert.equal(lines.length, 6);
    assert.ok(stripTerminalSequences(lines[5]).includes("more diff lines"));
    for (const l of lines) {
      assert.ok(visibleWidth(l) <= 32, `line too wide: ${visibleWidth(l)} > 32`);
    }
  });
});

describe("tool-view: renderToolLine", () => {
  it("keeps succeeded non-diff tool call to a single compact line until expanded", () => {
    const tool = makeTool({
      content: [
        { type: "content", content: { type: "text", text: "secret detail 1\nsecret detail 2" } },
      ],
    });
    const collapsed = renderToolLine(tool, identityTheme, 80, false);
    assert.equal(collapsed.length, 1);
    const plain = stripTerminalSequences(collapsed[0]);
    assert.ok(plain.includes("▸ read"));
    assert.ok(plain.includes("✓"));
    assert.ok(plain.includes("420ms"));
    assert.ok(visibleWidth(collapsed[0]) <= 80);

    const expanded = renderToolLine(tool, identityTheme, 80, true);
    assert.ok(expanded.length >= 3);
    assert.ok(stripTerminalSequences(expanded[0]).includes("▾ read"));
    assert.ok(expanded.some((l) => stripTerminalSequences(l).includes("secret detail 1")));
    for (const l of expanded) {
      assert.ok(visibleWidth(l) <= 80);
    }
  });

  it("shows tail lines on failure even when collapsed", () => {
    const tool = makeTool({
      kind: "execute",
      status: "failed",
      locations: [],
      title: "Run build",
      content: [
        {
          type: "content",
          content: { type: "text", text: "line1\nline2\nline3\nline4\nline5\nerror: boom" },
        },
      ],
    });
    const collapsed = renderToolLine(tool, identityTheme, 60, false);
    assert.ok(collapsed.length > 1);
    const joined = collapsed.map((l) => stripTerminalSequences(l)).join("\n");
    assert.ok(joined.includes("error: boom"));
    assert.ok(joined.includes("earlier lines"));
    for (const l of collapsed) {
      assert.ok(visibleWidth(l) <= 60);
    }
  });

  it("shows inline diff preview for diff content", () => {
    const tool = makeTool({
      kind: "edit",
      title: "Edit file",
      content: [
        { type: "diff", path: "/repo/src/a.ts", oldText: "const a = 1;", newText: "const a = 2;" },
      ],
    });
    const lines = renderToolLine(tool, identityTheme, 70, false);
    assert.ok(lines.length >= 3);
    const joined = lines.map((l) => stripTerminalSequences(l)).join("\n");
    assert.ok(joined.includes("- const a = 1;"));
    assert.ok(joined.includes("+ const a = 2;"));
    for (const l of lines) {
      assert.ok(visibleWidth(l) <= 70);
    }
  });
});

describe("tool-view: renderPermissionPrompt", () => {
  it("renders numbered options with highlighted selection and stays within width", () => {
    const req: PermissionRequestEvent = {
      id: "perm-1",
      sessionId: "s1",
      title: "Allow running rm -rf build?",
      kind: "execute",
      locations: [{ path: "/repo/build" }],
      options: [
        { optionId: "allow1", name: "Allow once", kind: "allow_once" },
        { optionId: "allowAll", name: "Allow always", kind: "allow_always" },
        { optionId: "deny1", name: "Reject", kind: "reject_once" },
      ],
      resolve: () => {},
    };
    const lines = renderPermissionPrompt(req, 1, identityTheme, 64);
    const plain = lines.map((l) => stripTerminalSequences(l)).join("\n");
    assert.ok(plain.includes("Permission (execute)"));
    assert.ok(plain.includes("Allow running rm -rf build?"));
    assert.ok(plain.includes("▸ 2. Allow always"));
    assert.ok(plain.includes("y allow"));
    for (const l of lines) {
      assert.ok(visibleWidth(l) <= 64, `width ${visibleWidth(l)} > 64: ${stripTerminalSequences(l)}`);
    }

    const narrow = renderPermissionPrompt(req, 0, identityTheme, 32);
    for (const l of narrow) {
      assert.ok(visibleWidth(l) <= 32, `narrow width ${visibleWidth(l)} > 32`);
    }
  });
});

describe("footer: renderFooterLine & git status", () => {
  const fullInfo = {
    cwd: "/Users/dev/projects/pi-lite",
    branch: "feat/compact-tui",
    dirty: true,
    agentId: "mistral-vibe",
    model: "devstral-small-latest",
    thinking: "medium",
    usedTokens: 42_000,
    maxTokens: 100_000,
    costAmount: 0.04,
    costCurrency: "USD",
  };

  it("includes all segments at wide width and gracefully drops segments on narrow widths", () => {
    const wide = renderFooterLine(fullInfo, identityTheme, 160);
    const widePlain = stripTerminalSequences(wide);
    assert.ok(widePlain.includes("pi-lite"));
    assert.ok(widePlain.includes("feat/compact-tui*"));
    assert.ok(widePlain.includes("mistral-vibe/devstral-small-latest"));
    assert.ok(widePlain.includes("medium"));
    assert.ok(widePlain.includes("ctx 42%"));
    assert.ok(widePlain.includes("$0.04"));
    assert.ok(visibleWidth(wide) <= 160);

    for (const w of [160, 120, 90, 70, 55, 45, 40, 20, 10]) {
      const rendered = renderFooterLine(fullInfo, identityTheme, w);
      assert.ok(visibleWidth(rendered) <= w, `footer exceeded width ${w}: ${visibleWidth(rendered)}`);
    }

    const narrow40 = stripTerminalSequences(renderFooterLine(fullInfo, identityTheme, 40));
    assert.ok(narrow40.includes("pi-lite"));
    assert.ok(!narrow40.includes("$0.04"));
    assert.ok(!narrow40.includes("ctx 42%"));
  });

  it("reads git branch and dirty state safely", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lite-git-test-"));
    try {
      const nonGit = getGitStatus(tmp);
      assert.equal(nonGit.branch, undefined);
      assert.equal(nonGit.dirty, false);

      execFileSync("git", ["init", "-b", "main"], { cwd: tmp, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tmp, stdio: "ignore" });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: tmp, stdio: "ignore" });
      fs.writeFileSync(path.join(tmp, "a.txt"), "hello\n");
      const dirty = getGitStatus(tmp);
      assert.equal(dirty.branch, "main");
      assert.equal(dirty.dirty, true);

      execFileSync("git", ["add", "."], { cwd: tmp, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "init"], { cwd: tmp, stdio: "ignore" });
      const clean = getGitStatus(tmp);
      assert.equal(clean.branch, "main");
      assert.equal(clean.dirty, false);

      const bar = new FooterBar({ cwd: tmp, dirty: false, agentId: "vibe" }, identityTheme);
      const rendered = bar.render(80);
      assert.equal(rendered.length, 1);
      assert.ok(stripTerminalSequences(rendered[0]).includes("main"));
      assert.ok(visibleWidth(rendered[0]) <= 80);
      bar.dispose();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("commands: parseSlashCommand & matchSlashCommands", () => {
  it("parses valid slash commands and ignores plain text or paths", () => {
    assert.deepEqual(parseSlashCommand("/help"), { name: "help", args: "" });
    assert.deepEqual(parseSlashCommand("/model  gpt-5-mini  "), { name: "model", args: "gpt-5-mini" });
    assert.deepEqual(parseSlashCommand("/CONFIG thinking high"), { name: "config", args: "thinking high" });
    assert.equal(parseSlashCommand("hello world"), null);
    assert.equal(parseSlashCommand("/"), null);
    assert.equal(parseSlashCommand("/usr/local/bin"), null);
    assert.equal(parseSlashCommand("//comment"), null);
  });

  it("includes required builtin commands and merges ACP availableCommands", () => {
    const names = new Set(BUILTIN_COMMANDS.map((c) => c.name));
    for (const required of [
      "help",
      "agent",
      "agents",
      "model",
      "mode",
      "config",
      "sessions",
      "resume",
      "new",
      "rename",
      "theme",
      "skills",
      "tools",
      "expand",
      "collapse",
      "clear",
      "quit",
    ]) {
      assert.ok(names.has(required), `missing builtin command /${required}`);
    }

    const extra = [
      { name: "create_plan", description: "Plan work", input: { hint: "<goal>" } },
      { name: "help", description: "Duplicate should lose to builtin" },
    ];
    const all = matchSlashCommands("", extra);
    assert.equal(all.filter((c) => c.name === "help").length, 1);
    assert.equal(all.find((c) => c.name === "help")?.description, "Show available commands and shortcuts");
    const plan = all.find((c) => c.name === "create_plan");
    assert.ok(plan);
    assert.equal(plan?.hint, "<goal>");

    const prefixed = matchSlashCommands("/ex", extra);
    assert.equal(prefixed[0]?.name, "expand");

    const agentMatched = matchSlashCommands("plan", extra);
    assert.ok(agentMatched.some((c) => c.name === "create_plan"));
  });
});
