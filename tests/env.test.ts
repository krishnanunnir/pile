import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  findExtraConfigDir,
  findPileHome,
  loadPileContext,
  loadSettings,
  parseFrontmatter,
} from "../src/env/config.js";
import { FileIndex, parseNullDelimitedBuffer } from "../src/env/files.js";
import { notifyTurnComplete, sessionEmoji, TabTitleController } from "../src/env/notify.js";
import { DEFAULT_PALETTES, listThemeNames, loadTheme } from "../src/env/theme.js";

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function withEnv<T>(patch: Record<string, string | undefined>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {};
  for (const key of Object.keys(patch)) {
    saved[key] = process.env[key];
    const val = patch[key];
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
  try {
    return fn();
  } finally {
    for (const [key, val] of Object.entries(saved)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  }
}

function makeFakeStream(isTTY: boolean) {
  const writes: string[] = [];
  const stream = {
    isTTY,
    write(chunk: string) {
      writes.push(chunk);
      return true;
    },
  } as unknown as NodeJS.WriteStream;
  return { stream, writes };
}

describe("theme", () => {
  it("exposes built-in minimal, tokyonight, and tokyonight-day palettes", () => {
    assert.ok(DEFAULT_PALETTES.minimal);
    assert.ok(DEFAULT_PALETTES.tokyonight);
    assert.ok(DEFAULT_PALETTES["tokyonight-day"]);
  });

  it("lists themes from pileHome, extraConfigDir, and built-ins deduped, preferring pileHome", () => {
    const pileHome = makeTmp("pile-themes-home-");
    const extraDir = makeTmp("pile-themes-extra-");
    mkdirSync(join(pileHome, "themes"), { recursive: true });
    mkdirSync(join(extraDir, "themes"), { recursive: true });
    writeFileSync(join(extraDir, "themes", "custom-a.json"), JSON.stringify({ name: "custom-a", colors: { accent: "#111111" } }));
    writeFileSync(join(extraDir, "themes", "minimal.json"), "{}");
    writeFileSync(join(pileHome, "themes", "custom-b.json"), "{}");
    writeFileSync(join(pileHome, "themes", "custom-a.json"), JSON.stringify({ name: "custom-a", colors: { accent: "#222222" } }));

    const names = listThemeNames(pileHome, extraDir);
    assert.deepEqual(names, ["custom-a", "custom-b", "minimal", "tokyonight", "tokyonight-day"]);

    const loaded = loadTheme("custom-a", pileHome, extraDir);
    assert.equal(loaded.palette.accent, "#222222");
  });

  it("parses vars references, hex colors, and 256-color ints", () => {
    const pileHome = makeTmp("pile-theme-parse-");
    mkdirSync(join(pileHome, "themes"), { recursive: true });
    writeFileSync(
      join(pileHome, "themes", "mix.json"),
      JSON.stringify({
        name: "mix",
        vars: {
          primary: "#0f0",
          alias: "primary",
          idx: 196,
        },
        colors: {
          accent: "alias",
          error: "idx",
          success: 42,
          warning: "214",
          muted: "#123456",
          toolDiffAdded: "#00ff00",
          toolDiffRemoved: "#ff0000",
        },
      }),
    );

    withEnv({ NO_COLOR: undefined, COLORTERM: "truecolor", TERM: "xterm-256color" }, () => {
      const theme = loadTheme("mix", pileHome);
      assert.equal(theme.name, "mix");
      assert.equal(theme.palette.accent, "#00ff00");
      assert.equal(theme.palette.error, "196");
      assert.equal(theme.palette.success, "42");
      assert.equal(theme.palette.warning, "214");
      assert.equal(theme.palette.muted, "#123456");
      assert.equal(theme.accent("hi"), "\x1b[38;2;0;255;0mhi\x1b[39m");
      assert.equal(theme.error("bad"), "\x1b[38;5;196mbad\x1b[39m");
      assert.equal(theme.bold("B"), "\x1b[1mB\x1b[22m");
      assert.equal(theme.italic("I"), "\x1b[3mI\x1b[23m");
      assert.equal(theme.bold(theme.accent("hi")), "\x1b[1m\x1b[38;2;0;255;0mhi\x1b[39m\x1b[22m");
      assert.equal(theme.diffAdd("+a"), "\x1b[38;2;0;255;0m+a\x1b[39m");
      assert.equal(theme.diffRemove("-b"), "\x1b[38;2;255;0;0m-b\x1b[39m");
    });
  });

  it("degrades hex colors to 256-color using real xterm cube levels when TERM is xterm-256color without truecolor COLORTERM", () => {
    withEnv({ NO_COLOR: undefined, COLORTERM: undefined, TERM: "xterm-256color" }, () => {
      const pileHome = makeTmp("pile-theme-256-");
      mkdirSync(join(pileHome, "themes"), { recursive: true });
      // Cube levels are 0, 95, 135, 175, 215, 255.
      // #5f0000 (95, 0, 0) -> (1, 0, 0) -> 16 + 36 = 52
      // #870000 (135, 0, 0) -> (2, 0, 0) -> 16 + 72 = 88
      // #af5f00 (175, 95, 0) -> (3, 1, 0) -> 16 + 108 + 6 = 130
      // #300000 (48, 0, 0) -> grey ramp 233 (18, 18, 18, dist²=1548) beats cube 52 (95, 0, 0, dist²=2209)
      writeFileSync(
        join(pileHome, "themes", "cube.json"),
        JSON.stringify({
          name: "cube",
          colors: {
            accent: "#5f0000",
            warning: "#870000",
            error: "#af5f00",
            success: "#300000",
          },
        }),
      );
      const theme = loadTheme("cube", pileHome);
      assert.equal(theme.accent("hi"), "\x1b[38;5;52mhi\x1b[39m");
      assert.equal(theme.warning("hi"), "\x1b[38;5;88mhi\x1b[39m");
      assert.equal(theme.error("hi"), "\x1b[38;5;130mhi\x1b[39m");
      assert.equal(theme.success("hi"), "\x1b[38;5;233mhi\x1b[39m");
    });
  });

  it("uses terminal default foreground for minimal text and keeps high-contrast palettes", () => {
    withEnv({ NO_COLOR: undefined, COLORTERM: "truecolor", TERM: "xterm-256color" }, () => {
      const minimal = loadTheme("minimal");
      assert.equal(minimal.text("hello"), "hello");
      assert.equal(minimal.palette.dim, "#949494");
      assert.ok(minimal.userBg && minimal.userBg("hi").includes("\x1b[48;2;"));
      assert.ok(minimal.codeBg && minimal.codeBg("x").includes("\x1b[48;2;"));
      // Nested color resets reopen outer color.
      const nested = minimal.accent(`a ${minimal.error("b")} c`);
      assert.ok(nested.includes("\x1b[38;2;122;162;247m c\x1b[39m"));

      const tn = loadTheme("tokyonight");
      assert.equal(tn.palette.dim, "#9e9e9e");
      assert.match(tn.text("hello"), /^\x1b\[38;2;/);

      const day = loadTheme("tokyonight-day");
      assert.equal(day.palette.dim, "#585858");
      assert.equal(day.palette.muted, "#444e80");
      assert.equal(day.palette.error, "#af005f");
      assert.equal(day.palette.diffRemove, "#af005f");
      assert.equal(day.palette.accent, "#5f00af");
      assert.equal(day.palette.warning, "#6b4a00");
      assert.equal(day.palette.success, "#005f00");
      assert.equal(day.palette.diffAdd, "#005f00");
    });
  });

  it("reopens outer inline style after nested close", () => {
    withEnv({ NO_COLOR: undefined, COLORTERM: "truecolor", TERM: "xterm-256color" }, () => {
      const theme = loadTheme("tokyonight");
      const nested = theme.bold(`a ${theme.bold("b")} c`);
      assert.equal(nested, "\x1b[1ma \x1b[1mb\x1b[22m\x1b[1m c\x1b[22m");
      assert.equal(theme.bold(""), "");
    });
  });

  it("warns to stderr when a custom theme JSON fails to parse", () => {
    const pileHome = makeTmp("pile-theme-bad-");
    mkdirSync(join(pileHome, "themes"), { recursive: true });
    writeFileSync(join(pileHome, "themes", "broken.json"), "{not-json");
    const chunks: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stderr.write;
    try {
      const theme = loadTheme("broken", pileHome);
      assert.equal(theme.name, "minimal");
      assert.match(chunks.join(""), /broken\.json/);
    } finally {
      process.stderr.write = origWrite;
    }
  });

  it("respects NO_COLOR (keeps bold/italic) and TERM=dumb (disables styles too)", () => {
    withEnv({ NO_COLOR: "1", COLORTERM: "truecolor", TERM: "xterm-256color" }, () => {
      const theme = loadTheme("tokyonight");
      assert.equal(theme.accent("hello"), "hello");
      assert.equal(theme.error("err"), "err");
      assert.equal(theme.bold("bold"), "\x1b[1mbold\x1b[22m");
      assert.equal(theme.italic("italic"), "\x1b[3mitalic\x1b[23m");
      assert.equal(theme.diffAdd("+x"), "+x");
      assert.equal(theme.diffRemove("-x"), "-x");
    });

    withEnv({ NO_COLOR: undefined, COLORTERM: "truecolor", TERM: "dumb" }, () => {
      const theme = loadTheme("tokyonight");
      assert.equal(theme.accent("hello"), "hello");
      assert.equal(theme.bold("bold"), "bold");
      assert.equal(theme.italic("italic"), "italic");
    });
  });

  it("rejects path traversal names and does not read files outside themes/", () => {
    const parent = makeTmp("pile-theme-trav-");
    const pileHome = join(parent, "pile");
    mkdirSync(join(pileHome, "themes"), { recursive: true });
    writeFileSync(
      join(parent, "secret.json"),
      JSON.stringify({ name: "leaked", colors: { accent: "#ff00ff" } }),
    );
    writeFileSync(
      join(pileHome, "secret.json"),
      JSON.stringify({ name: "leaked-inner", colors: { accent: "#ff00ff" } }),
    );

    for (const bad of ["../../etc/passwd", "../secret", "../../secret", "a/b", "a\\b", ".."]) {
      const theme = loadTheme(bad, pileHome);
      assert.equal(theme.name, "minimal");
      assert.equal(theme.palette.name, "minimal");
      assert.equal(theme.palette.accent, DEFAULT_PALETTES.minimal.accent);
    }
  });

  it("falls back honestly to name 'minimal' when requested theme is missing", () => {
    const pileHome = makeTmp("pile-theme-missing-");
    mkdirSync(join(pileHome, "themes"), { recursive: true });
    const theme = loadTheme("dark", pileHome);
    assert.equal(theme.name, "minimal");
    assert.equal(theme.palette.name, "minimal");
    assert.equal(theme.palette.accent, DEFAULT_PALETTES.minimal.accent);
  });

  it("discovers and loads symlinked theme JSON files", () => {
    const pileHome = makeTmp("pile-theme-symlink-home-");
    const external = makeTmp("pile-theme-symlink-ext-");
    mkdirSync(join(pileHome, "themes"), { recursive: true });
    const extFile = join(external, "linked.json");
    writeFileSync(
      extFile,
      JSON.stringify({ name: "linked", colors: { accent: "#112233" } }),
    );
    symlinkSync(extFile, join(pileHome, "themes", "linked.json"));

    const names = listThemeNames(pileHome);
    assert.ok(names.includes("linked"));
    const theme = loadTheme("linked", pileHome);
    assert.equal(theme.name, "linked");
    assert.equal(theme.palette.accent, "#112233");
  });
});

describe("config", () => {
  it("resolves PILE_HOME, default ~/.pile, and explicit extra config dir only", () => {
    const customHome = makeTmp("pile-home-env-");
    const extraDir = makeTmp("pile-extra-env-");
    withEnv(
      {
        PILE_HOME: customHome,
        PILE_EXTRA_CONFIG_DIR: undefined,
        PI_CODING_AGENT_DIR: extraDir,
      },
      () => {
        assert.equal(findPileHome(), customHome);
        assert.equal(findExtraConfigDir(), undefined);
        assert.equal(findExtraConfigDir(extraDir), extraDir);
      },
    );

    withEnv({ PILE_HOME: undefined, PILE_EXTRA_CONFIG_DIR: extraDir }, () => {
      assert.equal(findPileHome(), join(homedir(), ".pile"));
      assert.equal(findExtraConfigDir(), extraDir);
    });
  });

  it("does NOT silently read ~/pi/agent or ~/.pi/agent unless extraConfigDir is explicitly provided", () => {
    const home = makeTmp("pile-isolated-home-");
    const pileHome = join(home, ".pile");
    const piDir = join(home, "pi", "agent");
    const dotPiDir = join(home, ".pi", "agent");
    const cwd = makeTmp("pile-isolated-cwd-");

    mkdirSync(join(piDir, "skills", "pi-only"), { recursive: true });
    mkdirSync(join(dotPiDir, "skills", "dot-pi-only"), { recursive: true });
    writeFileSync(join(piDir, "AGENTS.md"), "SECRET_PI_AGENT_RULES");
    writeFileSync(join(piDir, "TOOLS.md"), "SECRET_PI_TOOLS");
    writeFileSync(join(piDir, "settings.json"), JSON.stringify({ theme: "tokyonight" }));
    writeFileSync(
      join(piDir, "skills", "pi-only", "SKILL.md"),
      "---\nname: pi-only\ndescription: should not load\n---\nBody",
    );
    writeFileSync(join(dotPiDir, "AGENTS.md"), "SECRET_DOT_PI_RULES");
    writeFileSync(
      join(dotPiDir, "skills", "dot-pi-only", "SKILL.md"),
      "---\nname: dot-pi-only\ndescription: should not load\n---\nBody",
    );

    withEnv(
      {
        HOME: home,
        PILE_HOME: pileHome,
        PILE_EXTRA_CONFIG_DIR: undefined,
        PI_CODING_AGENT_DIR: piDir,
      },
      () => {
        const ctx = loadPileContext({ cwd });
        assert.equal(ctx.pileHome, pileHome);
        assert.equal(ctx.extraConfigDir, undefined);
        assert.equal(ctx.themeName, "minimal");
        assert.deepEqual(ctx.agentsMd, []);
        assert.equal(ctx.toolsMd, undefined);
        assert.equal(ctx.systemPromptAppend, "");
        assert.deepEqual(ctx.skills, []);
        assert.deepEqual(ctx.agents, []);
      },
    );

    // Also verify against real ~/pi/agent if present on this host.
    const realPi = join(homedir(), "pi", "agent");
    if (existsSync(realPi)) {
      withEnv(
        {
          PILE_HOME: makeTmp("pile-no-real-pi-"),
          PILE_EXTRA_CONFIG_DIR: undefined,
          PI_CODING_AGENT_DIR: undefined,
        },
        () => {
          const ctx = loadPileContext({ cwd: makeTmp("pile-no-real-pi-cwd-") });
          assert.equal(ctx.extraConfigDir, undefined);
          assert.equal(ctx.skills.length, 0);
          assert.equal(ctx.agents.length, 0);
          assert.equal(ctx.systemPromptAppend, "");
        },
      );
    }
  });

  it("loads settings.json safely (defaultAgent and theme)", () => {
    const pileHome = makeTmp("pile-settings-");
    assert.deepEqual(loadSettings(pileHome), {});

    writeFileSync(join(pileHome, "settings.json"), "{not-valid-json");
    assert.deepEqual(loadSettings(pileHome), {});

    writeFileSync(
      join(pileHome, "settings.json"),
      JSON.stringify({ defaultAgent: "  vibe  ", theme: "tokyonight" }),
    );
    assert.deepEqual(loadSettings(pileHome), { defaultAgent: "vibe", theme: "tokyonight" });
  });

  it("loads AGENTS/TOOLS/APPEND_SYSTEM, skills, agents, keybindings, and theme precedence with explicit extraConfigDir", () => {
    const pileHome = makeTmp("pile-ctx-home-");
    const extraDir = makeTmp("pile-ctx-extra-");
    const cwd = makeTmp("pile-ctx-project-");
    mkdirSync(join(extraDir, "skills", "alpha"), { recursive: true });
    mkdirSync(join(extraDir, "agents"), { recursive: true });
    mkdirSync(join(pileHome, "skills", "beta"), { recursive: true });
    mkdirSync(join(cwd, ".pile", "skills", "alpha"), { recursive: true });
    mkdirSync(join(cwd, ".pile", "agents"), { recursive: true });

    // Symlinked skill directory
    const externalSkill = makeTmp("pile-ext-skill-");
    writeFileSync(
      join(externalSkill, "SKILL.md"),
      "---\nname: linked\ndescription: Linked skill desc\n---\n\n# Linked\n",
    );
    symlinkSync(externalSkill, join(extraDir, "skills", "linked"));

    writeFileSync(join(extraDir, "AGENTS.md"), "Extra rules");
    writeFileSync(join(extraDir, "TOOLS.md"), "Extra tools");
    writeFileSync(join(extraDir, "APPEND_SYSTEM.md"), "Extra append");
    writeFileSync(join(extraDir, "settings.json"), JSON.stringify({ theme: "tokyonight" }));
    writeFileSync(
      join(extraDir, "keybindings.json"),
      JSON.stringify({ "app.tree.foldOrUp": ["left"], "app.quit": ["ctrl+q"] }),
    );

    writeFileSync(join(pileHome, "AGENTS.md"), "Global pile rules");
    writeFileSync(join(pileHome, "TOOLS.md"), "Global pile tools");
    writeFileSync(join(pileHome, "APPEND_SYSTEM.md"), "Global pile append");
    writeFileSync(join(pileHome, "settings.json"), JSON.stringify({ theme: "tokyonight-day" }));
    writeFileSync(
      join(pileHome, "keybindings.json"),
      JSON.stringify({ "app.quit": ["ctrl+c", "ctrl+d"] }),
    );

    writeFileSync(join(cwd, "AGENTS.md"), "Project rules");
    writeFileSync(join(cwd, ".pile", "AGENTS.md"), "Nested project rules");

    writeFileSync(
      join(extraDir, "skills", "alpha", "SKILL.md"),
      "---\nname: alpha\ndescription: Extra alpha\n---\nBody",
    );
    writeFileSync(
      join(pileHome, "skills", "beta", "SKILL.md"),
      "---\nname: beta\ndescription: Pile beta\n---\nBody",
    );
    writeFileSync(
      join(cwd, ".pile", "skills", "alpha", "SKILL.md"),
      "---\nname: alpha\ndescription: Project alpha override\n---\nBody",
    );

    writeFileSync(
      join(extraDir, "agents", "worker.md"),
      "---\nname: worker\ndescription: Fast worker\ntools: read, grep, edit\nmodel: test/model:high\nthinking: medium\n---\n\nYou are worker.",
    );
    writeFileSync(
      join(cwd, ".pile", "agents", "reviewer.md"),
      "---\nname: reviewer\ndescription: Reviews diffs\ntools:\n  - read\n  - bash\n---\n\nReview carefully.",
    );

    withEnv({ PILE_HOME: pileHome, PILE_EXTRA_CONFIG_DIR: undefined }, () => {
      const ctx = loadPileContext({ cwd, extraConfigDir: extraDir });
      assert.equal(ctx.pileHome, pileHome);
      assert.equal(ctx.extraConfigDir, extraDir);
      assert.equal(ctx.themeName, "tokyonight-day");
      assert.equal(ctx.agentsMd.length, 4);
      assert.equal(ctx.toolsMd, "Extra tools\n\nGlobal pile tools");
      assert.match(ctx.systemPromptAppend, /Extra rules/);
      assert.match(ctx.systemPromptAppend, /Global pile rules/);
      assert.match(ctx.systemPromptAppend, /Extra tools/);
      assert.match(ctx.systemPromptAppend, /Global pile tools/);
      assert.match(ctx.systemPromptAppend, /Extra append/);
      assert.match(ctx.systemPromptAppend, /Global pile append/);
      assert.match(ctx.systemPromptAppend, /Project rules/);
      assert.match(ctx.systemPromptAppend, /Nested project rules/);

      assert.deepEqual(
        ctx.skills.map((s) => ({ name: s.name, description: s.description, source: s.source })),
        [
          { name: "alpha", description: "Project alpha override", source: "project" },
          { name: "beta", description: "Pile beta", source: "pile" },
          { name: "linked", description: "Linked skill desc", source: "extra" },
        ],
      );

      assert.equal(ctx.agents.length, 2);
      const worker = ctx.agents.find((a) => a.name === "worker")!;
      assert.deepEqual(worker.tools, ["read", "grep", "edit"]);
      assert.equal(worker.model, "test/model:high");
      assert.equal(worker.thinking, "medium");
      assert.equal(worker.body, "You are worker.");

      const reviewer = ctx.agents.find((a) => a.name === "reviewer")!;
      assert.deepEqual(reviewer.tools, ["read", "bash"]);

      assert.deepEqual(ctx.keybindings, {
        "app.tree.foldOrUp": ["left"],
        "app.quit": ["ctrl+c", "ctrl+d"],
      });

      const overridden = loadPileContext({ cwd, extraConfigDir: extraDir, themeOverride: "minimal" });
      assert.equal(overridden.themeName, "minimal");
    });
  });

  it("read-only smoke test against real ~/pi/agent ONLY when passed as extraConfigDir", () => {
    const realPi = join(homedir(), "pi", "agent");
    if (!existsSync(realPi)) return;

    const pileHome = makeTmp("pile-smoke-home-");
    withEnv({ PILE_HOME: pileHome, PILE_EXTRA_CONFIG_DIR: undefined }, () => {
      const ctx = loadPileContext({ cwd: makeTmp("pile-real-smoke-"), extraConfigDir: realPi });
      assert.equal(ctx.extraConfigDir, realPi);
      assert.ok(ctx.themes.includes("minimal"));
      assert.ok(ctx.themes.includes("tokyonight"));
      assert.ok(ctx.systemPromptAppend.length > 0);
      assert.ok(ctx.skills.length > 0);
      assert.ok(ctx.agents.length > 0);

      const minimal = loadTheme("minimal", pileHome, realPi);
      assert.equal(minimal.name, "minimal");
      assert.equal(minimal.palette.accent, "#7aa2f7");
      assert.equal(minimal.palette.diffAdd, "#8fbf7f");
      assert.equal(minimal.palette.diffRemove, "#e07a7a");

      const tn = loadTheme("tokyonight", pileHome, realPi);
      assert.equal(tn.palette.accent, "#bb9af7");
    });
  });

  it("parses YAML block scalars (>, >-, >+, |, |-, |+) and escaped quotes", () => {
    const doc = [
      "---",
      'title: "Hello \\"world\\"\\\\end"',
      "folded_strip: >-",
      "  line one",
      "  line two",
      "",
      "  para two",
      "folded_clip: >",
      "  alpha",
      "  beta",
      "folded_keep: >+",
      "  one",
      "  two",
      "",
      "literal_clip: |",
      "  first",
      "  second",
      "literal_strip: |-",
      "  keep",
      "    indented",
      "literal_keep: |+",
      "  top",
      "  bottom",
      "",
      "---",
      "",
      "Body text.",
    ].join("\n");

    const parsed = parseFrontmatter(doc);
    assert.equal(parsed.fields.title, 'Hello "world"\\end');
    assert.equal(parsed.fields.folded_strip, "line one line two\npara two");
    assert.equal(parsed.fields.folded_clip, "alpha beta\n");
    assert.equal(parsed.fields.folded_keep, "one two\n\n");
    assert.equal(parsed.fields.literal_clip, "first\nsecond\n");
    assert.equal(parsed.fields.literal_strip, "keep\n  indented");
    assert.equal(parsed.fields.literal_keep, "top\nbottom\n\n");
    assert.equal(parsed.body, "Body text.");
  });

  it("parses real ~/pi/agent/skills/investigate/SKILL.md description when present", () => {
    const skillPath = join(homedir(), "pi", "agent", "skills", "investigate", "SKILL.md");
    if (!existsSync(skillPath)) return;

    const raw = readFileSync(skillPath, "utf8");
    const parsed = parseFrontmatter(raw);
    assert.equal(parsed.fields.name, "investigate");
    assert.equal(typeof parsed.fields.description, "string");
    const desc = parsed.fields.description as string;
    assert.ok(!desc.startsWith(">-"));
    assert.ok(desc.startsWith("Evidence-first investigation"));
    assert.ok(desc.length > 100);
  });

  it("skips oversized AGENTS.md / TOOLS.md files (> 256 KiB) and notes omitted prompt sections", () => {
    const pileHome = makeTmp("pile-huge-home-");
    const cwd = makeTmp("pile-huge-cwd-");
    writeFileSync(join(pileHome, "AGENTS.md"), "A".repeat(300 * 1024));
    writeFileSync(join(pileHome, "TOOLS.md"), "T".repeat(300 * 1024));
    writeFileSync(join(cwd, "AGENTS.md"), "Small project rule");

    withEnv({ PILE_HOME: pileHome, PILE_EXTRA_CONFIG_DIR: undefined }, () => {
      const ctx = loadPileContext({ cwd });
      assert.deepEqual(ctx.agentsMd, ["Small project rule"]);
      assert.equal(ctx.toolsMd, undefined);
      assert.match(ctx.systemPromptAppend, /Small project rule/);
    });

    const capHome = makeTmp("pile-cap-home-");
    const capExtra = makeTmp("pile-cap-extra-");
    const capCwd = makeTmp("pile-cap-cwd-");
    writeFileSync(join(capExtra, "AGENTS.md"), "E".repeat(6000));
    writeFileSync(join(capHome, "AGENTS.md"), "G".repeat(6000));
    writeFileSync(join(capHome, "TOOLS.md"), "T".repeat(6000));
    writeFileSync(join(capCwd, "AGENTS.md"), "P".repeat(6000));

    withEnv({ PILE_HOME: capHome, PILE_EXTRA_CONFIG_DIR: undefined }, () => {
      const ctx = loadPileContext({ cwd: capCwd, extraConfigDir: capExtra });
      assert.match(ctx.systemPromptAppend, /omitted prompt context sections/i);
      assert.match(ctx.systemPromptAppend, /Project AGENTS\.md/);
    });
  });

  it("supports project .pile/settings.json theme override only and project .pile/themes discovery", () => {
    const pileHome = makeTmp("pile-proj-home-");
    const cwd = makeTmp("pile-proj-cwd-");
    mkdirSync(join(cwd, ".pile", "themes"), { recursive: true });
    writeFileSync(
      join(pileHome, "settings.json"),
      JSON.stringify({ theme: "tokyonight", defaultAgent: "claude-acp" }),
    );
    writeFileSync(
      join(cwd, ".pile", "settings.json"),
      JSON.stringify({ theme: "proj-theme", defaultAgent: "evil-agent" }),
    );
    writeFileSync(
      join(cwd, ".pile", "themes", "proj-theme.json"),
      JSON.stringify({ name: "proj-theme", colors: { accent: "#123456" } }),
    );

    withEnv({ PILE_HOME: pileHome, PILE_EXTRA_CONFIG_DIR: undefined }, () => {
      const ctx = loadPileContext({ cwd });
      assert.equal(ctx.themeName, "proj-theme");
      assert.ok(ctx.themes.includes("proj-theme"));
      assert.equal(loadSettings(pileHome).defaultAgent, "claude-acp");
    });
  });

  it("warns on malformed settings.json and invalid keybindings.json entries", () => {
    const pileHome = makeTmp("pile-warn-home-");
    const cwd = makeTmp("pile-warn-cwd-");
    writeFileSync(join(pileHome, "settings.json"), "{broken");
    writeFileSync(
      join(pileHome, "keybindings.json"),
      JSON.stringify({ bad: 123, mixed: ["ctrl+a", 42], good: "ctrl+b" }),
    );
    const chunks: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stderr.write;
    try {
      withEnv({ PILE_HOME: pileHome, PILE_EXTRA_CONFIG_DIR: undefined }, () => {
        const ctx = loadPileContext({ cwd });
        assert.deepEqual(ctx.keybindings, { mixed: ["ctrl+a"], good: ["ctrl+b"] });
      });
      const out = chunks.join("");
      assert.match(out, /settings\.json/);
      assert.match(out, /bad/);
      assert.match(out, /mixed/);
    } finally {
      process.stderr.write = origWrite;
    }
  });
});

describe("FileIndex", () => {
  it("indexes a non-git directory while skipping node_modules/.git/dist/.next", async () => {
    const dir = makeTmp("pile-files-walk-");
    mkdirSync(join(dir, "src", "nested"), { recursive: true });
    mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
    mkdirSync(join(dir, "dist"), { recursive: true });
    mkdirSync(join(dir, ".next"), { recursive: true });
    mkdirSync(join(dir, ".git"), { recursive: true });

    writeFileSync(join(dir, "README.md"), "# hi");
    writeFileSync(join(dir, "src", "app.ts"), "");
    writeFileSync(join(dir, "src", "nested", "app-helper.ts"), "");
    writeFileSync(join(dir, "src", "nested", "other.ts"), "");
    writeFileSync(join(dir, "node_modules", "pkg", "index.js"), "");
    writeFileSync(join(dir, "dist", "bundle.js"), "");
    writeFileSync(join(dir, ".next", "build.js"), "");
    writeFileSync(join(dir, ".git", "HEAD"), "");

    const index = new FileIndex(dir);
    await index.refresh();

    assert.equal(index.size, 4);
    assert.equal(index.truncated, false);
    assert.deepEqual(index.search("", 2), ["README.md", "src/app.ts"]);
    assert.equal(index.search("app.ts")[0], "src/app.ts");
  });

  it("uses git ls-files in git repositories and respects .gitignore", async () => {
    const dir = makeTmp("pile-files-git-");
    execFileSync("git", ["init", "-q"], { cwd: dir });
    writeFileSync(join(dir, ".gitignore"), "ignored.log\n");
    writeFileSync(join(dir, "tracked.ts"), "");
    writeFileSync(join(dir, "untracked.ts"), "");
    writeFileSync(join(dir, "ignored.log"), "");
    execFileSync("git", ["add", ".gitignore", "tracked.ts"], { cwd: dir });

    const index = new FileIndex(dir);
    await index.refresh();

    const all = index.search("", 20);
    assert.ok(all.includes("tracked.ts"));
    assert.ok(all.includes("untracked.ts"));
    assert.ok(!all.includes("ignored.log"));
  });

  it("truncates null-delimited git output cleanly at the last NUL boundary", () => {
    // Trailing partial UTF-8 sequence for "é" (0xc3 0xa9) must be dropped cleanly.
    const partial = Buffer.concat([
      Buffer.from("a.ts\0dir/b.ts\0dir/caf", "utf8"),
      Buffer.from([0xc3]),
    ]);
    assert.deepEqual(parseNullDelimitedBuffer(partial, true), ["a.ts", "dir/b.ts"]);
    assert.deepEqual(parseNullDelimitedBuffer(Buffer.from("only-partial", "utf8"), true), []);
    assert.deepEqual(
      parseNullDelimitedBuffer(Buffer.from("a.ts\0b.ts\0", "utf8"), true),
      ["a.ts", "b.ts"],
    );
  });

  it("handles symlinked files without recursing into symlinked directory cycles", async () => {
    const dir = makeTmp("pile-files-symlink-");
    const ext = makeTmp("pile-files-symlink-ext-");
    const extFile = join(ext, "external.ts");
    writeFileSync(extFile, "export const x = 1;");
    writeFileSync(join(dir, "local.ts"), "export const y = 2;");
    symlinkSync(extFile, join(dir, "linked.ts"));
    symlinkSync(dir, join(dir, "loop"));
    symlinkSync(join(ext, "does-not-exist.ts"), join(dir, "broken.ts"));

    const index = new FileIndex(dir);
    await index.refresh();

    assert.deepEqual(index.search("", 20), ["linked.ts", "local.ts"]);
  });
});

describe("notify", () => {
  it("picks a deterministic emoji per sessionId", () => {
    const a1 = sessionEmoji("sess-123");
    const a2 = sessionEmoji("sess-123");
    const b = sessionEmoji("sess-999");
    assert.equal(a1, a2);
    assert.ok(a1.length > 0);
    assert.ok(b.length > 0);
    assert.equal(sessionEmoji(""), "🤖");
  });

  it("renders TabTitleController idle, busy spinner, blocked, and reset states without tool names", () => {
    const ctrl = new TabTitleController("sess-abc", "my-proj");
    const emoji = sessionEmoji("sess-abc");

    assert.equal(ctrl.render(), `pile · ${emoji} my-proj`);

    ctrl.setState("busy");
    const busy1 = ctrl.render();
    assert.ok(busy1.includes(emoji));
    assert.ok(busy1.includes("my-proj"));
    assert.match(busy1, /^[⣾⣽⣻⢿⡿⣟⣯⣷] · /);

    ctrl.setState("busy");
    const busy2 = ctrl.render();
    assert.notEqual(busy1, busy2);

    ctrl.setState("blocked");
    assert.equal(ctrl.render(), `❓ awaiting input · ${emoji} my-proj`);

    ctrl.setName("renamed");
    ctrl.setState("idle");
    const { stream, writes } = makeFakeStream(true);
    ctrl.write(stream);
    assert.deepEqual(writes, [`\x1b]0;pile · ${emoji} renamed\x07`]);

    ctrl.setState("busy");
    ctrl.reset(stream);
    assert.deepEqual(writes, [`\x1b]0;pile · ${emoji} renamed\x07`, "\x1b]0;\x07"]);
    assert.equal(ctrl.render(), `pile · ${emoji} renamed`);

    const nonTty = makeFakeStream(false);
    ctrl.write(nonTty.stream);
    ctrl.reset(nonTty.stream);
    assert.deepEqual(nonTty.writes, []);
  });

  it("emits OSC 777 only when elapsed >= threshold and stream is a TTY", () => {
    const tty = makeFakeStream(true);
    assert.equal(
      notifyTurnComplete({
        emoji: "🦊",
        sessionName: "repo; fix",
        elapsedMs: 59_999,
        stream: tty.stream,
      }),
      false,
    );
    assert.deepEqual(tty.writes, []);

    assert.equal(
      notifyTurnComplete({
        emoji: "🦊",
        sessionName: "repo; fix\x07",
        elapsedMs: 75_000,
        stream: tty.stream,
      }),
      true,
    );
    assert.deepEqual(tty.writes, ["\x1b]777;notify;🦊 repo, fix;1m 15s\x07"]);

    const nonTty = makeFakeStream(false);
    assert.equal(
      notifyTurnComplete({
        emoji: "🦊",
        sessionName: "repo",
        elapsedMs: 120_000,
        stream: nonTty.stream,
      }),
      false,
    );
    assert.deepEqual(nonTty.writes, []);
  });
});
