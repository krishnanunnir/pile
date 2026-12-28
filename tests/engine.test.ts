import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  type Component,
  Container,
  Loader,
  ProcessTerminal,
  type Terminal,
  TuiMainScreen,
} from "../src/tui/engine.js";

class StubTerminal implements Terminal {
  columns = 80;
  rows = 24;
  kittyProtocolActive = false;
  writes: string[] = [];
  hideCount = 0;
  showCount = 0;
  stopCount = 0;
  startCount = 0;
  onInput?: (data: string) => void;
  onResize?: () => void;

  start(onInput: (data: string) => void, onResize: () => void): void {
    this.startCount++;
    this.onInput = onInput;
    this.onResize = onResize;
  }

  stop(): void {
    this.stopCount++;
  }

  async drainInput(): Promise<void> {}

  write(data: string): void {
    this.writes.push(data);
  }

  moveBy(): void {}

  hideCursor(): void {
    this.hideCount++;
  }

  showCursor(): void {
    this.showCount++;
  }

  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(): void {}
  setProgress(): void {}
  setProgramStatus(): void {}

  joined(): string {
    return this.writes.join("");
  }

  resetWrites(): void {
    this.writes = [];
  }
}

class StaticLines implements Component {
  lines: string[];
  invalidateCount = 0;
  receivedInput: string[] = [];
  wantsKeyRelease?: boolean;

  constructor(lines: string[]) {
    this.lines = lines;
  }

  render(): string[] {
    return this.lines;
  }

  invalidate(): void {
    this.invalidateCount++;
  }

  handleInput(data: string): void {
    this.receivedInput.push(data);
  }
}

async function wait(ms = 30): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

describe("Container", () => {
  it("supports addChild, removeChild, clear, invalidate, and render", () => {
    const container = new Container();
    const a = new StaticLines(["a1", "a2"]);
    const b = new StaticLines(["b1"]);

    container.addChild(a);
    container.addChild(b);
    assert.deepEqual(container.render(80), ["a1", "a2", "b1"]);

    container.invalidate();
    assert.equal(a.invalidateCount, 1);
    assert.equal(b.invalidateCount, 1);

    container.removeChild(a);
    assert.deepEqual(container.render(80), ["b1"]);

    // Removing absent component is a safe no-op
    container.removeChild(a);
    assert.deepEqual(container.render(80), ["b1"]);

    container.clear();
    assert.deepEqual(container.render(80), []);
  });
});

describe("TuiMainScreen diff renderer", () => {
  it("rewrites only changed rows and never emits ESC[2J across streaming updates", async () => {
    const term = new StubTerminal();
    const tui = new TuiMainScreen(term);
    const body = new StaticLines(["row-0", "row-1", "row-2", "row-3"]);
    tui.addChild(body);
    tui.start();

    assert.equal(term.hideCount, 1);
    assert.ok(term.joined().includes("row-0\r\nrow-1\r\nrow-2\r\nrow-3"));
    assert.ok(!term.joined().includes("\x1b[2J"));

    term.resetWrites();
    body.lines = ["row-0", "row-1-updated", "row-2", "row-3"];
    tui.requestRender();
    await wait(30);

    const diff = term.joined();
    assert.ok(diff.includes("\x1b[?2026h"), "expected DEC 2026 start");
    assert.ok(diff.includes("\x1b[?2026l"), "expected DEC 2026 end");
    assert.ok(diff.includes("row-1-updated"));
    assert.ok(!diff.includes("row-0"), "unchanged row-0 must not be rewritten");
    assert.ok(!diff.includes("row-2"), "unchanged row-2 must not be rewritten");
    assert.ok(!diff.includes("row-3"), "unchanged row-3 must not be rewritten");
    assert.ok(!diff.includes("\x1b[2J"), "must never emit ESC[2J");

    // Re-rendering identical content produces zero writes
    term.resetWrites();
    tui.requestRender();
    await wait(30);
    assert.equal(term.writes.length, 0);

    // Growing appends new rows without rewriting unchanged rows
    term.resetWrites();
    body.lines = ["row-0", "row-1-updated", "row-2", "row-3", "row-4", "row-5"];
    tui.requestRender();
    await wait(30);

    const grow = term.joined();
    assert.ok(grow.includes("row-4"));
    assert.ok(grow.includes("row-5"));
    assert.ok(!grow.includes("row-0"));
    assert.ok(!grow.includes("row-2"));
    assert.ok(!grow.includes("\x1b[2J"));

    tui.stop();
  });

  it("emits ED0 (ESC[J) when shrinking from N to M rows leaving no ghost rows", async () => {
    const term = new StubTerminal();
    const tui = new TuiMainScreen(term);
    const body = new StaticLines(["l0", "l1", "l2", "l3", "l4"]);
    tui.addChild(body);
    tui.start();

    term.resetWrites();
    body.lines = ["l0", "l1"];
    tui.requestRender();
    await wait(30);

    const shrink = term.joined();
    assert.ok(shrink.includes("\x1b[J"), "expected ED0 clear for shrink tail");
    assert.ok(!shrink.includes("\x1b[2J"), "must never emit ESC[2J");
    assert.ok(!shrink.includes("l0"), "unchanged l0 must not be rewritten");
    assert.ok(!shrink.includes("l1"), "unchanged l1 must not be rewritten");

    // Shrink all the way to empty
    term.resetWrites();
    body.lines = [];
    tui.requestRender();
    await wait(30);
    assert.ok(term.joined().includes("\x1b[J"));
    assert.ok(!term.joined().includes("\x1b[2J"));

    tui.stop();
  });

  it("skips DEC 2026 synchronized output when ZELLIJ is set", async () => {
    const prevZellij = process.env.ZELLIJ;
    process.env.ZELLIJ = "0";
    try {
      const term = new StubTerminal();
      const tui = new TuiMainScreen(term);
      const body = new StaticLines(["alpha", "beta"]);
      tui.addChild(body);
      tui.start();

      assert.ok(!term.joined().includes("\x1b[?2026h"));
      assert.ok(!term.joined().includes("\x1b[?2026l"));

      term.resetWrites();
      body.lines = ["alpha", "gamma"];
      tui.requestRender();
      await wait(30);

      assert.ok(term.joined().includes("gamma"));
      assert.ok(!term.joined().includes("\x1b[?2026h"));
      assert.ok(!term.joined().includes("\x1b[?2026l"));
      tui.stop();
    } finally {
      if (prevZellij === undefined) delete process.env.ZELLIJ;
      else process.env.ZELLIJ = prevZellij;
    }
  });

  it("handles SIGWINCH/resize and width changes by invalidating, clearing with ED0, and reflowing", async () => {
    const term = new StubTerminal();
    term.columns = 40;
    const tui = new TuiMainScreen(term);
    let invalidateCount = 0;
    const dynamic: Component = {
      invalidate() {
        invalidateCount++;
      },
      render(width: number) {
        return [`width=${width}`];
      },
    };
    tui.addChild(dynamic);
    tui.start();
    assert.ok(term.joined().includes("width=40"));

    // Resize via terminal callback
    term.resetWrites();
    term.columns = 24;
    term.onResize?.();
    await wait(30);

    assert.equal(invalidateCount, 1);
    const resized = term.joined();
    assert.ok(resized.includes("\x1b[J"), "expected ED0 clear on resize");
    assert.ok(!resized.includes("\x1b[2J"), "must never emit ESC[2J on resize");
    assert.ok(resized.includes("width=24"));

    // Width change detected even without explicit onResize callback
    term.resetWrites();
    term.columns = 12;
    tui.requestRender();
    await wait(30);

    assert.equal(invalidateCount, 2);
    assert.ok(term.joined().includes("\x1b[J"));
    assert.ok(term.joined().includes("width=12"));

    // Overlong lines are clamped to width in render()
    const wide = new StaticLines(["x".repeat(50)]);
    tui.clear();
    tui.addChild(wide);
    const clamped = tui.render(10);
    assert.equal(clamped[0].length, 10);

    tui.stop();
  });

  it("coalesces burst requestRender calls and stop() is idempotent and cancels pending timers", async () => {
    const term = new StubTerminal();
    const tui = new TuiMainScreen(term);
    const body = new StaticLines(["frame-0"]);
    tui.addChild(body);
    tui.start();

    term.resetWrites();
    for (let i = 1; i <= 10; i++) {
      body.lines = [`frame-${i}`];
      tui.requestRender();
    }
    await wait(40);

    assert.equal(term.writes.length, 1, "burst updates should coalesce into a single write");
    assert.ok(term.joined().includes("frame-10"));

    // Schedule a render, then stop immediately — timer must be cancelled
    term.resetWrites();
    body.lines = ["after-stop"];
    tui.requestRender();
    tui.stop();
    const writesAtStop = term.writes.length;
    await wait(40);
    assert.equal(term.writes.length, writesAtStop, "no render should fire after stop()");
    assert.ok(!term.joined().includes("after-stop"));

    // Calling stop() repeatedly is a safe no-op
    assert.equal(term.stopCount, 1);
    assert.equal(term.showCount, 1);
    tui.stop();
    tui.stop();
    assert.equal(term.stopCount, 1);
    assert.equal(term.showCount, 1);
  });

  it("routes input through listeners (consume/transform) and focused component", () => {
    const term = new StubTerminal();
    const tui = new TuiMainScreen(term);
    const focused = new StaticLines(["input"]);
    tui.addChild(focused);
    tui.setFocus(focused);
    tui.start();

    const seen: string[] = [];
    const remove = tui.addInputListener((data) => {
      seen.push(data);
      if (data === "block") return { consume: true };
      if (data === "rewrite") return { data: "rewritten" };
      return undefined;
    });

    term.onInput?.("a");
    term.onInput?.("block");
    term.onInput?.("rewrite");
    assert.deepEqual(seen, ["a", "block", "rewrite"]);
    assert.deepEqual(focused.receivedInput, ["a", "rewritten"]);

    // Kitty key release is skipped unless focused.wantsKeyRelease is true
    term.onInput?.("\x1b[97;1:3u");
    term.onInput?.("\x1b[97:65;2:3u");
    assert.deepEqual(focused.receivedInput, ["a", "rewritten"]);
    focused.wantsKeyRelease = true;
    term.onInput?.("\x1b[97;1:3u");
    term.onInput?.("\x1b[97:65;2:3u");
    assert.deepEqual(focused.receivedInput, ["a", "rewritten", "\x1b[97;1:3u", "\x1b[97:65;2:3u"]);

    // Unsubscribing stops listener from firing
    const seenBeforeRemove = [...seen];
    remove();
    term.onInput?.("b");
    assert.deepEqual(seen, seenBeforeRemove);
    assert.deepEqual(focused.receivedInput, ["a", "rewritten", "\x1b[97;1:3u", "\x1b[97:65;2:3u", "b"]);

    tui.stop();
  });

  it("clamps cursor-up to viewport height when content exceeds terminal.rows", async () => {
    const term = new StubTerminal();
    term.rows = 5;
    const tui = new TuiMainScreen(term);
    const lines = Array.from({ length: 8 }, (_, i) => `row-${i}`);
    const body = new StaticLines(lines);
    tui.addChild(body);
    tui.start();

    // Mutate row 0 (already in scrollback above 5-row viewport)
    term.resetWrites();
    body.lines = ["row-0-UPDATED", ...lines.slice(1)];
    tui.requestRender();
    await wait(30);

    const scrollbackDiff = term.joined();
    for (const m of scrollbackDiff.matchAll(/\x1b\[(\d+)A/g)) {
      assert.ok(Number(m[1]) <= 4, `CUU exceeded viewport height (rows=5): ${m[0]}`);
    }
    assert.ok(!scrollbackDiff.includes("row-0-UPDATED"), "must not overwrite visible viewport with scrollback row");

    // Forced full clear / resize also clamps CUU to rows - 1 and writes only visible tail
    term.resetWrites();
    term.columns = 60;
    term.onResize?.();
    await wait(30);

    const resizeDiff = term.joined();
    for (const m of resizeDiff.matchAll(/\x1b\[(\d+)A/g)) {
      assert.ok(Number(m[1]) <= 4, `CUU on resize exceeded viewport height (rows=5): ${m[0]}`);
    }
    assert.ok(!resizeDiff.includes("row-0-UPDATED"), "resize must not re-emit scrollback rows");
    assert.ok(resizeDiff.includes("row-3"));
    assert.ok(resizeDiff.includes("row-7"));

    // Height change also repaints only visible tail
    term.resetWrites();
    term.rows = 3;
    tui.requestRender();
    await wait(30);
    const hDiff = term.joined();
    assert.ok(hDiff.includes("\x1b[J"));
    assert.ok(!hDiff.includes("row-4"));
    assert.ok(hDiff.includes("row-5"));
    assert.ok(hDiff.includes("row-7"));

    tui.stop();
  });

  it("keeps newly appended visible rows when scrollback also changes", async () => {
    const term = new StubTerminal();
    term.rows = 4;
    const tui = new TuiMainScreen(term);
    const initial = Array.from({ length: 8 }, (_, i) => `line-${i}`);
    const body = new StaticLines(initial);
    tui.addChild(body);
    tui.start();

    // Mutate scrollback line-0 AND append line-8, line-9
    term.resetWrites();
    body.lines = ["line-0-edited", ...initial.slice(1), "line-8", "line-9"];
    tui.requestRender();
    await wait(30);

    const diff = term.joined();
    assert.ok(!diff.includes("line-0-edited"), "scrollback edit must not overwrite viewport");
    assert.ok(diff.includes("line-8"), "newly appended line-8 must be written");
    assert.ok(diff.includes("line-9"), "newly appended line-9 must be written");

    tui.stop();
  });

  it("caches per-line clamp checks across repeated 5000-line renders", () => {
    const term = new StubTerminal();
    term.columns = 40;
    const tui = new TuiMainScreen(term);
    const bigLines = Array.from({ length: 5000 }, (_, i) =>
      i % 100 === 0 ? `long-${i}-${"x".repeat(50)}` : `line-${i}`,
    );
    tui.addChild(new StaticLines(bigLines));

    const first = tui.render(40);
    const second = tui.render(40);
    assert.equal(first.length, 5000);
    assert.equal(second.length, 5000);
    assert.equal(first[0].length, 40);
    assert.deepEqual(second, first);

    const narrower = tui.render(20);
    assert.equal(narrower[0].length, 20);
  });
});

describe("Loader", () => {
  it("animates braille frames, updates message, truncates to width, and stops timer cleanly", async () => {
    const term = new StubTerminal();
    const tui = new TuiMainScreen(term);
    const loader = new Loader(
      tui,
      (s) => `[${s}]`,
      (s) => s,
      "thinking…",
    );
    tui.addChild(loader);
    tui.start();

    const initial = loader.render(80)[0];
    assert.ok(initial.includes("thinking…"));
    assert.equal(loader.render(0).length, 0);

    const truncated = loader.render(6)[0];
    assert.ok(truncated.length <= 6);

    loader.setMessage("working hard");
    assert.ok(loader.render(80)[0].includes("working hard"));

    loader.start();
    const frame0 = loader.render(80)[0];
    await wait(110);
    const frame1 = loader.render(80)[0];
    assert.notEqual(frame1, frame0, "spinner frame should advance after 80ms interval");

    loader.stop();
    const stoppedFrame = loader.render(80)[0];
    await wait(130);
    assert.equal(loader.render(80)[0], stoppedFrame, "spinner must not advance after stop()");

    // Repeated start/stop calls are safe
    loader.stop();
    tui.stop();
  });

  it("sanitizes newlines and ANSI escape sequences in loader messages", () => {
    const term = new StubTerminal();
    const tui = new TuiMainScreen(term);
    const loader = new Loader(tui, (s) => s, (s) => s, "Step 1\nStep 2\x1b[2J");
    const rendered = loader.render(40);
    assert.equal(rendered.length, 1);
    assert.ok(!rendered[0].includes("\n"));
    assert.ok(!rendered[0].includes("\x1b[2J"));
    assert.ok(rendered[0].includes("Step 1 Step 2"));

    loader.setMessage("Next\r\nLine\x1b]52;c;AAAA\x07");
    const updated = loader.render(40)[0];
    assert.ok(!updated.includes("\n"));
    assert.ok(!updated.includes("\x1b"));
    assert.ok(updated.includes("Next Line"));
  });
});

describe("ProcessTerminal", () => {
  it("handles non-TTY environments safely without enabling Kitty protocol or throwing", async () => {
    const term = new ProcessTerminal();
    assert.ok(term.columns > 0);
    assert.ok(term.rows > 0);
    assert.equal(term.kittyProtocolActive, false);

    if (!process.stdout.isTTY && !process.stdin.isTTY) {
      term.start(
        () => {},
        () => {},
      );
      assert.equal(term.kittyProtocolActive, false);
      // Escape helpers are safe no-ops on non-TTY stdout
      term.moveBy(2);
      term.moveBy(-2);
      term.hideCursor();
      term.showCursor();
      term.clearLine();
      term.clearFromCursor();
      term.clearScreen();
      term.setTitle("test");
      term.setProgress(1, 50);
      term.setProgramStatus("ok");
      await term.drainInput(10, 5);
      // stop() is idempotent
      term.stop();
      term.stop();
    }
  });

  it("resets OSC 0 title on TTY teardown and pauses stdin in stop()", () => {
    const origInTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    const origOutTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    const origSetRawMode = process.stdin.setRawMode;
    const origPause = process.stdin.pause;
    const origResume = process.stdin.resume;
    const origWrite = process.stdout.write;

    let paused = false;
    const writes: string[] = [];

    try {
      Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
      Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
      process.stdin.setRawMode = (() => process.stdin) as typeof process.stdin.setRawMode;
      process.stdin.resume = (() => process.stdin) as typeof process.stdin.resume;
      process.stdin.pause = (() => {
        paused = true;
        return process.stdin;
      }) as typeof process.stdin.pause;
      process.stdout.write = ((chunk: string | Uint8Array) => {
        writes.push(String(chunk));
        return true;
      }) as typeof process.stdout.write;

      const term = new ProcessTerminal();
      term.start(() => {}, () => {});
      term.setTitle("Pile Busy");
      term.stop();

      assert.equal(paused, true, "stop() must pause stdin");
      assert.ok(
        writes.some((w) => w.includes("\x1b]0;\x07")),
        "restoreTerminal() must emit OSC 0 title reset",
      );
    } finally {
      if (origInTTY) Object.defineProperty(process.stdin, "isTTY", origInTTY);
      if (origOutTTY) Object.defineProperty(process.stdout, "isTTY", origOutTTY);
      process.stdin.setRawMode = origSetRawMode;
      process.stdin.pause = origPause;
      process.stdin.resume = origResume;
      process.stdout.write = origWrite;
    }
  });
});
