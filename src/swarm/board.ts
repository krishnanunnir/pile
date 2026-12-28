import { EventEmitter } from "node:events";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
  chmodSync,
} from "node:fs";
import path from "node:path";
import { findPileHome } from "../env/config.js";
import { sanitizeControl, truncateToWidth, wrapTextWithAnsi } from "../tui/ansi.js";
import type { ThemeFns } from "../types.js";

export type BoardMessageKind = "brief" | "update" | "done" | "error" | "msg";

export interface BoardMessage {
  seq: number;
  ts: number;
  from: string;
  to: string[];
  kind: BoardMessageKind;
  text: string;
  hop?: number;
}

export interface SwarmMeta {
  id: string;
  title?: string;
  cwd?: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  lastSeq: number;
  lastFrom?: string;
  lastPreview?: string;
}

export interface SwarmBoardOptions {
  pileHome?: string;
  title?: string;
  cwd?: string;
}

export interface ReadBoardOptions {
  since?: number;
  limit?: number;
  mentionsOnlyFor?: string;
  seqs?: number[];
}

export interface PostMessageInput {
  from: string;
  kind: BoardMessageKind;
  text: string;
  to?: string[];
  hop?: number;
}

const VALID_SWARM_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const MENTION_RE = /(?<![a-zA-Z0-9._-])@([a-zA-Z0-9][a-zA-Z0-9._-]{0,31})/g;
const MAX_BOARD_TEXT_CHARS = 32_000;
const VALID_KINDS = new Set<BoardMessageKind>(["brief", "update", "done", "error", "msg"]);

export function sanitizeSwarmId(raw: string): string {
  const trimmed = raw.trim();
  if (!VALID_SWARM_ID_RE.test(trimmed) || trimmed.includes("..")) {
    throw new Error(`Invalid swarm ID: ${raw}`);
  }
  return trimmed;
}

export function generateSwarmId(now = Date.now()): string {
  const stamp = new Date(now).toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
  const rand = randomBytes(3).toString("hex");
  return `${stamp}-${rand}`;
}

export function getSwarmsRoot(pileHome?: string): string {
  return path.join(pileHome ? path.resolve(pileHome) : findPileHome(), "swarms");
}

export function getSwarmDir(swarmId: string, pileHome?: string): string {
  const safeId = sanitizeSwarmId(swarmId);
  const root = getSwarmsRoot(pileHome);
  const resolved = path.resolve(root, safeId);
  if (path.dirname(resolved) !== root) {
    throw new Error(`Invalid swarm ID path: ${swarmId}`);
  }
  if (existsSync(resolved)) {
    const lst = lstatSync(resolved);
    if (lst.isSymbolicLink()) {
      throw new Error(`Refusing symlinked swarm directory: ${swarmId}`);
    }
    const realRoot = realpathSync(root);
    const realResolved = realpathSync(resolved);
    if (path.dirname(realResolved) !== realRoot) {
      throw new Error(`Swarm directory escapes swarms root: ${swarmId}`);
    }
  }
  return resolved;
}

/**
 * Parse unique lowercased `@mention` tokens from text, ignoring email addresses.
 */
export function parseMentions(text: string): string[] {
  if (!text) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  MENTION_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MENTION_RE.exec(text)) !== null) {
    const token = match[1].toLowerCase().replace(/[._-]+$/, "");
    if (!token || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Best-effort on filesystems that ignore POSIX mode bits.
  }
}

const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;

function assertNotSymlink(filePath: string, label: string): boolean {
  let lst: ReturnType<typeof lstatSync>;
  try {
    lst = lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    throw err;
  }
  if (lst.isSymbolicLink()) {
    throw new Error(`Refusing symlinked ${label}: ${filePath}`);
  }
  return true;
}

function readFileNoFollow(filePath: string, label: string): string | undefined {
  if (!assertNotSymlink(filePath, label)) return undefined;
  let fd: number;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | O_NOFOLLOW);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return undefined;
    if (code === "ELOOP") {
      throw new Error(`Refusing symlinked ${label}: ${filePath}`);
    }
    throw err;
  }
  try {
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

function appendFileNoFollow(filePath: string, content: string, label: string): void {
  assertNotSymlink(filePath, label);
  let fd: number;
  try {
    fd = openSync(filePath, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | O_NOFOLLOW, 0o600);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ELOOP") {
      throw new Error(`Refusing symlinked ${label}: ${filePath}`);
    }
    throw err;
  }
  try {
    writeFileSync(fd, content, "utf8");
    try {
      fchmodSync(fd, 0o600);
    } catch {
      // Best-effort on filesystems that ignore POSIX mode bits.
    }
  } finally {
    closeSync(fd);
  }
}

function writePrivateFileAtomic(filePath: string, content: string, label = path.basename(filePath)): void {
  assertNotSymlink(filePath, label);
  const dir = path.dirname(filePath);
  ensurePrivateDir(dir);
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  const fd = openSync(tmpPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW, 0o600);
  try {
    writeFileSync(fd, content, "utf8");
    try {
      fchmodSync(fd, 0o600);
    } catch {
      // ignore
    }
  } finally {
    closeSync(fd);
  }
  try {
    assertNotSymlink(filePath, label);
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

function previewText(text: string, maxLen = 100): string {
  const cleaned = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*\|?(?:\s*:?-+:?\s*\|)+\s*$/gm, " ")
    .replace(/[`|]+/g, " ")
    .replace(/\s+/g, " ");
  const single = sanitizeControl(cleaned, { multiline: false, tabWidth: 1 }).trim();
  if (single.length <= maxLen) return single;
  return `${single.slice(0, Math.max(0, maxLen - 1))}…`;
}

function isValidMessage(value: unknown): value is BoardMessage {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.seq === "number" &&
    Number.isInteger(v.seq) &&
    v.seq > 0 &&
    typeof v.ts === "number" &&
    Number.isFinite(v.ts) &&
    typeof v.from === "string" &&
    Array.isArray(v.to) &&
    typeof v.kind === "string" &&
    VALID_KINDS.has(v.kind as BoardMessageKind) &&
    typeof v.text === "string"
  );
}

const LOCK_RETRY_COUNT = 200;
const LOCK_STALE_MS = 10_000;
const LOCK_SLEEP_MS = 5;
const LOCK_SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms: number): void {
  Atomics.wait(LOCK_SLEEP_ARRAY, 0, 0, ms);
}

function parseLockToken(raw: string): { pid?: number; nonce?: string } {
  const trimmed = raw.trim();
  const colon = trimmed.indexOf(":");
  if (colon === -1) return {};
  const pidNum = Number(trimmed.slice(0, colon));
  const nonce = trimmed.slice(colon + 1);
  return {
    pid: Number.isInteger(pidNum) && pidNum > 0 ? pidNum : undefined,
    nonce: nonce || undefined,
  };
}

function isPidDead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "ESRCH";
  }
}

function isLockStale(raw: string, ageMs: number): boolean {
  const { pid } = parseLockToken(raw);
  if (pid !== undefined && isPidDead(pid)) return true;
  return ageMs > LOCK_STALE_MS;
}

function tryReclaimStaleLock(dir: string, lockPath: string): boolean {
  if (!assertNotSymlink(lockPath, ".board.lock")) return true;
  let ageMs: number;
  try {
    const lst = lstatSync(lockPath);
    if (lst.isSymbolicLink()) {
      throw new Error(`Refusing symlinked .board.lock: ${lockPath}`);
    }
    ageMs = Date.now() - lst.mtimeMs;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return true;
    throw err;
  }

  let currentToken: string;
  try {
    const read = readFileNoFollow(lockPath, ".board.lock");
    if (read === undefined) return true;
    currentToken = read.trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return true;
    throw err;
  }

  if (!isLockStale(currentToken, ageMs)) {
    return false;
  }

  const reclaimPath = path.join(dir, `.board.lock.reclaim.${process.pid}.${randomBytes(4).toString("hex")}`);
  try {
    renameSync(lockPath, reclaimPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return true;
    return false;
  }

  try {
    const reclaimedRaw = readFileNoFollow(reclaimPath, ".board.lock") ?? "";
    const reclaimedToken = reclaimedRaw.trim();
    let reclaimedAgeMs = ageMs;
    try {
      reclaimedAgeMs = Date.now() - lstatSync(reclaimPath).mtimeMs;
    } catch {
      // ignore
    }

    if (reclaimedToken === currentToken || isLockStale(reclaimedToken, reclaimedAgeMs)) {
      unlinkSync(reclaimPath);
      return true;
    }

    // A fresh owner raced in before renameSync; restore only if lockPath is still absent.
    try {
      linkSync(reclaimPath, lockPath);
    } catch {
      // Another lock already replaced lockPath; do not overwrite it.
    }
    unlinkSync(reclaimPath);
    return false;
  } catch {
    try {
      unlinkSync(reclaimPath);
    } catch {
      // ignore
    }
    return false;
  }
}

function withBoardLock<T>(dir: string, fn: () => T): T {
  const lockPath = path.join(dir, ".board.lock");
  const token = `${process.pid}:${randomBytes(8).toString("hex")}`;
  let acquired = false;
  let lastErr: unknown;

  for (let i = 0; i < LOCK_RETRY_COUNT; i++) {
    try {
      const fd = openSync(
        lockPath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW,
        0o600,
      );
      try {
        writeFileSync(fd, token, "utf8");
      } finally {
        closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ELOOP") {
        throw new Error(`Refusing symlinked .board.lock: ${lockPath}`);
      }
      if (code !== "EEXIST") {
        throw err;
      }
      if (tryReclaimStaleLock(dir, lockPath)) {
        continue;
      }
      sleepSyncMs(LOCK_SLEEP_MS);
    }
  }

  if (!acquired) {
    const detail = lastErr instanceof Error ? `: ${lastErr.message}` : "";
    throw new Error(`Failed to acquire swarm board lock (${lockPath}) after ${LOCK_RETRY_COUNT} attempts${detail}`);
  }

  try {
    return fn();
  } finally {
    try {
      const current = readFileNoFollow(lockPath, ".board.lock");
      if (current !== undefined && current.trim() === token) {
        unlinkSync(lockPath);
      }
    } catch {
      // Never unlink a lock owned by another holder or swallow cleanup errors as crashes.
    }
  }
}

function loadMessagesFromFile(filePath: string): {
  messages: BoardMessage[];
  maxSeq: number;
  corruptLines: string[];
} {
  const raw = readFileNoFollow(filePath, "board.jsonl");
  if (raw === undefined) return { messages: [], maxSeq: 0, corruptLines: [] };
  const messages: BoardMessage[] = [];
  const corruptLines: string[] = [];
  let maxSeq = 0;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isValidMessage(parsed)) {
        messages.push({
          seq: parsed.seq,
          ts: parsed.ts,
          from: parsed.from,
          to: parsed.to.filter((t): t is string => typeof t === "string").map((t) => t.toLowerCase()),
          kind: parsed.kind,
          text: parsed.text,
          ...(typeof parsed.hop === "number" && Number.isFinite(parsed.hop) ? { hop: parsed.hop } : {}),
        });
        if (parsed.seq > maxSeq) maxSeq = parsed.seq;
      } else {
        corruptLines.push(trimmed);
        if (
          parsed &&
          typeof parsed === "object" &&
          !Array.isArray(parsed) &&
          typeof (parsed as Record<string, unknown>).seq === "number"
        ) {
          const n = (parsed as Record<string, unknown>).seq as number;
          if (Number.isInteger(n) && n > 0 && n > maxSeq) maxSeq = n;
        }
      }
    } catch {
      corruptLines.push(trimmed);
    }
  }
  return { messages, maxSeq, corruptLines };
}

export class SwarmBoard extends EventEmitter {
  readonly swarmId: string;
  private readonly dir: string;
  private readonly boardPath: string;
  private readonly metaPath: string;
  private readonly messages: BoardMessage[];
  private meta: SwarmMeta;
  private lastSeq: number;

  constructor(swarmId: string, opts?: SwarmBoardOptions) {
    super();
    this.swarmId = sanitizeSwarmId(swarmId);
    this.dir = getSwarmDir(this.swarmId, opts?.pileHome);
    this.boardPath = path.join(this.dir, "board.jsonl");
    this.metaPath = path.join(this.dir, "meta.json");
    assertNotSymlink(this.boardPath, "board.jsonl");
    assertNotSymlink(this.metaPath, "meta.json");
    const loaded = loadMessagesFromFile(this.boardPath);
    this.messages = loaded.messages;
    this.lastSeq = loaded.maxSeq;
    if (loaded.corruptLines.length > 0) {
      this.preserveCorruptLines(loaded.corruptLines);
    }

    const existingMeta = this.readMetaFile();
    const now = Date.now();
    const lastMsg = this.messages[this.messages.length - 1];
    this.meta = {
      id: this.swarmId,
      title: opts?.title ?? existingMeta?.title,
      cwd: opts?.cwd ?? existingMeta?.cwd,
      createdAt: existingMeta?.createdAt ?? this.messages[0]?.ts ?? now,
      updatedAt: existingMeta?.updatedAt ?? lastMsg?.ts ?? now,
      messageCount: this.messages.length,
      lastSeq: this.lastSeq,
      lastFrom: lastMsg?.from ?? existingMeta?.lastFrom,
      lastPreview: lastMsg ? previewText(lastMsg.text) : existingMeta?.lastPreview,
    };

    const metaChanged =
      loaded.corruptLines.length > 0 ||
      (existingMeta !== undefined &&
        (existingMeta.messageCount !== this.meta.messageCount ||
          existingMeta.lastSeq !== this.meta.lastSeq ||
          existingMeta.lastFrom !== this.meta.lastFrom ||
          existingMeta.lastPreview !== this.meta.lastPreview ||
          existingMeta.title !== this.meta.title ||
          existingMeta.cwd !== this.meta.cwd));
    if (metaChanged && (existsSync(this.boardPath) || existsSync(this.metaPath))) {
      ensurePrivateDir(this.dir);
      withBoardLock(this.dir, () => {
        const latestMeta = this.readMetaFile();
        this.meta = {
          ...this.meta,
          title: opts?.title ?? latestMeta?.title ?? this.meta.title,
          cwd: opts?.cwd ?? latestMeta?.cwd ?? this.meta.cwd,
          createdAt: latestMeta?.createdAt ?? this.meta.createdAt,
        };
        this.persistMeta();
      });
    }
  }

  getSwarmDir(): string {
    return this.dir;
  }

  getBoardPath(): string {
    return this.boardPath;
  }

  getMeta(): SwarmMeta {
    return { ...this.meta };
  }

  getLastSeq(): number {
    return this.lastSeq;
  }

  getMessageCount(): number {
    return this.messages.length;
  }

  onMessage(cb: (msg: BoardMessage) => void): () => void {
    this.on("message", cb);
    return () => {
      this.off("message", cb);
    };
  }

  post(input: PostMessageInput): BoardMessage {
    ensurePrivateDir(this.dir);
    const from = sanitizeControl(input.from, { multiline: false, tabWidth: 1 }).trim() || "system";
    const text =
      input.text.length > MAX_BOARD_TEXT_CHARS
        ? `${input.text.slice(0, MAX_BOARD_TEXT_CHARS)}\n[message truncated]`
        : input.text;

    const mentions = new Set<string>();
    for (const target of input.to ?? []) {
      const clean = target.trim().replace(/^@+/, "").toLowerCase();
      if (clean) mentions.add(clean);
    }
    for (const parsed of parseMentions(text)) {
      mentions.add(parsed);
    }

    const msg = withBoardLock(this.dir, () => {
      // Refresh from disk inside lock so cross-process posts never collide on seq.
      const disk = loadMessagesFromFile(this.boardPath);
      if (disk.maxSeq > this.lastSeq || disk.messages.length !== this.messages.length) {
        this.messages.length = 0;
        this.messages.push(...disk.messages);
        this.lastSeq = Math.max(this.lastSeq, disk.maxSeq);
        if (disk.corruptLines.length > 0) {
          this.preserveCorruptLines(disk.corruptLines);
        }
      }

      let preSize = 0;
      let existed = false;
      try {
        const lst = lstatSync(this.boardPath);
        if (lst.isSymbolicLink()) {
          throw new Error(`Refusing symlinked board.jsonl: ${this.boardPath}`);
        }
        preSize = lst.size;
        existed = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
          throw err;
        }
      }

      const preLastSeq = this.lastSeq;
      const created: BoardMessage = {
        seq: ++this.lastSeq,
        ts: Date.now(),
        from,
        to: Array.from(mentions),
        kind: input.kind,
        text,
        ...(input.hop !== undefined && Number.isFinite(input.hop) ? { hop: Math.max(0, Math.floor(input.hop)) } : {}),
      };

      const line = JSON.stringify(created) + "\n";
      try {
        appendFileNoFollow(this.boardPath, line, "board.jsonl");
      } catch (err) {
        this.lastSeq = preLastSeq;
        try {
          if (existed) {
            if (assertNotSymlink(this.boardPath, "board.jsonl")) {
              truncateSync(this.boardPath, preSize);
            }
          } else if (assertNotSymlink(this.boardPath, "board.jsonl")) {
            truncateSync(this.boardPath, 0);
          }
        } catch {
          // Best-effort rollback; rethrow the original append error.
        }
        throw err;
      }

      this.messages.push(created);
      const existingMeta = this.readMetaFile();
      this.meta = {
        id: this.swarmId,
        title: existingMeta?.title ?? this.meta.title,
        cwd: existingMeta?.cwd ?? this.meta.cwd,
        createdAt: existingMeta?.createdAt ?? this.meta.createdAt,
        updatedAt: created.ts,
        messageCount: this.messages.length,
        lastSeq: created.seq,
        lastFrom: created.from,
        lastPreview: previewText(created.text),
      };
      this.persistMeta();
      return created;
    });

    this.emit("message", msg);
    return { ...msg, to: [...msg.to] };
  }

  read(opts?: ReadBoardOptions): BoardMessage[] {
    if (opts?.seqs && opts.seqs.length > 0) {
      const wanted = new Set(opts.seqs);
      return this.messages
        .filter((m) => wanted.has(m.seq))
        .map((m) => ({ ...m, to: [...m.to] }));
    }

    let list = this.messages;
    if (opts?.since !== undefined && Number.isFinite(opts.since)) {
      const since = opts.since;
      list = list.filter((m) => m.seq > since);
    }
    if (opts?.mentionsOnlyFor) {
      const target = opts.mentionsOnlyFor.trim().replace(/^@+/, "").toLowerCase();
      if (target) {
        list = list.filter((m) => m.to.includes(target) || m.to.includes("all"));
      }
    }
    const limit =
      opts?.limit !== undefined && Number.isFinite(opts.limit)
        ? Math.max(1, Math.floor(opts.limit))
        : 20;

    // When `since` is set, return oldest messages after `since`; otherwise return the newest tail.
    const sliced = opts?.since !== undefined ? list.slice(0, limit) : list.slice(-limit);
    return sliced.map((m) => ({ ...m, to: [...m.to] }));
  }

  private readMetaFile(): Partial<SwarmMeta> | undefined {
    const raw = readFileNoFollow(this.metaPath, "meta.json");
    if (raw === undefined) return undefined;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Partial<SwarmMeta>;
      }
    } catch {
      // ignore corrupt meta.json
    }
    return undefined;
  }

  private preserveCorruptLines(lines: string[]): void {
    try {
      ensurePrivateDir(this.dir);
      const corruptPath = path.join(this.dir, "board.corrupt.jsonl");
      const existing = new Set<string>();
      const prior = readFileNoFollow(corruptPath, "board.corrupt.jsonl");
      if (prior) {
        for (const l of prior.split(/\r?\n/)) {
          const t = l.trim();
          if (t) existing.add(t);
        }
      }
      const uniqueNew: string[] = [];
      for (const l of lines) {
        const t = l.trim();
        if (!t || existing.has(t)) continue;
        existing.add(t);
        uniqueNew.push(t);
      }
      if (uniqueNew.length === 0) return;
      appendFileNoFollow(corruptPath, uniqueNew.join("\n") + "\n", "board.corrupt.jsonl");
    } catch {
      // Non-fatal; never lose live board functionality.
    }
  }

  private persistMeta(): void {
    try {
      writePrivateFileAtomic(this.metaPath, JSON.stringify(this.meta, null, 2) + "\n", "meta.json");
    } catch {
      // Non-fatal; board.jsonl remains source of truth.
    }
  }
}

export function openSwarmBoard(
  swarmId: string,
  opts?: { pileHome?: string },
): SwarmBoard | undefined {
  let dir: string;
  try {
    dir = getSwarmDir(swarmId, opts?.pileHome);
  } catch {
    return undefined;
  }
  if (!existsSync(dir)) return undefined;
  return new SwarmBoard(swarmId, opts);
}

export function listSwarms(opts?: { pileHome?: string; limit?: number }): SwarmMeta[] {
  const root = getSwarmsRoot(opts?.pileHome);
  if (!existsSync(root)) return [];

  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return [];
  }

  const out: SwarmMeta[] = [];
  for (const name of entries) {
    if (!VALID_SWARM_ID_RE.test(name) || name.includes("..")) continue;
    const dir = path.join(root, name);
    try {
      const lst = lstatSync(dir);
      if (lst.isSymbolicLink() || !lst.isDirectory()) continue;
    } catch {
      continue;
    }
    const metaPath = path.join(dir, "meta.json");
    let meta: SwarmMeta | undefined;
    try {
      const metaRaw = readFileNoFollow(metaPath, "meta.json");
      if (metaRaw !== undefined) {
        const raw = JSON.parse(metaRaw) as Partial<SwarmMeta>;
        if (raw && typeof raw === "object" && typeof raw.id === "string") {
          meta = {
            id: name,
            title: typeof raw.title === "string" ? raw.title : undefined,
            cwd: typeof raw.cwd === "string" ? raw.cwd : undefined,
            createdAt: typeof raw.createdAt === "number" ? raw.createdAt : 0,
            updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0,
            messageCount: typeof raw.messageCount === "number" ? raw.messageCount : 0,
            lastSeq: typeof raw.lastSeq === "number" ? raw.lastSeq : 0,
            lastFrom: typeof raw.lastFrom === "string" ? raw.lastFrom : undefined,
            lastPreview: typeof raw.lastPreview === "string" ? raw.lastPreview : undefined,
          };
        }
      }
    } catch {
      // Fallback to scanning board.jsonl below (or skip if board.jsonl is also a symlink).
    }
    if (!meta) {
      const boardPath = path.join(dir, "board.jsonl");
      let loaded: ReturnType<typeof loadMessagesFromFile>;
      try {
        loaded = loadMessagesFromFile(boardPath);
      } catch {
        continue;
      }
      if (loaded.messages.length === 0 && !existsSync(boardPath)) continue;
      const msgs = loaded.messages;
      const last = msgs[msgs.length - 1];
      meta = {
        id: name,
        createdAt: msgs[0]?.ts ?? 0,
        updatedAt: last?.ts ?? 0,
        messageCount: msgs.length,
        lastSeq: loaded.maxSeq,
        lastFrom: last?.from,
        lastPreview: last ? previewText(last.text) : undefined,
      };
    }
    out.push(meta);
  }

  out.sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id));
  const limit =
    opts?.limit !== undefined && Number.isFinite(opts.limit)
      ? Math.max(1, Math.floor(opts.limit))
      : undefined;
  return limit !== undefined ? out.slice(0, limit) : out;
}

function formatClock(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function styleKind(kind: BoardMessageKind, theme: ThemeFns): string {
  switch (kind) {
    case "brief":
      return theme.accent("brief");
    case "done":
      return theme.success("done");
    case "error":
      return theme.error("error");
    case "msg":
      return theme.warning("msg");
    case "update":
    default:
      return theme.muted("update");
  }
}

export function formatBoardLines(
  messages: readonly BoardMessage[],
  theme: ThemeFns,
  width: number,
  opts?: { title?: string },
): string[] {
  const maxWidth = Math.max(1, Number.isFinite(width) ? Math.floor(width) : 80);
  if (messages.length === 0) {
    return [truncateToWidth(theme.dim("(board is empty)"), maxWidth)];
  }

  const lines: string[] = [];
  if (opts?.title) {
    lines.push(truncateToWidth(theme.bold(sanitizeControl(opts.title, { multiline: false })), maxWidth));
  }

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const from = sanitizeControl(m.from, { multiline: false, tabWidth: 1 }).trim() || "system";
    const mentions =
      m.to.length > 0
        ? ` ${theme.dim("→")} ${theme.accent(m.to.map((t) => `@${sanitizeControl(t, { multiline: false })}`).join(" "))}`
        : "";
    const clock = formatClock(m.ts);
    const header =
      `${theme.dim(`#${m.seq}`)} ${styleKind(m.kind, theme)} ${theme.bold(from)}${mentions}` +
      (clock ? ` ${theme.dim(`· ${clock}`)}` : "");
    lines.push(truncateToWidth(header, maxWidth));

    const cleanBody = sanitizeControl(m.text, { multiline: true, tabWidth: 2 }).trimEnd();
    if (cleanBody) {
      const indent = maxWidth >= 20 ? "  " : "";
      const bodyWidth = Math.max(1, maxWidth - indent.length);
      for (const rawLine of cleanBody.split("\n")) {
        if (!rawLine) {
          lines.push("");
          continue;
        }
        for (const wrapped of wrapTextWithAnsi(rawLine, bodyWidth)) {
          lines.push(truncateToWidth(`${indent}${theme.text(wrapped)}`, maxWidth));
        }
      }
    }
    if (i < messages.length - 1) {
      lines.push("");
    }
  }

  return lines;
}
