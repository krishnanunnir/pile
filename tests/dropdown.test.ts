import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stripTerminalSequences, visibleWidth } from "../src/tui/ansi.js";
import {
  DropdownPicker,
  type DropdownItem,
} from "../src/tui/dropdown.js";
import type { ThemeFns, ThemePalette } from "../src/types.js";

function makeTheme(name = "test"): ThemeFns {
  const palette: ThemePalette = {
    name,
    accent: "#5e81ac",
    muted: "#6c7086",
    dim: "#585b70",
    text: "#cdd6f4",
    success: "#a6e3a1",
    warning: "#f9e2af",
    error: "#f38ba8",
    border: "#45475a",
    diffAdd: "#a6e3a1",
    diffRemove: "#f38ba8",
  };
  return {
    name,
    palette,
    accent: (s) => `\x1b[38;2;94;129;172m${s}\x1b[0m`,
    muted: (s) => `\x1b[38;2;108;112;134m${s}\x1b[0m`,
    dim: (s) => `\x1b[2m${s}\x1b[0m`,
    text: (s) => `\x1b[38;2;205;214;244m${s}\x1b[0m`,
    success: (s) => `\x1b[32m${s}\x1b[0m`,
    warning: (s) => `\x1b[33m${s}\x1b[0m`,
    error: (s) => `\x1b[31m${s}\x1b[0m`,
    border: (s) => `\x1b[38;2;69;71;90m${s}\x1b[0m`,
    bold: (s) => `\x1b[1m${s}\x1b[0m`,
    italic: (s) => `\x1b[3m${s}\x1b[0m`,
    diffAdd: (s) => `\x1b[32m${s}\x1b[0m`,
    diffRemove: (s) => `\x1b[31m${s}\x1b[0m`,
  };
}

function assertNoAnsiLeaks(line: string): void {
  // Strip properly closed ANSI SGR sequences; nothing unclosed should remain.
  const openCount = (line.match(/\x1b\[[0-9;]*m/g) ?? []).filter(
    (seq) => seq !== "\x1b[0m",
  ).length;
  const resetCount = (line.match(/\x1b\[0m/g) ?? []).length;
  assert.ok(
    resetCount >= (openCount > 0 ? 1 : 0),
    `Expected reset in line: ${JSON.stringify(line)}`,
  );
  // Ensure line ends with reset or plain border text with no dangling ESC.
  assert.ok(!line.endsWith("\x1b"), "Line must not end with lone ESC");
  // Ensure no unclosed SGR remains active at line end by checking final SGR code.
  const sgrs = line.match(/\x1b\[[0-9;]*m/g) ?? [];
  if (sgrs.length > 0) {
    assert.equal(
      sgrs[sgrs.length - 1],
      "\x1b[0m",
      `Last SGR in line must reset styles: ${JSON.stringify(sgrs)}`,
    );
  }
}

const SAMPLE_ITEMS: DropdownItem[] = [
  {
    id: "claude-opus",
    label: "Claude Opus 4.5",
    description: "Deep reasoning and architecture",
    meta: "native",
    group: "Native",
    keywords: "anthropic flagship smart",
  },
  {
    id: "claude-sonnet",
    label: "Claude Sonnet 4",
    description: "Fast everyday coding",
    meta: "native",
    group: "Native",
    active: true,
    keywords: "anthropic balanced",
  },
  {
    id: "disabled-legacy",
    label: "Legacy Model",
    description: "Deprecated endpoint",
    meta: "off",
    group: "Native",
    disabled: true,
  },
  {
    id: "ollama-qwen",
    label: "Qwen 2.5 Coder",
    description: "On-device 32B quantized",
    meta: "local",
    group: "Local",
    keywords: "offline ollama",
  },
  {
    id: "gpt-5",
    label: "GPT-5",
    description: "OpenAI frontier model",
    meta: "$0.02",
    group: "Providers",
    keywords: "openai codex",
  },
];

describe("DropdownPicker", () => {
  it("selects active enabled item initially and supports live theme getter", () => {
    let activeTheme = makeTheme("one");
    const picker = new DropdownPicker(() => activeTheme, {
      title: "Select Model",
      items: SAMPLE_ITEMS,
      onSelect: () => {},
      onCancel: () => {},
    });

    assert.equal(picker.getSelected()?.id, "claude-sonnet");
    const firstRender = picker.render(80);
    assert.ok(firstRender[0].includes("\x1b[38;2;69;71;90m"));

    activeTheme = {
      ...makeTheme("two"),
      border: (s) => `\x1b[35m${s}\x1b[0m`,
    };
    picker.invalidate();
    const secondRender = picker.render(80);
    assert.ok(secondRender[0].includes("\x1b[35m"));
    assert.ok(stripTerminalSequences(secondRender.join("\n")).includes("●"));
  });

  it("filters via fuzzy match across label, description, meta, and keywords", () => {
    const picker = new DropdownPicker(makeTheme(), {
      title: "Models",
      items: SAMPLE_ITEMS,
      onSelect: () => {},
      onCancel: () => {},
    });

    // Match by keyword
    picker.setQuery("offline");
    assert.equal(picker.getQuery(), "offline");
    assert.equal(picker.getSelected()?.id, "ollama-qwen");
    let plain = stripTerminalSequences(picker.render(80).join("\n"));
    assert.ok(plain.includes("1/5"));

    // Match by meta
    picker.setQuery("$0.02");
    assert.equal(picker.getSelected()?.id, "gpt-5");

    // Match by description
    picker.setQuery("frontier");
    assert.equal(picker.getSelected()?.id, "gpt-5");

    // Fuzzy subsequence match on label
    picker.setQuery("copus");
    assert.equal(picker.getSelected()?.id, "claude-opus");

    // Noisy fuzzy subsequence in description must NOT match, while plain substring does
    picker.setQuery("ftr");
    assert.equal(picker.getSelected(), undefined);
    picker.setQuery("FRONTIER");
    assert.equal(picker.getSelected()?.id, "gpt-5");

    // No matches renders emptyText
    picker.setQuery("zzzz-no-such-model");
    assert.equal(picker.getSelected(), undefined);
    plain = stripTerminalSequences(picker.render(80).join("\n"));
    assert.ok(plain.includes("0/5"));
    assert.ok(plain.includes("No matching items"));

    // Clearing query restores active item
    picker.setQuery("");
    assert.equal(picker.getSelected()?.id, "claude-sonnet");
  });

  it("wraps navigation and skips disabled items", () => {
    const picker = new DropdownPicker(makeTheme(), {
      title: "Nav",
      items: [
        { id: "d0", label: "Disabled Top", disabled: true },
        { id: "a", label: "Alpha" },
        { id: "d1", label: "Disabled Mid", disabled: true },
        { id: "b", label: "Beta" },
        { id: "d2", label: "Disabled Bot", disabled: true },
      ],
      onSelect: () => {},
      onCancel: () => {},
    });

    assert.equal(picker.getSelected()?.id, "a");

    // Down skips d1 -> b
    picker.handleInput("\x1b[B");
    assert.equal(picker.getSelected()?.id, "b");

    // Down wraps past d2 and d0 -> a
    picker.handleInput("\x1b[B");
    assert.equal(picker.getSelected()?.id, "a");

    // Up wraps past d0 and d2 -> b
    picker.handleInput("\x1b[A");
    assert.equal(picker.getSelected()?.id, "b");

    // Home -> first enabled (a), End -> last enabled (b)
    picker.handleInput("\x1b[H");
    assert.equal(picker.getSelected()?.id, "a");
    picker.handleInput("\x1b[F");
    assert.equal(picker.getSelected()?.id, "b");
  });

  it("handles all-disabled and empty lists safely", () => {
    let selectedCount = 0;
    let cancelCount = 0;
    const picker = new DropdownPicker(makeTheme(), {
      title: "Empty",
      items: [{ id: "x", label: "Off", disabled: true }],
      onSelect: () => {
        selectedCount++;
      },
      onCancel: () => {
        cancelCount++;
      },
    });

    assert.equal(picker.getSelected(), undefined);
    picker.handleInput("\x1b[A");
    picker.handleInput("\x1b[B");
    picker.handleInput("\x1b[5~");
    picker.handleInput("\x1b[6~");
    picker.handleInput("\x1b[H");
    picker.handleInput("\x1b[F");
    picker.handleInput("\r");
    assert.equal(selectedCount, 0);

    picker.handleInput("\x1b");
    assert.equal(cancelCount, 1);

    picker.setItems([]);
    assert.equal(picker.getSelected(), undefined);
    const lines = picker.render(60);
    assert.ok(stripTerminalSequences(lines.join("\n")).includes("No matching items"));
  });

  it("fires onHighlight only when the selected item actually changes", () => {
    const highlighted: Array<string | undefined> = [];
    const picker = new DropdownPicker(makeTheme(), {
      title: "Theme",
      items: [
        { id: "dark", label: "Dark", active: true },
        { id: "light", label: "Light" },
        { id: "nord", label: "Nord" },
      ],
      onSelect: () => {},
      onCancel: () => {},
      onHighlight: (item) => highlighted.push(item?.id),
    });

    // No spurious initial fire
    assert.deepEqual(highlighted, []);

    // Home onto already-selected item does not fire
    picker.handleInput("\x1b[H");
    assert.deepEqual(highlighted, []);

    // Move down -> light
    picker.handleInput("\x1b[B");
    assert.deepEqual(highlighted, ["light"]);

    // PageUp to dark -> fires dark
    picker.handleInput("\x1b[5~");
    assert.deepEqual(highlighted, ["light", "dark"]);

    // Another PageUp stays on dark -> no duplicate fire
    picker.handleInput("\x1b[5~");
    assert.deepEqual(highlighted, ["light", "dark"]);

    // End -> nord
    picker.handleInput("\x1b[F");
    assert.deepEqual(highlighted, ["light", "dark", "nord"]);

    // Query that selects dark fires dark
    picker.setQuery("da");
    assert.deepEqual(highlighted, ["light", "dark", "nord", "dark"]);

    // Refining query that keeps dark selected does NOT re-fire
    picker.setQuery("dar");
    assert.deepEqual(highlighted, ["light", "dark", "nord", "dark"]);

    // Zero matches emits undefined so theme previews can revert
    picker.setQuery("zzzz");
    assert.deepEqual(highlighted, ["light", "dark", "nord", "dark", undefined]);
  });

  it("supports onSelect with Enter and onCancel with Esc or Ctrl+C", () => {
    let selected: DropdownItem | undefined;
    let cancels = 0;
    const picker = new DropdownPicker(makeTheme(), {
      title: "Pick",
      items: SAMPLE_ITEMS,
      onSelect: (item) => {
        selected = item;
      },
      onCancel: () => {
        cancels++;
      },
    });

    picker.handleInput("\x1b[B"); // ollama-qwen (skips disabled-legacy)
    picker.handleInput("\r");
    assert.equal(selected?.id, "ollama-qwen");

    picker.handleInput("\x1b");
    assert.equal(cancels, 1);

    picker.handleInput("\x03");
    assert.equal(cancels, 2);
  });

  it("supports typing, Backspace, Ctrl+W, Alt+Backspace, and Ctrl+U when searchable", () => {
    const picker = new DropdownPicker(makeTheme(), {
      title: "Search",
      items: SAMPLE_ITEMS,
      onSelect: () => {},
      onCancel: () => {},
    });

    picker.handleInput("claude opus");
    assert.equal(picker.getQuery(), "claude opus");
    assert.equal(picker.getSelected()?.id, "claude-opus");

    // Backspace deletes last grapheme
    picker.handleInput("\x7f");
    assert.equal(picker.getQuery(), "claude opu");

    // Ctrl+W deletes word
    picker.handleInput("\x17");
    assert.equal(picker.getQuery(), "claude ");

    // Alt+Backspace deletes trailing space + previous word
    picker.handleInput("\x1b\x7f");
    assert.equal(picker.getQuery(), "");

    // Emoji grapheme deletion works cleanly
    picker.handleInput("a👨‍👩‍👧‍👦");
    picker.handleInput("\x7f");
    assert.equal(picker.getQuery(), "a");

    // Ctrl+U clears entire query
    picker.handleInput("foo bar");
    picker.handleInput("\x15");
    assert.equal(picker.getQuery(), "");

    // Bracketed paste appends cleanly
    picker.handleInput("\x1b[200~gpt-5\x1b[201~");
    assert.equal(picker.getQuery(), "gpt-5");
    assert.equal(picker.getSelected()?.id, "gpt-5");

    // Non-printable navigation/arrow keys never pollute query
    picker.handleInput("\x1b[D");
    picker.handleInput("\x1b[C");
    picker.handleInput("\x1b[97;1:3u"); // Kitty release
    assert.equal(picker.getQuery(), "gpt-5");
  });

  it("supports 1-9 quick-select on visible selectable items when !searchable", () => {
    const selected: string[] = [];
    const items: DropdownItem[] = [
      { id: "i0", label: "Zero", disabled: true },
      { id: "i1", label: "One" },
      { id: "i2", label: "Two", disabled: true },
      { id: "i3", label: "Three" },
      { id: "i4", label: "Four" },
      { id: "i5", label: "Five" },
    ];
    const picker = new DropdownPicker(makeTheme(), {
      title: "Quick Pick",
      items,
      searchable: false,
      maxVisible: 4,
      onSelect: (item) => selected.push(item.id),
      onCancel: () => {},
    });

    // Search row should not be rendered when !searchable
    const plain = stripTerminalSequences(picker.render(80).join("\n"));
    assert.ok(!plain.includes("Type to filter"));

    // Printable letters do not mutate query when !searchable
    picker.handleInput("abc");
    assert.equal(picker.getQuery(), "");

    // Visible slice is [i0(disabled), i1, i2(disabled), i3] -> digits 1=i1, 2=i3
    picker.handleInput("2");
    assert.deepEqual(selected, ["i3"]);

    // Digit out of visible selectable range is ignored
    picker.handleInput("9");
    assert.deepEqual(selected, ["i3"]);

    // Move to bottom so window scrolls: [i2(disabled), i3, i4, i5] -> 1=i3, 2=i4, 3=i5
    picker.handleInput("\x1b[F");
    picker.handleInput("2");
    assert.deepEqual(selected, ["i3", "i4"]);
  });

  it("shows group headers only when unfiltered and suppresses them while filtering", () => {
    const picker = new DropdownPicker(makeTheme(), {
      title: "Grouped",
      items: SAMPLE_ITEMS,
      maxVisible: 10,
      onSelect: () => {},
      onCancel: () => {},
    });

    const unfiltered = stripTerminalSequences(picker.render(80).join("\n"));
    assert.ok(unfiltered.includes("Native"));
    assert.ok(unfiltered.includes("Local"));
    assert.ok(unfiltered.includes("Providers"));

    picker.setQuery("claude");
    const filtered = stripTerminalSequences(picker.render(80).join("\n"));
    assert.ok(!filtered.includes("\n│   Native"));
    assert.ok(!filtered.includes("Local"));
  });

  it("scrolls with PgUp/PgDn and displays overflow indicators", () => {
    const many: DropdownItem[] = Array.from({ length: 12 }, (_, i) => ({
      id: `m-${i}`,
      label: `Model ${i}`,
      meta: `v${i}`,
    }));
    const picker = new DropdownPicker(makeTheme(), {
      title: "Scroll",
      items: many,
      maxVisible: 4,
      onSelect: () => {},
      onCancel: () => {},
    });

    let plain = stripTerminalSequences(picker.render(80).join("\n"));
    assert.ok(!/↑ \d+ more/.test(plain));
    assert.ok(plain.includes("↓ 8 more"));

    picker.handleInput("\x1b[6~"); // PageDown -> index 4
    assert.equal(picker.getSelected()?.id, "m-4");
    plain = stripTerminalSequences(picker.render(80).join("\n"));
    assert.ok(plain.includes("↑ 1 more"));
    assert.ok(plain.includes("↓ 7 more"));

    picker.handleInput("\x1b[F"); // End -> index 11
    assert.equal(picker.getSelected()?.id, "m-11");
    plain = stripTerminalSequences(picker.render(80).join("\n"));
    assert.ok(plain.includes("↑ 8 more"));
    assert.ok(!/↓ \d+ more/.test(plain));

    picker.handleInput("\x1b[5~"); // PageUp -> index 7
    assert.equal(picker.getSelected()?.id, "m-7");
  });

  it("keeps visibleWidth <= width and zero ANSI leaks across widths 30/60/80/120 with CJK and emoji", () => {
    const items: DropdownItem[] = [
      {
        id: "cjk",
        label: "日本語モデル 🤖 Claude",
        description: "中文説明付きテスト 🚀 fast",
        meta: "ローカル",
        group: "アジア",
        active: true,
      },
      {
        id: "emoji",
        label: "Family 👨‍👩‍👧‍👦 Model 🇺🇸",
        description: "Very long description that must truncate gracefully without breaking border alignment",
        meta: "$1.23/M",
        group: "Global 🌍",
      },
      {
        id: "ansi",
        label: "Bad\x1b[31mInject\x1b[0m\nLine",
        description: "Has\ttabs\x07and\x1b]8;;https://evil\x07link",
        meta: "ok",
      },
    ];

    const picker = new DropdownPicker(makeTheme(), {
      title: "モデル選択 ✨ Select",
      items,
      maxVisible: 8,
      onSelect: () => {},
      onCancel: () => {},
    });

    for (const width of [30, 60, 80, 120]) {
      const expectedWidth = Math.min(width, 100);
      const lines = picker.render(width);
      assert.ok(lines.length >= 4);
      for (const line of lines) {
        const w = visibleWidth(line);
        assert.ok(
          w <= expectedWidth,
          `Width ${expectedWidth} exceeded: got ${w} for ${JSON.stringify(stripTerminalSequences(line))}`,
        );
        assert.equal(
          w,
          expectedWidth,
          `Box line should align cleanly to width ${expectedWidth}: got ${w} for ${JSON.stringify(stripTerminalSequences(line))}`,
        );
        assert.ok(!line.includes("\n"), "Rendered line must not contain newlines");
        assert.ok(!line.includes("\x1b]8;"), "Untrusted OSC 8 must be sanitized");
        assertNoAnsiLeaks(line);
      }
    }

    // Verify graceful footer shortening on narrow vs wide widths
    const w30Footer = stripTerminalSequences(picker.render(30).at(-1)!);
    const w120Footer = stripTerminalSequences(picker.render(120).at(-1)!);
    assert.ok(w120Footer.includes("↑/↓ · Enter select · Esc cancel"));
    assert.ok(visibleWidth(w30Footer) === 30);
    assert.ok(!w30Footer.includes("↑/↓ · Enter select · Esc cancel"));

    // Tiny widths never throw or exceed width
    assert.deepEqual(picker.render(0), []);
    for (const tiny of [1, 2, 3, 4]) {
      const lines = picker.render(tiny);
      for (const line of lines) {
        assert.ok(visibleWidth(line) <= tiny);
      }
    }
  });

  it("preserves selection by id across setItems when still enabled", () => {
    const highlighted: Array<string | undefined> = [];
    const picker = new DropdownPicker(makeTheme(), {
      title: "Refresh",
      items: SAMPLE_ITEMS,
      onSelect: () => {},
      onCancel: () => {},
      onHighlight: (item) => highlighted.push(item?.id),
    });

    picker.handleInput("\x1b[F"); // gpt-5
    assert.equal(picker.getSelected()?.id, "gpt-5");
    highlighted.length = 0;

    picker.setItems([
      { id: "new-item", label: "New Item" },
      ...SAMPLE_ITEMS,
    ]);
    assert.equal(picker.getSelected()?.id, "gpt-5");
    assert.deepEqual(highlighted, []);

    // When selected item disappears, fall back to active item
    picker.setItems(SAMPLE_ITEMS.filter((i) => i.id !== "gpt-5"));
    assert.equal(picker.getSelected()?.id, "claude-sonnet");
  });
});
