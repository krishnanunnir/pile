import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stripTerminalSequences, visibleWidth } from "../src/tui/ansi.js";
import { Markdown, type MarkdownTheme } from "../src/tui/markdown.js";

function makeTheme(tag = "A"): MarkdownTheme {
  return {
    heading: (s) => `\x1b[1;34m[${tag}:H]${s}\x1b[0m`,
    link: (s) => `\x1b[36m${s}\x1b[0m`,
    linkUrl: (s) => `\x1b[2m${s}\x1b[0m`,
    code: (s) => `\x1b[33m${s}\x1b[0m`,
    codeBlock: (s) => `\x1b[32m${s}\x1b[0m`,
    codeBlockBorder: (s) => `\x1b[90m${s}\x1b[0m`,
    quote: (s) => `\x1b[37m${s}\x1b[0m`,
    quoteBorder: (s) => `\x1b[90m${s}\x1b[0m`,
    hr: (s) => `\x1b[90m${s}\x1b[0m`,
    listBullet: (s) => `\x1b[35m${s}\x1b[0m`,
    bold: (s) => `\x1b[1m${s}\x1b[0m`,
    italic: (s) => `\x1b[3m${s}\x1b[0m`,
    strikethrough: (s) => `\x1b[9m${s}\x1b[0m`,
    underline: (s) => `\x1b[4m${s}\x1b[0m`,
    text: (s) => s,
    codeBlockIndent: "  ",
  };
}

function assertFitsWidth(lines: string[], width: number): void {
  for (let i = 0; i < lines.length; i++) {
    const w = visibleWidth(lines[i]);
    assert.ok(
      w <= width,
      `line ${i} exceeded width ${width}: visibleWidth=${w}, line=${JSON.stringify(lines[i])}`,
    );
  }
}

describe("Markdown: basic block & inline syntax", () => {
  it("renders headings (H1-H6)", () => {
    const md = new Markdown(
      "# Title\n\n## Section\n\n### Sub\n\n###### Deep",
      0,
      0,
      makeTheme("T"),
    );
    const lines = md.render(60);
    assertFitsWidth(lines, 60);
    const plain = lines.map(stripTerminalSequences);
    assert.ok(plain.some((l) => l.includes("Title")));
    assert.ok(plain.some((l) => l.includes("Section")));
    assert.ok(plain.some((l) => l.includes("Sub") && !l.includes("###")));
    assert.ok(plain.some((l) => l.includes("Deep") && !l.includes("######")));
    assert.ok(plain.some((l) => /^─+$/.test(l)));
  });

  it("renders bold, italic, strikethrough, inline code, and links", () => {
    const text =
      "Use **bold**, __strong__, *italic*, _em_, ~~old~~, `fn(x)`, snake_case_name, [Docs](https://example.com/a_(b)), and [https://same.test](https://same.test).";
    const md = new Markdown(text, 0, 0, makeTheme("X"));
    const lines = md.render(80);
    assertFitsWidth(lines, 80);

    const joinedAnsi = lines.join("\n");
    const joinedPlain = stripTerminalSequences(lines.join(" "));

    assert.ok(joinedAnsi.includes("\x1b[1mbold\x1b[0m"));
    assert.ok(joinedAnsi.includes("\x1b[1mstrong\x1b[0m"));
    assert.ok(joinedAnsi.includes("\x1b[3mitalic\x1b[0m"));
    assert.ok(joinedAnsi.includes("\x1b[3mem\x1b[0m"));
    assert.ok(joinedAnsi.includes("\x1b[9mold\x1b[0m"));
    assert.ok(joinedAnsi.includes("\x1b[33mfn(x)\x1b[0m"));
    assert.ok(joinedPlain.includes("snake_case_name"));
    assert.ok(joinedPlain.includes("Docs (https://example.com/a_(b))"));
    assert.ok(joinedPlain.includes("https://same.test"));
    assert.ok(!joinedPlain.includes("(https://same.test)"));
  });

  it("handles nested bold/italic (***text***) and backslash escapes", () => {
    const md = new Markdown("***both*** and \\*literal\\* and **a `**` b**", 0, 0, makeTheme("N"));
    const lines = md.render(60);
    assertFitsWidth(lines, 60);
    const ansi = lines.join("\n");
    const plain = stripTerminalSequences(ansi);
    assert.ok(ansi.includes("\x1b[1m\x1b[3mboth\x1b[0m\x1b[0m"));
    assert.ok(plain.includes("*literal*"));
    assert.ok(ansi.includes("\x1b[1ma \x1b[33m**\x1b[0m b\x1b[0m"));

    // Odd closing run (**b***c***) closes bold innermost without stray * inside bold
    const odd = new Markdown("**b***c***", 0, 0, makeTheme("O")).render(40).join("\n");
    assert.ok(odd.includes("\x1b[1mb\x1b[0m"), `expected bold 'b' without trailing '*', got ${JSON.stringify(odd)}`);

    // Empty link label omits leading space
    const emptyLabel = new Markdown("[](https://example.com)", 0, 0, makeTheme("E")).render(40).map(stripTerminalSequences);
    assert.deepEqual(emptyLabel, ["(https://example.com)"]);
  });

  it("tolerates unclosed inline markers while streaming", () => {
    const md = new Markdown(
      "Wait **bolding *and `code ~~strike [link](https://x",
      0,
      0,
      makeTheme("S"),
    );
    const lines = md.render(60);
    assertFitsWidth(lines, 60);
    const plain = stripTerminalSequences(lines.join("\n"));
    assert.ok(plain.includes("**bolding"));
    assert.ok(plain.includes("`code"));
    assert.ok(plain.includes("~~strike"));
    assert.ok(plain.includes("[link](https://x"));
  });

  it("renders bullet, nested, task, and ordered lists", () => {
    const text = [
      "- top one",
      "  - nested a",
      "    - deep b",
      "* [ ] todo item",
      "+ [x] done item",
      "",
      "1. first item with a long description that wraps across columns cleanly",
      "2. second item",
    ].join("\n");
    const md = new Markdown(text, 0, 0, makeTheme("L"));
    const lines = md.render(42);
    assertFitsWidth(lines, 42);
    const plain = lines.map(stripTerminalSequences).join("\n");
    assert.ok(plain.includes("• top one"));
    assert.ok(plain.includes("  ◦ nested a"));
    assert.ok(plain.includes("    ▪ deep b"));
    assert.ok(plain.includes("☐ todo item"));
    assert.ok(plain.includes("☑ done item"));
    assert.ok(plain.includes("1. first item"));
    assert.ok(plain.includes("2. second item"));
  });

  it("renders blockquotes and horizontal rules", () => {
    const text = "> Quote line one\n>\n> Quote **line** two\n\n---\n\n***\n\n___";
    const md = new Markdown(text, 0, 0, makeTheme("Q"));
    const lines = md.render(30);
    assertFitsWidth(lines, 30);
    const plain = lines.map(stripTerminalSequences);
    assert.ok(plain.some((l) => l.startsWith("│ Quote line one")));
    assert.ok(plain.some((l) => l.startsWith("│ Quote line two")));
    const hrs = plain.filter((l) => l === "─".repeat(30));
    assert.equal(hrs.length, 3);
  });

  it("renders nested blockquotes and wrapped soft-line quotes within width", () => {
    const text = "> line one\n> line two\n>> nested quote";
    const md = new Markdown(text, 0, 0, makeTheme("Q"));
    const lines = md.render(28);
    assertFitsWidth(lines, 28);
    const plain = lines.map(stripTerminalSequences);
    assert.ok(plain.every((l) => l.startsWith("│")));
    assert.ok(plain.some((l) => l.includes("│ │ nested quote")));
  });

  it("handles paddingX and paddingY within width", () => {
    const md = new Markdown("Hello world", 2, 1, makeTheme("P"));
    const lines = md.render(20);
    assertFitsWidth(lines, 20);
    assert.equal(lines[0], "");
    assert.equal(lines[lines.length - 1], "");
    assert.ok(lines[1].startsWith("  Hello"));
  });

  it("returns empty array for empty or zero-width render", () => {
    const md = new Markdown("Hello");
    assert.deepEqual(md.render(0), []);
    const empty = new Markdown("");
    assert.deepEqual(empty.render(40), []);
  });
});

describe("Markdown: streaming fenced code blocks", () => {
  it("renders an unclosed streaming fence cleanly and closes it on next setText", () => {
    const md = new Markdown("```ts\nconst x = 1;\n\nconst y = 2;", 0, 0, makeTheme("C"));
    const openLines = md.render(40);
    assertFitsWidth(openLines, 40);
    const openPlain = openLines.map(stripTerminalSequences);
    assert.ok(openPlain[0].includes("ts"));
    assert.ok(openPlain.some((l) => l.includes("const x = 1;")));
    assert.ok(openPlain.some((l) => l.includes("const y = 2;")));
    // Unclosed fence should NOT have a closing bottom rule yet
    assert.notEqual(openPlain[openPlain.length - 1], "─".repeat(40));

    md.setText("```ts\nconst x = 1;\n\nconst y = 2;\n```");
    const closedLines = md.render(40);
    assertFitsWidth(closedLines, 40);
    const closedPlain = closedLines.map(stripTerminalSequences);
    assert.equal(closedPlain[closedPlain.length - 1], "─".repeat(40));
  });

  it("supports tilde fences and keeps literal markdown inside fences", () => {
    const md = new Markdown("~~~md\n**not bold**\n# not heading\n~~~", 0, 0, makeTheme("C"));
    const lines = md.render(40);
    assertFitsWidth(lines, 40);
    const plain = lines.map(stripTerminalSequences).join("\n");
    assert.ok(plain.includes("**not bold**"));
    assert.ok(plain.includes("# not heading"));
  });
});

describe("Markdown: GFM tables", () => {
  it("shrinks wide columns proportionally and fits strictly within width 40 and 80", () => {
    const text = [
      "| Feature | Status | Description with quite a lot of text |",
      "| :--- | :---: | ---: |",
      "| Streaming Markdown | ✅ | Incremental block caching keeps streaming fast even for very long outputs |",
      "| Escaped `a|b` \\| c | ok | Fits neatly inside narrow terminals |",
    ].join("\n");

    const md = new Markdown(text, 0, 0, makeTheme("G"));
    for (const width of [40, 80, 24, 10]) {
      const lines = md.render(width);
      assert.ok(lines.length >= 4);
      assertFitsWidth(lines, width);
    }

    const lines40 = md.render(40).map(stripTerminalSequences);
    assert.ok(lines40.some((l) => l.includes("│")));
    assert.ok(lines40.some((l) => l.includes("─")));
    assert.ok(lines40.some((l) => l.includes("a|b")));
  });

  it("fits CJK and emoji table cells strictly within narrow widths", () => {
    const text = [
      "| 項目 | 状態 | メモ |",
      "| :--- | :---: | ---: |",
      "| 漢字テスト | 🚀 | とても長い説明テキストです |",
      "| ok | 😀 | 123 |",
    ].join("\n");
    const md = new Markdown(text, 0, 0, makeTheme("G"));
    for (const width of [40, 24, 12, 6]) {
      const lines = md.render(width);
      assert.ok(lines.length >= 3);
      assertFitsWidth(lines, width);
    }
  });
});

describe("Markdown: security sanitization", () => {
  it("strips OSC 52, APC/Kitty graphics, C1 OSC, CR, BS, and raw CSI before parsing", () => {
    const hostile =
      "safe\x1b]52;c;ZGVhZGJlZWY=\x07" +
      "\x1b_Gf=32,s=1,v=1;AAAA\x1b\\" +
      "\x9d52;c;YWJj\x9c" +
      "\x1b[31mINJECTED\x1b[0m" +
      "\x08BACK" +
      "\rCRLINE" +
      "\n\n```\n\x1b]52;c;code\x07\x1b_APC\x1b\\ok\n```";

    const md = new Markdown(hostile, 0, 0);
    const lines = md.render(80);
    assertFitsWidth(lines, 80);
    const joined = lines.join("\n");

    assert.ok(!joined.includes("\x1b]52"));
    assert.ok(!joined.includes("ZGVhZGJlZWY="));
    assert.ok(!joined.includes("\x1b_G"));
    assert.ok(!joined.includes("AAAA"));
    assert.ok(!joined.includes("\x9d"));
    assert.ok(!joined.includes("\x9c"));
    assert.ok(!joined.includes("\x1b[31m"));
    assert.ok(!joined.includes("\x08"));
    assert.ok(!joined.includes("\r"));
    assert.ok(!joined.includes("APC"));
    assert.ok(joined.includes("INJECTED"));
    assert.ok(joined.includes("safe"));
    assert.ok(joined.includes("CRLINE"));
    assert.ok(joined.includes("ok"));
  });
});

describe("Markdown: live theme getter", () => {
  it("immediately invalidates cached blocks when dynamic theme reference changes", () => {
    let activeTheme = makeTheme("DARK");
    const md = new Markdown("# Header\n\nParagraph", 0, 0, () => activeTheme);

    const first = md.render(40).join("\n");
    assert.ok(first.includes("[DARK:H]"));

    activeTheme = makeTheme("LIGHT");
    const immediate = md.render(40).join("\n");
    assert.ok(immediate.includes("[LIGHT:H]"));
    assert.ok(!immediate.includes("[DARK:H]"));

    md.invalidate();
    const afterInvalidate = md.render(40).join("\n");
    assert.ok(afterInvalidate.includes("[LIGHT:H]"));
  });
});

describe("Markdown: incremental block caching", () => {
  it("reuses closed blocks across 100 streaming appends to the trailing block", () => {
    const prefix =
      "# Intro\n\nFirst closed paragraph.\n\n```js\nconsole.log(1);\n```\n\n";
    let text = prefix + "start";
    const md = new Markdown(text, 0, 0, makeTheme("I"));
    md.render(60);

    const closedBefore = md.stats.closedBlocks;
    const parsedBefore = md.stats.blocksParsed;
    const hitsBefore = md.stats.cacheHits;
    assert.equal(closedBefore, 3);

    const chunks = 100;
    for (let i = 0; i < chunks; i++) {
      text += ` w${i}`;
      md.setText(text);
      const lines = md.render(60);
      assertFitsWidth(lines, 60);
    }

    assert.equal(md.stats.closedBlocks, 3);
    // Only the 1 trailing active block should be parsed per chunk
    assert.equal(md.stats.blocksParsed - parsedBefore, chunks);
    // All 3 closed blocks should hit cache on every single chunk
    assert.equal(md.stats.cacheHits - hitsBefore, chunks * 3);
  });

  it("handles non-append edits cleanly and keeps getText() accurate", () => {
    const md = new Markdown("Block A\n\nBlock B", 0, 0, makeTheme("E"));
    assert.equal(md.getText(), "Block A\n\nBlock B");
    md.render(40);

    md.setText("Block X\n\nBlock Y");
    assert.equal(md.getText(), "Block X\n\nBlock Y");
    const plain = md.render(40).map(stripTerminalSequences).join("\n");
    assert.ok(plain.includes("Block X"));
    assert.ok(plain.includes("Block Y"));
    assert.ok(!plain.includes("Block A"));
  });
});

describe("Markdown: UX & parsing fixes", () => {
  it("caps prose/headings/HR/quotes/lists/fence borders at 100 while keeping code contents and tables full width", () => {
    const longWord = "word ".repeat(35).trim();
    const longCode = `const s = "${"a".repeat(120)}";`;
    const md = new Markdown(
      [
        `# ${longWord}`,
        "",
        longWord,
        "",
        "---",
        "",
        "```ts",
        longCode,
        "```",
        "",
        "| ColA | ColB |",
        "| --- | --- |",
        `| ${"x".repeat(60)} | ${"y".repeat(60)} |`,
      ].join("\n"),
      0,
      0,
      makeTheme("W"),
    );

    const lines = md.render(140);
    assertFitsWidth(lines, 140);
    const plain = lines.map(stripTerminalSequences);

    // HR capped at 100
    assert.ok(plain.includes("─".repeat(100)));
    assert.ok(!plain.includes("─".repeat(140)));

    // Code fence border capped at 100, while longCode content stays on one unwrapped line (>100)
    const codeLine = plain.find((l) => l.includes("const s ="));
    assert.ok(codeLine);
    assert.ok(visibleWidth(codeLine) > 120, `expected full-width code line, got width ${visibleWidth(codeLine)}`);

    // GFM table uses >100 width
    const tableBorder = plain.find((l) => l.startsWith("┌"));
    assert.ok(tableBorder && visibleWidth(tableBorder) > 100);
  });

  it("supports 4+-space indented code fences under list items and strips opening indent", () => {
    const doc = [
      "- First item",
      "",
      "    ```js",
      "    const answer = 42;",
      "      return answer;",
      "    ```",
      "",
      "- Second item",
    ].join("\n");
    const md = new Markdown(doc, 0, 0, makeTheme("F"));
    const plain = md.render(60).map(stripTerminalSequences);

    assert.ok(plain.some((l) => l.includes("• First item")));
    assert.ok(plain.some((l) => l.includes("js")));
    assert.ok(plain.some((l) => l.includes("const answer = 42;") && !l.includes("        const")));
    assert.ok(plain.some((l) => l.includes("  return answer;")));
    assert.ok(plain.some((l) => l.includes("• Second item")));
  });

  it("keeps list blocks open across blank lines with indented continuation paragraphs", () => {
    const doc = [
      "- item one",
      "",
      "  continuation paragraph stays indented",
      "",
      "- item two",
    ].join("\n");
    const md = new Markdown(doc, 0, 0, makeTheme("L"));
    const plain = md.render(60).map(stripTerminalSequences);
    assert.equal(md.stats.closedBlocks, 0);
    assert.ok(plain.some((l) => l.startsWith("• item one")));
    assert.ok(plain.some((l) => l.startsWith("  continuation paragraph")));
    assert.ok(plain.some((l) => l.startsWith("• item two")));
  });

  it("hard-wraps code lines preserving spaces and prefixes continuations with dim ↪ ", () => {
    const cmd = "curl -H 'Accept: application/json' https://example.test/api/v1/items";
    const md = new Markdown(`\`\`\`sh\n${cmd}\n\`\`\``, 0, 0, makeTheme("H"));
    const lines = md.render(30);
    assertFitsWidth(lines, 30);
    const plain = lines.map(stripTerminalSequences);
    const contLines = plain.filter((l) => l.includes("↪ "));
    assert.ok(contLines.length >= 1, "expected wrapped continuation marker");

    // Reconstructing code content without indent and ↪ marker recovers original verbatim
    const codeRows = plain.slice(1, -1).map((l) => {
      const stripped = l.replace(/^  /, "");
      return stripped.startsWith("↪ ") ? stripped.slice(2) : stripped;
    });
    assert.equal(codeRows.join(""), cmd);
  });

  it("preserves underscores inside non-ASCII identifiers", () => {
    const text = "café_latte_foo переменная_имя देवनागरी_नाम";
    const md = new Markdown(text, 0, 0, makeTheme("U"));
    const plain = md.render(80).map(stripTerminalSequences).join(" ");
    assert.ok(plain.includes("café_latte_foo"));
    assert.ok(plain.includes("переменная_имя"));
    assert.ok(plain.includes("देवनागरी_नाम"));
  });
});
