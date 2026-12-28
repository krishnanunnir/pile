import assert from "node:assert/strict";
import { appendFileSync, chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  formatBoardLines,
  generateSwarmId,
  listSwarms,
  openSwarmBoard,
  parseMentions,
  sanitizeSwarmId,
  SwarmBoard,
} from "../src/swarm/board.js";
import { stripTerminalSequences, visibleWidth } from "../src/tui/ansi.js";
import type { ThemeFns } from "../src/types.js";

const identityTheme: ThemeFns = {
  name: "test",
  palette: {
    name: "test",
    accent: "#55f",
    muted: "#777",
    dim: "#555",
    text: "#eee",
    success: "#0a0",
    warning: "#aa0",
    error: "#a00",
    border: "#444",
    diffAdd: "#0a0",
    diffRemove: "#a00",
  },
  accent: (s) => s,
  muted: (s) => s,
  dim: (s) => s,
  text: (s) => s,
  success: (s) => s,
  warning: (s) => s,
  error: (s) => s,
  border: (s) => s,
  bold: (s) => s,
  italic: (s) => s,
  diffAdd: (s) => s,
  diffRemove: (s) => s,
};

describe("SwarmBoard", () => {
  it("sanitizes swarm IDs and rejects path traversal", () => {
    const id = generateSwarmId(1_700_000_000_000);
    assert.match(id, /^\d{14}-[0-9a-f]{6}$/);
    assert.equal(sanitizeSwarmId("alpha-1.2_ok"), "alpha-1.2_ok");
    assert.throws(() => sanitizeSwarmId("../escape"));
    assert.throws(() => sanitizeSwarmId("a/b"));
    assert.throws(() => sanitizeSwarmId(".."));
    assert.throws(() => sanitizeSwarmId(""));
  });

  it("parses @mentions without matching email addresses", () => {
    assert.deepEqual(
      parseMentions("Hey @Alice, cc @bob-2 and @ALL. Email user@example.com; thanks @alice!"),
      ["alice", "bob-2", "all"],
    );
    assert.deepEqual(parseMentions("no mentions here"), []);
    assert.deepEqual(parseMentions("check @worker_1."), ["worker_1"]);
  });

  it("persists JSONL messages with 0600 permissions, pub/sub, and filtered reads", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "pile-board-test-"));
    try {
      const board = new SwarmBoard("swarm-one", {
        pileHome: tmp,
        title: "Test Swarm",
        cwd: "/repo",
      });
      const seen: number[] = [];
      const off = board.onMessage((m) => seen.push(m.seq));

      const m1 = board.post({ from: "user", kind: "brief", text: "Kickoff for @all" });
      const m2 = board.post({ from: "worker-1", kind: "update", text: "Found bug; @worker-2 check" });
      const m3 = board.post({ from: "worker-2", kind: "done", text: "Patched it", hop: 1 });
      off();
      board.post({ from: "user", kind: "msg", text: "@worker-1 summarize", hop: 0 });

      assert.equal(m1.seq, 1);
      assert.equal(m2.seq, 2);
      assert.equal(m3.seq, 3);
      assert.deepEqual(seen, [1, 2, 3]);
      assert.equal(board.getLastSeq(), 4);
      assert.equal(board.getMessageCount(), 4);

      if (process.platform !== "win32") {
        assert.equal(statSync(board.getBoardPath()).mode & 0o777, 0o600);
        assert.equal(statSync(board.getSwarmDir()).mode & 0o777, 0o700);
      }

      // Reload from disk and tolerate corrupt trailing JSONL line.
      appendFileSync(board.getBoardPath(), "{corrupt json\n", "utf8");
      const reopened = openSwarmBoard("swarm-one", { pileHome: tmp });
      assert.ok(reopened);
      assert.equal(reopened.getMessageCount(), 4);
      assert.deepEqual(
        reopened.read({ since: 1, limit: 2 }).map((m) => m.seq),
        [2, 3],
      );
      assert.deepEqual(
        reopened.read({ mentionsOnlyFor: "worker-2" }).map((m) => m.seq),
        [1, 2],
      );
      assert.deepEqual(
        reopened.read({ seqs: [4, 2] }).map((m) => m.seq),
        [2, 4],
      );

      // listSwarms sorts newest first.
      const board2 = new SwarmBoard("swarm-two", { pileHome: tmp, title: "Second" });
      board2.post({ from: "user", kind: "brief", text: "hello" });
      const swarms = listSwarms({ pileHome: tmp });
      assert.equal(swarms.length, 2);
      assert.equal(swarms[0].id, "swarm-two");
      assert.equal(swarms[1].id, "swarm-one");
      assert.equal(swarms[1].messageCount, 4);

      // openSwarmBoard returns undefined for missing or invalid IDs.
      assert.equal(openSwarmBoard("missing-id", { pileHome: tmp }), undefined);
      assert.equal(openSwarmBoard("../bad", { pileHome: tmp }), undefined);

      // Verify formatBoardLines stays within width and sanitizes ANSI.
      chmodSync(board.getBoardPath(), 0o600);
      const msgs = reopened.read({ limit: 10 });
      msgs.push({
        seq: 5,
        ts: Date.now(),
        from: "evil\x1b[31m",
        to: ["worker-1"],
        kind: "error",
        text: "bad\x1b]52;c;abc\x07 line that is very long and must wrap nicely inside narrow terminal widths",
      });
      for (const w of [40, 80, 120]) {
        const lines = formatBoardLines(msgs, identityTheme, w, { title: "Board swarm-one" });
        assert.ok(lines.length > 0);
        for (const l of lines) {
          assert.ok(visibleWidth(l) <= w, `line overflowed ${w}: ${stripTerminalSequences(l)}`);
          assert.ok(!l.includes("\x1b]52"));
        }
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
