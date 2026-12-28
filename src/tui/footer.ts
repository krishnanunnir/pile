import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { truncateToWidth, visibleWidth } from "./ansi.js";
import type { Component } from "./engine.js";
import type { ThemeFns } from "../types.js";

export interface FooterInfo {
  cwd: string;
  branch?: string;
  dirty: boolean;
  agentId: string;
  model?: string;
  thinking?: string;
  usedTokens?: number;
  maxTokens?: number;
  costAmount?: number;
  costCurrency?: string;
  mode?: string;
  busy?: boolean;
  busyStartedAt?: number;
  connecting?: boolean;
  statusText?: string;
  elapsedMs?: number;
}

type GitStatusResult =
  | { kind: "ok"; branch?: string; dirty: boolean }
  | { kind: "not_repo" }
  | { kind: "error" };

function parseGitStatusOutput(out: string): { branch?: string; dirty: boolean } {
  const lines = out.split(/\r?\n/).filter((l) => l.length > 0);
  if (lines.length === 0) return { dirty: false };

  let branch: string | undefined;
  const header = lines[0];
  if (header.startsWith("## ")) {
    const rest = header.slice(3).trim();
    const noCommits = rest.match(/^No commits yet on (.+)$/i);
    const initial = rest.match(/^Initial commit on (.+)$/i);
    if (noCommits) {
      branch = noCommits[1].trim();
    } else if (initial) {
      branch = initial[1].trim();
    } else if (rest.startsWith("HEAD (no branch)")) {
      branch = "HEAD";
    } else {
      branch = rest.split("...")[0]?.trim() || undefined;
    }
  }

  const dirty = lines.slice(1).some((l) => l.trim().length > 0);
  return { branch, dirty };
}

function isNotGitRepoError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: number | string; status?: number };
  return e.code === 128 || e.status === 128;
}

function resolveGitDir(cwd: string): string | undefined {
  let current = path.resolve(cwd);
  for (let depth = 0; depth < 32; depth++) {
    const dotGit = path.join(current, ".git");
    try {
      const st = fs.statSync(dotGit);
      if (st.isDirectory()) return dotGit;
      if (st.isFile()) {
        const text = fs.readFileSync(dotGit, "utf8").trim();
        const match = /^gitdir:\s*(.+)$/i.exec(text);
        if (match) {
          return path.resolve(current, match[1].trim());
        }
      }
    } catch {
      // Keep walking up.
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

function readTrimmedFile(filePath: string): string | undefined {
  try {
    const content = fs.readFileSync(filePath, "utf8").trim();
    return content.length > 0 ? content : undefined;
  } catch {
    return undefined;
  }
}

function enrichGitBranch(cwd: string, branch?: string): string | undefined {
  const gitDir = resolveGitDir(cwd);
  if (!gitDir) return branch;

  const rebaseHead =
    readTrimmedFile(path.join(gitDir, "rebase-merge", "head-name")) ??
    readTrimmedFile(path.join(gitDir, "rebase-apply", "head-name"));
  if (rebaseHead) {
    const cleanName = rebaseHead.replace(/^refs\/heads\//, "").trim();
    if (cleanName) return `${cleanName} (rebase)`;
  }

  if (branch === "HEAD") {
    const head = readTrimmedFile(path.join(gitDir, "HEAD"));
    if (head && /^[0-9a-f]{40,64}$/i.test(head)) {
      return `@${head.slice(0, 7)}`;
    }
  }

  return branch;
}

function fetchGitStatusAsync(cwd: string): Promise<GitStatusResult> {
  return new Promise<GitStatusResult>((resolve) => {
    try {
      execFile(
        "git",
        ["status", "--porcelain", "-b"],
        {
          cwd,
          encoding: "utf8",
          timeout: 1000,
          windowsHide: true,
        },
        (err, stdout) => {
          if (err) {
            resolve(isNotGitRepoError(err) ? { kind: "not_repo" } : { kind: "error" });
            return;
          }
          const parsed = parseGitStatusOutput(stdout);
          resolve({
            kind: "ok",
            branch: enrichGitBranch(cwd, parsed.branch),
            dirty: parsed.dirty,
          });
        },
      );
    } catch (err) {
      resolve(isNotGitRepoError(err) ? { kind: "not_repo" } : { kind: "error" });
    }
  });
}

/**
 * Non-blocking async git status check returning branch name and dirty flag.
 */
export async function getGitStatusAsync(cwd: string): Promise<{ branch?: string; dirty: boolean }> {
  const res = await fetchGitStatusAsync(cwd);
  if (res.kind === "ok") {
    return { branch: res.branch, dirty: res.dirty };
  }
  return { dirty: false };
}

/**
 * Fast, non-throwing synchronous git status check returning branch name and dirty flag.
 * Kept for backward compatibility; prefer `getGitStatusAsync` in event-loop code.
 */
export function getGitStatus(cwd: string): { branch?: string; dirty: boolean } {
  try {
    const out = execFileSync("git", ["status", "--porcelain", "-b"], {
      cwd,
      encoding: "utf8",
      timeout: 1000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const parsed = parseGitStatusOutput(out);
    return { branch: enrichGitBranch(cwd, parsed.branch), dirty: parsed.dirty };
  } catch {
    return { dirty: false };
  }
}

function formatFolder(cwd: string): string {
  const resolved = path.resolve(cwd);
  const home = os.homedir();
  if (resolved === home) return "~";
  return path.basename(resolved) || resolved;
}

function formatCost(amount: number, currency?: string): string | undefined {
  if (!Number.isFinite(amount) || amount < 0) return undefined;
  const sym = !currency || currency.toUpperCase() === "USD" ? "$" : `${currency} `;
  if (amount > 0 && amount < 0.01) return `${sym}${amount.toFixed(4)}`;
  return `${sym}${amount.toFixed(2)}`;
}

function computeContextPct(info: FooterInfo): number | undefined {
  if (
    info.usedTokens == null ||
    info.maxTokens == null ||
    !Number.isFinite(info.usedTokens) ||
    !Number.isFinite(info.maxTokens) ||
    info.usedTokens < 0 ||
    info.maxTokens <= 0
  ) {
    return undefined;
  }
  return Math.min(999, Math.max(0, Math.round((info.usedTokens / info.maxTokens) * 100)));
}

function formatContext(pct: number | undefined, theme: ThemeFns): string | undefined {
  if (pct === undefined) return undefined;
  const label = `ctx ${pct}%`;
  if (pct >= 90) return theme.error(label);
  if (pct >= 75) return theme.warning(label);
  return theme.dim(label);
}

function joinParts(parts: string[], theme: ThemeFns): string {
  return parts.join(theme.dim(" · "));
}

function formatBusyElapsed(ms?: number): string {
  if (ms == null || !Number.isFinite(ms) || ms < 1000) return "busy";
  const totalSec = ms / 1000;
  if (totalSec < 60) return `${totalSec.toFixed(1)}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = Math.floor(totalSec % 60);
  return `${mins}m ${String(secs).padStart(2, "0")}s`;
}

function formatConnectingElapsed(ms?: number): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "connecting…";
  const totalSec = ms / 1000;
  if (totalSec < 60) return `connecting ${totalSec.toFixed(1)}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = Math.floor(totalSec % 60);
  return `connecting ${mins}m ${String(secs).padStart(2, "0")}s`;
}

function formatStatusCue(info: FooterInfo, theme: ThemeFns): string {
  if (info.busy) {
    return `${theme.accent("⠋")} ${theme.dim(info.statusText ?? formatBusyElapsed(info.elapsedMs))}`;
  }
  if (info.connecting) {
    return `${theme.accent("⠋")} ${theme.dim(info.statusText ?? formatConnectingElapsed(info.elapsedMs))}`;
  }
  if (info.statusText) {
    const clean = info.statusText.trim();
    const isError =
      clean.startsWith("✗") ||
      clean.toLowerCase() === "offline" ||
      clean.toLowerCase() === "disconnected";
    if (isError) {
      return `${theme.error("✗")} ${theme.dim(clean.replace(/^✗\s*/, ""))}`;
    }
    return `${theme.success("●")} ${theme.dim(clean)}`;
  }
  return `${theme.success("●")} ${theme.dim("ready")}`;
}

/**
 * Render the single-line balanced footer:
 * Left:  `● ready · folder · branch* · agent/model · thinking · ctx %`
 * Right: `$cost · Ctrl+O · /help`
 * Gracefully drops lowest-priority segments on narrow widths,
 * guaranteeing `visibleWidth(line) <= Math.max(0, width)`.
 */
export function renderFooterLine(info: FooterInfo, theme: ThemeFns, width: number): string {
  if (width <= 0) return "";

  const effectiveInfo =
    info.busy && info.busyStartedAt != null
      ? { ...info, elapsedMs: Math.max(0, Date.now() - info.busyStartedAt) }
      : info;
  const cue = formatStatusCue(effectiveInfo, theme);
  const maxFolderWidth = width <= 50 ? 14 : 22;
  const maxBranchWidth = width <= 50 ? 12 : 20;
  const folder = theme.text(truncateToWidth(formatFolder(effectiveInfo.cwd), maxFolderWidth, "…"));
  const rawBranch = effectiveInfo.branch
    ? truncateToWidth(effectiveInfo.branch, maxBranchWidth, "…")
    : undefined;
  const branch = rawBranch
    ? theme.muted(rawBranch) + (effectiveInfo.dirty ? theme.warning("*") : "")
    : undefined;
  const agentModelText = effectiveInfo.model
    ? effectiveInfo.agentId &&
      effectiveInfo.model.toLowerCase().startsWith(effectiveInfo.agentId.toLowerCase())
      ? effectiveInfo.model
      : effectiveInfo.agentId
        ? `${effectiveInfo.agentId}/${effectiveInfo.model}`
        : effectiveInfo.model
    : effectiveInfo.agentId || undefined;
  const agentModel = agentModelText ? theme.dim(agentModelText) : undefined;
  const agentOnly = effectiveInfo.agentId ? theme.dim(effectiveInfo.agentId) : undefined;
  const thinking = effectiveInfo.thinking ? theme.dim(effectiveInfo.thinking) : undefined;
  const ctxPct = computeContextPct(effectiveInfo);
  const ctx = formatContext(ctxPct, theme);
  const ctxHigh = ctxPct !== undefined && ctxPct >= 75;
  const formattedCost =
    effectiveInfo.costAmount != null
      ? formatCost(effectiveInfo.costAmount, effectiveInfo.costCurrency)
      : undefined;
  const cost = formattedCost !== undefined ? theme.dim(formattedCost) : undefined;
  const hint = theme.dim("Ctrl+O · /help");

  const leftFull = [cue, folder, branch, agentModel, thinking, ctx].filter(
    (item): item is string => Boolean(item),
  );
  const leftNoThinking = [cue, folder, branch, agentModel, ctx].filter(
    (item): item is string => Boolean(item),
  );

  // Balanced two-column layouts for wide/medium terminals
  const balancedPairs: Array<{ left: string[]; right: string[] }> = [
    { left: leftFull, right: cost ? [cost, hint] : [hint] },
    { left: leftFull, right: cost ? [cost] : [] },
    { left: leftNoThinking, right: cost ? [cost, hint] : [hint] },
    { left: leftNoThinking, right: cost ? [cost] : [] },
  ];

  for (const pair of balancedPairs) {
    if (pair.right.length === 0) continue;
    const leftStr = joinParts(pair.left, theme);
    const rightStr = joinParts(pair.right, theme);
    const gap = width - visibleWidth(leftStr) - visibleWidth(rightStr);
    if (gap >= 2) {
      return `${leftStr}${" ".repeat(gap)}${rightStr}`;
    }
  }

  // Keep `cue` in every non-minimal candidate; drop `thinking` first;
  // shorten `agent/model` to `agentId`; when ctx >= 75%, keep ctx ahead of branch & model.
  // Pair `agentOnly` + `ctx` + `cost` ahead of no-cost `agentModel` on medium-narrow widths.
  const candidates: Array<Array<string | undefined>> = ctxHigh
    ? [
        [cue, folder, branch, agentModel, thinking, ctx, cost],
        [cue, folder, branch, agentModel, ctx, cost],
        [cue, folder, branch, agentOnly, ctx, cost],
        [cue, folder, agentOnly, ctx, cost],
        [cue, folder, branch, agentModel, ctx],
        [cue, folder, branch, agentOnly, ctx],
        [cue, folder, agentOnly, ctx],
        [cue, folder, ctx],
        [cue, folder, branch],
        [cue, folder],
        [cue],
        [folder],
      ]
    : [
        [cue, folder, branch, agentModel, thinking, ctx, cost],
        [cue, folder, branch, agentModel, ctx, cost],
        [cue, folder, branch, agentOnly, ctx, cost],
        [cue, folder, agentOnly, ctx, cost],
        [cue, folder, branch, agentModel, ctx],
        [cue, folder, branch, agentOnly, ctx],
        [cue, folder, branch, agentOnly],
        [cue, folder, agentOnly],
        [cue, folder, branch],
        [cue, folder],
        [cue],
        [folder],
      ];

  for (const list of candidates) {
    const line = joinParts(
      list.filter((item): item is string => Boolean(item)),
      theme,
    );
    if (visibleWidth(line) <= width) return line;
  }

  return truncateToWidth(folder, width, "…");
}

/**
 * FooterBar component polling git status asynchronously every 5 seconds via an unref'd timer.
 */
export class FooterBar implements Component {
  private info: FooterInfo;
  private theme: ThemeFns;
  private onChange?: () => void;
  private timer?: ReturnType<typeof setInterval>;
  private disposed = false;
  private gitInFlight = false;
  private gitPending = false;

  constructor(initialInfo: FooterInfo, theme: ThemeFns, onChange?: () => void) {
    this.info = { ...initialInfo };
    this.theme = theme;
    this.onChange = onChange;
    this.refreshGit();

    this.timer = setInterval(() => {
      if (this.disposed) return;
      this.refreshGit();
    }, 5000);
    // Never keep the event loop alive solely for footer polling.
    if (typeof this.timer.unref === "function") {
      this.timer.unref();
    }
  }

  update(partial: Partial<FooterInfo>): void {
    const cwdChanged = partial.cwd !== undefined && partial.cwd !== this.info.cwd;
    this.info = {
      ...this.info,
      ...partial,
      ...(cwdChanged && partial.branch === undefined ? { branch: undefined, dirty: false } : {}),
    };
    if (cwdChanged) {
      this.refreshGit();
    }
  }

  setTheme(theme: ThemeFns): void {
    this.theme = theme;
  }

  getInfo(): FooterInfo {
    return { ...this.info };
  }

  refreshGit(): void {
    if (this.disposed) return;
    if (this.gitInFlight) {
      this.gitPending = true;
      return;
    }

    const targetCwd = this.info.cwd;
    this.gitInFlight = true;
    void fetchGitStatusAsync(targetCwd)
      .then((res) => {
        if (this.disposed || this.info.cwd !== targetCwd) return;
        if (res.kind === "error") {
          // Preserve last known branch/dirty on timeout or transient errors.
          return;
        }
        const nextBranch = res.kind === "not_repo" ? undefined : res.branch;
        const nextDirty = res.kind === "not_repo" ? false : res.dirty;
        const changed = nextBranch !== this.info.branch || nextDirty !== this.info.dirty;
        this.info = { ...this.info, branch: nextBranch, dirty: nextDirty };
        if (changed && this.onChange) {
          this.onChange();
        }
      })
      .finally(() => {
        this.gitInFlight = false;
        if (!this.disposed && (this.gitPending || this.info.cwd !== targetCwd)) {
          this.gitPending = false;
          this.refreshGit();
        }
      });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  invalidate(): void {
    // Footer renders directly from current state without caching.
  }

  render(width: number): string[] {
    const liveInfo =
      this.info.busy && this.info.busyStartedAt != null
        ? { ...this.info, elapsedMs: Math.max(0, Date.now() - this.info.busyStartedAt) }
        : this.info;
    return [renderFooterLine(liveInfo, this.theme, width)];
  }
}
