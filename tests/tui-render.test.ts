import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { stripTerminalSequences, visibleWidth } from "../src/tui/ansi.js";
import type { PermissionRequestEvent, ThemeFns, ToolCallState } from "../src/types.js";
import {
  BUILTIN_COMMANDS,
  commandRequiresArg,
  matchSlashCommands,
  parseSlashCommand,
} from "../src/tui/commands.js";
import { FooterBar, getGitStatus, getGitStatusAsync, renderFooterLine } from "../src/tui/footer.js";
import {
  formatDuration,
  renderDiffLines,
  renderPermissionPrompt,
  renderToolLine,
  sanitizeTerminalText,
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
    assert.equal(formatDuration(Number.NaN), "0ms");
    assert.equal(formatDuration(Number.NEGATIVE_INFINITY), "0ms");
    assert.equal(formatDuration(Number.POSITIVE_INFINITY), "0ms");
    assert.equal(formatDuration(420), "420ms");
    assert.equal(formatDuration(999), "999ms");
    assert.equal(formatDuration(999.6), "1.0s");
    assert.equal(formatDuration(1000), "1.0s");
    assert.equal(formatDuration(1240), "1.2s");
    assert.equal(formatDuration(59900), "59.9s");
    assert.equal(formatDuration(59999), "1m 00s");
    assert.equal(formatDuration(60000), "1m 00s");
    assert.equal(formatDuration(65000), "1m 05s");
    assert.equal(formatDuration(125400), "2m 05s");
  });
});

describe("tool-view: sanitizeTerminalText", () => {
  it("strips CSI, OSC, DCS, APC, PM, SOS, C1, BEL, and normalizes CR/tabs", () => {
    const hostile =
      "ok\x1b[31mred\x1b[0m" +
      "\x1b]52;c;ZGVhZGJlZWY=\x07" +
      "\x1b]0;title\x1b\\" +
      "\x1bP1;2qDCSBODY\x1b\\" +
      "\x1b_APCBODY\x1b\\" +
      "\x1b^PMBODY\x1b\\" +
      "\x1bXSOSBODY\x1b\\" +
      "\x9b2J" +
      "\x9d52;c;abc\x9c" +
      "\x07\x08\r\nline2\tindented\rline3";

    const multi = sanitizeTerminalText(hostile, { multiline: true });
    assert.equal(multi, "okred\nline2  indented\nline3");

    const single = sanitizeTerminalText(hostile, { multiline: false });
    assert.equal(single, "okred line2 indented line3");
    assert.ok(!/[\x00-\x1f\x7f-\x9f]/.test(single));

    // Bidi override characters must be stripped too.
    assert.equal(sanitizeTerminalText("a\u202eb\u2066c", { multiline: false }), "abc");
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
    assert.equal(running.statusGlyph, "⠋");

    const cancelled = summarizeToolCall(
      makeTool({ status: "cancelled" as ToolCallState["status"] }),
    );
    assert.equal(cancelled.statusGlyph, "⊘");
  });

  it("prefers tool.title (or file count) over locations[0].path for multi-file edits", () => {
    const multiWithTitle = summarizeToolCall(
      makeTool({
        kind: "edit",
        title: "3 files",
        locations: [
          { path: "/repo/a.ts" },
          { path: "/repo/b.ts" },
          { path: "/repo/c.ts" },
        ],
      }),
    );
    assert.equal(multiWithTitle.target, "3 files");

    const multiNoTitle = summarizeToolCall(
      makeTool({
        kind: "edit",
        title: "",
        name: "",
        locations: [{ path: "/repo/a.ts" }, { path: "/repo/b.ts" }],
      }),
    );
    assert.equal(multiNoTitle.target, "2 files");
  });

  it("prefers pattern/query for search and supports dir key for list_files", () => {
    const search = summarizeToolCall(
      makeTool({
        kind: "search",
        name: "grep",
        title: "Search files",
        locations: [{ path: "/repo/src/tui" }],
        rawInput: { pattern: "FooterBar", path: "/repo/src/tui" },
      }),
    );
    assert.equal(search.verb, "search");
    assert.ok(search.target.includes("FooterBar"));

    const listDir = summarizeToolCall(
      makeTool({
        kind: "search",
        name: "list_files",
        title: "List",
        locations: [],
        rawInput: { dir: "/repo/src/env" },
      }),
    );
    assert.equal(listDir.verb, "search");
    assert.ok(listDir.target.includes("src/env"));
  });

  it("handles regex metacharacters in tool.name without throwing", () => {
    for (const name of ["a(b", "[foo", "a+b*c?", "ns\\tool", "end$"]) {
      const summary = summarizeToolCall(
        makeTool({
          kind: undefined,
          name,
          title: `${name} target-value`,
          locations: [],
          rawInput: undefined,
        }),
      );
      assert.equal(typeof summary.verb, "string");
      assert.equal(typeof summary.target, "string");
    }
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

  it("produces minimal diff for 201-line file with a single-line edit", () => {
    const oldLines = Array.from({ length: 201 }, (_, i) => `line ${i + 1}`);
    const newLines = [...oldLines];
    newLines.splice(100, 0, "inserted line");
    const lines = renderDiffLines(oldLines.join("\n"), newLines.join("\n"), identityTheme, 80, 16);
    const plain = lines.map((l) => stripTerminalSequences(l));
    assert.ok(plain.some((l) => l.includes("+ inserted line")));
    // Shifted lines after line 100 must NOT be rendered as del+add.
    assert.ok(!plain.some((l) => l.startsWith("  - ")));
    assert.ok(plain.filter((l) => l.startsWith("  + ")).length === 1);
  });

  it("normalizes standalone CR and strips escape sequences in diffs and tool output", () => {
    const diff = renderDiffLines(
      "a\rb\x1b]52;c;evil\x07",
      "a\rc\x1b[2J\x9b31m",
      identityTheme,
      80,
      16,
    );
    for (const l of diff) {
      const plain = stripTerminalSequences(l);
      assert.ok(!plain.includes("\r"));
      assert.ok(!/[\x00-\x1f\x7f-\x9f]/.test(plain));
      assert.ok(!l.includes("52;c;evil"));
      assert.ok(!l.includes("\x1b[2J"));
    }
    const plainDiff = diff.map((l) => stripTerminalSequences(l));
    assert.ok(plainDiff.some((l) => l.includes("- b")));
    assert.ok(plainDiff.some((l) => l.includes("+ c")));

    const tool = makeTool({
      kind: "execute",
      status: "failed",
      title: "Run\x1b]52;c;x\x07\nbad",
      locations: [],
      content: [
        {
          type: "content",
          content: { type: "text", text: "out\x1bPabc\x1b\\\x9b2J\rboom" },
        },
      ],
    });
    const rendered = renderToolLine(tool, identityTheme, 80, true);
    for (const l of rendered) {
      assert.ok(!l.includes("DCS"));
      assert.ok(!l.includes("52;c;x"));
      assert.ok(!l.includes("\x1b[2J"));
      assert.ok(!l.includes("\x9b"));
      assert.ok(!stripTerminalSequences(l).includes("\r"));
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
    assert.ok(plain.includes("✓ read"));
    assert.ok(plain.includes("420ms"));
    assert.ok(visibleWidth(collapsed[0]) <= 80);

    const expanded = renderToolLine(tool, identityTheme, 80, true);
    assert.ok(expanded.length >= 3);
    assert.ok(stripTerminalSequences(expanded[0]).includes("✓ read"));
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
          content: { type: "text", text: "line1\nline2\nline3\nline4\nline5\nline6\nerror: boom" },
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

  it("colors unified diff text inside type:'content' blocks with Ctrl+O truncation hint", () => {
    const diffText = [
      "@@ -1,3 +1,9 @@",
      " ctx line",
      "-removed line",
      "+added line 1",
      "+added line 2",
      "+added line 3",
      "+added line 4",
      "+added line 5",
      "+added line 6",
      "+added line 7",
    ].join("\n");
    const tool = makeTool({
      kind: "edit",
      title: "Patch file",
      content: [{ type: "content", content: { type: "text", text: diffText } }],
    });
    const collapsed = renderToolLine(tool, identityTheme, 80, false);
    assert.ok(collapsed.some((l) => l.includes("\x1b[31m  - removed line\x1b[0m")));
    assert.ok(collapsed.some((l) => l.includes("\x1b[32m  + added line 1\x1b[0m")));
    assert.ok(collapsed.some((l) => stripTerminalSequences(l).includes("(Ctrl+O)")));
    for (const l of collapsed) {
      assert.ok(visibleWidth(l) <= 80);
    }
    const expanded = renderToolLine(tool, identityTheme, 80, true);
    assert.ok(expanded.some((l) => stripTerminalSequences(l).includes("added line 7")));
  });

  it("shows error tail when failed & expanded, colors ---/+++ inside hunk, splits diff budget evenly, and skips diff detection on failure", () => {
    const manyLines = Array.from({ length: 30 }, (_, i) => `err line ${i + 1}`).join("\n");
    const failedExpanded = renderToolLine(
      makeTool({
        kind: "execute",
        status: "failed",
        locations: [],
        content: [{ type: "content", content: { type: "text", text: manyLines } }],
      }),
      identityTheme,
      80,
      true,
    );
    const failedPlain = failedExpanded.map((l) => stripTerminalSequences(l)).join("\n");
    assert.ok(failedPlain.includes("6 earlier lines"));
    assert.ok(failedPlain.includes("err line 30"));
    assert.ok(!failedPlain.includes("err line 1\n"));

    // --- / +++ inside a hunk must be colored as remove/add, not dim headers.
    const hunkDiff = [
      "diff --git a/f.md b/f.md",
      "--- a/f.md",
      "+++ b/f.md",
      "@@ -1,2 +1,2 @@",
      "--- old rule",
      "+++ new rule",
    ].join("\n");
    const hunkLines = renderToolLine(
      makeTool({
        kind: "edit",
        content: [{ type: "content", content: { type: "text", text: hunkDiff } }],
      }),
      identityTheme,
      80,
      true,
    );
    assert.ok(hunkLines.some((l) => l.includes("\x1b[31m  - -- old rule\x1b[0m")));
    assert.ok(hunkLines.some((l) => l.includes("\x1b[32m  + ++ new rule\x1b[0m")));

    // Collapsed diff splits budget evenly between - and +.
    const oldBig = Array.from({ length: 10 }, (_, i) => `old ${i + 1}`).join("\n");
    const newBig = Array.from({ length: 10 }, (_, i) => `new ${i + 1}`).join("\n");
    const split = renderDiffLines(oldBig, newBig, identityTheme, 80, 8, true);
    const splitPlain = split.map((l) => stripTerminalSequences(l));
    assert.ok(splitPlain.some((l) => l.includes("  - old 1")));
    assert.ok(splitPlain.some((l) => l.includes("  + new 1")));
    assert.ok(splitPlain[splitPlain.length - 1].includes("(Ctrl+O)"));
  });

  it("caps right-aligned duration at column 100 and truncates path targets from start", () => {
    const wide = renderToolLine(makeTool(), identityTheme, 200, false);
    assert.equal(visibleWidth(wide[0]), 100);

    const longPath = makeTool({
      locations: [{ path: "/very/deep/nested/directory/structure/PermissionDialog.tsx" }],
    });
    const narrow = renderToolLine(longPath, identityTheme, 42, false);
    const plain = stripTerminalSequences(narrow[0]);
    assert.ok(plain.includes("PermissionDialog.tsx"));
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
    // Wide width puts options on one row; narrow wraps them onto separate rows
    const wide = renderPermissionPrompt(req, 1, identityTheme, 100);
    assert.ok(wide.length < narrow.length, "expected wide permission card to use single-row options");

    // Very narrow widths (< 14) must preserve right borders and never exceed width.
    for (const w of [13, 12, 10, 6, 4, 3, 2, 1]) {
      const tiny = renderPermissionPrompt(req, 0, identityTheme, w);
      for (const l of tiny) {
        const plain = stripTerminalSequences(l);
        assert.ok(visibleWidth(l) <= w, `tiny width ${w}: got ${visibleWidth(l)} (${plain})`);
        if (w >= 4) {
          assert.ok(
            plain.endsWith("╮") || plain.endsWith("│") || plain.endsWith("╯"),
            `missing right border at width ${w}: ${JSON.stringify(plain)}`,
          );
        }
      }
    }

    // Queue indicator + sanitization of embedded newlines and escape sequences
    const hostileReq: PermissionRequestEvent = {
      id: "perm-2",
      sessionId: "s1",
      title: "Run\nfake row\x1b[2J",
      kind: "exec\nute\x07",
      locations: [{ path: "/repo/a\nb\x1b]0;hi\x07" }],
      options: [
        {
          optionId: "o1",
          name: "Allow\nline2",
          kind: "allow\n_once" as PermissionRequestEvent["options"][number]["kind"],
        },
      ],
      resolve: () => {},
    };
    const queued = renderPermissionPrompt(hostileReq, 0, identityTheme, 60, 3);
    const queuedPlain = queued.map((l) => stripTerminalSequences(l));
    assert.ok(queuedPlain[0].includes("[1/3]"));
    // Exactly 1 top + 1 title + 1 location + 1 option + 1 footer + 1 bottom = 6 rows (no split rows!)
    assert.equal(queuedPlain.length, 6);
    for (const l of queued) {
      assert.ok(!l.includes("\x1b[2J"));
      assert.ok(!l.includes("\x07"));
      assert.ok(!stripTerminalSequences(l).includes("\r"));
    }

    // Caps width at 100, wraps long title, shows up to 6 locations + "+N more".
    const manyLocsReq: PermissionRequestEvent = {
      id: "perm-3",
      sessionId: "s1",
      title: `Allow running ${"very-long-command-arg ".repeat(8)}`,
      kind: "execute",
      locations: Array.from({ length: 8 }, (_, i) => ({ path: `/repo/src/file-${i + 1}.ts` })),
      options: [{ optionId: "o1", name: "Allow once", kind: "allow_once" }],
      resolve: () => {},
    };
    const capped = renderPermissionPrompt(manyLocsReq, 0, identityTheme, 150);
    const cappedPlain = capped.map((l) => stripTerminalSequences(l));
    for (const l of capped) {
      assert.ok(visibleWidth(l) <= 100);
    }
    assert.ok(cappedPlain.some((l) => l.includes("/repo/src/file-6.ts")));
    assert.ok(!cappedPlain.some((l) => l.includes("/repo/src/file-7.ts")));
    assert.ok(cappedPlain.some((l) => l.includes("+2 more")));
  });
});

describe("footer: renderFooterLine & git status", () => {
  const fullInfo = {
    cwd: "/Users/dev/projects/pile",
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
    assert.ok(widePlain.includes("● ready"));
    assert.ok(widePlain.includes("pile"));
    assert.ok(widePlain.includes("feat/compact-tui*"));
    assert.ok(widePlain.includes("mistral-vibe/devstral-small-latest"));
    assert.ok(widePlain.includes("medium"));
    assert.ok(widePlain.includes("ctx 42%"));
    assert.ok(widePlain.includes("$0.04"));
    assert.ok(visibleWidth(wide) <= 160);

    const busyPlain = stripTerminalSequences(
      renderFooterLine({ ...fullInfo, busy: true }, identityTheme, 160),
    );
    assert.ok(busyPlain.includes("⠋ busy"));

    const busyElapsedPlain = stripTerminalSequences(
      renderFooterLine({ ...fullInfo, busy: true, elapsedMs: 4200 }, identityTheme, 160),
    );
    assert.ok(busyElapsedPlain.includes("⠋ 4.2s"));
    assert.ok(widePlain.includes("Ctrl+O · /help"));

    const warnCtx = renderFooterLine({ ...fullInfo, usedTokens: 78_000 }, identityTheme, 160);
    assert.ok(warnCtx.includes("\x1b[33mctx 78%\x1b[0m"));

    const errCtx = renderFooterLine({ ...fullInfo, usedTokens: 92_000 }, identityTheme, 160);
    assert.ok(errCtx.includes("\x1b[31mctx 92%\x1b[0m"));

    for (const w of [160, 120, 90, 70, 55, 45, 40, 20, 10]) {
      const rendered = renderFooterLine(fullInfo, identityTheme, w);
      assert.ok(visibleWidth(rendered) <= w, `footer exceeded width ${w}: ${visibleWidth(rendered)}`);
    }

    const narrow40 = stripTerminalSequences(renderFooterLine(fullInfo, identityTheme, 40));
    assert.ok(narrow40.includes("pile"));
    assert.ok(narrow40.includes("● ready"));
    assert.ok(!narrow40.includes("$0.04"));
    assert.ok(!narrow40.includes("ctx 42%"));

    // High context (>= 75%) stays ahead of branch & model on narrow widths.
    const highCtx40 = stripTerminalSequences(
      renderFooterLine({ ...fullInfo, usedTokens: 80_000 }, identityTheme, 40),
    );
    assert.ok(highCtx40.includes("● ready"));
    assert.ok(highCtx40.includes("ctx 80%"));

    // Live elapsed timer from busyStartedAt.
    const liveBar = new FooterBar(
      { cwd: "/repo", dirty: false, agentId: "vibe", busy: true, busyStartedAt: Date.now() - 3200 },
      identityTheme,
    );
    const liveText = stripTerminalSequences(liveBar.render(80)[0]);
    liveBar.dispose();
    assert.match(liveText, /⠋ 3\.\ds/);
  });

  it("omits NaN, Infinity, and negative cost or context token values", () => {
    const badInfo = {
      cwd: "/repo",
      dirty: false,
      agentId: "vibe",
      usedTokens: Number.NaN,
      maxTokens: 100_000,
      costAmount: Number.NaN,
    };
    const badPlain = stripTerminalSequences(renderFooterLine(badInfo, identityTheme, 120));
    assert.ok(!badPlain.includes("NaN"));
    assert.ok(!badPlain.includes("ctx"));
    assert.ok(!badPlain.includes("$"));

    const infPlain = stripTerminalSequences(
      renderFooterLine(
        { ...badInfo, usedTokens: Number.POSITIVE_INFINITY, costAmount: Number.POSITIVE_INFINITY },
        identityTheme,
        120,
      ),
    );
    assert.ok(!infPlain.includes("Infinity"));
    assert.ok(!infPlain.includes("ctx"));
    assert.ok(!infPlain.includes("$"));

    const negPlain = stripTerminalSequences(
      renderFooterLine(
        { ...badInfo, usedTokens: -10, costAmount: -0.5 },
        identityTheme,
        120,
      ),
    );
    assert.ok(!negPlain.includes("ctx"));
    assert.ok(!negPlain.includes("$"));
  });

  it("reads git branch, detached HEAD, and dirty state safely (sync & async)", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pile-git-test-"));
    try {
      const nonGit = getGitStatus(tmp);
      assert.equal(nonGit.branch, undefined);
      assert.equal(nonGit.dirty, false);
      const nonGitAsync = await getGitStatusAsync(tmp);
      assert.equal(nonGitAsync.branch, undefined);
      assert.equal(nonGitAsync.dirty, false);

      execFileSync("git", ["init", "-b", "main"], { cwd: tmp, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tmp, stdio: "ignore" });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: tmp, stdio: "ignore" });
      fs.writeFileSync(path.join(tmp, "a.txt"), "hello\n");
      const dirty = getGitStatus(tmp);
      assert.equal(dirty.branch, "main");
      assert.equal(dirty.dirty, true);

      execFileSync("git", ["add", "."], { cwd: tmp, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "init"], { cwd: tmp, stdio: "ignore" });
      const clean = await getGitStatusAsync(tmp);
      assert.equal(clean.branch, "main");
      assert.equal(clean.dirty, false);

      // Detached HEAD shows short commit SHA (@abc1234).
      execFileSync("git", ["checkout", "--detach", "HEAD"], { cwd: tmp, stdio: "ignore" });
      const detached = await getGitStatusAsync(tmp);
      assert.match(detached.branch ?? "", /^@[0-9a-f]{7,}$/);
      assert.equal(detached.dirty, false);

      const waitFor = async (predicate: () => boolean, timeoutMs = 2000, intervalMs = 15) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (predicate()) return;
          await new Promise((r) => setTimeout(r, intervalMs));
        }
      };

      // Async FooterBar polling + dispose()
      let changeCount = 0;
      const bar = new FooterBar({ cwd: tmp, dirty: false, agentId: "vibe" }, identityTheme, () => {
        changeCount++;
      });
      await waitFor(() => changeCount >= 1 && /^@[0-9a-f]{7,}$/.test(bar.getInfo().branch ?? ""));
      const rendered = bar.render(80);
      assert.equal(rendered.length, 1);
      assert.match(stripTerminalSequences(rendered[0]), /@[0-9a-f]{7,}/);
      assert.ok(visibleWidth(rendered[0]) <= 80);
      assert.ok(changeCount >= 1);

      // Rebase state detection.
      const rebaseDir = path.join(tmp, ".git", "rebase-merge");
      fs.mkdirSync(rebaseDir, { recursive: true });
      fs.writeFileSync(path.join(rebaseDir, "head-name"), "refs/heads/feat/rebase-me\n");
      assert.equal((await getGitStatusAsync(tmp)).branch, "feat/rebase-me (rebase)");
      fs.rmSync(rebaseDir, { recursive: true, force: true });

      // Switching cwd to non-repo clears branch cleanly.
      const nonRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), "pile-nongit-"));
      try {
        bar.update({ cwd: nonRepoDir });
        assert.equal(bar.getInfo().branch, undefined);
        await waitFor(() => bar.getInfo().branch === undefined && bar.getInfo().dirty === false);
        assert.equal(bar.getInfo().branch, undefined);
        assert.equal(bar.getInfo().dirty, false);
      } finally {
        fs.rmSync(nonRepoDir, { recursive: true, force: true });
      }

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
    assert.deepEqual(parseSlashCommand("/registry refresh"), { name: "registry", args: "refresh" });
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
      "registry",
      "model",
      "mode",
      "effort",
      "thinking",
      "config",
      "sessions",
      "resume",
      "new",
      "rename",
      "theme",
      "skills",
      "profiles",
      "subagent",
      "swarm",
      "board",
      "msg",
      "kill",
      "subagents",
      "copy",
      "export",
      "status",
      "usage",
      "default",
      "compact",
      "fork",
      "tools",
      "expand",
      "collapse",
      "clear",
      "quit",
      "exit",
    ]) {
      assert.ok(names.has(required), `missing builtin command /${required}`);
    }
    assert.equal(commandRequiresArg({ name: "subagent", description: "", hint: "[agent] <task>" }), true);
    assert.equal(commandRequiresArg({ name: "model", description: "", hint: "[model]" }), false);
    assert.equal(commandRequiresArg({ name: "agent", description: "", hint: "<id>" }), true);
    assert.equal(commandRequiresArg({ name: "help", description: "" }), false);
    assert.equal(BUILTIN_COMMANDS.find((c) => c.name === "usage")?.description, "Show token usage and cost");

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
    assert.ok(prefixed[0]?.name.startsWith("ex"));
    assert.ok(prefixed.some((c) => c.name === "export"));
    assert.ok(prefixed.some((c) => c.name === "expand"));
    assert.equal(matchSlashCommands("/expa", extra)[0]?.name, "expand");
    assert.equal(matchSlashCommands("/mode", extra)[0]?.name, "mode");
    assert.equal(matchSlashCommands("/agent", extra)[0]?.name, "agent");
    assert.equal(matchSlashCommands("/subagent", extra)[0]?.name, "subagent");

    const agentMatched = matchSlashCommands("plan", extra);
    assert.ok(agentMatched.some((c) => c.name === "create_plan"));
  });
});
