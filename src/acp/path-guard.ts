import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SandboxOptions } from "../types.js";

const MAX_SYMLINK_DEPTH = 16;
const IS_CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";

const ALLOWED_ENV_BASENAMES = new Set([".env.example", ".env.sample"]);
const DENIED_CREDENTIAL_BASENAMES = new Set([".npmrc", ".pypirc", ".netrc"]);

const realpathNative =
  typeof fs.realpathSync.native === "function" ? fs.realpathSync.native : fs.realpathSync;

function normalizeForCompare(targetPath: string): string {
  const abs = path.resolve(targetPath);
  return IS_CASE_INSENSITIVE_FS ? abs.toLowerCase() : abs;
}

export interface RealPathResult {
  path: string;
  ok: boolean;
}

/**
 * Resolve a path as far as existing ancestors allow so symlink escapes (including
 * dangling symlinks whose target does not yet exist) are caught reliably.
 * Returns `{ ok: false }` on symlink loops (`ELOOP`) or depth exhaustion so callers
 * can fail closed.
 */
export function resolveRealPathBestEffort(
  targetPath: string,
  depth = 0,
  seen: Set<string> = new Set(),
): RealPathResult {
  const abs = path.resolve(targetPath);
  if (depth > MAX_SYMLINK_DEPTH) {
    return { path: abs, ok: false };
  }
  try {
    return { path: realpathNative(abs), ok: true };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ELOOP") {
      return { path: abs, ok: false };
    }
    // Walk upward until an existing entry (possibly a dangling symlink) is found.
    const tail: string[] = [];
    let current = abs;
    while (true) {
      try {
        const st = fs.lstatSync(current);
        if (st.isSymbolicLink()) {
          const linkKey = normalizeForCompare(current);
          if (seen.has(linkKey)) {
            return { path: abs, ok: false };
          }
          seen.add(linkKey);
          const linkTarget = fs.readlinkSync(current);
          const resolvedLink = path.resolve(path.dirname(current), linkTarget);
          const next = tail.length > 0 ? path.join(resolvedLink, ...tail) : resolvedLink;
          return resolveRealPathBestEffort(next, depth + 1, seen);
        }
        const realCurrent = realpathNative(current);
        return {
          path: tail.length > 0 ? path.join(realCurrent, ...tail) : realCurrent,
          ok: true,
        };
      } catch (innerErr) {
        if ((innerErr as NodeJS.ErrnoException)?.code === "ELOOP") {
          return { path: abs, ok: false };
        }
        // Keep walking upward.
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return { path: abs, ok: true };
      }
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
}

function isInsideDir(targetPath: string, dirPath: string): boolean {
  const target = normalizeForCompare(targetPath);
  const dir = normalizeForCompare(dirPath);
  const normalizedDir = dir.endsWith(path.sep) ? dir : dir + path.sep;
  return target === dir || target.startsWith(normalizedDir);
}

function getDeniedDirectories(): string[] {
  const home = os.homedir();
  const rawDirs = [
    path.join(home, ".ssh"),
    path.join(home, ".aws"),
    path.join(home, ".gnupg"),
  ];
  const dirs = new Set<string>();
  for (const dir of rawDirs) {
    dirs.add(path.resolve(dir));
    const resolved = resolveRealPathBestEffort(dir);
    if (resolved.ok) {
      dirs.add(resolved.path);
    }
  }
  return Array.from(dirs);
}

function isDeniedBasename(filePath: string): boolean {
  const base = path.basename(filePath).toLowerCase();
  if (ALLOWED_ENV_BASENAMES.has(base)) {
    return false;
  }
  if (DENIED_CREDENTIAL_BASENAMES.has(base)) {
    return true;
  }
  if (base === ".env" || base.startsWith(".env.")) {
    return true;
  }
  if (base.endsWith(".pem") || base.endsWith(".key")) {
    return true;
  }
  if (base.startsWith("id_rsa") || base.startsWith("id_ed25519")) {
    return true;
  }
  return false;
}

function isSinglePathDeniedRead(candidate: string, deniedDirs: string[]): boolean {
  for (const dir of deniedDirs) {
    if (isInsideDir(candidate, dir)) {
      return true;
    }
  }
  return isDeniedBasename(candidate);
}

/**
 * Returns true if reading `absPath` is denied for security reasons.
 * Checks both the normalized path and best-effort realpath so symlinks cannot bypass the rule.
 * Fails closed on symlink loops or chains deeper than `MAX_SYMLINK_DEPTH`.
 */
export function isPathDeniedRead(absPath: string): boolean {
  const normalized = path.resolve(absPath);
  const resolved = resolveRealPathBestEffort(normalized);
  if (!resolved.ok) {
    return true;
  }
  const deniedDirs = getDeniedDirectories();
  return (
    isSinglePathDeniedRead(normalized, deniedDirs) ||
    isSinglePathDeniedRead(resolved.path, deniedDirs)
  );
}

/**
 * Returns true if writing `absPath` is permitted under `opts`.
 * Always rejects paths denied by `isPathDeniedRead` (including unresolvable symlink chains).
 */
export function isPathAllowedWrite(absPath: string, opts: SandboxOptions): boolean {
  const normalized = path.resolve(absPath);
  if (isPathDeniedRead(normalized)) {
    return false;
  }
  if (!opts.enabled) {
    return true;
  }

  const resolved = resolveRealPathBestEffort(normalized);
  if (!resolved.ok) {
    return false;
  }
  const candidateRoots = [
    opts.cwd,
    "/tmp",
    os.tmpdir(),
    "/private/tmp",
    ...(opts.extraWritableDirs ?? []),
  ];

  for (const root of candidateRoots) {
    if (!root) continue;
    const normRoot = path.resolve(root);
    const realRoot = resolveRealPathBestEffort(normRoot);
    if (
      (realRoot.ok && isInsideDir(resolved.path, realRoot.path)) ||
      isInsideDir(resolved.path, normRoot)
    ) {
      return true;
    }
  }
  return false;
}
