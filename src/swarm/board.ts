import { EventEmitter } from "node:events";
import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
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

function writePrivateFileAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  ensurePrivateDir(dir);
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    // ignore
  }
  renameSync(tmpPath, filePath);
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

function loadMessagesFromFile(filePath: string): BoardMessage[] {
  if (!existsSync(filePath)) return [];
  let raw = "";
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return [];
  }
  const messages: BoardMessage[] = [];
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
      }
    } catch {
      // Skip malformed/partial trailing JSONL lines safely.
    }
  }
  return messages;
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
    this.messages = loadMessagesFromFile(this.boardPath);
    this.lastSeq = this.messages.reduce((max, m) => Math.max(max, m.seq), 0);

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

    const msg: BoardMessage = {
      seq: ++this.lastSeq,
      ts: Date.now(),
      from,
      to: Array.from(mentions),
      kind: input.kind,
      text,
      ...(input.hop !== undefined && Number.isFinite(input.hop) ? { hop: Math.max(0, Math.floor(input.hop)) } : {}),
    };

    const line = JSON.stringify(msg) + "\n";
    appendFileSync(this.boardPath, line, { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(this.boardPath, 0o600);
    } catch {
      // ignore
    }

    this.messages.push(msg);
    this.meta = {
      ...this.meta,
      updatedAt: msg.ts,
      messageCount: this.messages.length,
      lastSeq: msg.seq,
      lastFrom: msg.from,
      lastPreview: previewText(msg.text),
    };
    this.persistMeta();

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
    if (!existsSync(this.metaPath)) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(this.metaPath, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Partial<SwarmMeta>;
      }
    } catch {
      // ignore corrupt meta.json
    }
    return undefined;
  }

  private persistMeta(): void {
    try {
      writePrivateFileAtomic(this.metaPath, JSON.stringify(this.meta, null, 2) + "\n");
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
      if (!statSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    const metaPath = path.join(dir, "meta.json");
    let meta: SwarmMeta | undefined;
    if (existsSync(metaPath)) {
      try {
        const raw = JSON.parse(readFileSync(metaPath, "utf8")) as Partial<SwarmMeta>;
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
      } catch {
        // Fallback to scanning board.jsonl below.
      }
    }
    if (!meta) {
      const boardPath = path.join(dir, "board.jsonl");
      if (!existsSync(boardPath)) continue;
      const msgs = loadMessagesFromFile(boardPath);
      const last = msgs[msgs.length - 1];
      meta = {
        id: name,
        createdAt: msgs[0]?.ts ?? 0,
        updatedAt: last?.ts ?? 0,
        messageCount: msgs.length,
        lastSeq: last?.seq ?? 0,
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
