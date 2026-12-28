import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { type Component, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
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
}

/**
 * Fast, non-throwing git status check returning branch name and dirty flag.
 */
export function getGitStatus(cwd: string): { branch?: string; dirty: boolean } {
  try {
    const out = execFileSync("git", ["status", "--porcelain", "-b"], {
      cwd,
      encoding: "utf8",
      timeout: 1000,
      stdio: ["ignore", "pipe", "ignore"],
    });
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

function formatCost(amount: number, currency?: string): string {
  const sym = !currency || currency.toUpperCase() === "USD" ? "$" : `${currency} `;
  if (amount > 0 && amount < 0.01) return `${sym}${amount.toFixed(4)}`;
  return `${sym}${amount.toFixed(2)}`;
}

function formatContext(info: FooterInfo, theme: ThemeFns): string | undefined {
  if (info.usedTokens == null || !info.maxTokens || info.maxTokens <= 0) return undefined;
  const pct = Math.min(999, Math.max(0, Math.round((info.usedTokens / info.maxTokens) * 100)));
  const label = `ctx ${pct}%`;
  if (pct >= 90) return theme.error(label);
  if (pct >= 75) return theme.warning(label);
  return theme.dim(label);
}

function joinParts(parts: string[], theme: ThemeFns): string {
  return parts.join(theme.dim(" · "));
}

/**
 * Render the single-line `minimal-footer`:
 * `folder · branch* · agent/model · thinking · ctx % · cost`
 * Gracefully drops cost -> ctx -> thinking -> model -> agent -> branch on narrow widths,
 * guaranteeing `visibleWidth(line) <= Math.max(0, width)`.
 */
export function renderFooterLine(info: FooterInfo, theme: ThemeFns, width: number): string {
  if (width <= 0) return "";

  const folder = theme.muted(formatFolder(info.cwd));
  const branch = info.branch
    ? theme.muted(info.branch) + (info.dirty ? theme.warning("*") : "")
    : undefined;
  const agentModel = info.model
    ? theme.dim(`${info.agentId}/${info.model}`)
    : info.agentId
      ? theme.dim(info.agentId)
      : undefined;
  const agentOnly = info.agentId ? theme.dim(info.agentId) : undefined;
  const thinking = info.thinking ? theme.dim(info.thinking) : undefined;
  const ctx = formatContext(info, theme);
  const cost = info.costAmount != null ? theme.dim(formatCost(info.costAmount, info.costCurrency)) : undefined;

  const candidates: Array<Array<string | undefined>> = [
    // Full
    [folder, branch, agentModel, thinking, ctx, cost],
    // Drop cost
    [folder, branch, agentModel, thinking, ctx],
    // Drop context
    [folder, branch, agentModel, thinking],
    // Drop thinking
    [folder, branch, agentModel],
    // Drop model (keep agent id)
    [folder, branch, agentOnly],
    // Drop branch
    [folder, agentOnly],
    // Folder + branch only
    [folder, branch],
    // Folder only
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
 * FooterBar component polling git status every 5 seconds via an unref'd timer.
 */
export class FooterBar implements Component {
  private info: FooterInfo;
  private theme: ThemeFns;
  private onChange?: () => void;
  private timer?: ReturnType<typeof setInterval>;
  private disposed = false;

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
    this.info = { ...this.info, ...partial };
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
    const status = getGitStatus(this.info.cwd);
    const changed = status.branch !== this.info.branch || status.dirty !== this.info.dirty;
    this.info = { ...this.info, branch: status.branch, dirty: status.dirty };
    if (changed && this.onChange) {
      this.onChange();
    }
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
    return [renderFooterLine(this.info, this.theme, width)];
  }
}
