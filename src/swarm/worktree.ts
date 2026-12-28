import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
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

function isMaxBufferError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: string; message?: string };
  return (
    e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ||
    (typeof e.message === "string" && e.message.toLowerCase().includes("maxbuffer"))
  );
}

interface PorcelainWorktreeEntry {
  path: string;
  head?: string;
  branch?: string;
}

async function listGitWorktreesPorcelain(repoRoot: string): Promise<PorcelainWorktreeEntry[]> {
  const { stdout } = await runGit(repoRoot, ["worktree", "list", "--porcelain"]);
  const entries: PorcelainWorktreeEntry[] = [];
  let current: PorcelainWorktreeEntry | undefined;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      if (current) {
        entries.push(current);
        current = undefined;
      }
      continue;
    }
    if (line.startsWith("worktree ")) {
      if (current) entries.push(current);
      current = { path: path.resolve(line.slice("worktree ".length).trim()) };
    } else if (current && line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length).trim();
    } else if (current && line.startsWith("branch ")) {
      const ref = line.slice("branch ".length).trim();
      current.branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
    }
  }
  if (current) entries.push(current);
  return entries;
}

function normalizeWorktreePathForCompare(p: string): string {
  const resolved = path.resolve(p);
  try {
    return realpathSync(resolved);
  } catch {
    const parent = path.dirname(resolved);
    try {
      return path.join(realpathSync(parent), path.basename(resolved));
    } catch {
      return resolved;
    }
  }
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
  const untrackedFiles: string[] = [];
  try {
    const res = await runGit(resolved, ["status", "--porcelain"]);
    for (const line of res.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const filePart = line.slice(3).trim();
      if (filePart) {
        changedFiles.push(filePart);
        if (line.startsWith("??")) untrackedFiles.push(filePart);
      }
    }
  } catch {
    changedFiles = [];
  }
  const untrackedCount = untrackedFiles.length;

  let diffStat = "";
  let diffPreview = "";
  const statParts: string[] = [];
  let statTooLarge = false;
  try {
    const stagedStat = await runGit(resolved, ["diff", "--cached", "--stat"]);
    if (stagedStat.stdout.trim()) statParts.push(`[staged]\n${stagedStat.stdout.trimEnd()}`);
  } catch (err) {
    if (isMaxBufferError(err)) statTooLarge = true;
  }
  try {
    const unstagedStat = await runGit(resolved, ["diff", "--stat"]);
    if (unstagedStat.stdout.trim()) statParts.push(unstagedStat.stdout.trimEnd());
  } catch (err) {
    if (isMaxBufferError(err)) statTooLarge = true;
  }
  if (statTooLarge) {
    statParts.push("(diff too large to preview)");
  }
  if (untrackedFiles.length > 0) {
    statParts.push(`[untracked]\n${untrackedFiles.map((f) => ` ${f}`).join("\n")}`);
  }
  diffStat = statParts.join("\n");

  const diffParts: string[] = [];
  let diffTooLarge = false;
  for (const args of [
    ["diff", "--cached"],
    ["diff"],
  ]) {
    try {
      const res = await runGit(resolved, args);
      if (res.stdout.trim()) diffParts.push(res.stdout.trimEnd());
    } catch (err) {
      if (isMaxBufferError(err)) diffTooLarge = true;
    }
  }
  const combinedDiff = diffParts.join("\n");
  const rawLines = combinedDiff ? combinedDiff.split(/\r?\n/) : [];
  const previewLines =
    rawLines.length > MAX_DIFF_PREVIEW_LINES
      ? [
          ...rawLines.slice(0, MAX_DIFF_PREVIEW_LINES),
          `… (+${rawLines.length - MAX_DIFF_PREVIEW_LINES} more diff lines)`,
        ]
      : rawLines;
  if (diffTooLarge) {
    previewLines.push("(diff too large to preview)");
  }
  if (untrackedFiles.length > 0) {
    previewLines.push(...untrackedFiles.map((f) => `?? ${f} (untracked)`));
  }
  diffPreview = previewLines.join("\n");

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
  let pruneReason: string | undefined;
  if (existsSync(wtPath)) {
    const status = await getWorktreeStatus(wtPath);
    verifiedBranch = status.branch;
    if (status.dirty && !opts.force) {
      return {
        removed: false,
        reason: `worktree has uncommitted changes (${status.summary}); inspect diff or pass force`,
      };
    }

    if (verifiedBranch === "HEAD" && !opts.force) {
      let containingBranches: string[] = [];
      try {
        const contains = await runGit(wtPath, ["branch", "--contains", "HEAD"]);
        containingBranches = contains.stdout
          .split(/\r?\n/)
          .map((line) => line.replace(/^\*?\s+/, "").trim())
          .filter((line) => line.length > 0 && !line.startsWith("("));
      } catch {
        containingBranches = [];
      }
      if (containingBranches.length === 0) {
        return {
          removed: false,
          reason: "worktree is on a detached HEAD commit not contained in any branch; pass force to discard",
        };
      }
    }

    const args = opts.force
      ? ["worktree", "remove", "--force", wtPath]
      : ["worktree", "remove", wtPath];
    await runGit(repoRoot, args);
  } else {
    // Verify worktree ownership via porcelain list before pruning or deleting any branch.
    const targetNorm = normalizeWorktreePathForCompare(wtPath);
    let entries: PorcelainWorktreeEntry[] = [];
    try {
      entries = await listGitWorktreesPorcelain(repoRoot);
    } catch {
      pruned = false;
      pruneReason = "failed to inspect git worktree list";
    }

    if (pruned) {
      const matched = entries.find((e) => normalizeWorktreePathForCompare(e.path) === targetNorm);
      if (matched) {
        verifiedBranch = matched.branch;
        // Prefer targeted removal of only this missing worktree entry.
        const removeArgs = opts.force
          ? ["worktree", "remove", "--force", matched.path]
          : ["worktree", "remove", matched.path];
        try {
          await runGit(repoRoot, removeArgs);
        } catch {
          const otherMissing = entries.some(
            (e) =>
              normalizeWorktreePathForCompare(e.path) !== targetNorm &&
              !existsSync(e.path),
          );
          if (otherMissing) {
            pruned = false;
            pruneReason =
              "failed to remove missing worktree entry without pruning other missing worktrees";
          } else {
            try {
              await runGit(repoRoot, ["worktree", "prune", "--expire", "now"]);
            } catch {
              pruned = false;
              pruneReason = "failed to prune missing worktree entry";
            }
          }
        }
      }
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
  const branchVerified =
    opts.branch !== undefined &&
    opts.branch.startsWith("pile/swarm-") &&
    verifiedBranch === opts.branch;
  if (branchVerified && pruned) {
    try {
      await runGit(repoRoot, ["branch", opts.force ? "-D" : "-d", opts.branch!]);
      branchDeleted = true;
    } catch {
      branchDeleted = false;
    }
  }

  return {
    removed: pruned,
    ...(pruned ? {} : { reason: pruneReason ?? "failed to prune missing worktree entry" }),
    branchDeleted,
  };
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
