import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stripTerminalSequences, visibleWidth } from "../src/tui/ansi.js";
import {
  type AutocompleteItem,
  type AutocompleteProvider,
  Editor,
  type EditorTheme,
} from "../src/tui/editor.js";
import type { TUI } from "../src/tui/engine.js";

function createStubTui(): { tui: TUI; renders: () => number } {
  let renderCount = 0;
  const tui = {
    requestRender() {
      renderCount += 1;
    },
  } as unknown as TUI;
  return { tui, renders: () => renderCount };
}

function makeTheme(): EditorTheme {
  return {
    borderColor: (s) => `\x1b[90m${s}\x1b[0m`,
    prompt: (s) => `\x1b[36m${s}\x1b[0m`,
    placeholder: (s) => `\x1b[2m${s}\x1b[0m`,
    selectList: {
      selectedPrefix: (s) => `\x1b[36m${s}\x1b[0m`,
      selectedText: (s) => `\x1b[1;36m${s}\x1b[0m`,
      description: (s) => `\x1b[2m${s}\x1b[0m`,
      scrollInfo: (s) => `\x1b[90m${s}\x1b[0m`,
      noMatch: (s) => `\x1b[2m${s}\x1b[0m`,
    },
  };
}

function makeSlashProvider(items: AutocompleteItem[]): AutocompleteProvider {
  return {
    getSuggestions(lines, cursorLine, cursorCol) {
      if (cursorLine !== 0) return null;
      const before = (lines[0] ?? "").slice(0, cursorCol);
      if (/^\/[^\s]*$/.test(before)) {
        const q = before.slice(1).toLowerCase();
        const filtered = items.filter((it) => it.label.toLowerCase().includes(q));
        return filtered.length > 0 ? { items: filtered, prefix: before } : null;
      }
      const at = /(?:^|\s)(@[^\s]*)$/.exec(before);
      if (at) {
        const prefix = at[1];
        const q = prefix.slice(1).toLowerCase();
        const files = ["src/tui/editor.ts", "src/tui/ansi.ts", "src/tui/keys.ts"];
        const matched = files
          .filter((f) => f.toLowerCase().includes(q))
          .map((f) => ({ value: `@${f}`, label: f }));
        return matched.length > 0 ? { items: matched, prefix } : null;
      }
      return null;
    },
    applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
      const next = [...lines];
      const line = next[cursorLine] ?? "";
      const start = Math.max(0, cursorCol - prefix.length);
      const after = line.slice(cursorCol);
      next[cursorLine] = `${line.slice(0, start)}${item.value}${after}`;
      return {
        lines: next,
        cursorLine,
        cursorCol: start + item.value.length,
      };
    },
  };
}

describe("Editor basic & multiline editing", () => {
  it("inserts text, edits with backspace/delete, and submits", () => {
    const { tui } = createStubTui();
    const editor = new Editor(tui, makeTheme(), { paddingX: 1, placeholder: "Ask anything…" });
    const submitted: string[] = [];
    const changes: string[] = [];
    editor.onSubmit = (t) => submitted.push(t);
    editor.onChange = (t) => changes.push(t);

    // Placeholder visible when empty
    const emptyRendered = editor.render(60).map((l) => stripTerminalSequences(l));
    assert.ok(emptyRendered.some((l) => l.includes("Ask anything…")));

    editor.handleInput("hello world");
    assert.equal(editor.getText(), "hello world");

    // Left 5, delete ' ' -> wait, move to 'w' then backspace space
    for (let i = 0; i < 5; i++) editor.handleInput("\x1b[D");
    editor.handleInput("\x7f");
    assert.equal(editor.getText(), "helloworld");

    // Delete forward removes 'w'
    editor.handleInput("\x1b[3~");
    assert.equal(editor.getText(), "helloorld");

    // Submit clears editor and fires callback
    editor.handleInput("\r");
    assert.deepEqual(submitted, ["helloorld"]);
    assert.equal(editor.getText(), "");
    assert.ok(changes.length > 0);
  });

  it("supports Shift+Enter, Alt+Enter, Ctrl+J, and trailing backslash + Enter for multiline", () => {
    const { tui } = createStubTui();
    const editor = new Editor(tui, makeTheme());
    const submitted: string[] = [];
    editor.onSubmit = (t) => submitted.push(t);

    editor.handleInput("line1");
    editor.handleInput("\x1b[13;2u"); // Shift+Enter (Kitty CSI u)
    editor.handleInput("line2");
    editor.handleInput("\x1b\r"); // Alt+Enter
    editor.handleInput("line3");
    editor.handleInput("\x0a"); // Ctrl+J
    editor.handleInput("line4\\");
    editor.handleInput("\r"); // Trailing backslash + Enter
    editor.handleInput("line5");

    assert.equal(editor.getText(), "line1\nline2\nline3\nline4\nline5");
    assert.deepEqual(submitted, []);

    editor.handleInput("\r");
    assert.deepEqual(submitted, ["line1\nline2\nline3\nline4\nline5"]);
  });

  it("handles grapheme clusters safely (emoji ZWJ, flags, combining marks)", () => {
    const { tui } = createStubTui();
    const editor = new Editor(tui, makeTheme());

    editor.handleInput("a👨‍👩‍👧‍👦🇺🇸e\u0301b");
    editor.handleInput("\x7f"); // deletes b
    assert.equal(editor.getText(), "a👨‍👩‍👧‍👦🇺🇸e\u0301");
    editor.handleInput("\x7f"); // deletes é atomically
    assert.equal(editor.getText(), "a👨‍👩‍👧‍👦🇺🇸");
    editor.handleInput("\x7f"); // deletes 🇺🇸 atomically
    assert.equal(editor.getText(), "a👨‍👩‍👧‍👦");
    editor.handleInput("\x7f"); // deletes 👨‍👩‍👧‍👦 atomically
    assert.equal(editor.getText(), "a");
  });

  it("supports live theme getter updates", () => {
    const { tui } = createStubTui();
    let accent = "36";
    const editor = new Editor(tui, () => ({
      ...makeTheme(),
      borderColor: (s) => `\x1b[${accent}m${s}\x1b[0m`,
    }));

    const first = editor.render(20)[0];
    assert.ok(first.includes("\x1b[36m"));

    accent = "35";
    const second = editor.render(20)[0];
    assert.ok(second.includes("\x1b[35m"));
  });
});

describe("Editor navigation, kill commands, history, and stash", () => {
  it("handles Ctrl+A/E, Alt+B/F, Alt+Left/Right, Ctrl+W, Alt+BS, Ctrl+U, Ctrl+K", () => {
    const { tui } = createStubTui();
    const editor = new Editor(tui, makeTheme());

    editor.setText("alpha beta gamma delta");
    editor.handleInput("\x01"); // Ctrl+A (start)
    editor.handleInput("\x1bf"); // Alt+F (end of alpha)
    editor.handleInput("!");
    assert.equal(editor.getText(), "alpha! beta gamma delta");

    editor.handleInput("\x1bb"); // Alt+B (back before !)
    editor.handleInput("\x1b[1;3C"); // Alt+Right (after !)
    editor.handleInput("\x1b[1;3D"); // Alt+Left (before !)
    editor.handleInput("\x05"); // Ctrl+E (end)
    editor.handleInput("\x17"); // Ctrl+W kills "delta"
    assert.equal(editor.getText(), "alpha! beta gamma ");

    editor.handleInput("\x1b\x7f"); // Alt+BS kills "gamma "
    assert.equal(editor.getText(), "alpha! beta ");

    editor.handleInput("\x01"); // start
    editor.handleInput("\x1bf"); // after alpha
    editor.handleInput("\x0b"); // Ctrl+K kills to end of line
    assert.equal(editor.getText(), "alpha");

    editor.handleInput(" two");
    editor.handleInput("\x15"); // Ctrl+U kills to start of line
    assert.equal(editor.getText(), "");
  });

  it("navigates history only at top/bottom lines and preserves draft", () => {
    const { tui } = createStubTui();
    const editor = new Editor(tui, makeTheme());

    editor.addToHistory("first prompt");
    editor.addToHistory("second prompt");
    editor.addToHistory("second prompt"); // consecutive duplicate ignored

    // Draft with two lines
    editor.setText("draft1\ndraft2");
    editor.handleInput("\x1b[A"); // moves from line 1 to line 0 (does NOT recall history)
    assert.equal(editor.getText(), "draft1\ndraft2");

    editor.handleInput("\x1b[A"); // now at top edge -> recalls "second prompt"
    assert.equal(editor.getText(), "second prompt");

    editor.handleInput("\x1b[A"); // recalls "first prompt"
    assert.equal(editor.getText(), "first prompt");

    editor.handleInput("\x1b[B"); // back to "second prompt"
    assert.equal(editor.getText(), "second prompt");

    editor.handleInput("\x1b[B"); // past newest -> restores draft
    assert.equal(editor.getText(), "draft1\ndraft2");
  });

  it("stashes and restores draft with Ctrl+S", () => {
    const { tui } = createStubTui();
    const editor = new Editor(tui, makeTheme());

    editor.setText("wip prompt");
    editor.handleInput("\x13"); // Ctrl+S stash
    assert.equal(editor.getText(), "");

    editor.handleInput("\x13"); // Ctrl+S restore
    assert.equal(editor.getText(), "wip prompt");
  });
});

describe("Editor bracketed paste collapsing", () => {
  it("collapses >4 line paste to token, deletes atomically on Backspace, and expands on submit", () => {
    const { tui } = createStubTui();
    const editor = new Editor(tui, makeTheme());
    const submitted: string[] = [];
    editor.onSubmit = (t) => submitted.push(t);

    const bigPaste = "line1\nline2\nline3\nline4\nline5";
    editor.handleInput(`\x1b[200~${bigPaste}\x1b[201~`);

    assert.equal(editor.getText(), "[Pasted #1 · +5 lines]");
    assert.equal(editor.getExpandedText(), bigPaste);

    // Atomic backspace deletes whole token
    editor.handleInput("\x7f");
    assert.equal(editor.getText(), "");

    // Split bracketed paste chunks across multiple handleInput calls
    editor.handleInput("prefix ");
    editor.handleInput("\x1b[200~alpha\r\nbeta\r\ngamma\r\ndelta\r\n");
    editor.handleInput("epsilon\x1b[201~ suffix");
    assert.equal(editor.getText(), "prefix [Pasted #2 · +5 lines] suffix");
    assert.equal(editor.getExpandedText(), "prefix alpha\nbeta\ngamma\ndelta\nepsilon suffix");

    editor.handleInput("\r");
    assert.deepEqual(submitted, ["prefix alpha\nbeta\ngamma\ndelta\nepsilon suffix"]);
  });

  it("collapses >400 char single-line paste and strips unsafe ANSI/control sequences", () => {
    const { tui } = createStubTui();
    const editor = new Editor(tui, makeTheme());

    const longPaste = `\x1b]52;c;ZXZpbA==\x07${"x".repeat(405)}\x1b[31m`;
    editor.handlePaste(longPaste);

    assert.match(editor.getText(), /^\[Pasted #1 · \+1 lines\]$/);
    assert.equal(editor.getExpandedText(), "x".repeat(405));
    assert.ok(!editor.getExpandedText().includes("\x1b"));
  });

  it("inserts short paste inline without collapsing while keeping tabs/newlines", () => {
    const { tui } = createStubTui();
    const editor = new Editor(tui, makeTheme());

    editor.handlePaste("a\tb\r\nc\r\nd");
    assert.equal(editor.getText(), "a\tb\nc\nd");
  });

  it("exits paste mode when PASTE_END is split across chunks and supports resetPaste()", () => {
    const { tui } = createStubTui();
    const editor = new Editor(tui, makeTheme());
    const submitted: string[] = [];
    editor.onSubmit = (t) => submitted.push(t);

    editor.handleInput("\x1b[200~hello\x1b[20");
    editor.handleInput("1~world");
    editor.handleInput("!");
    assert.equal(editor.getText(), "helloworld!");
    editor.handleInput("\r");
    assert.deepEqual(submitted, ["helloworld!"]);

    // resetPaste() clears stuck bracketed paste state
    editor.handleInput("\x1b[200~unterminated");
    editor.resetPaste();
    editor.handleInput("fresh");
    assert.equal(editor.getText(), "fresh");
  });

  it("never collides with literal paste token text and keeps paste spans atomic for movement/delete/kill", () => {
    const { tui } = createStubTui();
    const editor = new Editor(tui, makeTheme());
    const submitted: string[] = [];
    editor.onSubmit = (t) => submitted.push(t);

    const secret = "SECRET\nL2\nL3\nL4\nL5";
    editor.handlePaste(secret);
    editor.handleInput(" ");
    editor.handlePaste("quote: [Pasted #1 · +5 lines]");

    assert.equal(editor.getExpandedText(), `${secret} quote: [Pasted #1 · +5 lines]`);

    // DeleteForward at index 0 deletes the real paste token atomically; literal copy stays unexpanded
    editor.handleInput("\x01"); // Home
    editor.handleInput("\x1b[3~"); // Delete
    assert.equal(editor.getText(), " quote: [Pasted #1 · +5 lines]");
    assert.equal(editor.getExpandedText(), " quote: [Pasted #1 · +5 lines]");

    // Left / Right hop over token atomically, Left + Ctrl+K removes entire token cleanly
    editor.setText("");
    editor.handlePaste(secret);
    editor.handleInput("\x1b[D"); // hops to start (0)
    editor.handleInput("\x0b"); // Ctrl+K kills whole token
    assert.equal(editor.getText(), "");
    assert.equal(editor.getExpandedText(), "");

    editor.handlePaste(secret);
    editor.handleInput("\x01"); // Home
    editor.handleInput("\x1b[C"); // Right hops to end
    editor.handleInput("X");
    assert.equal(editor.getText(), "[Pasted #3 · +5 lines]X");
    assert.equal(editor.getExpandedText(), `${secret}X`);

    // Ctrl+U after token deletes whole token
    editor.handleInput("\x15");
    assert.equal(editor.getText(), "");
    assert.equal(editor.getExpandedText(), "");
  });

  it("expands tabs in display/wrapping so pasted tabs never overflow render(width)", () => {
    const { tui } = createStubTui();
    const editor = new Editor(tui, makeTheme());
    editor.handlePaste("\t\t\t\thello");
    const rendered = editor.render(20);
    for (const line of rendered) {
      assert.ok(!line.includes("\t"), `literal tab leaked into rendered line: ${JSON.stringify(line)}`);
      assert.ok(
        visibleWidth(line) <= 20,
        `tabbed line exceeded width 20: visibleWidth=${visibleWidth(line)}`,
      );
    }
    assert.equal(editor.getText(), "\t\t\t\thello");
  });

  it("preserves CRLF newlines, tokenizes coalesced chunks, ignores alternate-key Kitty releases, and guards NaN width", () => {
    const { tui } = createStubTui();
    const editor = new Editor(tui, makeTheme());
    const submitted: string[] = [];
    editor.onSubmit = (t) => submitted.push(t);

    // Non-bracketed multiline CRLF
    editor.handleInput("line1\r\nline2");
    assert.equal(editor.getText(), "line1\nline2");

    // Coalesced arrows move up from line 1 to line 0 then back down
    editor.handleInput("\x1b[A\x1b[B");
    assert.equal(editor.getText(), "line1\nline2");

    // Alternate-key Kitty release is ignored
    editor.handleInput("\x1b[97:65;2:3u");
    assert.equal(editor.getText(), "line1\nline2");

    // Coalesced text + Enter submits cleanly
    editor.setText("");
    editor.handleInput("hi\r");
    assert.deepEqual(submitted, ["hi"]);

    // NaN width returns empty array
    assert.deepEqual(editor.render(Number.NaN), []);
  });
});

describe("Editor inline autocomplete popup", () => {
  const slashItems: AutocompleteItem[] = [
    { value: "/help", label: "/help", description: "Show help" },
    { value: "/resume", label: "/resume", description: "Resume session", requiresArg: true },
    { value: "/clear", label: "/clear", description: "Clear view" },
    { value: "/agents", label: "/agents", description: "List agents" },
    { value: "/mode", label: "/mode", description: "Switch mode", requiresArg: true },
    { value: "/model", label: "/model", description: "Switch model", requiresArg: true },
    { value: "/theme", label: "/theme", description: "Switch theme" },
    { value: "/skills", label: "/skills", description: "List skills" },
  ];

  it("renders max 6 visible rows with scroll indicator and wraps Up/Down selection", () => {
    const { tui } = createStubTui();
    const editor = new Editor(tui, makeTheme());
    editor.setAutocompleteProvider(makeSlashProvider(slashItems));

    editor.handleInput("/");
    assert.equal(editor.isShowingAutocomplete(), true);

    const lines = editor.render(80).map((l) => stripTerminalSequences(l));
    // top border + 1 composer line + divider + 6 popup items + 1 scroll info + bottom border = 11
    assert.equal(lines.length, 11);
    assert.ok(lines.some((l) => l.includes("(1-6/8)")));
    assert.ok(lines.some((l) => l.includes("▸ /help")));

    // Up wraps from 0 to last item (/skills)
    editor.handleInput("\x1b[A");
    const wrapped = editor.render(80).map((l) => stripTerminalSequences(l));
    assert.ok(wrapped.some((l) => l.includes("▸ /skills")));
    assert.ok(wrapped.some((l) => l.includes("(3-8/8)")));

    // Down wraps back to 0 (/help)
    editor.handleInput("\x1b[B");
    const back = editor.render(80).map((l) => stripTerminalSequences(l));
    assert.ok(back.some((l) => l.includes("▸ /help")));
  });

  it("dismisses popup on Esc without clearing text", () => {
    const { tui } = createStubTui();
    const editor = new Editor(tui, makeTheme());
    editor.setAutocompleteProvider(makeSlashProvider(slashItems));

    editor.handleInput("/re");
    assert.equal(editor.isShowingAutocomplete(), true);

    editor.handleInput("\x1b");
    assert.equal(editor.isShowingAutocomplete(), false);
    assert.equal(editor.getText(), "/re");
  });

  it("completes on Tab without submitting", () => {
    const { tui } = createStubTui();
    const editor = new Editor(tui, makeTheme());
    const submitted: string[] = [];
    editor.onSubmit = (t) => submitted.push(t);
    editor.setAutocompleteProvider(makeSlashProvider(slashItems));

    editor.handleInput("/he");
    editor.handleInput("\t");

    assert.equal(editor.getText(), "/help");
    assert.equal(editor.isShowingAutocomplete(), false);
    assert.deepEqual(submitted, []);
  });

  it("completes requiresArg slash command on Enter WITH trailing space and does NOT submit", () => {
    const { tui } = createStubTui();
    const editor = new Editor(tui, makeTheme());
    const submitted: string[] = [];
    editor.onSubmit = (t) => submitted.push(t);
    editor.setAutocompleteProvider(makeSlashProvider(slashItems));

    editor.handleInput("/res");
    assert.equal(editor.isShowingAutocomplete(), true);
    editor.handleInput("\r");

    assert.equal(editor.getText(), "/resume ");
    assert.equal(editor.isShowingAutocomplete(), false);
    assert.deepEqual(submitted, []);
  });

  it("submits bare slash command immediately on Enter", () => {
    const { tui } = createStubTui();
    const editor = new Editor(tui, makeTheme());
    const submitted: string[] = [];
    editor.onSubmit = (t) => submitted.push(t);
    editor.setAutocompleteProvider(makeSlashProvider(slashItems));

    editor.handleInput("/he");
    assert.equal(editor.isShowingAutocomplete(), true);
    editor.handleInput("\r");

    assert.deepEqual(submitted, ["/help"]);
    assert.equal(editor.getText(), "");
  });

  it("completes @file on Enter without submitting", () => {
    const { tui } = createStubTui();
    const editor = new Editor(tui, makeTheme());
    const submitted: string[] = [];
    editor.onSubmit = (t) => submitted.push(t);
    editor.setAutocompleteProvider(makeSlashProvider(slashItems));

    editor.handleInput("check @ed");
    assert.equal(editor.isShowingAutocomplete(), true);
    editor.handleInput("\r");

    assert.equal(editor.getText(), "check @src/tui/editor.ts");
    assert.equal(editor.isShowingAutocomplete(), false);
    assert.deepEqual(submitted, []);
  });
});

describe("Editor width guarantee", () => {
  it("never exceeds requested width including CJK, emoji, narrow widths, and autocomplete", () => {
    const { tui } = createStubTui();
    const editor = new Editor(tui, makeTheme(), { paddingX: 2, placeholder: "输入问题 🚀…" });
    editor.setAutocompleteProvider(
      makeSlashProvider([
        {
          value: "/long-command-name",
          label: "/long-command-name",
          description: "这是一个非常长的中文描述 🚀 with extra text",
        },
      ]),
    );

    const texts = [
      "",
      "日本語のテスト文字列と👨‍👩‍👧‍👦🇺🇸絵文字が混在する長いテキストです",
      "/long",
    ];

    for (const width of [1, 2, 4, 8, 12, 20, 40, 80]) {
      for (const t of texts) {
        editor.setText(t);
        const lines = editor.render(width);
        assert.ok(lines.length >= 2, `expected at least border lines for width=${width}`);
        for (const line of lines) {
          assert.ok(
            visibleWidth(line) <= width,
            `width overflow at width=${width}: got ${visibleWidth(line)} for "${stripTerminalSequences(line)}"`,
          );
        }
      }
    }
  });
});

describe("Editor UX & security fixes", () => {
  it("sanitizes raw escape sequences inside setText()", () => {
    const { tui } = createStubTui();
    const editor = new Editor(tui, makeTheme());
    editor.setText("safe\x1b]52;c;ZXZpbA==\x07\x1b[2J text");
    assert.equal(editor.getText(), "safe text");
    assert.ok(!editor.getText().includes("\x1b"));
  });

  it("preserves draft paste spans across history recall and edits until submit", () => {
    const { tui } = createStubTui();
    const editor = new Editor(tui, makeTheme());
    const submitted: string[] = [];
    editor.onSubmit = (t) => submitted.push(t);

    editor.addToHistory("old prompt");
    const big = "L1\nL2\nL3\nL4\nL5";
    editor.handlePaste(big);
    editor.handleInput(" note");

    // Recall history
    editor.handleInput("\x1b[A");
    assert.equal(editor.getText(), "old prompt");

    // Edit recalled entry — draft must stay intact
    editor.handleInput(" edited");
    assert.equal(editor.getText(), "old prompt edited");

    // Move Down back to draft -> restores draft text AND paste span expansion
    editor.handleInput("\x1b[B");
    assert.equal(editor.getText(), "[Pasted #1 · +5 lines] note");
    assert.equal(editor.getExpandedText(), `${big} note`);

    // Submitting clears saved draft
    editor.handleInput("\r");
    assert.equal(submitted[0], `${big} note`);
  });

  it("moves Up/Down across wrapped visual rows and uses display column for tabs", () => {
    const { tui } = createStubTui();
    const editor = new Editor(tui, makeTheme());
    editor.addToHistory("history-entry");

    // Single logical line that wraps into 3 visual rows at width=12 (contentWidth=10)
    editor.setText("aaaaaaaaaabbbbbbbbbbccc");
    editor.render(12);

    // Up moves within wrapped visual rows instead of recalling history
    editor.handleInput("\x1b[A");
    assert.equal(editor.getText(), "aaaaaaaaaabbbbbbbbbbccc");
    editor.handleInput("\x1b[A");
    assert.equal(editor.getText(), "aaaaaaaaaabbbbbbbbbbccc");
    // Now on top visual row -> Up recalls history
    editor.handleInput("\x1b[A");
    assert.equal(editor.getText(), "history-entry");

    // Display column preferredCol with tabs (tab = 4)
    editor.setText("12345678\n\tx");
    editor.render(40);
    // Cursor is at end of "\tx" (display col 5). Move Up -> col 5 on "12345678"
    editor.handleInput("\x1b[A");
    editor.handleInput("|");
    assert.equal(editor.getText(), "12345|678\n\tx");
  });

  it("caps tall input with scroll window and ↑/↓ more indicators", () => {
    const tui = {
      terminal: { rows: 20, columns: 60 },
      requestRender() {},
    } as unknown as TUI;
    const editor = new Editor(tui, makeTheme());
    // maxInputRows = max(5, floor(20 * 0.3)) = 6
    editor.setText(Array.from({ length: 12 }, (_, i) => `row-${i}`).join("\n"));
    const lines = editor.render(60).map(stripTerminalSequences);
    // top border + at most 6 body rows + bottom border = 8
    assert.ok(lines.length <= 8, `expected <= 8 lines, got ${lines.length}`);
    assert.ok(lines.some((l) => /↑ \d+ more/.test(l)));
    assert.ok(lines.some((l) => l.includes("row-11")));

    // Move cursor to top -> should show ↓ N more
    for (let i = 0; i < 12; i++) editor.handleInput("\x1b[A");
    const topLines = editor.render(60).map(stripTerminalSequences);
    assert.ok(topLines.some((l) => l.includes("row-0")));
    assert.ok(topLines.some((l) => /↓ \d+ more/.test(l)));
  });

  it("swaps current draft with stash on Ctrl+S and exposes hasStash()", () => {
    const { tui } = createStubTui();
    const editor = new Editor(tui, makeTheme());

    assert.equal(editor.hasStash(), false);
    editor.setText("draft-A");
    editor.handleInput("\x13"); // stash A
    assert.equal(editor.hasStash(), true);
    assert.equal(editor.getText(), "");
    assert.ok(editor.render(40).map(stripTerminalSequences).at(-1)?.includes("stashed"));

    editor.setText("draft-B");
    editor.handleInput("\x13"); // swap B <-> A
    assert.equal(editor.hasStash(), true);
    assert.equal(editor.getText(), "draft-A");

    editor.handleInput("\x13"); // swap A <-> B
    assert.equal(editor.getText(), "draft-B");
  });

  it("supports undo via Ctrl+_", () => {
    const { tui } = createStubTui();
    const editor = new Editor(tui, makeTheme());

    editor.handleInput("hello");
    editor.handleInput(" world");
    assert.equal(editor.getText(), "hello world");

    editor.handleInput("\x1f"); // Ctrl+_
    assert.equal(editor.getText(), "hello");
    editor.handleInput("\x1f"); // Ctrl+_
    assert.equal(editor.getText(), "");
  });

  it("resets autocomplete index on prefix change and checks substring for @ on Enter", () => {
    const { tui } = createStubTui();
    const editor = new Editor(tui, makeTheme());
    const submitted: string[] = [];
    editor.onSubmit = (t) => submitted.push(t);

    editor.setAutocompleteProvider({
      getSuggestions(lines, cursorLine, cursorCol) {
        const before = (lines[cursorLine] ?? "").slice(0, cursorCol);
        const m = /(?:^|\s)(@[^\s]*)$/.exec(before);
        if (!m) return null;
        if (m[1] === "@a") {
          return {
            prefix: "@a",
            items: [
              { value: "@src/alpha.ts", label: "src/alpha.ts" },
              { value: "@src/about.ts", label: "src/about.ts" },
            ],
          };
        }
        return {
          prefix: m[1],
          items: [
            { value: "@src/my_weird_word.ts", label: "src/my_weird_word.ts" },
            { value: "@src/other.ts", label: "src/other.ts" },
          ],
        };
      },
      applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
        const next = [...lines];
        const line = next[cursorLine] ?? "";
        const start = Math.max(0, cursorCol - prefix.length);
        next[cursorLine] = `${line.slice(0, start)}${item.value}${line.slice(cursorCol)}`;
        return { lines: next, cursorLine, cursorCol: start + item.value.length };
      },
    });

    // Move selection to index 1 on @a, then change prefix -> resets to index 0
    editor.handleInput("@a");
    editor.handleInput("\x1b[B"); // select index 1
    editor.handleInput("z"); // prefix becomes @az -> resets to index 0
    const rendered = editor.render(80).map(stripTerminalSequences);
    assert.ok(rendered.some((l) => l.includes("▸ src/my_weird_word.ts")));

    // Enter on non-substring fuzzy @match dismisses popup and submits
    editor.handleInput("\r");
    assert.deepEqual(submitted, ["@az"]);
    assert.equal(editor.getText(), "");

    // Tab still accepts full fuzzy match
    editor.handleInput("@mww");
    editor.handleInput("\t");
    assert.equal(editor.getText(), "@src/my_weird_word.ts");
  });
});
