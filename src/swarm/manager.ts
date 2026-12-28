import { EventEmitter } from "node:events";
import { appendFileSync, chmodSync, mkdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import path from "node:path";
import type { PermissionOption } from "@agentclientprotocol/sdk";
import { createAgentDriver } from "../drivers/index.js";
import { sanitizeControl, truncateToWidth, visibleWidth } from "../tui/ansi.js";
import type {
  AgentDriver,
  AgentDriverOptions,
  AgentProfile,
  ResolvedAgent,
  SandboxOptions,
  SessionConfigOption,
  ThemeFns,
  UsageState,
} from "../types.js";
import {
  generateSwarmId,
  parseMentions,
  SwarmBoard,
  type BoardMessage,
} from "./board.js";
import {
  createWorktree,
  getRepoRoot,
  sanitizeWorkerName,
} from "./worktree.js";

const MAX_OUTPUT_BYTES = 256 * 1024;
const MAX_LOG_BYTES = 2 * 1024 * 1024;
const TRUNCATION_NOTICE = "\n[output truncated at 256 KiB]";
const TRUNCATION_NOTICE_BYTES = Buffer.byteLength(TRUNCATION_NOTICE, "utf8");
const LAST_LINE_TAIL_LIMIT = 4096;
const MAX_VISIBLE_ROWS = 6;
const DEFAULT_CONCURRENCY = 4;
const MIN_CONCURRENCY = 1;
const MAX_CONCURRENCY = 8;
const DEFAULT_MAX_HOPS = 3;
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export type SwarmTaskStatus =
  | "pending"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled";

export interface SwarmTaskSpec {
  id?: string;
  name?: string;
  role?: string;
  title: string;
  prompt: string;
  agent: ResolvedAgent;
  profile?: AgentProfile;
  cwd: string;
  autoApprove?: boolean;
  keepAlive?: boolean;
  worktree?: boolean;
}

export interface SwarmTaskResult {
  id: string;
  swarmId?: string;
  name?: string;
  role?: string;
  title: string;
  agentId: string;
  agentName: string;
  status: SwarmTaskStatus;
  output: string;
  error?: string;
  stopReason?: string;
  startedAt: number;
  finishedAt?: number;
  toolCount: number;
  usage?: UsageState;
  lastLine?: string;
  worktreePath?: string;
  repoRoot?: string;
  branch?: string;
  logPath?: string;
  sessionId?: string;
  lastReadSeq?: number;
  lastPostSeq?: number;
  unreadCount?: number;
}

export interface SwarmBarMeta {
  swarmId?: string;
  boardCount?: number;
}

export interface SwarmRunOptions {
  concurrency?: number;
  sandbox: SandboxOptions;
  systemPromptAppend?: string;
  swarmId?: string;
  title?: string;
  pileHome?: string;
  keepAlive?: boolean;
  worktree?: boolean;
  maxHops?: number;
  board?: SwarmBoard;
  driverFactory?: (
    agent: ResolvedAgent,
    sandbox: SandboxOptions,
    opts?: AgentDriverOptions,
  ) => Promise<AgentDriver>;
}

const STATUS_ORDER: Record<SwarmTaskStatus, number> = {
  running: 0,
  waiting: 1,
  failed: 2,
  pending: 3,
  completed: 4,
  cancelled: 5,
};

interface QueuedMessage {
  from: string;
  text: string;
  hop: number;
  seq?: number;
}

interface InternalTaskRecord {
  task: SwarmTaskResult;
  cancelRequested: boolean;
  keepAlive: boolean;
  driver?: AgentDriver;
  driverClosePromise?: Promise<void>;
  offEvent?: () => void;
  sessionId?: string;
  effectiveCwd: string;
  repoRoot?: string;
  board?: SwarmBoard;
  maxHops: number;
  outputBytes: number;
  outputTruncated: boolean;
  tailBuffer: string;
  currentTurnOutput: string;
  currentTurnBytes: number;
  currentTurnTruncated: boolean;
  seenToolIds: Set<string>;
  permissionWarnings: string[];
  inbox: QueuedMessage[];
  draining: boolean;
  activePromise?: Promise<SwarmTaskResult>;
}

function clampConcurrency(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_CONCURRENCY;
  return Math.max(MIN_CONCURRENCY, Math.min(MAX_CONCURRENCY, Math.floor(value)));
}

function isTerminalStatus(status: SwarmTaskStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function cloneTask(task: SwarmTaskResult): SwarmTaskResult {
  return {
    ...task,
    ...(task.usage ? { usage: { ...task.usage } } : {}),
  };
}

function truncateUtf8ToBytes(text: string, maxBytes: number): { value: string; bytes: number } {
  if (maxBytes <= 0 || text.length === 0) return { value: "", bytes: 0 };
  const totalBytes = Buffer.byteLength(text, "utf8");
  if (totalBytes <= maxBytes) return { value: text, bytes: totalBytes };

  // Walk code points so we never split surrogate pairs or multibyte UTF-8 sequences.
  let out = "";
  let used = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (used + chBytes > maxBytes) break;
    out += ch;
    used += chBytes;
  }
  return { value: out, bytes: used };
}

function extractLastLine(text: string): string | undefined {
  if (!text) return undefined;
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const clean = sanitizeControl(lines[i], { multiline: false, tabWidth: 1 }).trim();
    if (clean.length > 0) return clean;
  }
  return undefined;
}

export function pickAutoApproveOption(options: PermissionOption[]): PermissionOption | undefined {
  return (
    options.find((o) => o.kind === "allow_once") ??
    options.find((o) => o.kind === "allow_always") ??
    options.find((o) => o.kind !== "reject_once" && o.kind !== "reject_always")
  );
}

export function splitEscapedPipes(input: string): string[] {
  const parts: string[] = [];
  let buf = "";
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === "\\") {
      let slashCount = 1;
      while (i + slashCount < input.length && input[i + slashCount] === "\\") {
        slashCount++;
      }
      const nextIdx = i + slashCount;
      if (nextIdx < input.length && input[nextIdx] === "|") {
        buf += "\\".repeat(Math.floor(slashCount / 2));
        if (slashCount % 2 === 1) {
          buf += "|";
          i = nextIdx;
          continue;
        }
        i = nextIdx - 1;
        continue;
      }
      buf += "\\".repeat(slashCount);
      i = nextIdx - 1;
      continue;
    }
    if (ch === "|") {
      const trimmed = buf.trim();
      if (trimmed) parts.push(trimmed);
      buf = "";
      continue;
    }
    buf += ch;
  }
  const tail = buf.trim();
  if (tail) parts.push(tail);
  return parts;
}

export interface ParsedSwarmSegment {
  name?: string;
  agentId?: string;
  prompt: string;
}

export function parseSwarmSegments(raw: string): ParsedSwarmSegment[] {
  const parts = splitEscapedPipes(raw);
  const segments: ParsedSwarmSegment[] = [];
  for (const part of parts) {
    const namedMatch = /^@([\w.-]+)=([\w.-]+):\s*([\s\S]+)$/.exec(part);
    if (namedMatch) {
      const prompt = namedMatch[3].trim();
      if (prompt) {
        segments.push({ name: namedMatch[1], agentId: namedMatch[2], prompt });
      }
      continue;
    }
    const prefixMatch = /^@([\w.-]+):\s*([\s\S]+)$/.exec(part);
    if (prefixMatch) {
      const prompt = prefixMatch[2].trim();
      if (prompt) {
        segments.push({ agentId: prefixMatch[1], prompt });
      }
      continue;
    }
    segments.push({ prompt: part });
  }
  return segments;
}

function findConfigOption(
  options: SessionConfigOption[],
  kind: "model" | "thinking",
): SessionConfigOption | undefined {
  for (const opt of options) {
    const id = opt.id.toLowerCase();
    const cat = (
      "category" in opt && typeof opt.category === "string" ? opt.category : ""
    ).toLowerCase();
    const matches =
      kind === "model"
        ? cat === "model" || id === "model" || id.includes("model")
        : cat === "thought_level" ||
          id.includes("think") ||
          id.includes("thought") ||
          id.includes("effort");
    if (matches) return opt;
  }
  return undefined;
}

function combineSystemPrompt(base?: string, profileBody?: string): string | undefined {
  const parts = [base?.trim(), profileBody?.trim()].filter(
    (s): s is string => typeof s === "string" && s.length > 0,
  );
  return parts.length > 0 ? parts.join("\n\n") : undefined;
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  return String(err);
}

function formatElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0s";
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}m${String(secs).padStart(2, "0")}s`;
}

function safeSegment(text: string): string {
  return sanitizeControl(text, { multiline: false, tabWidth: 1 }).trim();
}

function appendLogFile(logPath: string | undefined, content: string): void {
  if (!logPath || !content) return;
  try {
    mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
    try {
      const size = statSync(logPath).size;
      if (size + Buffer.byteLength(content, "utf8") > MAX_LOG_BYTES) {
        const rotated = `${logPath}.1`;
        try {
          unlinkSync(rotated);
        } catch {
          // Previous rotated log may not exist.
        }
        renameSync(logPath, rotated);
      }
    } catch {
      // File may not exist yet.
    }
    appendFileSync(logPath, content, { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(logPath, 0o600);
    } catch {
      // ignore
    }
  } catch {
    // Non-fatal; in-memory output still captured.
  }
}

function buildWorkerPrompt(
  basePrompt: string,
  opts: {
    swarmId?: string;
    workerName: string;
    role?: string;
    peers: string[];
    worktreePath?: string;
    branch?: string;
  },
): string {
  if (!opts.swarmId) return basePrompt;
  const peerLine =
    opts.peers.length > 0
      ? `Peers on board: ${opts.peers.map((p) => `@${p}`).join(", ")} (or @all).`
      : "No other peers assigned.";
  const wtLine = opts.worktreePath
    ? `Isolated git worktree: ${opts.worktreePath}${opts.branch ? ` (branch ${opts.branch})` : ""}.`
    : "";
  const lines = [
    `[Swarm ${opts.swarmId} · you are @${opts.workerName}${opts.role ? ` (${opts.role})` : ""}]`,
    peerLine,
    wtLine,
    "Your reply is automatically posted to the shared swarm board. Mention a peer with @name (or @all) to notify them.",
    "",
    basePrompt,
  ].filter((l, idx) => l.length > 0 || idx === 4);
  return lines.join("\n");
}

function summarizeForBoard(text: string, maxChars = 1200): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars - 1)}…`;
}

function computeUnreadForWorker(record: InternalTaskRecord): number {
  if (!record.board || !record.task.name) return 0;
  let cursor = record.task.lastReadSeq ?? 0;
  const name = record.task.name.toLowerCase();
  const pageSize = 200;
  let count = 0;
  while (true) {
    const page = record.board.read({ since: cursor, limit: pageSize });
    if (page.length === 0) break;
    const prevCursor = cursor;
    for (const m of page) {
      if (m.from.toLowerCase() !== name && (m.to.includes(name) || m.to.includes("all"))) {
        count++;
      }
      if (m.seq > cursor) cursor = m.seq;
    }
    if (page.length < pageSize || cursor <= prevCursor) break;
  }
  return count;
}

export class SwarmManager extends EventEmitter {
  private readonly records = new Map<string, InternalTaskRecord>();
  private readonly nameIndex = new Map<string, string>();
  private readonly boardUnsubscribers = new Map<string, () => void>();
  private nextId = 0;
  private closed = false;
  private activeBoard?: SwarmBoard;
  private activeSwarmId?: string;

  onUpdate(cb: (tasks: SwarmTaskResult[]) => void): () => void {
    this.on("update", cb);
    return () => {
      this.off("update", cb);
    };
  }

  onBoardMessage(cb: (msg: BoardMessage) => void): () => void {
    this.on("board", cb);
    return () => {
      this.off("board", cb);
    };
  }

  getBoard(): SwarmBoard | undefined {
    return this.activeBoard;
  }

  getActiveSwarmId(): string | undefined {
    return this.activeSwarmId;
  }

  listTasks(): SwarmTaskResult[] {
    const out: SwarmTaskResult[] = [];
    for (const record of this.records.values()) {
      const cloned = cloneTask(record.task);
      if (record.board) {
        cloned.unreadCount = computeUnreadForWorker(record);
      }
      out.push(cloned);
    }
    return out;
  }

  listWorkers(): SwarmTaskResult[] {
    return this.listTasks();
  }

  getTask(idOrName: string): SwarmTaskResult | undefined {
    const record = this.findRecord(idOrName);
    if (!record) return undefined;
    const cloned = cloneTask(record.task);
    if (record.board) {
      cloned.unreadCount = computeUnreadForWorker(record);
    }
    return cloned;
  }

  /**
   * Wait for any in-flight routed `@mention` inbox turns to settle (used by headless CLI).
   */
  async waitForRouting(timeoutMs = 30_000): Promise<void> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (Date.now() < deadline) {
      let busy = false;
      for (const record of this.records.values()) {
        if (record.draining || record.inbox.length > 0 || record.task.status === "running") {
          busy = true;
          break;
        }
      }
      if (!busy) return;
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  getWorker(idOrName: string): SwarmTaskResult | undefined {
    return this.getTask(idOrName);
  }

  hasRunning(): boolean {
    for (const record of this.records.values()) {
      if (record.task.status === "running" || record.task.status === "pending") {
        return true;
      }
    }
    return false;
  }

  hasLive(): boolean {
    for (const record of this.records.values()) {
      if (
        record.task.status === "running" ||
        record.task.status === "pending" ||
        record.task.status === "waiting"
      ) {
        return true;
      }
    }
    return false;
  }

  async runSubagent(spec: SwarmTaskSpec, opts: SwarmRunOptions): Promise<SwarmTaskResult> {
    const record = this.registerTask(spec, {
      keepAlive: spec.keepAlive ?? opts.keepAlive ?? false,
      board: opts.board,
      swarmId: opts.swarmId ?? opts.board?.swarmId,
      maxHops: opts.maxHops ?? DEFAULT_MAX_HOPS,
    });
    if (this.closed) {
      this.markCancelled(record);
      return cloneTask(record.task);
    }
    return this.executeRecord(record, spec, opts, { allWorkerNames: [] });
  }

  async runSwarm(specs: SwarmTaskSpec[], opts: SwarmRunOptions): Promise<SwarmTaskResult[]> {
    if (specs.length === 0) return [];

    const wantsBoard = Boolean(
      opts.board ||
        opts.swarmId ||
        opts.pileHome ||
        opts.keepAlive ||
        opts.worktree ||
        specs.some((s) => s.keepAlive || s.worktree),
    );
    const swarmId = wantsBoard
      ? opts.board?.swarmId ?? opts.swarmId ?? generateSwarmId()
      : undefined;

    let board = opts.board;
    if (!board && swarmId) {
      board = new SwarmBoard(swarmId, {
        pileHome: opts.pileHome,
        title: opts.title ?? `${specs.length} worker${specs.length === 1 ? "" : "s"}`,
        cwd: specs[0]?.cwd ?? opts.sandbox.cwd,
      });
    }
    if (board) {
      this.attachBoard(board);
    }

    // Assign unique sanitized roster names for all workers in this swarm.
    const usedNames = new Set<string>();
    const assignedNames = specs.map((spec, idx) => {
      const base = sanitizeWorkerName(spec.name ?? `worker-${idx + 1}`);
      let candidate = base;
      let suffix = 2;
      while (usedNames.has(candidate)) {
        candidate = `${base.slice(0, 20)}-${suffix++}`;
      }
      usedNames.add(candidate);
      return candidate;
    });

    const maxHops = Math.max(0, Math.floor(opts.maxHops ?? DEFAULT_MAX_HOPS));
    const records = specs.map((spec, idx) => {
      const name = assignedNames[idx];
      const logPath =
        board !== undefined
          ? path.join(board.getSwarmDir(), "logs", `${name}.log`)
          : undefined;
      return this.registerTask(
        { ...spec, name },
        {
          keepAlive: spec.keepAlive ?? opts.keepAlive ?? false,
          board,
          swarmId,
          logPath,
          maxHops,
        },
      );
    });

    if (board) {
      const rosterSummary = specs
        .map((s, idx) => `@${assignedNames[idx]} (${s.agent.id}): ${safeSegment(s.title)}`)
        .join("\n");
      board.post({
        from: "user",
        kind: "brief",
        to: ["all"],
        hop: 0,
        text: `Swarm started with ${specs.length} worker${specs.length === 1 ? "" : "s"}:\n${rosterSummary}`,
      });
    }

    this.emitUpdate();

    if (this.closed) {
      for (const record of records) {
        this.markCancelled(record, false);
      }
      this.emitUpdate();
      return records.map((r) => cloneTask(r.task));
    }

    const concurrency = Math.min(clampConcurrency(opts.concurrency), specs.length);
    const results = new Array<SwarmTaskResult>(specs.length);
    let nextIndex = 0;

    const worker = async (): Promise<void> => {
      while (true) {
        const index = nextIndex++;
        if (index >= specs.length) return;
        const record = records[index];
        const spec = specs[index];
        try {
          if (record.cancelRequested || this.closed) {
            this.markCancelled(record);
            results[index] = cloneTask(record.task);
          } else {
            // Prepare isolated git worktree per worker when requested (isolates failures & mixed repos).
            const wantWt = Boolean(spec.worktree ?? opts.worktree);
            if (wantWt) {
              const workerRepoRoot = await getRepoRoot(spec.cwd);
              if (!workerRepoRoot) {
                throw new Error(`--worktree requires a git repository (cwd: ${spec.cwd})`);
              }
              try {
                const wt = await createWorktree({
                  repoRoot: workerRepoRoot,
                  swarmId: swarmId!,
                  workerName: record.task.name!,
                  pileHome: opts.pileHome,
                });
                record.effectiveCwd = wt.path;
                record.task.worktreePath = wt.path;
                record.task.repoRoot = workerRepoRoot;
                record.task.branch = wt.branch;
                record.repoRoot = workerRepoRoot;
              } catch (err) {
                throw new Error(`Failed to create worktree for ${record.task.name}: ${formatError(err)}`);
              }
              if (record.cancelRequested || this.closed) {
                this.markCancelled(record);
                results[index] = cloneTask(record.task);
                continue;
              }
            }

            const peers = assignedNames.filter((n) => n !== record.task.name);
            results[index] = await this.executeRecord(record, spec, opts, {
              allWorkerNames: peers,
            });
          }
        } catch (err) {
          record.inbox.length = 0;
          record.task.status = "failed";
          record.task.error = formatError(err);
          record.task.finishedAt = Date.now();
          if (record.board) {
            const msg = record.board.post({
              from: record.task.name ?? record.task.id,
              kind: "error",
              text: record.task.error,
              hop: 0,
            });
            record.task.lastPostSeq = msg.seq;
          }
          this.emitUpdate();
          results[index] = cloneTask(record.task);
        }
      }
    };

    const workers: Promise<void>[] = [];
    for (let i = 0; i < concurrency; i++) {
      workers.push(worker());
    }
    await Promise.all(workers);
    return results;
  }

  async runChain(specs: SwarmTaskSpec[], opts: SwarmRunOptions): Promise<SwarmTaskResult[]> {
    if (specs.length === 0) return [];

    const records = specs.map((spec) =>
      this.registerTask(spec, {
        keepAlive: false,
        board: opts.board,
        swarmId: opts.swarmId ?? opts.board?.swarmId,
        maxHops: opts.maxHops ?? DEFAULT_MAX_HOPS,
      }),
    );
    this.emitUpdate();

    const results: SwarmTaskResult[] = [];
    let previousOutput = "";
    let halted = this.closed;
    let haltReason: string | undefined;

    for (let i = 0; i < specs.length; i++) {
      const record = records[i];
      const spec = specs[i];

      if (halted || record.cancelRequested || this.closed) {
        if (!record.cancelRequested && haltReason) {
          record.task.error = haltReason;
        }
        this.markCancelled(record);
        results.push(cloneTask(record.task));
        continue;
      }

      const substitutedPrompt = spec.prompt.replaceAll("{previous}", () => previousOutput);
      const stepSpec: SwarmTaskSpec =
        substitutedPrompt === spec.prompt ? spec : { ...spec, prompt: substitutedPrompt };

      const result = await this.executeRecord(record, stepSpec, opts, { allWorkerNames: [] });
      results.push(result);
      previousOutput = result.output;

      if (result.status === "cancelled") {
        halted = true;
      } else if (result.status === "failed") {
        halted = true;
        haltReason = "Skipped: previous step failed";
      }
    }

    return results;
  }

  /**
   * Send a follow-up message to a live (`waiting` or `running`) worker.
   * Posts to the active swarm board when `postToBoard` is not `false`.
   */
  async sendMessage(
    workerNameOrId: string,
    text: string,
    opts?: { from?: string; hop?: number; postToBoard?: boolean },
  ): Promise<boolean> {
    const record = this.findRecord(workerNameOrId);
    if (!record || this.closed || record.cancelRequested) return false;
    if (!record.keepAlive || isTerminalStatus(record.task.status)) return false;
    const cleanText = text.trim();
    if (!cleanText) return false;

    const from = opts?.from ?? "user";
    const hop = Math.max(0, Math.floor(opts?.hop ?? 0));
    let seq: number | undefined;
    if (record.board && opts?.postToBoard !== false) {
      const targetName = record.task.name ?? record.task.id;
      const posted = record.board.post({
        from,
        kind: "msg",
        to: [targetName],
        hop,
        text: cleanText,
      });
      seq = posted.seq;
    }

    record.inbox.push({ from, text: cleanText, hop, seq });
    if (record.task.status === "waiting" && record.driver && record.sessionId && !record.draining) {
      void this.drainInbox(record);
    }
    return true;
  }

  async killWorker(workerNameOrId: string): Promise<boolean> {
    const record = this.findRecord(workerNameOrId);
    if (!record || isTerminalStatus(record.task.status)) {
      return false;
    }
    record.inbox.length = 0;
    const wasWaiting = record.task.status === "waiting";
    this.markCancelled(record);
    await this.requestDriverCancel(record);
    this.unsubscribeRecordEvents(record);
    if (record.board) {
      const msg = record.board.post({
        from: record.task.name ?? record.task.id,
        kind: "update",
        text: wasWaiting ? "worker killed while waiting" : "worker killed",
      });
      record.task.lastPostSeq = msg.seq;
    }
    this.emitUpdate();
    return true;
  }

  async cancel(taskId: string): Promise<boolean> {
    return this.killWorker(taskId);
  }

  async cancelAll(): Promise<void> {
    const pendingCancel: Promise<void>[] = [];
    let changed = false;

    for (const record of this.records.values()) {
      if (isTerminalStatus(record.task.status)) continue;
      record.inbox.length = 0;
      this.markCancelled(record, false);
      changed = true;
      pendingCancel.push(
        this.requestDriverCancel(record).finally(() => {
          this.unsubscribeRecordEvents(record);
        }),
      );
    }

    if (changed) {
      this.emitUpdate();
    }
    if (pendingCancel.length > 0) {
      await Promise.allSettled(pendingCancel);
    }
  }

  clearWorktreePath(idOrName: string): boolean {
    const record = this.findRecord(idOrName);
    if (!record) return false;
    if (record.task.worktreePath === undefined && record.task.branch === undefined) {
      return false;
    }
    record.task.worktreePath = undefined;
    record.task.branch = undefined;
    this.emitUpdate();
    return true;
  }

  clearFinished(): void {
    let removed = false;
    const clearedBareNames = new Set<string>();
    for (const [id, record] of this.records) {
      if (isTerminalStatus(record.task.status)) {
        this.records.delete(id);
        if (record.task.name) {
          const key = record.task.name.toLowerCase();
          if (this.nameIndex.get(key) === id) {
            this.nameIndex.delete(key);
            clearedBareNames.add(key);
          }
          if (record.task.swarmId) {
            const scoped = this.nameKey(record.task.name, record.task.swarmId);
            if (this.nameIndex.get(scoped) === id) {
              this.nameIndex.delete(scoped);
            }
          }
        }
        removed = true;
      }
    }
    if (clearedBareNames.size > 0) {
      for (const key of clearedBareNames) {
        let fallbackId: string | undefined;
        for (const [id, record] of this.records) {
          if (record.task.name?.toLowerCase() !== key) continue;
          fallbackId = id;
          if (this.activeSwarmId && record.task.swarmId === this.activeSwarmId) {
            break;
          }
        }
        if (fallbackId) {
          this.nameIndex.set(key, fallbackId);
        }
      }
    }
    if (removed) {
      this.emitUpdate();
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const unsub of this.boardUnsubscribers.values()) {
      unsub();
    }
    this.boardUnsubscribers.clear();
    const closePromises: Promise<void>[] = [];
    let changed = false;

    for (const record of this.records.values()) {
      record.inbox.length = 0;
      if (!isTerminalStatus(record.task.status)) {
        this.markCancelled(record, false);
        changed = true;
      }
      this.unsubscribeRecordEvents(record);
      const driver = record.driver;
      if (driver) {
        if (record.sessionId) {
          // Best-effort cancel signal; never block shutdown on a stalled cancel().
          void Promise.resolve()
            .then(() => driver.cancel(record.sessionId!))
            .catch(() => {});
        }
        closePromises.push(this.closeRecordDriverOnce(record, driver));
      }
    }

    if (changed) {
      this.emitUpdate();
    }
    if (closePromises.length > 0) {
      await Promise.allSettled(closePromises);
    }

    const active: Promise<SwarmTaskResult>[] = [];
    for (const record of this.records.values()) {
      if (record.activePromise) {
        active.push(record.activePromise);
      }
    }
    if (active.length > 0) {
      await Promise.allSettled(active);
    }
  }

  private attachBoard(board: SwarmBoard): void {
    this.activeBoard = board;
    this.activeSwarmId = board.swarmId;
    if (this.boardUnsubscribers.has(board.swarmId)) return;
    const unsub = board.onMessage((msg) => {
      if (this.listenerCount("board") > 0) {
        this.emit("board", msg);
      }
      this.emitUpdate();
    });
    this.boardUnsubscribers.set(board.swarmId, unsub);
  }

  private nameKey(name: string, swarmId?: string): string {
    const clean = name.trim().replace(/^@+/, "").toLowerCase();
    return swarmId ? `${swarmId}::${clean}` : clean;
  }

  private findRecord(idOrName: string, scopeSwarmId?: string): InternalTaskRecord | undefined {
    const direct = this.records.get(idOrName);
    if (direct) return direct;
    const clean = idOrName.trim().replace(/^@+/, "").toLowerCase();
    if (scopeSwarmId) {
      const scopedId = this.nameIndex.get(this.nameKey(clean, scopeSwarmId));
      return scopedId ? this.records.get(scopedId) : undefined;
    }
    if (this.activeSwarmId) {
      const activeId = this.nameIndex.get(this.nameKey(clean, this.activeSwarmId));
      if (activeId) return this.records.get(activeId);
    }
    const mappedId = this.nameIndex.get(clean);
    return mappedId ? this.records.get(mappedId) : undefined;
  }

  private registerTask(
    spec: SwarmTaskSpec,
    extra: {
      keepAlive: boolean;
      board?: SwarmBoard;
      swarmId?: string;
      logPath?: string;
      repoRoot?: string;
      maxHops: number;
    },
  ): InternalTaskRecord {
    const id = spec.id && spec.id.trim().length > 0 ? spec.id.trim() : `swarm-${++this.nextId}`;
    const name = spec.name ? sanitizeWorkerName(spec.name) : undefined;
    const record: InternalTaskRecord = {
      task: {
        id,
        ...(extra.swarmId ? { swarmId: extra.swarmId } : {}),
        ...(name ? { name } : {}),
        ...(spec.role ? { role: spec.role } : {}),
        title: spec.title,
        agentId: spec.agent.id,
        agentName: spec.agent.name || spec.agent.id,
        status: "pending",
        output: "",
        startedAt: Date.now(),
        toolCount: 0,
        ...(extra.logPath ? { logPath: extra.logPath } : {}),
        lastReadSeq: extra.board?.getLastSeq() ?? 0,
      },
      cancelRequested: false,
      keepAlive: extra.keepAlive,
      effectiveCwd: spec.cwd,
      repoRoot: extra.repoRoot,
      board: extra.board,
      maxHops: extra.maxHops,
      outputBytes: 0,
      outputTruncated: false,
      tailBuffer: "",
      currentTurnOutput: "",
      currentTurnBytes: 0,
      currentTurnTruncated: false,
      seenToolIds: new Set<string>(),
      permissionWarnings: [],
      inbox: [],
      draining: false,
    };
    this.records.set(id, record);
    if (name) {
      if (extra.swarmId) {
        this.nameIndex.set(this.nameKey(name, extra.swarmId), id);
      }
      this.nameIndex.set(name.toLowerCase(), id);
    }
    return record;
  }

  private emitUpdate(): void {
    if (this.listenerCount("update") > 0) {
      this.emit("update", this.listTasks());
    }
  }

  private markCancelled(record: InternalTaskRecord, emit = true): void {
    record.cancelRequested = true;
    record.inbox.length = 0;
    if (!isTerminalStatus(record.task.status)) {
      record.task.status = "cancelled";
      record.task.finishedAt = Date.now();
      if (emit) this.emitUpdate();
    }
  }

  private unsubscribeRecordEvents(record: InternalTaskRecord): void {
    if (record.offEvent) {
      try {
        record.offEvent();
      } catch {
        // ignore unsubscribe errors
      }
      record.offEvent = undefined;
    }
  }

  private closeRecordDriverOnce(record: InternalTaskRecord, driver?: AgentDriver): Promise<void> {
    if (record.driverClosePromise) {
      return record.driverClosePromise;
    }
    const target = driver ?? record.driver;
    if (!target) {
      return Promise.resolve();
    }
    if (record.driver === target) {
      record.driver = undefined;
    }
    record.driverClosePromise = Promise.resolve()
      .then(() => target.close())
      .catch(() => {
        // Ignore close errors so task outcome and shutdown remain clean.
      });
    return record.driverClosePromise;
  }

  private async requestDriverCancel(record: InternalTaskRecord): Promise<void> {
    const driver = record.driver;
    if (!driver) return;
    if (record.sessionId) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        let cancelPromise: Promise<void>;
        try {
          cancelPromise = Promise.resolve(driver.cancel(record.sessionId));
        } catch {
          cancelPromise = Promise.resolve();
        }
        await Promise.race([
          cancelPromise.catch(() => {
            // Best-effort cancellation; force close below.
          }),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 250);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    await this.closeRecordDriverOnce(record, driver);
  }

  private appendOutput(record: InternalTaskRecord, chunk: string, recordTurn = true): void {
    if (!chunk) return;

    if (recordTurn && !record.currentTurnTruncated) {
      const turnBudget = MAX_OUTPUT_BYTES - record.currentTurnBytes;
      const turnChunkBytes = Buffer.byteLength(chunk, "utf8");
      if (turnChunkBytes <= turnBudget) {
        record.currentTurnOutput += chunk;
        record.currentTurnBytes += turnChunkBytes;
      } else {
        const truncated = truncateUtf8ToBytes(chunk, Math.max(0, turnBudget));
        record.currentTurnOutput += truncated.value;
        record.currentTurnBytes += truncated.bytes;
        record.currentTurnTruncated = true;
      }
    }
    appendLogFile(record.task.logPath, chunk);

    // Maintain a bounded tail buffer for clean ANSI-free lastLine extraction across chunk boundaries.
    record.tailBuffer += chunk;
    if (record.tailBuffer.length > LAST_LINE_TAIL_LIMIT) {
      record.tailBuffer = record.tailBuffer.slice(-LAST_LINE_TAIL_LIMIT);
    }
    const last = extractLastLine(record.tailBuffer);
    if (last !== undefined) {
      record.task.lastLine = last;
    }

    if (record.outputTruncated) return;

    const budget = MAX_OUTPUT_BYTES - record.outputBytes;
    const chunkBytes = Buffer.byteLength(chunk, "utf8");
    if (chunkBytes <= budget) {
      record.task.output += chunk;
      record.outputBytes += chunkBytes;
      return;
    }

    // Reserve room inside the 256 KiB cap for the truncation notice.
    const targetBytes = Math.max(0, MAX_OUTPUT_BYTES - TRUNCATION_NOTICE_BYTES);
    const combined = record.task.output + chunk;
    const truncated = truncateUtf8ToBytes(combined, targetBytes);
    record.task.output = truncated.value + TRUNCATION_NOTICE;
    record.outputBytes = truncated.bytes + TRUNCATION_NOTICE_BYTES;
    record.outputTruncated = true;
  }

  private routeMentionsFromReply(record: InternalTaskRecord, reply: string, currentHop: number): void {
    if (!record.board || !reply.trim()) return;
    const senderName = (record.task.name ?? record.task.id).toLowerCase();
    const mentions = parseMentions(reply);
    if (mentions.length === 0) return;
    if (currentHop >= record.maxHops) return;

    const targets = new Set<string>();
    const senderSwarmId = record.task.swarmId;
    for (const token of mentions) {
      if (token === "all") {
        for (const peer of this.records.values()) {
          if (peer === record) continue;
          if (peer.board !== record.board || peer.task.swarmId !== senderSwarmId) continue;
          if (!peer.keepAlive || isTerminalStatus(peer.task.status) || peer.cancelRequested) continue;
          targets.add(peer.task.id);
        }
        continue;
      }
      if (token === senderName) continue;
      const peer = this.findRecord(token, senderSwarmId);
      if (!peer || peer === record) continue;
      if (peer.board !== record.board || peer.task.swarmId !== senderSwarmId) continue;
      if (!peer.keepAlive || isTerminalStatus(peer.task.status) || peer.cancelRequested) continue;
      targets.add(peer.task.id);
    }

    const body = summarizeForBoard(reply, 1000);
    for (const targetId of targets) {
      const peer = this.records.get(targetId);
      if (!peer) continue;
      peer.inbox.push({
        from: record.task.name ?? record.task.id,
        text: body,
        hop: currentHop + 1,
        seq: record.task.lastPostSeq,
      });
      if (peer.task.status === "waiting" && peer.driver && peer.sessionId && !peer.draining) {
        void this.drainInbox(peer);
      }
    }
  }

  private async drainInbox(record: InternalTaskRecord): Promise<void> {
    if (record.draining) return;
    record.draining = true;
    try {
      while (record.inbox.length > 0) {
        if (this.closed || record.cancelRequested || !record.driver || !record.sessionId) {
          record.inbox.length = 0;
          break;
        }
        const next = record.inbox.shift()!;
        record.task.status = "running";
        record.currentTurnOutput = "";
        record.currentTurnBytes = 0;
        record.currentTurnTruncated = false;
        record.task.lastLine = `← @${next.from}: ${safeSegment(next.text).slice(0, 60)}`;
        this.emitUpdate();

        if (record.task.output.length > 0) {
          this.appendOutput(record, `\n\n[msg from @${next.from}]\n`, false);
        }

        const promptText = `[Message from @${next.from}]\n${next.text}`;
        try {
          const turn = await record.driver.prompt(record.sessionId, promptText);
          record.task.stopReason = turn.stopReason;
          if (record.permissionWarnings.length > 0) {
            record.task.error = record.permissionWarnings.join("; ");
          }
          if (record.cancelRequested || this.closed || turn.stopReason === "cancelled") {
            record.inbox.length = 0;
            record.task.status = "cancelled";
            record.task.finishedAt = Date.now();
            break;
          }
          if (next.seq !== undefined) {
            record.task.lastReadSeq = Math.max(record.task.lastReadSeq ?? 0, next.seq);
          }
          const reply = record.currentTurnOutput.trim();
          if (record.board) {
            const posted = record.board.post({
              from: record.task.name ?? record.task.id,
              kind: "update",
              hop: next.hop,
              text: reply ? summarizeForBoard(reply) : "(no output)",
            });
            record.task.lastPostSeq = posted.seq;
            record.task.lastReadSeq = Math.max(record.task.lastReadSeq ?? 0, posted.seq);
          }
          this.routeMentionsFromReply(record, reply, next.hop);
          record.task.status = "waiting";
          record.task.lastLine = "waiting for @mention or /msg";
          this.emitUpdate();
        } catch (err) {
          record.inbox.length = 0;
          if (record.cancelRequested || this.closed) {
            record.task.status = "cancelled";
            if (record.permissionWarnings.length > 0) {
              record.task.error = record.permissionWarnings.join("; ");
            }
          } else {
            record.task.status = "failed";
            const msg = formatError(err);
            record.task.error =
              record.permissionWarnings.length > 0
                ? `${msg} (${record.permissionWarnings.join("; ")})`
                : msg;
            if (record.board) {
              try {
                const posted = record.board.post({
                  from: record.task.name ?? record.task.id,
                  kind: "error",
                  hop: next.hop,
                  text: record.task.error,
                });
                record.task.lastPostSeq = posted.seq;
              } catch {
                // Non-fatal; never emit an unhandled rejection when disk is full or lock fails.
              }
            }
          }
          record.task.finishedAt = Date.now();
          this.unsubscribeRecordEvents(record);
          await this.closeRecordDriverOnce(record);
          this.emitUpdate();
          break;
        }
      }
    } finally {
      record.draining = false;
      if (record.inbox.length > 0 && record.task.status === "waiting" && !this.closed && !record.cancelRequested) {
        void this.drainInbox(record);
      }
    }
  }

  private executeRecord(
    record: InternalTaskRecord,
    spec: SwarmTaskSpec,
    opts: SwarmRunOptions,
    ctx: { allWorkerNames: string[] },
  ): Promise<SwarmTaskResult> {
    const promise = this.runRecordLifecycle(record, spec, opts, ctx);
    record.activePromise = promise;
    return promise.finally(() => {
      if (record.activePromise === promise) {
        record.activePromise = undefined;
      }
    });
  }

  private async runRecordLifecycle(
    record: InternalTaskRecord,
    spec: SwarmTaskSpec,
    opts: SwarmRunOptions,
    ctx: { allWorkerNames: string[] },
  ): Promise<SwarmTaskResult> {
    if (record.cancelRequested || this.closed) {
      this.markCancelled(record);
      return cloneTask(record.task);
    }

    record.task.status = "running";
    record.task.startedAt = Date.now();
    record.currentTurnOutput = "";
    record.currentTurnBytes = 0;
    record.currentTurnTruncated = false;
    this.emitUpdate();

    const factory = opts.driverFactory ?? createAgentDriver;
    const autoApprove = spec.autoApprove === true;
    const effectiveSandbox: SandboxOptions = {
      ...opts.sandbox,
      cwd: record.effectiveCwd,
    };
    let driver: AgentDriver | undefined;
    let parkedAlive = false;

    try {
      driver = await factory(spec.agent, effectiveSandbox, { autoApprove });
      record.driver = driver;

      if (record.cancelRequested || this.closed) {
        this.markCancelled(record);
        return cloneTask(record.task);
      }

      record.offEvent = driver.onEvent((ev) => {
        if (ev.type === "permission_request") {
          if (record.sessionId && ev.request.sessionId !== record.sessionId) {
            ev.request.resolve(null);
            return;
          }
          if (autoApprove) {
            const picked = pickAutoApproveOption(ev.request.options);
            ev.request.resolve(picked ? picked.optionId : null);
            return;
          }
          const safeTitle = safeSegment(ev.request.title) || "permission request";
          const warning = `Permission denied (background mode): ${safeTitle}`;
          record.permissionWarnings.push(warning);
          record.task.lastLine = `⚠ ${warning}`;
          ev.request.resolve(null);
          this.emitUpdate();
          return;
        }

        if (ev.type === "agent_chunk") {
          if (record.sessionId && ev.sessionId !== record.sessionId) return;
          this.appendOutput(record, ev.text);
          this.emitUpdate();
          return;
        }

        if (ev.type === "tool_call") {
          if (record.sessionId && ev.sessionId !== record.sessionId) return;
          if (ev.tool.toolCallId) {
            record.seenToolIds.add(ev.tool.toolCallId);
            record.task.toolCount = record.seenToolIds.size;
          }
          const title = safeSegment(ev.tool.title || ev.tool.name || "tool");
          if (title) {
            record.task.lastLine = title;
          }
          this.emitUpdate();
          return;
        }

        if (ev.type === "usage") {
          if (record.sessionId && ev.sessionId !== record.sessionId) return;
          record.task.usage = { ...ev.usage };
          this.emitUpdate();
          return;
        }

        if (ev.type === "notice") {
          if (record.sessionId && ev.sessionId !== record.sessionId) return;
          const msg = safeSegment(ev.title);
          if (msg) {
            record.task.lastLine = msg;
            this.emitUpdate();
          }
          return;
        }
      });

      await driver.start();

      if (record.cancelRequested || this.closed) {
        this.markCancelled(record);
        return cloneTask(record.task);
      }

      const systemPromptAppend = combineSystemPrompt(opts.systemPromptAppend, spec.profile?.body);
      const session = await driver.newSession({
        cwd: record.effectiveCwd,
        ...(systemPromptAppend ? { systemPromptAppend } : {}),
      });
      record.sessionId = session.sessionId;
      record.task.sessionId = session.sessionId;

      if (record.cancelRequested || this.closed) {
        this.markCancelled(record);
        await this.requestDriverCancel(record);
        return cloneTask(record.task);
      }

      // Apply profile model / thinking preferences only when exposed by the session.
      if (spec.profile?.model) {
        const modelOpt = findConfigOption(session.configOptions, "model");
        if (modelOpt) {
          try {
            await driver.setConfigOption(session.sessionId, modelOpt.id, spec.profile.model);
          } catch (err) {
            if (!record.cancelRequested) {
              record.task.lastLine = `⚠ model override failed: ${safeSegment(formatError(err))}`;
              this.emitUpdate();
            }
          }
        }
      }

      if (spec.profile?.thinking) {
        const thinkingOpt = findConfigOption(session.configOptions, "thinking");
        if (thinkingOpt) {
          try {
            await driver.setConfigOption(session.sessionId, thinkingOpt.id, spec.profile.thinking);
          } catch (err) {
            if (!record.cancelRequested) {
              record.task.lastLine = `⚠ thinking override failed: ${safeSegment(formatError(err))}`;
              this.emitUpdate();
            }
          }
        }
      }

      if (record.cancelRequested || this.closed) {
        this.markCancelled(record);
        await this.requestDriverCancel(record);
        return cloneTask(record.task);
      }

      const initialPrompt = buildWorkerPrompt(spec.prompt, {
        swarmId: record.task.swarmId,
        workerName: record.task.name ?? record.task.id,
        role: record.task.role,
        peers: ctx.allWorkerNames,
        worktreePath: record.task.worktreePath,
        branch: record.task.branch,
      });

      const turn = await driver.prompt(session.sessionId, initialPrompt);
      record.task.stopReason = turn.stopReason;

      if (record.permissionWarnings.length > 0) {
        record.task.error = record.permissionWarnings.join("; ");
      }

      if (record.cancelRequested || this.closed || turn.stopReason === "cancelled") {
        record.inbox.length = 0;
        record.task.status = "cancelled";
        record.task.finishedAt = Date.now();
      } else {
        const reply = record.currentTurnOutput.trim();
        if (record.board) {
          const posted = record.board.post({
            from: record.task.name ?? record.task.id,
            kind: "done",
            hop: 0,
            text: reply
              ? summarizeForBoard(reply)
              : record.task.error
                ? `finished (${record.task.error})`
                : "completed",
          });
          record.task.lastPostSeq = posted.seq;
          record.task.lastReadSeq = Math.max(record.task.lastReadSeq ?? 0, posted.seq);
        }

        if (record.keepAlive) {
          parkedAlive = true;
          record.task.status = "waiting";
          record.task.lastLine = "waiting for @mention or /msg";
          this.routeMentionsFromReply(record, reply, 0);
          if (record.inbox.length > 0 && !record.draining) {
            void this.drainInbox(record);
          }
        } else {
          record.task.status = "completed";
          record.task.finishedAt = Date.now();
          this.routeMentionsFromReply(record, reply, 0);
        }
      }
    } catch (err) {
      record.inbox.length = 0;
      if (record.cancelRequested) {
        record.task.status = "cancelled";
        if (record.permissionWarnings.length > 0) {
          record.task.error = record.permissionWarnings.join("; ");
        }
      } else {
        record.task.status = "failed";
        const msg = formatError(err);
        record.task.error =
          record.permissionWarnings.length > 0
            ? `${msg} (${record.permissionWarnings.join("; ")})`
            : msg;
        if (record.board) {
          const posted = record.board.post({
            from: record.task.name ?? record.task.id,
            kind: "error",
            hop: 0,
            text: record.task.error,
          });
          record.task.lastPostSeq = posted.seq;
        }
      }
      record.task.finishedAt = Date.now();
    } finally {
      if (!parkedAlive) {
        this.unsubscribeRecordEvents(record);
        if (driver) {
          await this.closeRecordDriverOnce(record, driver);
        }
        if (record.driver === driver) {
          record.driver = undefined;
        }
      }
      this.emitUpdate();
    }

    return cloneTask(record.task);
  }
}

function selectVisibleTasks(tasks: readonly SwarmTaskResult[]): {
  visible: SwarmTaskResult[];
  hiddenCount: number;
} {
  const sorted = [...tasks].sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status]);
  if (sorted.length <= MAX_VISIBLE_ROWS) {
    return { visible: sorted, hiddenCount: 0 };
  }
  const visible = sorted.slice(0, MAX_VISIBLE_ROWS);
  return { visible, hiddenCount: sorted.length - visible.length };
}

function statusGlyph(status: SwarmTaskStatus, theme: ThemeFns, spinnerFrame: number): string {
  switch (status) {
    case "running": {
      const idx = Math.abs(Math.floor(spinnerFrame)) % SPINNER_FRAMES.length;
      return theme.accent(SPINNER_FRAMES[idx]);
    }
    case "waiting":
      return theme.accent("◇");
    case "pending":
      return theme.dim("○");
    case "completed":
      return theme.success("✓");
    case "failed":
      return theme.error("✗");
    case "cancelled":
      return theme.warning("⊘");
  }
}

export function renderSwarmBar(
  tasks: readonly SwarmTaskResult[],
  theme: ThemeFns,
  width: number,
  spinnerFrame = 0,
  meta?: SwarmBarMeta,
): string[] {
  const maxWidth = Number.isFinite(width) ? Math.floor(width) : 0;
  if (tasks.length === 0 || maxWidth <= 0) return [];

  let done = 0;
  let running = 0;
  let waiting = 0;
  let failed = 0;
  let cancelled = 0;
  let pending = 0;

  for (const t of tasks) {
    if (t.status === "completed") done++;
    else if (t.status === "running") running++;
    else if (t.status === "waiting") waiting++;
    else if (t.status === "failed") failed++;
    else if (t.status === "cancelled") cancelled++;
    else if (t.status === "pending") pending++;
  }

  const headerParts = [`${theme.accent("◆")} ${theme.bold("swarm")}`];
  headerParts.push(theme.muted(`${done}/${tasks.length} done`));
  if (running > 0) headerParts.push(theme.accent(`${running} running`));
  if (waiting > 0) headerParts.push(theme.accent(`${waiting} waiting`));
  if (failed > 0) headerParts.push(theme.error(`${failed} failed`));
  if (cancelled > 0) headerParts.push(theme.warning(`${cancelled} cancelled`));
  if (pending > 0) headerParts.push(theme.dim(`${pending} pending`));
  if (meta?.boardCount && meta.boardCount > 0) {
    headerParts.push(theme.dim(`#${meta.boardCount} msgs`));
  }

  const lines: string[] = [truncateToWidth(headerParts.join(theme.dim(" · ")), maxWidth)];

  const { visible, hiddenCount } = selectVisibleTasks(tasks);
  const now = Date.now();
  const compact = maxWidth < 60;

  for (const task of visible) {
    const glyph = statusGlyph(task.status, theme, spinnerFrame);
    const workerLabel = safeSegment(task.name || task.agentName || task.agentId);
    const wtBadge = task.worktreePath ? theme.dim(" [wt]") : "";
    const title = safeSegment(task.title);
    const elapsed =
      task.status === "pending"
        ? "--"
        : formatElapsed((task.finishedAt ?? now) - task.startedAt);
    const toolsText = compact
      ? `${task.toolCount}t`
      : `${task.toolCount} tool${task.toolCount === 1 ? "" : "s"}`;

    const suffixPlain = compact ? ` · ${elapsed} ${toolsText}` : `  ·  ${elapsed}  ${toolsText}`;
    const suffix = theme.dim(suffixPlain);
    const suffixW = visibleWidth(suffix);

    const leadPlain = ` ${workerLabel}`;
    const leadW = visibleWidth(glyph) + visibleWidth(leadPlain) + visibleWidth(wtBadge) + 2;
    const titleBudget = maxWidth - leadW - suffixW;

    let row: string;
    if (titleBudget >= 6) {
      let bodyText = title;
      let extraStyled = "";
      if ((task.status === "running" || task.status === "waiting") && task.lastLine) {
        const lastClean = safeSegment(task.lastLine);
        const spare = titleBudget - visibleWidth(title);
        if (lastClean && spare >= 12) {
          const preview = truncateToWidth(lastClean, spare - 3);
          extraStyled = theme.dim(` · ${preview}`);
        } else {
          bodyText = truncateToWidth(title, titleBudget);
        }
      } else if (
        task.error &&
        (task.status === "failed" || task.status === "completed" || task.status === "cancelled")
      ) {
        const errClean = safeSegment(task.error);
        const spare = titleBudget - visibleWidth(title);
        if (errClean && spare >= 12) {
          const preview = truncateToWidth(errClean, spare - 3);
          extraStyled =
            task.status === "failed"
              ? theme.error(` · ${preview}`)
              : theme.warning(` · ${preview}`);
        } else {
          bodyText = truncateToWidth(title, titleBudget);
        }
      } else {
        bodyText = truncateToWidth(title, titleBudget);
      }
      const titleStyled =
        task.status === "running" || task.status === "waiting"
          ? theme.text(bodyText)
          : theme.muted(bodyText);
      row = `${glyph} ${theme.bold(workerLabel)}${wtBadge}  ${titleStyled}${extraStyled}${suffix}`;
    } else if (maxWidth - visibleWidth(glyph) - 1 - suffixW >= 6) {
      const compactTitleBudget = maxWidth - visibleWidth(glyph) - 1 - suffixW;
      const shownTitle = truncateToWidth(title, compactTitleBudget);
      const titleStyled =
        task.status === "running" || task.status === "waiting"
          ? theme.text(shownTitle)
          : theme.muted(shownTitle);
      row = `${glyph} ${titleStyled}${suffix}`;
    } else {
      const elapsedPart = ` ${theme.dim(elapsed)}`;
      const fallbackBudget = Math.max(
        0,
        maxWidth - visibleWidth(glyph) - 1 - visibleWidth(elapsedPart),
      );
      const shortTitle = fallbackBudget >= 1 ? truncateToWidth(title, fallbackBudget) : "";
      row = shortTitle
        ? `${glyph} ${theme.muted(shortTitle)}${elapsedPart}`
        : `${glyph}${elapsedPart}`;
    }

    lines.push(truncateToWidth(row, maxWidth));
  }

  if (hiddenCount > 0) {
    lines.push(truncateToWidth(theme.dim(`  … +${hiddenCount} more`), maxWidth));
  }

  return lines;
}
