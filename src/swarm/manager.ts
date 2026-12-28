import { EventEmitter } from "node:events";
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

const MAX_OUTPUT_BYTES = 256 * 1024;
const TRUNCATION_NOTICE = "\n[output truncated at 256 KiB]";
const TRUNCATION_NOTICE_BYTES = Buffer.byteLength(TRUNCATION_NOTICE, "utf8");
const LAST_LINE_TAIL_LIMIT = 4096;
const MAX_VISIBLE_ROWS = 6;
const DEFAULT_CONCURRENCY = 4;
const MIN_CONCURRENCY = 1;
const MAX_CONCURRENCY = 8;
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export type SwarmTaskStatus = "pending" | "running" | "completed" | "failed" | "cancelled";

export interface SwarmTaskSpec {
  id?: string;
  title: string;
  prompt: string;
  agent: ResolvedAgent;
  profile?: AgentProfile;
  cwd: string;
  autoApprove?: boolean;
}

export interface SwarmTaskResult {
  id: string;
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
}

export interface SwarmRunOptions {
  concurrency?: number;
  sandbox: SandboxOptions;
  systemPromptAppend?: string;
  driverFactory?: (
    agent: ResolvedAgent,
    sandbox: SandboxOptions,
    opts?: AgentDriverOptions,
  ) => Promise<AgentDriver>;
}

const STATUS_ORDER: Record<SwarmTaskStatus, number> = {
  running: 0,
  failed: 1,
  pending: 2,
  completed: 3,
  cancelled: 4,
};

interface InternalTaskRecord {
  task: SwarmTaskResult;
  cancelRequested: boolean;
  driver?: AgentDriver;
  driverClosePromise?: Promise<void>;
  sessionId?: string;
  outputBytes: number;
  outputTruncated: boolean;
  tailBuffer: string;
  seenToolIds: Set<string>;
  permissionWarnings: string[];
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
    const clean = sanitizeControl(lines[i], { multiline: false }).trim();
    if (clean.length > 0) return clean;
  }
  return undefined;
}

function pickAutoApproveOption(options: PermissionOption[]): PermissionOption | undefined {
  return (
    options.find((o) => o.kind === "allow_once") ??
    options.find((o) => o.kind === "allow_always") ??
    options.find((o) => o.kind !== "reject_once" && o.kind !== "reject_always")
  );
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
  return sanitizeControl(text, { multiline: false }).trim();
}

export class SwarmManager extends EventEmitter {
  private readonly records = new Map<string, InternalTaskRecord>();
  private nextId = 0;
  private closed = false;

  onUpdate(cb: (tasks: SwarmTaskResult[]) => void): () => void {
    this.on("update", cb);
    return () => {
      this.off("update", cb);
    };
  }

  listTasks(): SwarmTaskResult[] {
    const out: SwarmTaskResult[] = [];
    for (const record of this.records.values()) {
      out.push(cloneTask(record.task));
    }
    return out;
  }

  getTask(id: string): SwarmTaskResult | undefined {
    const record = this.records.get(id);
    return record ? cloneTask(record.task) : undefined;
  }

  hasRunning(): boolean {
    for (const record of this.records.values()) {
      if (record.task.status === "running" || record.task.status === "pending") {
        return true;
      }
    }
    return false;
  }

  async runSubagent(spec: SwarmTaskSpec, opts: SwarmRunOptions): Promise<SwarmTaskResult> {
    const record = this.registerTask(spec);
    if (this.closed) {
      this.markCancelled(record);
      return cloneTask(record.task);
    }
    return this.executeRecord(record, spec, opts);
  }

  async runSwarm(specs: SwarmTaskSpec[], opts: SwarmRunOptions): Promise<SwarmTaskResult[]> {
    if (specs.length === 0) return [];

    const records = specs.map((spec) => this.registerTask(spec));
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
            results[index] = await this.executeRecord(record, spec, opts);
          }
        } catch (err) {
          record.task.status = "failed";
          record.task.error = formatError(err);
          record.task.finishedAt = Date.now();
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

    const records = specs.map((spec) => this.registerTask(spec));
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

      const result = await this.executeRecord(record, stepSpec, opts);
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

  async cancel(taskId: string): Promise<boolean> {
    const record = this.records.get(taskId);
    if (!record || isTerminalStatus(record.task.status)) {
      return false;
    }
    this.markCancelled(record);
    await this.requestDriverCancel(record);
    return true;
  }

  async cancelAll(): Promise<void> {
    const pendingCancel: Promise<void>[] = [];
    let changed = false;

    for (const record of this.records.values()) {
      if (isTerminalStatus(record.task.status)) continue;
      this.markCancelled(record, false);
      changed = true;
      pendingCancel.push(this.requestDriverCancel(record));
    }

    if (changed) {
      this.emitUpdate();
    }
    if (pendingCancel.length > 0) {
      await Promise.allSettled(pendingCancel);
    }
  }

  clearFinished(): void {
    let removed = false;
    for (const [id, record] of this.records) {
      if (isTerminalStatus(record.task.status)) {
        this.records.delete(id);
        removed = true;
      }
    }
    if (removed) {
      this.emitUpdate();
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    const closePromises: Promise<void>[] = [];
    let changed = false;

    for (const record of this.records.values()) {
      if (!isTerminalStatus(record.task.status)) {
        this.markCancelled(record, false);
        changed = true;
      }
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

  private registerTask(spec: SwarmTaskSpec): InternalTaskRecord {
    const id = spec.id && spec.id.trim().length > 0 ? spec.id.trim() : `swarm-${++this.nextId}`;
    const record: InternalTaskRecord = {
      task: {
        id,
        title: spec.title,
        agentId: spec.agent.id,
        agentName: spec.agent.name || spec.agent.id,
        status: "pending",
        output: "",
        startedAt: Date.now(),
        toolCount: 0,
      },
      cancelRequested: false,
      outputBytes: 0,
      outputTruncated: false,
      tailBuffer: "",
      seenToolIds: new Set<string>(),
      permissionWarnings: [],
    };
    this.records.set(id, record);
    return record;
  }

  private emitUpdate(): void {
    if (this.listenerCount("update") > 0) {
      this.emit("update", this.listTasks());
    }
  }

  private markCancelled(record: InternalTaskRecord, emit = true): void {
    record.cancelRequested = true;
    if (!isTerminalStatus(record.task.status)) {
      record.task.status = "cancelled";
      record.task.finishedAt = Date.now();
      if (emit) this.emitUpdate();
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
        await Promise.race([
          Promise.resolve()
            .then(() => driver.cancel(record.sessionId!))
            .catch(() => {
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

  private appendOutput(record: InternalTaskRecord, chunk: string): void {
    if (!chunk) return;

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

  private executeRecord(
    record: InternalTaskRecord,
    spec: SwarmTaskSpec,
    opts: SwarmRunOptions,
  ): Promise<SwarmTaskResult> {
    const promise = this.runRecordLifecycle(record, spec, opts);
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
  ): Promise<SwarmTaskResult> {
    if (record.cancelRequested || this.closed) {
      this.markCancelled(record);
      return cloneTask(record.task);
    }

    record.task.status = "running";
    record.task.startedAt = Date.now();
    this.emitUpdate();

    const factory = opts.driverFactory ?? createAgentDriver;
    const autoApprove = spec.autoApprove === true;
    let driver: AgentDriver | undefined;
    let offEvent: (() => void) | undefined;

    try {
      driver = await factory(spec.agent, opts.sandbox, { autoApprove });
      record.driver = driver;

      if (record.cancelRequested || this.closed) {
        this.markCancelled(record);
        return cloneTask(record.task);
      }

      offEvent = driver.onEvent((ev) => {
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
        cwd: spec.cwd,
        ...(systemPromptAppend ? { systemPromptAppend } : {}),
      });
      record.sessionId = session.sessionId;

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

      const turn = await driver.prompt(session.sessionId, spec.prompt);
      record.task.stopReason = turn.stopReason;

      if (record.cancelRequested || turn.stopReason === "cancelled") {
        record.task.status = "cancelled";
      } else {
        record.task.status = "completed";
      }

      if (record.permissionWarnings.length > 0) {
        record.task.error = record.permissionWarnings.join("; ");
      }
      record.task.finishedAt = Date.now();
    } catch (err) {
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
      }
      record.task.finishedAt = Date.now();
    } finally {
      if (offEvent) {
        try {
          offEvent();
        } catch {
          // ignore unsubscribe errors
        }
      }
      if (driver) {
        await this.closeRecordDriverOnce(record, driver);
      }
      if (record.driver === driver) {
        record.driver = undefined;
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
): string[] {
  const maxWidth = Number.isFinite(width) ? Math.floor(width) : 0;
  if (tasks.length === 0 || maxWidth <= 0) return [];

  let done = 0;
  let running = 0;
  let failed = 0;
  let cancelled = 0;
  let pending = 0;

  for (const t of tasks) {
    if (t.status === "completed") done++;
    else if (t.status === "running") running++;
    else if (t.status === "failed") failed++;
    else if (t.status === "cancelled") cancelled++;
    else if (t.status === "pending") pending++;
  }

  const headerParts = [`${theme.accent("◆")} ${theme.bold("swarm")}`];
  headerParts.push(theme.muted(`${done}/${tasks.length} done`));
  if (running > 0) headerParts.push(theme.accent(`${running} running`));
  if (failed > 0) headerParts.push(theme.error(`${failed} failed`));
  if (cancelled > 0) headerParts.push(theme.warning(`${cancelled} cancelled`));
  if (pending > 0) headerParts.push(theme.dim(`${pending} pending`));

  const lines: string[] = [truncateToWidth(headerParts.join(theme.dim(" · ")), maxWidth)];

  const { visible, hiddenCount } = selectVisibleTasks(tasks);
  const now = Date.now();
  const compact = maxWidth < 60;

  for (const task of visible) {
    const glyph = statusGlyph(task.status, theme, spinnerFrame);
    const agent = safeSegment(task.agentName || task.agentId);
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

    const leadPlain = ` ${agent}  `;
    const leadW = visibleWidth(glyph) + visibleWidth(leadPlain);
    const titleBudget = maxWidth - leadW - suffixW;

    let row: string;
    if (titleBudget >= 6) {
      let bodyText = title;
      let extraStyled = "";
      if (task.status === "running" && task.lastLine) {
        const lastClean = safeSegment(task.lastLine);
        const spare = titleBudget - visibleWidth(title);
        if (lastClean && spare >= 12) {
          const preview = truncateToWidth(lastClean, spare - 3);
          extraStyled = theme.dim(` · ${preview}`);
        } else {
          bodyText = truncateToWidth(title, titleBudget);
        }
      } else if (task.error && (task.status === "failed" || task.status === "completed" || task.status === "cancelled")) {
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
      const titleStyled = task.status === "running" ? theme.text(bodyText) : theme.muted(bodyText);
      row = `${glyph} ${theme.bold(agent)}  ${titleStyled}${extraStyled}${suffix}`;
    } else if (maxWidth - visibleWidth(glyph) - 1 - suffixW >= 6) {
      const compactTitleBudget = maxWidth - visibleWidth(glyph) - 1 - suffixW;
      const shownTitle = truncateToWidth(title, compactTitleBudget);
      const titleStyled = task.status === "running" ? theme.text(shownTitle) : theme.muted(shownTitle);
      row = `${glyph} ${titleStyled}${suffix}`;
    } else {
      row = `${glyph} ${theme.muted(title)} ${theme.dim(elapsed)}`;
    }

    lines.push(truncateToWidth(row, maxWidth));
  }

  if (hiddenCount > 0) {
    lines.push(truncateToWidth(theme.dim(`  … +${hiddenCount} more`), maxWidth));
  }

  return lines;
}
