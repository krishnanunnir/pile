import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  buildWorktreeBranch,
  createWorktree,
  getRepoRoot,
  getWorktreeStatus,
  listWorktrees,
  removeWorktree,
  sanitizeWorkerName,
} from "../src/swarm/worktree.js";

function initTempRepo(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pile-wt-repo-"));
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
  writeFileSync(path.join(dir, "README.md"), "hello\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

describe("swarm worktree isolation", () => {
  it("sanitizes worker names and builds safe branch names", () => {
    assert.equal(sanitizeWorkerName("Worker One / Fix!"), "worker-one-fix");
    assert.equal(sanitizeWorkerName("!!!"), "worker");
    assert.equal(buildWorktreeBranch("s1.2", "Alpha"), "pile/swarm-s1-2-alpha");
  });

  it("creates, inspects, refuses dirty remove, lists, and force-removes worktrees", async () => {
    const repo = initTempRepo();
    const pileHome = mkdtempSync(path.join(os.tmpdir(), "pile-wt-home-"));
    try {
      const root = await getRepoRoot(repo);
      assert.ok(root);

      const nonRepo = mkdtempSync(path.join(os.tmpdir(), "pile-nonrepo-"));
      try {
        assert.equal(await getRepoRoot(nonRepo), undefined);
      } finally {
        rmSync(nonRepo, { recursive: true, force: true });
      }

      const wt = await createWorktree({
        repoRoot: root,
        swarmId: "swarm-wt-1",
        workerName: "worker-1",
        pileHome,
      });
      assert.ok(existsSync(wt.path));
      assert.equal(wt.branch, "pile/swarm-swarm-wt-1-worker-1");

      const cleanStatus = await getWorktreeStatus(wt.path);
      assert.equal(cleanStatus.exists, true);
      assert.equal(cleanStatus.dirty, false);
      assert.equal(cleanStatus.summary, "clean");

      // Dirty the worktree
      writeFileSync(path.join(wt.path, "README.md"), "hello\nworld\n", "utf8");
      const dirtyStatus = await getWorktreeStatus(wt.path);
      assert.equal(dirtyStatus.dirty, true);
      assert.ok(dirtyStatus.changedFiles.includes("README.md"));
      assert.ok(dirtyStatus.diffPreview.includes("+world"));

      // Safe remove refuses dirty worktree
      const refused = await removeWorktree({
        repoRoot: root,
        path: wt.path,
        branch: wt.branch,
      });
      assert.equal(refused.removed, false);
      assert.match(refused.reason ?? "", /uncommitted/i);
      assert.ok(existsSync(wt.path));

      // listWorktrees reports the dirty worktree
      const listed = await listWorktrees("swarm-wt-1", { pileHome });
      assert.equal(listed.length, 1);
      assert.equal(listed[0].workerName, "worker-1");
      assert.equal(listed[0].dirty, true);

      // Force remove deletes worktree and branch
      const forced = await removeWorktree({
        repoRoot: root,
        path: wt.path,
        branch: wt.branch,
        force: true,
      });
      assert.equal(forced.removed, true);
      assert.equal(forced.branchDeleted, true);
      assert.equal(existsSync(wt.path), false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(pileHome, { recursive: true, force: true });
    }
  });
});
