import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fuzzyFilter } from "../tui/ansi.js";

const MAX_FILES = 20_000;
const REFRESH_TIMEOUT_MS = 3_000;
const MAX_GIT_BYTES = 8 * 1024 * 1024;
const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  ".next",
]);

interface IndexedFile {
  path: string;
  name: string;
  nameLower: string;
}

function normalizePosix(p: string): string {
  return p.replaceAll("\\", "/");
}

interface ScanResult {
  paths: string[];
  truncated: boolean;
}

function parseNullDelimitedWithMeta(buf: Buffer, byteTruncated = false): ScanResult {
  let slice = buf;
  if (byteTruncated) {
    // Drop any trailing partial filename or split multibyte UTF-8 sequence.
    const lastNull = buf.lastIndexOf(0);
    if (lastNull === -1) return { paths: [], truncated: true };
    slice = buf.subarray(0, lastNull + 1);
  }
  const text = slice.toString("utf8");
  const seen = new Set<string>();
  const out: string[] = [];
  let hitFileCap = false;
  for (const raw of text.split("\0")) {
    if (!raw) continue;
    const p = normalizePosix(raw);
    if (seen.has(p)) continue;
    if (out.length >= MAX_FILES) {
      hitFileCap = true;
      break;
    }
    seen.add(p);
    out.push(p);
  }
  return { paths: out, truncated: byteTruncated || hitFileCap };
}

export function parseNullDelimitedBuffer(buf: Buffer, truncated = false): string[] {
  return parseNullDelimitedWithMeta(buf, truncated).paths;
}

function isInsideGitRepo(cwd: string): boolean {
  if (process.env.GIT_DIR?.trim()) return true;
  let current = resolve(cwd);
  while (true) {
    if (existsSync(join(current, ".git"))) return true;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

type GitLsFilesResult =
  | { kind: "ok"; paths: string[]; truncated: boolean }
  | { kind: "not-git" }
  | { kind: "error" };

function runGitLsFiles(cwd: string, timeoutMs: number): Promise<GitLsFilesResult> {
  return new Promise((done) => {
    let settled = false;
    const finish = (result: GitLsFilesResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done(result);
    };

    let proc;
    try {
      proc = spawn("git", ["ls-files", "-co", "--exclude-standard", "-z"], {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      finish({ kind: "not-git" });
      return;
    }

    const killProc = () => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // Process may already have exited.
      }
    };

    const timer = setTimeout(() => {
      killProc();
      finish({ kind: isInsideGitRepo(cwd) ? "error" : "not-git" });
    }, timeoutMs);
    timer.unref?.();

    const chunks: Buffer[] = [];
    let stderrText = "";
    let totalBytes = 0;
    let truncated = false;
    let killedForCap = false;

    proc.stdout.on("data", (chunk: Buffer) => {
      if (truncated) return;
      if (totalBytes + chunk.length > MAX_GIT_BYTES) {
        const remaining = MAX_GIT_BYTES - totalBytes;
        if (remaining > 0) {
          chunks.push(chunk.subarray(0, remaining));
          totalBytes += remaining;
        }
        truncated = true;
        killedForCap = true;
        killProc();
        return;
      }
      chunks.push(chunk);
      totalBytes += chunk.length;
    });

    proc.stderr?.on("data", (chunk: Buffer) => {
      if (stderrText.length < 1024) {
        stderrText += chunk.toString("utf8");
      }
    });

    proc.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") {
        finish({ kind: "not-git" });
      } else {
        finish({ kind: isInsideGitRepo(cwd) ? "error" : "not-git" });
      }
    });
    proc.on("close", (code) => {
      if (code !== 0 && !killedForCap) {
        const notGit = /not a git repository/i.test(stderrText) || !isInsideGitRepo(cwd);
        finish({ kind: notGit ? "not-git" : "error" });
        return;
      }
      const res = parseNullDelimitedWithMeta(Buffer.concat(chunks), truncated);
      finish({ kind: "ok", paths: res.paths, truncated: res.truncated });
    });
  });
}

function runGitDeletedFiles(cwd: string, timeoutMs: number): Promise<Set<string> | null> {
  return new Promise((done) => {
    let settled = false;
    const finish = (result: Set<string> | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done(result);
    };

    let proc;
    try {
      proc = spawn("git", ["ls-files", "-d", "-z"], {
        cwd,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      finish(null);
      return;
    }

    const killProc = () => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // Process may already have exited.
      }
    };

    const timer = setTimeout(() => {
      killProc();
      finish(null);
    }, timeoutMs);
    timer.unref?.();

    const chunks: Buffer[] = [];
    let totalBytes = 0;

    proc.stdout.on("data", (chunk: Buffer) => {
      if (totalBytes + chunk.length > MAX_GIT_BYTES) {
        killProc();
        finish(null);
        return;
      }
      chunks.push(chunk);
      totalBytes += chunk.length;
    });

    proc.on("error", () => finish(null));
    proc.on("close", (code) => {
      if (code !== 0) {
        finish(null);
        return;
      }
      const parsed = parseNullDelimitedBuffer(Buffer.concat(chunks), false);
      finish(new Set(parsed));
    });
  });
}

async function walkFallback(root: string, deadline: number): Promise<ScanResult> {
  const results: string[] = [];
  const stack: string[] = [root];
  let truncated = false;

  while (stack.length > 0) {
    if (results.length >= MAX_FILES || Date.now() >= deadline) {
      truncated = true;
      break;
    }
    const current = stack.pop()!;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }

    for (let i = 0; i < entries.length; i++) {
      if (results.length >= MAX_FILES || Date.now() >= deadline) {
        truncated = true;
        break;
      }
      const entry = entries[i];
      const fullPath = join(current, entry.name);
      if (entry.isSymbolicLink()) {
        try {
          const st = await stat(fullPath);
          if (st.isFile()) {
            const rel = normalizePosix(relative(root, fullPath));
            if (rel) results.push(rel);
          }
          // Never recurse into symlinked directories to avoid cycles.
        } catch {
          // Ignore broken or inaccessible symlinks.
        }
      } else if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        stack.push(fullPath);
      } else if (entry.isFile()) {
        const rel = normalizePosix(relative(root, fullPath));
        if (rel) results.push(rel);
      }
    }
  }

  results.sort((a, b) => a.localeCompare(b));
  return { paths: results, truncated };
}

export class FileIndex {
  readonly cwd: string;
  private entries: IndexedFile[] = [];
  private refreshGeneration = 0;
  truncated = false;

  constructor(cwd: string) {
    this.cwd = resolve(cwd);
  }

  get size(): number {
    return this.entries.length;
  }

  async refresh(): Promise<void> {
    const gen = ++this.refreshGeneration;
    const gitResult = await runGitLsFiles(this.cwd, REFRESH_TIMEOUT_MS);
    if (gen !== this.refreshGeneration) return;

    let paths: string[];
    let truncated: boolean;
    if (gitResult.kind === "ok") {
      const deleted = await runGitDeletedFiles(this.cwd, REFRESH_TIMEOUT_MS);
      if (gen !== this.refreshGeneration) return;
      paths =
        deleted && deleted.size > 0
          ? gitResult.paths.filter((p) => !deleted.has(p))
          : gitResult.paths;
      truncated = gitResult.truncated;
    } else if (gitResult.kind === "error") {
      // Inside a git repo and git failed or timed out: preserve previous entries
      // rather than replacing them with an un-ignored fallback walk.
      return;
    } else {
      // Give fallback walk its own fresh deadline so a git probe never starves it.
      const walkResult = await walkFallback(this.cwd, Date.now() + REFRESH_TIMEOUT_MS);
      if (gen !== this.refreshGeneration) return;
      paths = walkResult.paths;
      truncated = walkResult.truncated;
    }

    this.truncated = truncated;
    this.entries = paths.map((p) => {
      const name = basename(p);
      return {
        path: p,
        name,
        nameLower: name.toLowerCase(),
      };
    });
  }

  search(query: string, limit = 20): string[] {
    if (limit <= 0 || this.entries.length === 0) return [];
    const trimmed = query.trim();
    if (!trimmed) {
      return this.entries.slice(0, limit).map((e) => e.path);
    }

    const qLower = trimmed.toLowerCase();
    const baseToken = qLower.includes("/") ? qLower.slice(qLower.lastIndexOf("/") + 1) : qLower;

    // Lower penalty = ranked higher by fuzzyFilter.
    const ranked = fuzzyFilter(
      this.entries,
      trimmed,
      (e) => e.path,
      (e) => {
        let penalty = e.path.length * 0.05;
        if (e.nameLower === baseToken) {
          penalty -= 200;
        } else if (e.nameLower.startsWith(baseToken)) {
          penalty -= 120;
        } else if (e.nameLower.includes(baseToken)) {
          penalty -= 60;
        }
        return penalty;
      },
    );

    return ranked.slice(0, limit).map((e) => e.path);
  }
}
