import { spawn } from "node:child_process";
import { readdir } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import { fuzzyFilter } from "@earendil-works/pi-tui";

const MAX_FILES = 20_000;
const REFRESH_TIMEOUT_MS = 3_000;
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

    const timer = setTimeout(() => {
      proc.kill("SIGTERM");
      finish(null);
    }, timeoutMs);
    timer.unref?.();

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const MAX_BYTES = 8 * 1024 * 1024;

    proc.stdout.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes <= MAX_BYTES) chunks.push(chunk);
    });

    proc.on("error", () => finish(null));
    proc.on("close", (code) => {
      if (code !== 0) {
        finish(null);
        return;
      }
      const text = Buffer.concat(chunks).toString("utf8");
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
      finish(out);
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
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        stack.push(join(current, entry.name));
      } else if (entry.isFile()) {
        const rel = normalizePosix(relative(root, join(current, entry.name)));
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
