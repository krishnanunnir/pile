import os from "node:os";
import {
  sanitizeControl,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "./ansi.js";
import type {
  PermissionRequestEvent,
  ThemeFns,
  ToolCallContent,
  ToolCallState,
} from "../types.js";

const MAX_TOOL_WIDTH = 100;
const MAX_PERMISSION_WIDTH = 100;
const MAX_PERMISSION_LOCATIONS = 6;

/**
 * Format a duration in milliseconds as compact human text:
 * `< 1s` -> `420ms`, `< 60s` -> `1.2s`, `>= 60s` -> `1m 05s`.
 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0ms";
  if (ms < 999.5) return `${Math.round(ms)}ms`;
  const totalSec = ms / 1000;
  if (totalSec < 59.95) return `${totalSec.toFixed(1)}s`;
  const totalWholeSec = Math.round(totalSec);
  const mins = Math.floor(totalWholeSec / 60);
  const secs = totalWholeSec % 60;
  return `${mins}m ${String(secs).padStart(2, "0")}s`;
}

/**
 * Strip ANSI/VT escape sequences (CSI, OSC, DCS, APC, PM, SOS, 2-byte ESC, C1)
 * and C0/C1 control characters from untrusted terminal text.
 * Normalizes `\r\n?` -> `\n` first. Preserves `\n` when `multiline: true`.
 */
export function sanitizeTerminalText(
  text: string,
  opts?: { multiline?: boolean },
): string {
  const multiline = opts?.multiline ?? false;
  if (multiline) {
    return sanitizeControl(text, { multiline: true, tabWidth: 2 });
  }
  return sanitizeControl(text, { multiline: false, tabWidth: 1 });
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function cleanSingleLine(text: string): string {
  return sanitizeControl(text, { multiline: false, tabWidth: 1 })
    .replace(/\s{2,}/g, " ")
    .trim();
}

function tildePath(p: string): string {
  const clean = cleanSingleLine(p);
  const home = os.homedir();
  if (home && (clean === home || clean.startsWith(`${home}/`) || clean.startsWith(`${home}\\`))) {
    return `~${clean.slice(home.length)}`;
  }
  return clean;
}

function shortenPath(p: string): string {
  const clean = cleanSingleLine(p);
  const parts = clean.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 3) return clean;
  return `…/${parts.slice(-3).join("/")}`;
}

function looksLikePath(s: string): boolean {
  if (!s || /\s/.test(s)) return false;
  return s.includes("/") || s.includes("\\");
}

function truncateTargetToWidth(target: string, maxWidth: number): string {
  if (visibleWidth(target) <= maxWidth) return target;
  if (looksLikePath(target) && maxWidth >= 4) {
    const sep = target.includes("\\") && !target.includes("/") ? "\\" : "/";
    const parts = target.split(/[\\/]/).filter(Boolean);
    if (parts.length > 0) {
      const base = parts[parts.length - 1];
      const withEllipsis = `…${sep}${base}`;
      if (visibleWidth(withEllipsis) <= maxWidth) {
        let kept = base;
        for (let i = parts.length - 2; i >= 0; i--) {
          const candidate = `${parts[i]}${sep}${kept}`;
          if (visibleWidth(`…${sep}${candidate}`) <= maxWidth) {
            kept = candidate;
          } else {
            break;
          }
        }
        return `…${sep}${kept}`;
      }
      if (visibleWidth(base) <= maxWidth) {
        return base;
      }
      // Keep the tail of a very long basename.
      const chars = [...base];
      let tail = "";
      for (let i = chars.length - 1; i >= 0; i--) {
        const next = chars[i] + tail;
        if (visibleWidth(`…${next}`) > maxWidth) break;
        tail = next;
      }
      if (tail) return `…${tail}`;
    }
  }
  return truncateToWidth(target, maxWidth, "…");
}

function normalizeVerb(tool: ToolCallState): string {
  const kind = (tool.kind ?? "").toLowerCase();
  switch (kind) {
    case "read":
      return "read";
    case "edit":
      return "edit";
    case "delete":
      return "del";
    case "move":
      return "move";
    case "search":
      return "search";
    case "execute":
      return "run";
    case "think":
      return "think";
    case "fetch":
      return "fetch";
    case "switch_mode":
      return "mode";
    default:
      break;
  }
  const source = `${tool.name ?? ""} ${tool.title}`.toLowerCase();
  if (/\b(read|cat|view|open)\b/.test(source)) return "read";
  if (/\b(edit|patch|replace|write|create)\b/.test(source)) return "edit";
  if (/\b(delete|remove|rm)\b/.test(source)) return "del";
  if (/\b(search|grep|find|glob|ls|list)\b/.test(source)) return "search";
  if (/\b(bash|shell|exec|run|command|terminal)\b/.test(source)) return "run";
  if (/\b(fetch|http|web|browse)\b/.test(source)) return "fetch";
  return tool.name ? cleanSingleLine(tool.name).toLowerCase().slice(0, 12) : "tool";
}

function extractTarget(tool: ToolCallState, verb: string, expanded = false): string {
  const formatPath = (p: string): string => (expanded ? cleanSingleLine(p) : shortenPath(p));

  if (verb === "search" && tool.rawInput && typeof tool.rawInput === "object") {
    const input = tool.rawInput as Record<string, unknown>;
    const rawQuery =
      typeof input.pattern === "string" && input.pattern.trim()
        ? input.pattern
        : typeof input.query === "string" && input.query.trim()
          ? input.query
          : undefined;
    if (rawQuery) {
      const q = cleanSingleLine(rawQuery);
      const rawDir =
        typeof input.path === "string" && input.path.trim()
          ? input.path
          : typeof input.dir === "string" && input.dir.trim()
            ? input.dir
            : tool.locations && tool.locations.length === 1
              ? tool.locations[0].path
              : undefined;
      if (rawDir) {
        return `${q} (${formatPath(rawDir)})`;
      }
      return q;
    }
  }

  if (tool.locations && tool.locations.length === 1) {
    const loc = tool.locations[0];
    const lineSuffix = loc.line != null ? `:${loc.line}` : "";
    return cleanSingleLine(`${formatPath(loc.path)}${lineSuffix}`);
  }

  if (tool.locations && tool.locations.length > 1) {
    const title = cleanSingleLine(tool.title || tool.name || "");
    if (title) {
      const stripped = verb
        ? title.replace(new RegExp(`^${escapeRegExp(verb)}[:\\s]+`, "i"), "").trim()
        : title;
      if (stripped) return stripped;
    }
    return `${tool.locations.length} files`;
  }

  if (tool.rawInput && typeof tool.rawInput === "object") {
    const input = tool.rawInput as Record<string, unknown>;
    for (const key of [
      "path",
      "file_path",
      "filePath",
      "dir",
      "command",
      "cmd",
      "pattern",
      "query",
      "url",
    ]) {
      const val = input[key];
      if (typeof val === "string" && val.trim().length > 0) {
        const cleaned = cleanSingleLine(val);
        return key.toLowerCase().includes("path") || key === "dir" ? formatPath(cleaned) : cleaned;
      }
    }
  }

  const title = cleanSingleLine(tool.title || tool.name || tool.toolCallId);
  if (!title) return tool.toolCallId;

  // Strip redundant leading verb word from title when present (e.g. "Read src/a.ts")
  const stripped = verb
    ? title.replace(new RegExp(`^${escapeRegExp(verb)}[:\\s]+`, "i"), "").trim()
    : title;
  return stripped || title;
}

function statusGlyphFor(status: ToolCallState["status"] | string): string {
  switch (status) {
    case "completed":
      return "✓";
    case "failed":
      return "✗";
    case "in_progress":
      return "⠋";
    case "cancelled":
    case "skipped":
      return "⊘";
    case "pending":
    default:
      return "○";
  }
}

export function summarizeToolCall(tool: ToolCallState): {
  verb: string;
  target: string;
  statusGlyph: string;
} {
  const verb = normalizeVerb(tool);
  const target = extractTarget(tool, verb);
  const statusGlyph = statusGlyphFor(tool.status);
  return { verb, target, statusGlyph };
}

function clampLine(line: string, width: number): string {
  if (width <= 0) return "";
  if (visibleWidth(line) <= width) return line;
  return truncateToWidth(line, width, "…");
}

interface DiffOp {
  type: "ctx" | "add" | "del";
  text: string;
}

function computeLineDiff(oldLines: string[], newLines: string[]): DiffOp[] {
  // Trim common prefix & suffix FIRST so large files with small edits still get real minimal diffs.
  let start = 0;
  while (
    start < oldLines.length &&
    start < newLines.length &&
    oldLines[start] === newLines[start]
  ) {
    start++;
  }
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (
    oldEnd > start &&
    newEnd > start &&
    oldLines[oldEnd - 1] === newLines[newEnd - 1]
  ) {
    oldEnd--;
    newEnd--;
  }

  const aSlice = oldLines.slice(start, oldEnd);
  const bSlice = newLines.slice(start, newEnd);
  const m = aSlice.length;
  const n = bSlice.length;

  const ops: DiffOp[] = [];
  for (let i = 0; i < start; i++) ops.push({ type: "ctx", text: oldLines[i] });

  if (m === 0 && n > 0) {
    for (const line of bSlice) ops.push({ type: "add", text: line });
  } else if (n === 0 && m > 0) {
    for (const line of aSlice) ops.push({ type: "del", text: line });
  } else if (m > 0 && n > 0) {
    if (m * n > 40_000) {
      // Fast fallback for huge changed middle slices to keep TUI rendering snappy.
      const maxLen = Math.max(m, n);
      for (let k = 0; k < maxLen; k++) {
        const a = aSlice[k];
        const b = bSlice[k];
        if (a === b && a !== undefined) {
          ops.push({ type: "ctx", text: a });
        } else {
          if (a !== undefined) ops.push({ type: "del", text: a });
          if (b !== undefined) ops.push({ type: "add", text: b });
        }
      }
    } else {
      // Standard LCS DP table
      const cols = n + 1;
      const dp = new Int32Array((m + 1) * cols);
      for (let i = m - 1; i >= 0; i--) {
        for (let j = n - 1; j >= 0; j--) {
          if (aSlice[i] === bSlice[j]) {
            dp[i * cols + j] = dp[(i + 1) * cols + (j + 1)] + 1;
          } else {
            const down = dp[(i + 1) * cols + j];
            const right = dp[i * cols + (j + 1)];
            dp[i * cols + j] = down >= right ? down : right;
          }
        }
      }
      let i = 0;
      let j = 0;
      while (i < m && j < n) {
        if (aSlice[i] === bSlice[j]) {
          ops.push({ type: "ctx", text: aSlice[i] });
          i++;
          j++;
        } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
          ops.push({ type: "del", text: aSlice[i] });
          i++;
        } else {
          ops.push({ type: "add", text: bSlice[j] });
          j++;
        }
      }
      while (i < m) ops.push({ type: "del", text: aSlice[i++] });
      while (j < n) ops.push({ type: "add", text: bSlice[j++] });
    }
  }

  for (let i = oldEnd; i < oldLines.length; i++) ops.push({ type: "ctx", text: oldLines[i] });
  return ops;
}

interface FormattedDiffLine {
  kind: "add" | "del" | "other";
  text: string;
}

function capFormattedDiffLines(
  formatted: FormattedDiffLine[],
  theme: ThemeFns,
  width: number,
  maxLines: number,
  showExpandHint: boolean,
): string[] {
  if (formatted.length <= maxLines) {
    return formatted.map((entry) => clampLine(entry.text, width));
  }
  if (maxLines === 1) {
    const hint = showExpandHint ? " (Ctrl+O)" : "";
    return [clampLine(theme.dim(`  … +${formatted.length} more diff lines${hint}`), width)];
  }

  const budget = maxLines - 1;
  const delIndices: number[] = [];
  const addIndices: number[] = [];
  const otherIndices: number[] = [];
  for (let i = 0; i < formatted.length; i++) {
    const k = formatted[i].kind;
    if (k === "del") delIndices.push(i);
    else if (k === "add") addIndices.push(i);
    else otherIndices.push(i);
  }

  const chosen = new Set<number>();
  if (delIndices.length > 0 && addIndices.length > 0) {
    // Split collapsed diff budget evenly between removals (-) and additions (+).
    const half = Math.max(1, Math.floor(budget / 2));
    let delQuota = Math.min(delIndices.length, half);
    let addQuota = Math.min(addIndices.length, budget - half);
    const spareAfterBase = budget - delQuota - addQuota;
    if (spareAfterBase > 0) {
      const extraDel = Math.min(delIndices.length - delQuota, spareAfterBase);
      delQuota += extraDel;
      const spare2 = spareAfterBase - extraDel;
      if (spare2 > 0) {
        addQuota += Math.min(addIndices.length - addQuota, spare2);
      }
    }
    for (let i = 0; i < delQuota; i++) chosen.add(delIndices[i]);
    for (let i = 0; i < addQuota; i++) chosen.add(addIndices[i]);
    for (const idx of otherIndices) {
      if (chosen.size >= budget) break;
      chosen.add(idx);
    }
  } else {
    for (let i = 0; i < budget; i++) chosen.add(i);
  }

  const sorted = [...chosen].sort((a, b) => a - b);
  const remaining = formatted.length - sorted.length;
  const out = sorted.map((idx) => clampLine(formatted[idx].text, width));
  const hint = showExpandHint ? " (Ctrl+O)" : "";
  out.push(clampLine(theme.dim(`  … +${remaining} more diff lines${hint}`), width));
  return out;
}

/**
 * Render an inline unified-style diff preview bounded to `maxLines` and `width`.
 */
export function renderDiffLines(
  oldText: string | null | undefined,
  newText: string,
  theme: ThemeFns,
  width: number,
  maxLines = 16,
  showExpandHint = false,
): string[] {
  if (width <= 0 || maxLines <= 0) return [];
  const safeNew = sanitizeTerminalText(newText, { multiline: true });
  const newLines = safeNew.length === 0 ? [] : safeNew.split("\n");
  const safeOld = oldText == null ? null : sanitizeTerminalText(oldText, { multiline: true });

  const ops: DiffOp[] =
    safeOld == null
      ? newLines.map((text) => ({ type: "add", text }))
      : computeLineDiff(safeOld.length === 0 ? [] : safeOld.split("\n"), newLines);

  const hasChanges = ops.some((op) => op.type !== "ctx");
  if (!hasChanges) {
    return [clampLine(theme.dim("    (no changes)"), width)];
  }

  // Keep 1 line of context around each changed hunk
  const keep = new Uint8Array(ops.length);
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].type !== "ctx") {
      keep[i] = 1;
      if (i > 0) keep[i - 1] = 1;
      if (i + 1 < ops.length) keep[i + 1] = 1;
    }
  }

  const formatted: FormattedDiffLine[] = [];
  let skipping = false;
  for (let i = 0; i < ops.length; i++) {
    if (!keep[i]) {
      if (!skipping) {
        formatted.push({ kind: "other", text: theme.dim("    …") });
        skipping = true;
      }
      continue;
    }
    skipping = false;
    const op = ops[i];
    const clean = op.text.replace(/\t/g, "  ");
    if (op.type === "add") {
      formatted.push({ kind: "add", text: theme.diffAdd(`  + ${clean}`) });
    } else if (op.type === "del") {
      formatted.push({ kind: "del", text: theme.diffRemove(`  - ${clean}`) });
    } else {
      formatted.push({ kind: "other", text: theme.dim(`    ${clean}`) });
    }
  }

  return capFormattedDiffLines(formatted, theme, width, maxLines, showExpandHint);
}

function extractTextFromContent(items: ToolCallContent[]): string[] {
  const lines: string[] = [];
  for (const item of items) {
    if (item.type === "content") {
      const block = item.content;
      if (block.type === "text" && block.text) {
        lines.push(...sanitizeTerminalText(block.text, { multiline: true }).split("\n"));
      } else if (block.type === "resource_link") {
        lines.push(cleanSingleLine(block.name || block.uri));
      } else if (block.type === "image") {
        lines.push(`[image: ${cleanSingleLine(block.mimeType)}]`);
      } else if (block.type === "audio") {
        lines.push(`[audio: ${cleanSingleLine(block.mimeType)}]`);
      } else if (block.type === "resource") {
        const res = block.resource;
        if ("text" in res && typeof res.text === "string") {
          lines.push(...sanitizeTerminalText(res.text, { multiline: true }).split("\n"));
        } else {
          lines.push(`[resource: ${cleanSingleLine(res.uri)}]`);
        }
      }
    } else if (item.type === "terminal") {
      lines.push(`[terminal: ${cleanSingleLine(item.terminalId)}]`);
    } else if (item.type === "session") {
      lines.push(`[session: ${cleanSingleLine(item.sessionId)}]`);
    }
  }
  return lines;
}

function findUnifiedDiffStart(lines: string[]): number {
  let firstGitOrHunk = -1;
  let firstOldHeader = -1;
  let hasNewHeader = false;
  let hasChangeLine = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("diff --git ") || (line.startsWith("@@ ") && line.includes(" @@"))) {
      if (firstGitOrHunk === -1) firstGitOrHunk = i;
      break;
    } else if (line.startsWith("--- ")) {
      if (firstOldHeader === -1) firstOldHeader = i;
    } else if (line.startsWith("+++ ")) {
      hasNewHeader = true;
    } else if (
      (line.startsWith("+") && !line.startsWith("+++")) ||
      (line.startsWith("-") && !line.startsWith("---"))
    ) {
      hasChangeLine = true;
    }
  }

  if (firstGitOrHunk !== -1) return firstGitOrHunk;
  if (firstOldHeader !== -1 && hasNewHeader && hasChangeLine) return firstOldHeader;
  return -1;
}

function renderUnifiedDiffTextLines(
  rawLines: string[],
  theme: ThemeFns,
  width: number,
  maxLines: number,
  showExpandHint: boolean,
): string[] {
  if (width <= 0 || maxLines <= 0) return [];
  const formatted: FormattedDiffLine[] = [];
  let inHunk = false;

  for (const raw of rawLines) {
    const clean = raw.replace(/\t/g, "  ");
    if (clean.startsWith("diff --git ")) {
      inHunk = false;
      formatted.push({ kind: "other", text: theme.dim(`  ${clean}`) });
    } else if (clean.startsWith("@@ ") && clean.includes(" @@")) {
      inHunk = true;
      formatted.push({ kind: "other", text: theme.accent(`  ${clean}`) });
    } else if (
      !inHunk &&
      (clean.startsWith("index ") || clean.startsWith("--- ") || clean.startsWith("+++ "))
    ) {
      formatted.push({ kind: "other", text: theme.dim(`  ${clean}`) });
    } else if (clean.startsWith("+")) {
      formatted.push({ kind: "add", text: theme.diffAdd(`  + ${clean.slice(1)}`) });
    } else if (clean.startsWith("-")) {
      formatted.push({ kind: "del", text: theme.diffRemove(`  - ${clean.slice(1)}`) });
    } else if (clean.startsWith(" ")) {
      formatted.push({ kind: "other", text: theme.dim(`    ${clean.slice(1)}`) });
    } else {
      formatted.push({ kind: "other", text: theme.dim(`    ${clean}`) });
    }
  }

  return capFormattedDiffLines(formatted, theme, width, maxLines, showExpandHint);
}

function extractRawOutputLines(rawOutput: unknown): string[] {
  if (rawOutput == null) return [];
  if (typeof rawOutput === "string") {
    return sanitizeTerminalText(rawOutput, { multiline: true }).split("\n");
  }
  try {
    return sanitizeTerminalText(JSON.stringify(rawOutput, null, 2), { multiline: true }).split("\n");
  } catch {
    return sanitizeTerminalText(String(rawOutput), { multiline: true }).split("\n");
  }
}

/**
 * Render a compact tool call line plus optional inline diff, failure tail,
 * or expanded detail lines. Every line fits strictly within `width`.
 */
export function renderToolLine(
  tool: ToolCallState,
  theme: ThemeFns,
  width: number,
  expanded = false,
): string[] {
  if (width <= 0) return [];
  const verb = normalizeVerb(tool);
  const target = extractTarget(tool, verb, expanded);
  const statusGlyph = statusGlyphFor(tool.status);
  const isFailed = tool.status === "failed";

  const glyphStyled =
    isFailed
      ? theme.error(statusGlyph)
      : tool.status === "completed"
        ? theme.success(statusGlyph)
        : tool.status === "in_progress"
          ? theme.accent(statusGlyph)
          : theme.dim(statusGlyph);

  const alignWidth = Math.min(width, MAX_TOOL_WIDTH);
  const sep = theme.dim(" · ");
  const prefix = `${glyphStyled} ${theme.dim(verb)}`;
  const elapsedMs =
    tool.finishedAt != null
      ? tool.finishedAt - tool.startedAt
      : tool.status === "in_progress"
        ? Math.max(0, Date.now() - tool.startedAt)
        : undefined;
  const elapsedText =
    elapsedMs !== undefined &&
    ((tool.finishedAt != null && elapsedMs >= 1) ||
      (tool.status === "in_progress" && elapsedMs >= 100))
      ? formatDuration(elapsedMs)
      : undefined;
  const rightSuffix = elapsedText ? `${sep}${theme.dim(elapsedText)}` : "";
  const leftReserved = visibleWidth(prefix) + visibleWidth(sep) + visibleWidth(rightSuffix);
  const headerWidth = expanded ? width : alignWidth;
  const targetWidth = Math.max(0, headerWidth - leftReserved);

  let headerLine: string;
  if (targetWidth >= 4 && target.length > 0) {
    const fittedTarget = truncateTargetToWidth(target, targetWidth);
    const leftPart = `${prefix}${sep}${theme.muted(fittedTarget)}`;
    if (elapsedText) {
      const gap = headerWidth - visibleWidth(leftPart) - visibleWidth(elapsedText);
      headerLine =
        gap >= 2
          ? `${leftPart}${" ".repeat(gap)}${theme.dim(elapsedText)}`
          : `${leftPart}${rightSuffix}`;
    } else {
      headerLine = leftPart;
    }
  } else {
    headerLine = `${prefix}${rightSuffix}`;
  }

  const lines: string[] = [clampLine(headerLine, width)];

  const diffItems = tool.content.filter(
    (item): item is Extract<ToolCallContent, { type: "diff" }> => item.type === "diff",
  );
  const nonDiffItems = tool.content.filter((item) => item.type !== "diff");

  // Inline diff preview for diff content (compact preview when collapsed, fuller when expanded)
  if (diffItems.length > 0) {
    const maxDiffLines = expanded ? 32 : 8;
    const targetNoLine = target.replace(/:\d+$/, "");
    for (const diff of diffItems) {
      const diffPath = cleanSingleLine(diff.path);
      const matchesTarget =
        diffItems.length === 1 &&
        (diffPath === targetNoLine || shortenPath(diff.path) === targetNoLine);
      if ((expanded && !matchesTarget) || diffItems.length > 1) {
        lines.push(clampLine(theme.dim(`  ${expanded ? diffPath : shortenPath(diff.path)}`), width));
      }
      lines.push(
        ...renderDiffLines(diff.oldText, diff.newText, theme, width, maxDiffLines, !expanded),
      );
    }
  }

  // Also detect & color unified diff blocks embedded inside type:"content" text blocks
  // (skip diff detection for failed tool outputs so errors aren't misread as diffs).
  const unifiedDiffBlocks: string[][] = [];
  const plainItems: ToolCallContent[] = [];
  for (const item of nonDiffItems) {
    if (!isFailed && item.type === "content" && item.content.type === "text" && item.content.text) {
      const blockLines = sanitizeTerminalText(item.content.text, { multiline: true }).split("\n");
      while (blockLines.length > 0 && blockLines[0].trim() === "") blockLines.shift();
      while (blockLines.length > 0 && blockLines[blockLines.length - 1].trim() === "") {
        blockLines.pop();
      }
      const diffStart = findUnifiedDiffStart(blockLines);
      if (diffStart !== -1) {
        unifiedDiffBlocks.push(blockLines.slice(diffStart));
        continue;
      }
    }
    plainItems.push(item);
  }

  if (unifiedDiffBlocks.length > 0) {
    const maxDiffLines = expanded ? 32 : 8;
    for (const blockLines of unifiedDiffBlocks) {
      lines.push(
        ...renderUnifiedDiffTextLines(blockLines, theme, width, maxDiffLines, !expanded),
      );
    }
  }

  // Details: always show tail on failure; otherwise only show when expanded.
  if (isFailed || expanded) {
    let textLines = extractTextFromContent(plainItems);
    if (textLines.length === 0 && unifiedDiffBlocks.length === 0 && tool.rawOutput != null) {
      textLines = extractRawOutputLines(tool.rawOutput);
    }
    // Trim leading/trailing blank lines for cleanliness
    while (textLines.length > 0 && textLines[0].trim() === "") textLines.shift();
    while (textLines.length > 0 && textLines[textLines.length - 1].trim() === "") textLines.pop();

    if (textLines.length > 0) {
      const styleLine = isFailed ? theme.error : theme.dim;
      if (isFailed && !expanded) {
        const nonEmpty = textLines.filter((l) => l.trim().length > 0);
        const tail = nonEmpty.slice(-5);
        if (nonEmpty.length > 5) {
          lines.push(clampLine(theme.dim(`  … ${nonEmpty.length - 5} earlier lines (Ctrl+O)`), width));
        }
        for (const l of tail) lines.push(clampLine(styleLine(`  ${l.replace(/\t/g, "  ")}`), width));
      } else if (isFailed && expanded) {
        // Expanded failure shows the error tail (last 24 lines) with earlier-line count above.
        const limit = 24;
        if (textLines.length > limit) {
          lines.push(clampLine(theme.dim(`  … ${textLines.length - limit} earlier lines`), width));
        }
        const tail = textLines.slice(-limit);
        const detailWidth = Math.max(1, width - 2);
        for (const l of tail) {
          const wrapped = wrapTextWithAnsi(styleLine(l.replace(/\t/g, "  ")), detailWidth);
          for (const wl of wrapped) {
            lines.push(clampLine(`  ${wl}`, width));
          }
        }
      } else {
        const limit = 24;
        const shown = textLines.slice(0, limit);
        const detailWidth = Math.max(1, width - 2);
        for (const l of shown) {
          const wrapped = wrapTextWithAnsi(styleLine(l.replace(/\t/g, "  ")), detailWidth);
          for (const wl of wrapped) {
            lines.push(clampLine(`  ${wl}`, width));
          }
        }
        if (textLines.length > limit) {
          lines.push(clampLine(theme.dim(`  … +${textLines.length - limit} more lines`), width));
        }
      }
    }
  }

  return lines;
}

function optionTag(kind: string, theme: ThemeFns): string {
  const cleanKind = cleanSingleLine(kind);
  switch (cleanKind) {
    case "allow_once":
      return theme.success("allow");
    case "allow_always":
      return theme.success("always");
    case "reject_once":
      return theme.error("deny");
    case "reject_always":
      return theme.error("never");
    default:
      return theme.dim(cleanKind);
  }
}

/**
 * Render an interactive permission request prompt box fitting strictly within `width`.
 */
export function renderPermissionPrompt(
  req: PermissionRequestEvent,
  selectedIndex: number,
  theme: ThemeFns,
  width: number,
  queueCount?: number,
): string[] {
  if (width <= 0) return [];
  const boxWidth = Math.min(width, MAX_PERMISSION_WIDTH);
  const safeKind = req.kind ? cleanSingleLine(req.kind) : "";
  const safeTitle = cleanSingleLine(req.title);
  const queueTag = queueCount && queueCount > 1 ? ` [1/${queueCount}]` : "";
  const rawTopLabel = safeKind
    ? ` Permission (${safeKind})${queueTag} `
    : ` Permission${queueTag} `;

  if (boxWidth <= 2) {
    return [clampLine(theme.border("─".repeat(boxWidth)), boxWidth)];
  }

  const sidePad = boxWidth >= 4 ? " " : "";
  const innerWidth = boxWidth >= 4 ? boxWidth - 4 : 1;
  const lines: string[] = [];

  const borderChar = "─";
  const leadDash = boxWidth >= 5 ? borderChar : "";
  const maxLabelWidth = Math.max(0, boxWidth - 2 - leadDash.length);
  const topLabel =
    visibleWidth(rawTopLabel) > maxLabelWidth
      ? truncateToWidth(rawTopLabel, maxLabelWidth, "…")
      : rawTopLabel;
  const remTop = Math.max(0, boxWidth - visibleWidth(topLabel) - 2 - leadDash.length);
  lines.push(
    clampLine(
      `${theme.border("╭" + leadDash)}${theme.warning(theme.bold(topLabel))}${theme.border(borderChar.repeat(remTop))}${theme.border("╮")}`,
      boxWidth,
    ),
  );

  const boxRow = (content: string): string => {
    const fitted = clampLine(content, innerWidth);
    const pad = Math.max(0, innerWidth - visibleWidth(fitted));
    return clampLine(
      `${theme.border("│")}${sidePad}${fitted}${" ".repeat(pad)}${sidePad}${theme.border("│")}`,
      boxWidth,
    );
  };

  const pushWrapped = (content: string): void => {
    if (innerWidth < 12) {
      lines.push(boxRow(content));
      return;
    }
    const wrapped = wrapTextWithAnsi(content, innerWidth);
    for (const row of wrapped) {
      lines.push(boxRow(row));
    }
  };

  pushWrapped(theme.bold(safeTitle));

  if (req.locations && req.locations.length > 0) {
    const shownLocs = req.locations.slice(0, MAX_PERMISSION_LOCATIONS);
    for (const loc of shownLocs) {
      const lineSuffix = loc.line != null ? `:${loc.line}` : "";
      pushWrapped(theme.dim(`${tildePath(loc.path)}${lineSuffix}`));
    }
    if (req.locations.length > MAX_PERMISSION_LOCATIONS) {
      lines.push(boxRow(theme.dim(`+${req.locations.length - MAX_PERMISSION_LOCATIONS} more`)));
    }
  }

  const clampedIdx =
    req.options.length > 0 ? Math.max(0, Math.min(selectedIndex, req.options.length - 1)) : 0;

  const optionChips = req.options.map((opt, i) => {
    const optName = cleanSingleLine(opt.name);
    const active = i === clampedIdx;
    const pointer = active ? theme.accent("▸") : " ";
    const num = theme.dim(`${i + 1}.`);
    const label = active ? theme.bold(theme.accent(optName)) : theme.text(optName);
    const lowerName = optName.toLowerCase();
    const redundantTag =
      (opt.kind === "allow_once" && lowerName.includes("allow")) ||
      (opt.kind === "allow_always" && lowerName.includes("always")) ||
      ((opt.kind === "reject_once" || opt.kind === "reject_always") &&
        (lowerName.includes("reject") || lowerName.includes("deny")));
    if (redundantTag) {
      return `${pointer} ${num} ${label}`;
    }
    const tag = theme.dim("[") + optionTag(opt.kind, theme) + theme.dim("]");
    return `${pointer} ${num} ${label} ${tag}`;
  });

  const singleRowOptions = optionChips.join("   ");
  if (optionChips.length > 1 && visibleWidth(singleRowOptions) <= innerWidth) {
    lines.push(boxRow(singleRowOptions));
  } else {
    for (const chip of optionChips) {
      pushWrapped(chip);
    }
  }

  const hasAllowOnce = req.options.some((o) => o.kind === "allow_once");
  const hasAllowAlways = req.options.some((o) => o.kind === "allow_always");
  const hasReject = req.options.some(
    (o) => o.kind === "reject_once" || o.kind === "reject_always",
  );
  const actionParts: string[] = [];
  if (hasAllowOnce) actionParts.push("y allow");
  if (hasAllowAlways) actionParts.push("a always");
  if (hasReject) actionParts.push("n deny");

  const hintCandidates = [
    ["↑/↓", "Enter confirm", ...actionParts, "Esc cancel"].join(" · "),
    [...actionParts, "Esc cancel"].join(" · "),
    [...actionParts.filter((p) => p !== "a always"), "Esc"].join(" · "),
  ];
  const hintText =
    hintCandidates.find((h) => visibleWidth(h) <= innerWidth) ??
    hintCandidates[hintCandidates.length - 1];
  lines.push(boxRow(theme.dim(hintText)));

  const bottomRule = borderChar.repeat(Math.max(0, boxWidth - 2));
  lines.push(clampLine(theme.border(`╰${bottomRule}╯`), boxWidth));

  return lines;
}
