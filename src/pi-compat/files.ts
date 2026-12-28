import { spawn } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import { fuzzyFilter } from "@earendil-works/pi-tui";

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

export function parseNullDelimitedBuffer(buf: Buffer, truncated = false): string[] {
  let slice = buf;
  if (truncated) {
    // Drop any trailing partial filename or split multibyte UTF-8 sequence.
    const lastNull = buf.lastIndexOf(0);
    if (lastNull === -1) return [];
    slice = buf.subarray(0, lastNull + 1);
  }
  const text = slice.toString("utf8");
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of text.split("\0")) {
    if (!raw) continue;
    const p = normalizePosix(raw);
    if (seen.has(p)) continue;
    seen.add(p);
    out.push(p);
    if (out.length >= MAX_FILES) break;
  }
  return out;
}

function runGitLsFiles(cwd: string, timeoutMs: number): Promise<string[] | null> {
  return new Promise((done) => {
    let settled = false;
    const finish = (result: string[] | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done(result);
    };

    let proc;
    try {
      proc = spawn("git", ["ls-files", "-co", "--exclude-standard", "-z"], {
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

    proc.on("error", () => finish(null));
    proc.on("close", (code) => {
      if (code !== 0 && !killedForCap) {
        finish(null);
        return;
      }
      finish(parseNullDelimitedBuffer(Buffer.concat(chunks), truncated));
    });
  });
}

async function walkFallback(root: string, deadline: number): Promise<string[]> {
  const results: string[] = [];
  const stack: string[] = [root];

  while (stack.length > 0 && results.length < MAX_FILES && Date.now() < deadline) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (results.length >= MAX_FILES || Date.now() >= deadline) break;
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
  return results;
}

export class FileIndex {
  readonly cwd: string;
  private entries: IndexedFile[] = [];

  constructor(cwd: string) {
    this.cwd = resolve(cwd);
  }

  get size(): number {
    return this.entries.length;
  }

  async refresh(): Promise<void> {
    const deadline = Date.now() + REFRESH_TIMEOUT_MS;
    let paths = await runGitLsFiles(this.cwd, REFRESH_TIMEOUT_MS);
    if (!paths) {
      paths = await walkFallback(this.cwd, deadline);
    }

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

    // Lower penalty = ranked higher by pi-tui's fuzzyFilter.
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
