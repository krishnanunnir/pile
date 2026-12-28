import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { findPileHome } from "../env/config.js";
import { sanitizeSwarmId } from "./board.js";

const execFileAsync = promisify(execFile);
const MAX_GIT_BUFFER = 4 * 1024 * 1024;
const MAX_DIFF_PREVIEW_LINES = 200;

export interface WorktreeInfo {
  swarmId: string;
  workerName: string;
  repoRoot: string;
  path: string;
  branch: string;
  createdAt: number;
}

export interface WorktreeStatus {
  path: string;
  exists: boolean;
  branch?: string;
  dirty: boolean;
  changedFiles: string[];
  summary: string;
  diffStat: string;
  diffPreview: string;
}

export interface RemoveWorktreeResult {
  removed: boolean;
  reason?: string;
  branchDeleted?: boolean;
}

export function sanitizeWorkerName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[-_]+$/, "")
    .slice(0, 24);
  return cleaned || "worker";
}

export function getWorktreesDir(swarmId: string, pileHome?: string): string {
  const safeSwarm = sanitizeSwarmId(swarmId);
  const root = path.join(pileHome ? path.resolve(pileHome) : findPileHome(), "worktrees");
  const resolved = path.resolve(root, safeSwarm);
  if (path.dirname(resolved) !== root) {
    throw new Error(`Invalid swarm ID path: ${swarmId}`);
  }
  return resolved;
}

async function runGit(
  cwd: string,
  args: string[],
): Promise<{ stdout: string; stderr: string }> {
  const res = await execFileAsync("git", args, {
    cwd,
    maxBuffer: MAX_GIT_BUFFER,
    windowsHide: true,
  });
  return {
    stdout: typeof res.stdout === "string" ? res.stdout : String(res.stdout),
    stderr: typeof res.stderr === "string" ? res.stderr : String(res.stderr),
  };
}

export async function getRepoRoot(cwd: string): Promise<string | undefined> {
  try {
    const { stdout } = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
    const root = stdout.trim();
    return root ? path.resolve(root) : undefined;
  } catch {
    return undefined;
  }
}

export function buildWorktreeBranch(swarmId: string, workerName: string): string {
  const safeSwarm = sanitizeSwarmId(swarmId).replace(/\./g, "-");
  const safeWorker = sanitizeWorkerName(workerName);
  return `pile/swarm-${safeSwarm}-${safeWorker}`;
}

export async function createWorktree(opts: {
  repoRoot: string;
  swarmId: string;
  workerName: string;
  pileHome?: string;
  baseRef?: string;
}): Promise<WorktreeInfo> {
  const safeSwarm = sanitizeSwarmId(opts.swarmId);
  const safeWorker = sanitizeWorkerName(opts.workerName);
  const repoRoot = path.resolve(opts.repoRoot);
  const swarmDir = getWorktreesDir(safeSwarm, opts.pileHome);
  mkdirSync(swarmDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(swarmDir, 0o700);
  } catch {
    // ignore
  }

  const wtPath = path.resolve(swarmDir, safeWorker);
  if (path.dirname(wtPath) !== swarmDir) {
    throw new Error(`Invalid worker worktree path: ${opts.workerName}`);
  }
  const branch = buildWorktreeBranch(safeSwarm, safeWorker);
  const baseRef = opts.baseRef?.trim() || "HEAD";

  await runGit(repoRoot, ["worktree", "add", "-b", branch, wtPath, baseRef]);

  return {
    swarmId: safeSwarm,
    workerName: safeWorker,
    repoRoot,
    path: wtPath,
    branch,
    createdAt: Date.now(),
  };
}

export async function getWorktreeStatus(wtPath: string): Promise<WorktreeStatus> {
  const resolved = path.resolve(wtPath);
  if (!existsSync(resolved)) {
    return {
      path: resolved,
      exists: false,
      dirty: false,
      changedFiles: [],
      summary: "worktree missing",
      diffStat: "",
      diffPreview: "",
    };
  }

  let branch: string | undefined;
  try {
    const res = await runGit(resolved, ["rev-parse", "--abbrev-ref", "HEAD"]);
    branch = res.stdout.trim() || undefined;
  } catch {
    branch = undefined;
  }

  let changedFiles: string[] = [];
  let untrackedCount = 0;
  try {
    const res = await runGit(resolved, ["status", "--porcelain"]);
    for (const line of res.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      if (line.startsWith("??")) untrackedCount++;
      const filePart = line.slice(3).trim();
      if (filePart) changedFiles.push(filePart);
    }
  } catch {
    changedFiles = [];
  }

  let diffStat = "";
  let diffPreview = "";
  try {
    const statParts: string[] = [];
    const stagedStat = await runGit(resolved, ["diff", "--cached", "--stat"]);
    if (stagedStat.stdout.trim()) statParts.push(`[staged]\n${stagedStat.stdout.trimEnd()}`);
    const unstagedStat = await runGit(resolved, ["diff", "--stat"]);
    if (unstagedStat.stdout.trim()) statParts.push(unstagedStat.stdout.trimEnd());
    diffStat = statParts.join("\n");
  } catch {
    diffStat = "";
  }
  try {
    const diffParts: string[] = [];
    const stagedRes = await runGit(resolved, ["diff", "--cached"]);
    if (stagedRes.stdout.trim()) diffParts.push(stagedRes.stdout.trimEnd());
    const unstagedRes = await runGit(resolved, ["diff"]);
    if (unstagedRes.stdout.trim()) diffParts.push(unstagedRes.stdout.trimEnd());
    const combinedDiff = diffParts.join("\n");
    const rawLines = combinedDiff ? combinedDiff.split(/\r?\n/) : [];
    if (rawLines.length > MAX_DIFF_PREVIEW_LINES) {
      diffPreview = [
        ...rawLines.slice(0, MAX_DIFF_PREVIEW_LINES),
        `… (+${rawLines.length - MAX_DIFF_PREVIEW_LINES} more diff lines)`,
      ].join("\n");
    } else {
      diffPreview = combinedDiff;
    }
  } catch {
    diffPreview = "";
  }

  const dirty = changedFiles.length > 0;
  let summary = "clean";
  if (dirty) {
    const parts = [`${changedFiles.length} changed`];
    if (untrackedCount > 0) parts.push(`${untrackedCount} untracked`);
    summary = parts.join(", ");
  }

  return {
    path: resolved,
    exists: true,
    branch,
    dirty,
    changedFiles,
    summary,
    diffStat,
    diffPreview,
  };
}

export async function removeWorktree(opts: {
  repoRoot: string;
  path: string;
  branch?: string;
  force?: boolean;
}): Promise<RemoveWorktreeResult> {
  const repoRoot = path.resolve(opts.repoRoot);
  const wtPath = path.resolve(opts.path);

  let verifiedBranch: string | undefined;
  let pruned = true;
  if (existsSync(wtPath)) {
    const status = await getWorktreeStatus(wtPath);
    verifiedBranch = status.branch;
    if (status.dirty && !opts.force) {
      return {
        removed: false,
        reason: `worktree has uncommitted changes (${status.summary}); inspect diff or pass force`,
      };
    }

    const args = opts.force
      ? ["worktree", "remove", "--force", wtPath]
      : ["worktree", "remove", wtPath];
    await runGit(repoRoot, args);
  } else {
    // Clean up stale administrative entry immediately if directory was already deleted.
    try {
      await runGit(repoRoot, ["worktree", "prune", "--expire", "now"]);
    } catch {
      pruned = false;
    }
  }

  // Remove empty parent swarm worktrees directory if nothing remains.
  try {
    const parent = path.dirname(wtPath);
    if (existsSync(parent) && readdirSync(parent).length === 0) {
      rmSync(parent, { recursive: true, force: true });
    }
  } catch {
    // ignore
  }

  let branchDeleted = false;
  const branchMatches =
    opts.branch !== undefined &&
    opts.branch.startsWith("pile/swarm-") &&
    (verifiedBranch === undefined || verifiedBranch === opts.branch);
  if (branchMatches && pruned) {
    try {
      await runGit(repoRoot, ["branch", opts.force ? "-D" : "-d", opts.branch!]);
      branchDeleted = true;
    } catch {
      branchDeleted = false;
    }
  }

  return { removed: pruned, ...(pruned ? {} : { reason: "failed to prune missing worktree entry" }), branchDeleted };
}

export async function listWorktrees(
  swarmId: string,
  opts?: { pileHome?: string },
): Promise<Array<{ workerName: string; path: string; branch?: string; dirty: boolean; summary: string }>> {
  const dir = getWorktreesDir(swarmId, opts?.pileHome);
  if (!existsSync(dir)) return [];

  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }

  const out: Array<{ workerName: string; path: string; branch?: string; dirty: boolean; summary: string }> = [];
  for (const name of entries) {
    const wtPath = path.join(dir, name);
    try {
      if (!statSync(wtPath).isDirectory()) continue;
    } catch {
      continue;
    }
    const status = await getWorktreeStatus(wtPath);
    out.push({
      workerName: name,
      path: wtPath,
      branch: status.branch,
      dirty: status.dirty,
      summary: status.summary,
    });
  }
  out.sort((a, b) => a.workerName.localeCompare(b.workerName));
  return out;
}
