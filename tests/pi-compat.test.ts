import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  findPiAgentDir,
  findPiLiteDir,
  loadPiCompatContext,
} from "../src/pi-compat/config.js";
import { FileIndex } from "../src/pi-compat/files.js";
import { notifyTurnComplete, sessionEmoji, TabTitleController } from "../src/pi-compat/notify.js";
import { DEFAULT_PALETTES, listThemeNames, loadTheme } from "../src/pi-compat/theme.js";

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

  it("lists themes from piLiteDir, piAgentDir, and built-ins deduped", () => {
    const piDir = makeTmp("pi-themes-agent-");
    const liteDir = makeTmp("pi-themes-lite-");
    mkdirSync(join(piDir, "themes"), { recursive: true });
    mkdirSync(join(liteDir, "themes"), { recursive: true });
    writeFileSync(join(piDir, "themes", "custom-a.json"), "{}");
    writeFileSync(join(piDir, "themes", "minimal.json"), "{}");
    writeFileSync(join(liteDir, "themes", "custom-b.json"), "{}");
    writeFileSync(join(liteDir, "themes", "custom-a.json"), "{}");

    const names = listThemeNames(piDir, liteDir);
    assert.deepEqual(names, ["custom-a", "custom-b", "minimal", "tokyonight", "tokyonight-day"]);
  });

  it("parses vars references, hex colors, and 256-color ints", () => {
    const piDir = makeTmp("pi-theme-parse-");
    mkdirSync(join(piDir, "themes"), { recursive: true });
    writeFileSync(
      join(piDir, "themes", "mix.json"),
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

    withEnv({ NO_COLOR: undefined }, () => {
      const theme = loadTheme("mix", piDir);
      assert.equal(theme.name, "mix");
      assert.equal(theme.palette.accent, "#00ff00");
      assert.equal(theme.palette.error, "196");
      assert.equal(theme.palette.success, "42");
      assert.equal(theme.palette.warning, "214");
      assert.equal(theme.palette.muted, "#123456");
      assert.equal(theme.accent("hi"), "\x1b[38;2;0;255;0mhi\x1b[0m");
      assert.equal(theme.error("bad"), "\x1b[38;5;196mbad\x1b[0m");
      assert.equal(theme.bold("B"), "\x1b[1mB\x1b[22m");
      assert.equal(theme.italic("I"), "\x1b[3mI\x1b[23m");
      assert.equal(theme.diffAdd("+a"), "\x1b[38;2;0;255;0m+a\x1b[0m");
      assert.equal(theme.diffRemove("-b"), "\x1b[38;2;255;0;0m-b\x1b[0m");
    });
  });

  it("respects NO_COLOR", () => {
    withEnv({ NO_COLOR: "1" }, () => {
      const theme = loadTheme("tokyonight");
      assert.equal(theme.accent("hello"), "hello");
      assert.equal(theme.error("err"), "err");
      assert.equal(theme.bold("bold"), "bold");
      assert.equal(theme.italic("italic"), "italic");
      assert.equal(theme.diffAdd("+x"), "+x");
      assert.equal(theme.diffRemove("-x"), "-x");
    });
  });
});

describe("config", () => {
  it("resolves PI_CODING_AGENT_DIR override and ~/.pi-lite", () => {
    const custom = makeTmp("pi-agent-env-");
    withEnv({ PI_CODING_AGENT_DIR: custom }, () => {
      assert.equal(findPiAgentDir(), custom);
    });
    assert.equal(findPiLiteDir(), join(homedir(), ".pi-lite"));
  });

  it("loads AGENTS/TOOLS/APPEND_SYSTEM, skills, agents, keybindings, and theme precedence", () => {
    const home = makeTmp("pi-fake-home-");
    const piDir = join(home, "pi-agent");
    const liteDir = join(home, ".pi-lite");
    const cwd = makeTmp("pi-project-");
    mkdirSync(join(piDir, "skills", "alpha"), { recursive: true });
    mkdirSync(join(piDir, "agents"), { recursive: true });
    mkdirSync(join(liteDir, "skills", "beta"), { recursive: true });
    mkdirSync(join(cwd, ".pi", "skills", "alpha"), { recursive: true });
    mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });

    // Symlinked skill directory (matches real ~/pi/agent/skills/* layout)
    const externalSkill = makeTmp("pi-ext-skill-");
    writeFileSync(
      join(externalSkill, "SKILL.md"),
      "---\nname: linked\ndescription: Linked skill desc\n---\n\n# Linked\n",
    );
    symlinkSync(externalSkill, join(piDir, "skills", "linked"));

    writeFileSync(join(piDir, "AGENTS.md"), "Global rules");
    writeFileSync(join(piDir, "TOOLS.md"), "Global tools");
    writeFileSync(join(piDir, "APPEND_SYSTEM.md"), "Global append");
    writeFileSync(join(piDir, "settings.json"), JSON.stringify({ theme: "tokyonight" }));
    writeFileSync(
      join(piDir, "keybindings.json"),
      JSON.stringify({ "app.tree.foldOrUp": ["left"], "app.quit": ["ctrl+q"] }),
    );

    writeFileSync(join(liteDir, "settings.json"), JSON.stringify({ theme: "tokyonight-day" }));
    writeFileSync(
      join(liteDir, "keybindings.json"),
      JSON.stringify({ "app.quit": ["ctrl+c", "ctrl+d"] }),
    );

    writeFileSync(join(cwd, "AGENTS.md"), "Project rules");
    writeFileSync(join(cwd, ".pi", "AGENTS.md"), "Nested project rules");

    writeFileSync(
      join(piDir, "skills", "alpha", "SKILL.md"),
      "---\nname: alpha\ndescription: Global alpha\n---\nBody",
    );
    writeFileSync(
      join(liteDir, "skills", "beta", "SKILL.md"),
      "---\nname: beta\ndescription: Lite beta\n---\nBody",
    );
    writeFileSync(
      join(cwd, ".pi", "skills", "alpha", "SKILL.md"),
      "---\nname: alpha\ndescription: Project alpha override\n---\nBody",
    );

    writeFileSync(
      join(piDir, "agents", "worker.md"),
      "---\nname: worker\ndescription: Fast worker\ntools: read, grep, edit\nmodel: test/model:high\nthinking: medium\n---\n\nYou are worker.",
    );
    writeFileSync(
      join(cwd, ".pi", "agents", "reviewer.md"),
      "---\nname: reviewer\ndescription: Reviews diffs\ntools:\n  - read\n  - bash\n---\n\nReview carefully.",
    );

    withEnv({ PI_CODING_AGENT_DIR: piDir, HOME: home }, () => {
      const ctx = loadPiCompatContext({ cwd });
      assert.equal(ctx.piAgentDir, piDir);
      assert.equal(ctx.piLiteDir, liteDir);
      assert.equal(ctx.themeName, "tokyonight-day");
      assert.equal(ctx.agentsMd.length, 3);
      assert.equal(ctx.toolsMd, "Global tools");
      assert.match(ctx.systemPromptAppend, /Global rules/);
      assert.match(ctx.systemPromptAppend, /Global tools/);
      assert.match(ctx.systemPromptAppend, /Global append/);
      assert.match(ctx.systemPromptAppend, /Project rules/);
      assert.match(ctx.systemPromptAppend, /Nested project rules/);

      assert.deepEqual(
        ctx.skills.map((s) => ({ name: s.name, description: s.description, source: s.source })),
        [
          { name: "alpha", description: "Project alpha override", source: "project" },
          { name: "beta", description: "Lite beta", source: "pi-lite" },
          { name: "linked", description: "Linked skill desc", source: "pi" },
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

      const overridden = loadPiCompatContext({ cwd, themeOverride: "minimal" });
      assert.equal(overridden.themeName, "minimal");
    });
  });

  it("read-only smoke test against real ~/pi/agent when present", () => {
    const realPi = join(homedir(), "pi", "agent");
    if (!existsSync(realPi)) return;

    withEnv({ PI_CODING_AGENT_DIR: realPi }, () => {
      const ctx = loadPiCompatContext({ cwd: makeTmp("pi-real-smoke-") });
      assert.equal(ctx.piAgentDir, realPi);
      assert.ok(ctx.themes.includes("minimal"));
      assert.ok(ctx.themes.includes("tokyonight"));
      assert.ok(ctx.systemPromptAppend.length > 0);
      assert.ok(ctx.skills.length > 0);
      assert.ok(ctx.agents.length > 0);

      const minimal = loadTheme("minimal", realPi);
      assert.equal(minimal.name, "minimal");
      assert.equal(minimal.palette.accent, "#7aa2f7");
      assert.equal(minimal.palette.diffAdd, "#8fbf7f");
      assert.equal(minimal.palette.diffRemove, "#e07a7a");

      const tn = loadTheme("tokyonight", realPi);
      assert.equal(tn.palette.accent, "#bb9af7");
    });
  });
});

describe("FileIndex", () => {
  it("indexes a non-git directory while skipping node_modules/.git/dist/.next", async () => {
    const dir = makeTmp("pi-files-walk-");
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
    assert.deepEqual(index.search("", 2), ["README.md", "src/app.ts"]);
    assert.equal(index.search("app.ts")[0], "src/app.ts");
  });

  it("uses git ls-files in git repositories and respects .gitignore", async () => {
    const dir = makeTmp("pi-files-git-");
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

  it("renders TabTitleController idle, busy spinner, and blocked states without tool names", () => {
    const ctrl = new TabTitleController("sess-abc", "my-proj");
    const emoji = sessionEmoji("sess-abc");

    assert.equal(ctrl.render(), `pi · ${emoji} my-proj`);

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
    assert.deepEqual(writes, [`\x1b]0;pi · ${emoji} renamed\x07`]);

    const nonTty = makeFakeStream(false);
    ctrl.write(nonTty.stream);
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
