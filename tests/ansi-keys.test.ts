import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  fuzzyFilter,
  sanitizeControl,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "../src/tui/ansi.js";
import { InputDecoder, type InputEvent, Key, matchesKey } from "../src/tui/keys.js";

describe("stripTerminalSequences", () => {
  it("strips 7-bit and 8-bit C1 CSI sequences", () => {
    assert.equal(stripTerminalSequences("\x1b[31mred\x1b[0m text\x1b[?25l"), "red text");
    assert.equal(stripTerminalSequences("\x9b32mgreen\x9b0m\x9b2J!"), "green!");
  });

  it("strips OSC sequences (BEL, ST, C1 OSC, and unterminated)", () => {
    assert.equal(stripTerminalSequences("a\x1b]0;Window Title\x07b"), "ab");
    assert.equal(stripTerminalSequences("a\x1b]52;c;SGVsbG8=\x1b\\b"), "ab");
    assert.equal(stripTerminalSequences("a\x9d0;C1 Title\x9cb"), "ab");
    assert.equal(stripTerminalSequences("a\x9d0;C1 Bel\x07b"), "ab");
    assert.equal(stripTerminalSequences("safe\x1b]52;c;unterminated"), "safe");
  });

  it("strips DCS, APC/Kitty graphics, PM, and SOS sequences (7-bit and C1)", () => {
    assert.equal(stripTerminalSequences("x\x1bPq#0;2;0;0;0\x1b\\y"), "xy");
    assert.equal(stripTerminalSequences("x\x90dcs\x9cy"), "xy");
    assert.equal(stripTerminalSequences("x\x1b_Ga=T,f=100;AAAABBBB\x1b\\y"), "xy");
    assert.equal(stripTerminalSequences("x\x9fapc-c1\x9cy"), "xy");
    assert.equal(stripTerminalSequences("x\x1b^private\x1b\\y"), "xy");
    assert.equal(stripTerminalSequences("x\x9epm-c1\x9cy"), "xy");
    assert.equal(stripTerminalSequences("x\x1bXsos\x1b\\y"), "xy");
    assert.equal(stripTerminalSequences("x\x98sos-c1\x9cy"), "xy");
  });

  it("stops unterminated OSC/DCS/APC/PM/SOS at newline instead of swallowing subsequent lines", () => {
    assert.equal(
      stripTerminalSequences("a\x1b]52;c;unterm\nline2\x1b]0;ok\x07end"),
      "a\nline2end",
    );
    assert.equal(stripTerminalSequences("a\x1bPunterm\nkeep"), "a\nkeep");
    assert.equal(stripTerminalSequences("a\x1b_Gunterm\nkeep"), "a\nkeep");
    assert.equal(stripTerminalSequences("a\x1b^unterm\nkeep"), "a\nkeep");
    assert.equal(stripTerminalSequences("a\x1bXunterm\nkeep"), "a\nkeep");
    assert.equal(visibleWidth("\x1b]52;c;unterm\nabc"), 3);
  });

  it("strips 2-byte Fe escapes and C0/DEL/C1 controls except newline and tab", () => {
    assert.equal(stripTerminalSequences("a\x1bMb\x1bDc"), "abc");
    assert.equal(stripTerminalSequences("ok\rspoof\b\x07\x7f\x85\tline\nnext"), "okspoof\tline\nnext");
  });
});

describe("sanitizeControl", () => {
  it("normalizes CRLF/CR, expands tabs, and flattens newlines when multiline is false", () => {
    assert.equal(sanitizeControl("a\r\nb\rc\td"), "a b c  d");
    assert.equal(sanitizeControl("a\tb", { tabWidth: 4 }), "a    b");
    assert.equal(sanitizeControl("a\r\nb\rc\td", { multiline: true }), "a\nb\nc  d");
  });

  it("strips injected ANSI, APC, OSC 52, and backspace spoofing", () => {
    const dirty = "safe\x1b]52;c;ZXZpbA==\x07\x1b_Gpayload\x1b\\\r\b\x1b[31m text\x1b[0m";
    assert.equal(sanitizeControl(dirty, { multiline: true }), "safe\n text");
    assert.equal(sanitizeControl(dirty, { multiline: false }), "safe  text");
  });
});

describe("visibleWidth", () => {
  it("measures ASCII and ignores ANSI/OSC/APC/C1 sequences", () => {
    assert.equal(visibleWidth(""), 0);
    assert.equal(visibleWidth("hello"), 5);
    assert.equal(visibleWidth("\x1b[1;34mhello\x1b[0m"), 5);
    assert.equal(visibleWidth("\x1b]8;;https://example.com\x07link\x1b]8;;\x07!"), 5);
    assert.equal(visibleWidth("\x9b31mred\x9b0m\x1b_Gimg\x1b\\"), 3);
  });

  it("handles emoji ZWJ, flags, keycaps, variation selectors, CJK, symbols, combining, and zero-width", () => {
    assert.equal(visibleWidth("👨‍👩‍👧‍👦"), 2);
    assert.equal(visibleWidth("🇺🇸"), 2);
    assert.equal(visibleWidth("1️⃣"), 2);
    assert.equal(visibleWidth("⚠️"), 2);
    assert.equal(visibleWidth("❤︎"), 1);
    assert.equal(visibleWidth("⌨️"), 2);
    assert.equal(visibleWidth("⌨︎"), 1);
    assert.equal(visibleWidth("漢"), 2);
    assert.equal(visibleWidth("Ａ"), 2);
    assert.equal(visibleWidth("漢A漢"), 5);
    for (const ch of ["┌", "⌘", "◆", "◇", "✓", "✗", "⠋"]) {
      assert.equal(visibleWidth(ch), 1, `expected ${ch} to have width 1`);
    }
    assert.equal(visibleWidth("e\u0301"), 1);
    assert.equal(visibleWidth("\u200B"), 0);
    assert.equal(visibleWidth("\uFEFF"), 0);
    assert.equal(visibleWidth("a\u200Bb\uFEFFc"), 3);
  });

  it("sums code point widths in non-emoji graphemes for Indic, Thai, and halfwidth katakana", () => {
    assert.equal(visibleWidth("का"), 2); // Devanagari Ka + Aa (Mc)
    assert.equal(visibleWidth("कि"), 2); // Devanagari Ka + I (Mc)
    assert.equal(visibleWidth("क्ष"), 2); // Ka + Virama (Mn) + Ssa
    assert.equal(visibleWidth("กำ"), 2); // Thai Ko Kai + Sara Am (U+0E33)
    assert.equal(visibleWidth("ｶﾞ"), 2); // Halfwidth Katakana Ka + Voiced mark (U+FF9E)
    assert.equal(visibleWidth("ﾊﾟ"), 2); // Halfwidth Katakana Ha + Semi-voiced mark (U+FF9F)
  });

  it("counts unterminated OSC/DCS/APC/PM/SOS/CSI as zero width and handles unpaired regional indicators", () => {
    assert.equal(visibleWidth("\x1b]52;c;AAAA"), 0);
    assert.equal(visibleWidth("\x1bPfoo"), 0);
    assert.equal(visibleWidth("\x1b_Gabc"), 0);
    assert.equal(visibleWidth("\x1b^pm"), 0);
    assert.equal(visibleWidth("\x1bXsos"), 0);
    assert.equal(visibleWidth("\x1b[31"), 0);
    assert.equal(visibleWidth("hi\x1b]52;c;AAAA"), 2);

    // Single regional indicator = 1, flag pair = 2, pair + single = 3
    assert.equal(visibleWidth("🇺"), 1);
    assert.equal(visibleWidth("🇺🇸"), 2);
    assert.equal(visibleWidth("🇺🇸🇺"), 3);
  });
});

describe("sanitizeControl bidi overrides", () => {
  it("strips bidi embedding/override/isolate characters", () => {
    assert.equal(sanitizeControl("a\u202Ab\u202Ec\u2066d\u2069e"), "abcde");
  });
});

describe("truncateToWidth", () => {
  it("returns unchanged strings that fit and respects zero/tiny limits", () => {
    assert.equal(truncateToWidth("hello", 5), "hello");
    assert.equal(truncateToWidth("hello", 10), "hello");
    assert.equal(truncateToWidth("hello", 0), "");
    assert.equal(truncateToWidth("hello", -3), "");
    assert.equal(truncateToWidth("hello", 1, "…"), "…");
    assert.equal(truncateToWidth("hello", 2, "..."), "..");
  });

  it("preserves ANSI SGR and closes open SGR/OSC 8 sequences", () => {
    const styled = "\x1b[31mhello world\x1b[0m";
    const cut = truncateToWidth(styled, 6, "…");
    assert.ok(cut.startsWith("\x1b[31m"));
    assert.ok(cut.endsWith("\x1b[0m"));
    assert.equal(stripTerminalSequences(cut), "hello…");
    assert.ok(visibleWidth(cut) <= 6);

    // Reset right after the last fitting char should NOT leave SGR open
    const resetAtEdge = "\x1b[31mhi\x1b[0m there";
    const edgeCut = truncateToWidth(resetAtEdge, 3, "…");
    assert.equal(stripTerminalSequences(edgeCut), "hi…");
    assert.ok(edgeCut.endsWith("\x1b[0m"));
    assert.ok(visibleWidth(edgeCut) <= 3);

    // OSC 8 hyperlink closed before ellipsis
    const link = "\x1b]8;;https://example.com\x07abcdefgh\x1b]8;;\x07";
    const linkCut = truncateToWidth(link, 5, "…");
    assert.equal(stripTerminalSequences(linkCut), "abcd…");
    assert.ok(linkCut.includes("\x1b]8;;\x07…"));
    assert.ok(visibleWidth(linkCut) <= 5);
  });

  it("never splits wide CJK or emoji grapheme clusters", () => {
    assert.equal(truncateToWidth("漢漢漢", 5, "…"), "漢漢…");
    assert.equal(truncateToWidth("a漢b", 3, "…"), "a…");
    assert.equal(truncateToWidth("👨‍👩‍👧‍👦abc", 3, "…"), "👨‍👩‍👧‍👦…");
    assert.equal(truncateToWidth("a🇺🇸b", 3, "…"), "a…");
    assert.ok(visibleWidth(truncateToWidth("a🇺🇸b", 4, "…")) <= 4);
  });

  it("never slices inside an unterminated OSC 52 and guards NaN width", () => {
    const openOsc = "\x1b]52;c;AAAA";
    assert.equal(truncateToWidth(openOsc, 5), openOsc);
    assert.equal(truncateToWidth("hello world", Number.NaN), "");
  });
});

describe("wrapTextWithAnsi", () => {
  it("word-wraps, preserves hard newlines, and breaks overlong words by grapheme", () => {
    assert.deepEqual(wrapTextWithAnsi("hello world from pile", 11), ["hello world", "from pile"]);
    assert.deepEqual(wrapTextWithAnsi("a\n\nb", 10), ["a", "", "b"]);
    assert.deepEqual(wrapTextWithAnsi("abcdefghij", 4), ["abcd", "efgh", "ij"]);

    const cjk = wrapTextWithAnsi("漢漢漢漢漢", 5);
    assert.deepEqual(cjk, ["漢漢", "漢漢", "漢"]);
    for (const line of cjk) {
      assert.ok(visibleWidth(line) <= 5);
    }

    const emoji = wrapTextWithAnsi("👨‍👩‍👧‍👦👨‍👩‍👧‍👦a", 3);
    assert.deepEqual(emoji, ["👨‍👩‍👧‍👦", "👨‍👩‍👧‍👦a"]);
    for (const line of emoji) {
      assert.ok(visibleWidth(line) <= 3);
    }

    assert.deepEqual(wrapTextWithAnsi("ab", 0), ["a", "b"]);
  });

  it("splits wide CJK graphemes into individual wrap units", () => {
    assert.deepEqual(wrapTextWithAnsi("abc你好def", 6), ["abc你", "好def"]);
    assert.deepEqual(wrapTextWithAnsi("Hello 世界!", 8), ["Hello 世", "界!"]);
  });

  it("closes and reopens SGR and OSC 8 hyperlinks across wrapped lines", () => {
    const wrappedSgr = wrapTextWithAnsi("\x1b[1;31mhello world\x1b[0m", 6);
    assert.deepEqual(wrappedSgr, ["\x1b[1;31mhello\x1b[0m", "\x1b[1;31mworld\x1b[0m"]);

    // Trailing space containing reset before wrap must still close line 1 cleanly
    const resetInGap = wrapTextWithAnsi("\x1b[31mhello \x1b[0mworld", 6);
    assert.deepEqual(resetInGap, ["\x1b[31mhello\x1b[0m", "world"]);

    // SGR persists across hard newline
    const hardSgr = wrapTextWithAnsi("\x1b[32mline1\nline2\x1b[0m", 20);
    assert.deepEqual(hardSgr, ["\x1b[32mline1\x1b[0m", "\x1b[32mline2\x1b[0m"]);

    // OSC 8 hyperlink closed and reopened on each wrapped line
    const link = "\x1b]8;;https://example.com\x07hello world\x1b]8;;\x07";
    const wrappedLink = wrapTextWithAnsi(link, 6);
    assert.equal(wrappedLink.length, 2);
    assert.ok(wrappedLink[0].startsWith("\x1b]8;;https://example.com\x07"));
    assert.ok(wrappedLink[0].endsWith("\x1b]8;;\x07"));
    assert.ok(wrappedLink[1].startsWith("\x1b]8;;https://example.com\x07"));
    assert.ok(wrappedLink[1].endsWith("\x1b]8;;\x07"));
    assert.equal(stripTerminalSequences(wrappedLink[0]), "hello");
    assert.equal(stripTerminalSequences(wrappedLink[1]), "world");
  });

  it("consumes ISO-8613-6 semicolon truecolor (38/48;2;;r;g;b) without leaking blue byte and guards NaN width", () => {
    const fg = wrapTextWithAnsi("\x1b[38;2;;255;0;128ma \x1b[39mb c", 3);
    assert.deepEqual(fg, ["\x1b[38;2;;255;0;128ma \x1b[39mb", "c"]);

    const bg = wrapTextWithAnsi("\x1b[48;2;;10;20;30ma \x1b[49mb c", 3);
    assert.deepEqual(bg, ["\x1b[48;2;;10;20;30ma \x1b[49mb", "c"]);

    assert.deepEqual(wrapTextWithAnsi("ab", Number.NaN), ["a", "b"]);
  });
});

describe("fuzzyFilter", () => {
  it("handles empty queries with and without penaltyFn", () => {
    const items = ["c", "a", "b"];
    assert.deepEqual(fuzzyFilter(items, "", (x) => x), ["c", "a", "b"]);
    assert.deepEqual(
      fuzzyFilter(items, "  ", (x) => x, (x) => x.charCodeAt(0)),
      ["a", "b", "c"],
    );
  });

  it("ranks exact prefix, consecutive runs, word boundaries, and basename matches highest", () => {
    const cmds = ["compact", "config", "clear", "copy-last", "context"];
    assert.equal(fuzzyFilter(cmds, "con", (x) => x)[0], "config");
    assert.equal(fuzzyFilter(cmds, "clr", (x) => x)[0], "clear");

    const paths = [
      "src/adapters/wrapper.ts",
      "src/utils/my_app_helper.ts",
      "src/tui/app.ts",
      "src/app/index.ts",
      "unrelated.ts",
    ];
    const ranked = fuzzyFilter(paths, "app", (x) => x);
    assert.ok(!ranked.includes("unrelated.ts"));
    assert.equal(ranked[0], "src/tui/app.ts");

    // 4-arg penaltyFn adds penalty where lower wins
    const penalized = fuzzyFilter(
      ["alpha", "beta"],
      "a",
      (x) => x,
      (x) => (x === "beta" ? -500 : 0),
    );
    assert.equal(penalized[0], "beta");

    // camelCase boundary beats mid-word match
    const camel = fuzzyFilter(["barfoo", "fooBar", "fxxxoxxbxxx"], "fB", (x) => x);
    assert.equal(camel[0], "fooBar");
  });
});

describe("Key and matchesKey", () => {
  it("matches legacy Ctrl, Alt, Shift, and navigation sequences case-insensitively", () => {
    assert.equal(matchesKey("\x03", Key.ctrl("c")), true);
    assert.equal(matchesKey("\x03", "CTRL+C"), true);
    assert.equal(matchesKey("\x0f", Key.ctrl("o")), true);
    assert.equal(matchesKey("\x04", Key.ctrl("d")), true);
    assert.equal(matchesKey("\x0a", Key.ctrl("j")), true);
    assert.equal(matchesKey("\x01", Key.ctrl("a")), true);
    assert.equal(matchesKey("\x05", Key.ctrl("e")), true);
    assert.equal(matchesKey("\x17", Key.ctrl("w")), true);
    assert.equal(matchesKey("\x15", Key.ctrl("u")), true);
    assert.equal(matchesKey("\x0b", Key.ctrl("k")), true);
    assert.equal(matchesKey("\x13", Key.ctrl("s")), true);

    assert.equal(matchesKey("\r", Key.enter), true);
    assert.equal(matchesKey("\r", Key.return), true);
    assert.equal(matchesKey("\x1b", Key.escape), true);
    assert.equal(matchesKey("\x1b", "ESCAPE"), true);
    assert.equal(matchesKey("\t", Key.tab), true);
    assert.equal(matchesKey("\x1b[Z", Key.shift("tab")), true);
    assert.equal(matchesKey("\x7f", Key.backspace), true);
    assert.equal(matchesKey("\x08", Key.backspace), true);
    assert.equal(matchesKey("\x1b[3~", Key.delete), true);

    assert.equal(matchesKey("\x1b[A", Key.up), true);
    assert.equal(matchesKey("\x1bOA", Key.up), true);
    assert.equal(matchesKey("\x1b[B", Key.down), true);
    assert.equal(matchesKey("\x1b[C", Key.right), true);
    assert.equal(matchesKey("\x1b[D", Key.left), true);
    assert.equal(matchesKey("\x1b[H", Key.home), true);
    assert.equal(matchesKey("\x1bOH", Key.home), true);
    assert.equal(matchesKey("\x1b[1~", Key.home), true);
    assert.equal(matchesKey("\x1b[7~", Key.home), true);
    assert.equal(matchesKey("\x1b[F", Key.end), true);
    assert.equal(matchesKey("\x1bOF", Key.end), true);
    assert.equal(matchesKey("\x1b[4~", Key.end), true);
    assert.equal(matchesKey("\x1b[8~", Key.end), true);
    assert.equal(matchesKey("\x1b[5~", Key.pageUp), true);
    assert.equal(matchesKey("\x1b[6~", Key.pageDown), true);

    assert.equal(matchesKey("\x1b\r", Key.alt("enter")), true);
    assert.equal(matchesKey("\x1b[1;3D", Key.alt("left")), true);
    assert.equal(matchesKey("\x1b[1;3C", Key.alt("right")), true);
    assert.equal(matchesKey("\x1bb", Key.alt("b")), true);
    assert.equal(matchesKey("\x1bf", Key.alt("f")), true);
    assert.equal(matchesKey("\x1b\x7f", Key.alt("backspace")), true);
    assert.equal(matchesKey("\x1b\x08", Key.alt("backspace")), true);
  });

  it("matches Kitty CSI u and xterm modifyOtherKeys, ignoring release events", () => {
    assert.equal(matchesKey("\x1b[13;2u", Key.shift("enter")), true);
    assert.equal(matchesKey("\x1b[13;2u", "Shift+Enter"), true);
    assert.equal(matchesKey("\x1b[13;5u", Key.ctrl("enter")), true);
    assert.equal(matchesKey("\x1b[9;2u", Key.shift("tab")), true);
    assert.equal(matchesKey("\x1b[99;5u", Key.ctrl("c")), true);
    assert.equal(matchesKey("\x1b[13;2:1u", Key.shift("enter")), true);
    assert.equal(matchesKey("\x1b[13;2:2u", Key.shift("enter")), true);
    assert.equal(matchesKey("\x1b[13;2:3u", Key.shift("enter")), false);
    assert.equal(matchesKey("\x1b[1;2:3D", Key.shift("left")), false);
    assert.equal(matchesKey("\x1b[27;2;13~", Key.shift("enter")), true);

    // CPR (\x1b[row;colR) with row !== 1 must NOT parse as F3
    assert.equal(matchesKey("\x1b[24;5R", "ctrl+f3"), false);
    assert.equal(matchesKey("\x1b[1;5R", "ctrl+f3"), true);
    assert.equal(matchesKey("\x1b[R", "f3"), true);

    // Kitty CSI u with optional 3rd associated text param
    assert.equal(matchesKey("\x1b[97;1;97u", "a"), true);

    // Ctrl+_ (legacy 0x1f and Kitty CSI u)
    assert.equal(matchesKey("\x1f", Key.ctrl("_")), true);
    assert.equal(matchesKey("\x1b[95;5u", Key.ctrl("_")), true);

    // 8-bit C1 CSI
    assert.equal(matchesKey("\x9bA", Key.up), true);
  });
});

describe("InputDecoder", () => {
  it("reassembles split UTF-8 byte chunks and split escape sequences", () => {
    const decoder = new InputDecoder({ escTimeoutMs: 25 });
    const hanBytes = Buffer.from("漢", "utf8"); // 3 bytes
    assert.deepEqual(decoder.push(hanBytes.subarray(0, 1)), []);
    assert.deepEqual(decoder.push(hanBytes.subarray(1, 2)), []);
    assert.deepEqual(decoder.push(hanBytes.subarray(2)), [
      { type: "key", data: "漢", name: "漢", text: "漢" },
    ]);

    const emojiBytes = Buffer.from("🚀", "utf8"); // 4 bytes
    assert.deepEqual(decoder.push(emojiBytes.subarray(0, 2)), []);
    assert.deepEqual(decoder.push(emojiBytes.subarray(2)), [
      { type: "key", data: "🚀", name: "🚀", text: "🚀" },
    ]);

    // Split CSI arrow
    assert.deepEqual(decoder.push("\x1b"), []);
    assert.deepEqual(decoder.push("["), []);
    assert.deepEqual(decoder.push("1;3"), []);
    assert.deepEqual(decoder.push("D"), [
      { type: "key", data: "\x1b[1;3D", name: "left", alt: true },
    ]);
    decoder.dispose();
  });

  it("handles bracketed paste across split markers with sanitization", () => {
    const decoder = new InputDecoder({ escTimeoutMs: 20 });
    assert.deepEqual(decoder.push("a\x1b[20"), [
      { type: "key", data: "a", name: "a", text: "a" },
    ]);
    assert.deepEqual(decoder.push("0~line1\r\n\x1b[31mred\x1b[0m\r"), []);
    assert.deepEqual(decoder.push("\x1b_Gimg\x1b\\\b\tline2\x1b[20"), []);
    assert.deepEqual(decoder.push("1~z"), [
      { type: "paste", text: "line1\nred\n\tline2" },
      { type: "key", data: "z", name: "z", text: "z" },
    ]);
    decoder.dispose();
  });

  it("uses ESC timeout to disambiguate bare Esc from Alt sequences", async () => {
    const seen: InputEvent[] = [];
    const decoder = new InputDecoder({ escTimeoutMs: 15, onEvent: (e) => seen.push(e) });

    // Bare Esc delivered after timeout
    decoder.push("\x1b");
    assert.equal(seen.length, 0);
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(seen, [{ type: "key", data: "\x1b", name: "escape" }]);

    // Alt+b arrives within timeout -> no bare Esc emitted
    seen.length = 0;
    decoder.push("\x1b");
    decoder.push("b");
    await new Promise((r) => setTimeout(r, 35));
    assert.deepEqual(seen, [{ type: "key", data: "\x1bb", name: "b", alt: true }]);

    // dispose() cancels pending timer
    seen.length = 0;
    decoder.push("\x1b");
    decoder.dispose();
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(seen.length, 0);
  });

  it("supports synchronous flush() and decodes navigation, Ctrl, Alt, and Kitty CSI u", () => {
    const decoder = new InputDecoder({ escTimeoutMs: 50 });
    assert.deepEqual(decoder.push("\x1b"), []);
    assert.deepEqual(decoder.flush(), [{ type: "key", data: "\x1b", name: "escape" }]);

    const batch = decoder.push(
      "\x1b[A\x1bOB\x1b[C\x1bOD\x1b[H\x1b[F\x1b[1~\x1b[4~\x1b[7~\x1b[8~\x1b[5~\x1b[6~\x1b[3~\x1b[Z\x1b[9;2u\x01\x1a\x1b[1;3C\x1bf\x1b\x7f\x1b\x08\x1b[13;2u\x1b[13;5u\x1b[13;2:3u",
    );
    const summary = batch.map((e) => {
      assert.equal(e.type, "key");
      return `${e.ctrl ? "C-" : ""}${e.alt ? "A-" : ""}${e.shift ? "S-" : ""}${e.name}`;
    });
    assert.deepEqual(summary, [
      "up",
      "down",
      "right",
      "left",
      "home",
      "end",
      "home",
      "end",
      "home",
      "end",
      "pageup",
      "pagedown",
      "delete",
      "S-tab",
      "S-tab",
      "C-a",
      "C-z",
      "A-right",
      "A-f",
      "A-backspace",
      "A-backspace",
      "S-enter",
      "C-enter",
    ]);
    decoder.dispose();
  });

  it("handles Alt+]/_/Shift+P without swallowing typing, skips CPR, Kitty 3rd param & PUA, Alt+emoji, shift modifyOtherKeys, and C1 CSI", async () => {
    const decoder = new InputDecoder({ escTimeoutMs: 10 });

    // HIGH #3: Alt+]/_/Shift+P followed by normal typing must not be swallowed
    assert.deepEqual(
      decoder.push("\x1b]hi").map((e) => (e.type === "key" ? `${e.alt ? "A-" : ""}${e.name}` : "paste")),
      ["A-]", "h", "i"],
    );
    assert.deepEqual(
      decoder.push("\x1b_ab").map((e) => (e.type === "key" ? `${e.alt ? "A-" : ""}${e.name}` : "paste")),
      ["A-_", "a", "b"],
    );
    assert.deepEqual(
      decoder.push("\x1bPab").map((e) => (e.type === "key" ? `${e.alt ? "A-" : ""}${e.shift ? "S-" : ""}${e.name}` : "paste")),
      ["A-S-p", "a", "b"],
    );

    // Terminated OSC/DCS/APC stdin responses are still skipped cleanly
    assert.deepEqual(decoder.push("\x1b]10;rgb:ffff/ffff/ffff\x07\x1bP>|kitty\x1b\\\x1b_GOK\x1b\\"), []);

    // Unterminated plausible OSC flushes as Alt+] + remaining keys on timeout instead of dropping buffer
    const flushedEvents: InputEvent[] = [];
    const timerDecoder = new InputDecoder({ escTimeoutMs: 10, onEvent: (e) => flushedEvents.push(e) });
    timerDecoder.push("\x1b]52;c");
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(flushedEvents[0]?.type === "key" && flushedEvents[0].name === "]" && flushedEvents[0].alt, true);
    assert.equal(
      flushedEvents
        .slice(1)
        .map((e) => (e.type === "key" ? e.text : ""))
        .join(""),
      "52;c",
    );
    timerDecoder.dispose();

    // HIGH #7: CPR ignored
    assert.deepEqual(decoder.push("\x1b[24;5R"), []);

    // HIGH #8: Kitty CSI u with associated text (3rd param)
    assert.deepEqual(decoder.push("\x1b[97;1;97u"), [
      { type: "key", data: "\x1b[97;1;97u", name: "a", text: "a" },
    ]);

    // HIGH #9: Kitty PUA functional key emits no printable text
    const pua = decoder.push("\x1b[57441u");
    assert.equal(pua.length, 1);
    assert.equal(pua[0].type, "key");
    assert.equal((pua[0] as Extract<InputEvent, { type: "key" }>).text, undefined);

    // MEDIUM #10: Alt+emoji keeps surrogate pair intact
    assert.deepEqual(decoder.push("\x1b😀"), [
      { type: "key", data: "\x1b😀", name: "😀", alt: true },
    ]);

    // MEDIUM #11: modifyOtherKeys uppercases a-z when shift is true
    assert.deepEqual(decoder.push("\x1b[27;2;97~"), [
      { type: "key", data: "\x1b[27;2;97~", name: "a", shift: true, text: "A" },
    ]);

    // LOW #20: 8-bit C1 CSI
    assert.deepEqual(decoder.push("x\x9bAy"), [
      { type: "key", data: "x", name: "x", text: "x" },
      { type: "key", data: "\x9bA", name: "up" },
      { type: "key", data: "y", name: "y", text: "y" },
    ]);

    decoder.dispose();
  });

  it("consumes X10 mouse sequences (even split across chunks) and decodes Kitty 3rd text param", () => {
    const decoder = new InputDecoder({ escTimeoutMs: 25 });

    // Complete X10 mouse packet between typing
    assert.deepEqual(
      decoder.push("a\x1b[M !\"b"),
      [
        { type: "key", data: "a", name: "a", text: "a" },
        { type: "key", data: "b", name: "b", text: "b" },
      ],
    );

    // X10 mouse split across chunks
    assert.deepEqual(decoder.push("\x1b["), []);
    assert.deepEqual(decoder.push("M "), []);
    assert.deepEqual(decoder.push("!"), []);
    assert.deepEqual(decoder.push("\"z"), [
      { type: "key", data: "z", name: "z", text: "z" },
    ]);

    // C1 X10 mouse packet
    assert.deepEqual(decoder.push("\x9bM !\"q"), [
      { type: "key", data: "q", name: "q", text: "q" },
    ]);

    // Incomplete X10 mouse dropped on flush
    assert.deepEqual(decoder.push("\x1b[M "), []);
    assert.deepEqual(decoder.flush(), []);

    // Kitty CSI u associated text (3rd param), multi-codepoint, omitted mods, and ctrl suppression
    assert.deepEqual(decoder.push("\x1b[101;1;233u"), [
      { type: "key", data: "\x1b[101;1;233u", name: "e", text: "é" },
    ]);
    assert.deepEqual(decoder.push("\x1b[101;1;101:769u"), [
      { type: "key", data: "\x1b[101;1;101:769u", name: "e", text: "e\u0301" },
    ]);
    assert.deepEqual(decoder.push("\x1b[97;;97u"), [
      { type: "key", data: "\x1b[97;;97u", name: "a", text: "a" },
    ]);
    assert.deepEqual(decoder.push("\x1b[97;5;97u"), [
      { type: "key", data: "\x1b[97;5;97u", name: "a", ctrl: true },
    ]);

    decoder.dispose();
  });
});
