import { sanitizeControl, stripTerminalSequences, truncateToWidth, visibleWidth } from "./ansi.js";
import type {
  PermissionRequestEvent,
  ThemeFns,
  ToolCallContent,
  ToolCallState,
} from "../types.js";

/**
 * Format a duration in milliseconds as compact human text:
 * `< 1s` -> `420ms`, `< 60s` -> `1.2s`, `>= 60s` -> `1m 05s`.
 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0ms";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSec = ms / 1000;
  if (totalSec < 60) return `${totalSec.toFixed(1)}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = Math.floor(totalSec % 60);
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
  return stripTerminalSequences(text.replace(/\r\n?/g, "\n")).replace(/[\n\t]+/g, " ");
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function cleanSingleLine(text: string): string {
  return sanitizeTerminalText(text, { multiline: false })
    .replace(/\s{2,}/g, " ")
    .trim();
}

function shortenPath(p: string): string {
  const clean = cleanSingleLine(p);
  const parts = clean.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 3) return clean;
  return `…/${parts.slice(-3).join("/")}`;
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

function extractTarget(tool: ToolCallState, verb: string): string {
  if (tool.locations && tool.locations.length === 1) {
    const loc = tool.locations[0];
    const lineSuffix = loc.line != null ? `:${loc.line}` : "";
    return cleanSingleLine(`${shortenPath(loc.path)}${lineSuffix}`);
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
    for (const key of ["path", "file_path", "filePath", "command", "cmd", "pattern", "query", "url"]) {
      const val = input[key];
      if (typeof val === "string" && val.trim().length > 0) {
        const cleaned = cleanSingleLine(val);
        return key.toLowerCase().includes("path") ? shortenPath(cleaned) : cleaned;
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

/**
 * Render an inline unified-style diff preview bounded to `maxLines` and `width`.
 */
export function renderDiffLines(
  oldText: string | null | undefined,
  newText: string,
  theme: ThemeFns,
  width: number,
  maxLines = 16,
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

  const formatted: string[] = [];
  let skipping = false;
  for (let i = 0; i < ops.length; i++) {
    if (!keep[i]) {
      if (!skipping) {
        formatted.push(theme.dim("    …"));
        skipping = true;
      }
      continue;
    }
    skipping = false;
    const op = ops[i];
    const clean = op.text.replace(/\t/g, "  ");
    if (op.type === "add") {
      formatted.push(theme.diffAdd(`  + ${clean}`));
    } else if (op.type === "del") {
      formatted.push(theme.diffRemove(`  - ${clean}`));
    } else {
      formatted.push(theme.dim(`    ${clean}`));
    }
  }

  if (formatted.length > maxLines) {
    const remaining = formatted.length - (maxLines - 1);
    const out = formatted.slice(0, maxLines - 1).map((line) => clampLine(line, width));
    out.push(clampLine(theme.dim(`  … +${remaining} more diff lines`), width));
    return out;
  }

  return formatted.map((line) => clampLine(line, width));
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

function isUnifiedDiffLines(lines: string[]): boolean {
  let hasHunk = false;
  let hasGitHeader = false;
  let hasOldHeader = false;
  let hasNewHeader = false;
  let hasChangeLine = false;
  for (const line of lines) {
    if (line.startsWith("@@ ") && line.includes(" @@")) hasHunk = true;
    else if (line.startsWith("diff --git ")) hasGitHeader = true;
    else if (line.startsWith("--- ")) hasOldHeader = true;
    else if (line.startsWith("+++ ")) hasNewHeader = true;
    else if (
      (line.startsWith("+") && !line.startsWith("+++")) ||
      (line.startsWith("-") && !line.startsWith("---"))
    ) {
      hasChangeLine = true;
    }
    if (hasHunk || hasGitHeader || (hasOldHeader && hasNewHeader && hasChangeLine)) {
      return true;
    }
  }
  return false;
}

function renderUnifiedDiffTextLines(
  rawLines: string[],
  theme: ThemeFns,
  width: number,
  maxLines: number,
  showExpandHint: boolean,
): string[] {
  if (width <= 0 || maxLines <= 0) return [];
  const formatted: string[] = [];
  for (const raw of rawLines) {
    const clean = raw.replace(/\t/g, "  ");
    if (clean.startsWith("@@ ") && clean.includes(" @@")) {
      formatted.push(theme.accent(`  ${clean}`));
    } else if (
      clean.startsWith("diff --git ") ||
      clean.startsWith("index ") ||
      clean.startsWith("--- ") ||
      clean.startsWith("+++ ")
    ) {
      formatted.push(theme.dim(`  ${clean}`));
    } else if (clean.startsWith("+")) {
      formatted.push(theme.diffAdd(`  + ${clean.slice(1)}`));
    } else if (clean.startsWith("-")) {
      formatted.push(theme.diffRemove(`  - ${clean.slice(1)}`));
    } else if (clean.startsWith(" ")) {
      formatted.push(theme.dim(`    ${clean.slice(1)}`));
    } else {
      formatted.push(theme.dim(`    ${clean}`));
    }
  }

  if (formatted.length > maxLines) {
    const remaining = formatted.length - (maxLines - 1);
    const out = formatted.slice(0, maxLines - 1).map((line) => clampLine(line, width));
    const hint = showExpandHint ? " (Ctrl+O)" : "";
    out.push(clampLine(theme.dim(`  … +${remaining} more diff lines${hint}`), width));
    return out;
  }

  return formatted.map((line) => clampLine(line, width));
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
  const { verb, target, statusGlyph } = summarizeToolCall(tool);

  const glyphStyled =
    tool.status === "failed"
      ? theme.error(statusGlyph)
      : tool.status === "completed"
        ? theme.success(statusGlyph)
        : tool.status === "in_progress"
          ? theme.accent(statusGlyph)
          : theme.dim(statusGlyph);

  const elapsed =
    tool.finishedAt != null
      ? formatDuration(tool.finishedAt - tool.startedAt)
      : tool.status === "in_progress"
        ? formatDuration(Math.max(0, Date.now() - tool.startedAt))
        : undefined;

  const sep = theme.dim(" · ");
  const prefix = `${glyphStyled} ${theme.dim(verb)}`;
  const elapsedText =
    elapsed && (tool.finishedAt != null || Date.now() - tool.startedAt >= 100)
      ? elapsed
      : undefined;
  const rightSuffix = elapsedText ? `${sep}${theme.dim(elapsedText)}` : "";
  const leftReserved = visibleWidth(prefix) + visibleWidth(sep) + visibleWidth(rightSuffix);
  const targetWidth = Math.max(0, width - leftReserved);

  let headerLine: string;
  if (targetWidth >= 4 && target.length > 0) {
    const fittedTarget =
      visibleWidth(target) > targetWidth ? truncateToWidth(target, targetWidth, "…") : target;
    const leftPart = `${prefix}${sep}${theme.muted(fittedTarget)}`;
    if (elapsedText) {
      const gap = width - visibleWidth(leftPart) - visibleWidth(elapsedText);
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
    for (const diff of diffItems) {
      if (expanded || diffItems.length > 1) {
        lines.push(clampLine(theme.dim(`  ${shortenPath(diff.path)}`), width));
      }
      lines.push(...renderDiffLines(diff.oldText, diff.newText, theme, width, maxDiffLines));
    }
  }

  // Also detect & color unified diff blocks embedded inside type:"content" text blocks
  const unifiedDiffBlocks: string[][] = [];
  const plainItems: ToolCallContent[] = [];
  for (const item of nonDiffItems) {
    if (item.type === "content" && item.content.type === "text" && item.content.text) {
      const blockLines = sanitizeTerminalText(item.content.text, { multiline: true }).split("\n");
      while (blockLines.length > 0 && blockLines[0].trim() === "") blockLines.shift();
      while (blockLines.length > 0 && blockLines[blockLines.length - 1].trim() === "") {
        blockLines.pop();
      }
      if (isUnifiedDiffLines(blockLines)) {
        unifiedDiffBlocks.push(blockLines);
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
  const isFailed = tool.status === "failed";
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
          lines.push(clampLine(theme.dim(`  … (${nonEmpty.length - 5} earlier lines)`), width));
        }
        for (const l of tail) lines.push(clampLine(styleLine(`  ${l.replace(/\t/g, "  ")}`), width));
      } else {
        const limit = 24;
        const shown = textLines.slice(0, limit);
        for (const l of shown) lines.push(clampLine(styleLine(`  ${l.replace(/\t/g, "  ")}`), width));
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
  const safeKind = req.kind ? cleanSingleLine(req.kind) : "";
  const safeTitle = cleanSingleLine(req.title);
  const queueTag = queueCount && queueCount > 1 ? ` [1/${queueCount}]` : "";
  const rawTopLabel = safeKind
    ? ` Permission (${safeKind})${queueTag} `
    : ` Permission${queueTag} `;

  if (width <= 2) {
    return [clampLine(theme.border("─".repeat(width)), width)];
  }

  const sidePad = width >= 4 ? " " : "";
  const innerWidth = width >= 4 ? width - 4 : 1;
  const lines: string[] = [];

  const borderChar = "─";
  const leadDash = width >= 5 ? borderChar : "";
  const maxLabelWidth = Math.max(0, width - 2 - leadDash.length);
  const topLabel =
    visibleWidth(rawTopLabel) > maxLabelWidth
      ? truncateToWidth(rawTopLabel, maxLabelWidth, "…")
      : rawTopLabel;
  const remTop = Math.max(0, width - visibleWidth(topLabel) - 2 - leadDash.length);
  lines.push(
    clampLine(
      `${theme.border("╭" + leadDash)}${theme.warning(theme.bold(topLabel))}${theme.border(borderChar.repeat(remTop))}${theme.border("╮")}`,
      width,
    ),
  );

  const boxRow = (content: string): string => {
    const fitted = clampLine(content, innerWidth);
    const pad = Math.max(0, innerWidth - visibleWidth(fitted));
    return clampLine(
      `${theme.border("│")}${sidePad}${fitted}${" ".repeat(pad)}${sidePad}${theme.border("│")}`,
      width,
    );
  };

  lines.push(boxRow(theme.bold(safeTitle)));

  if (req.locations && req.locations.length > 0) {
    const loc = req.locations[0];
    const lineSuffix = loc.line != null ? `:${loc.line}` : "";
    lines.push(boxRow(theme.dim(`${shortenPath(loc.path)}${lineSuffix}`)));
  }

  const clampedIdx =
    req.options.length > 0 ? Math.max(0, Math.min(selectedIndex, req.options.length - 1)) : 0;

  const optionChips = req.options.map((opt, i) => {
    const optName = cleanSingleLine(opt.name);
    const active = i === clampedIdx;
    const pointer = active ? theme.accent("▸") : " ";
    const num = theme.dim(`${i + 1}.`);
    const label = active ? theme.bold(theme.accent(optName)) : theme.text(optName);
    const tag = theme.dim("[") + optionTag(opt.kind, theme) + theme.dim("]");
    return `${pointer} ${num} ${label} ${tag}`;
  });

  const singleRowOptions = optionChips.join("   ");
  if (optionChips.length > 1 && visibleWidth(singleRowOptions) <= innerWidth) {
    lines.push(boxRow(singleRowOptions));
  } else {
    for (const chip of optionChips) {
      lines.push(boxRow(chip));
    }
  }

  const hintCandidates = [
    "↑/↓ · Enter confirm · y allow · a always · n deny · Esc cancel",
    "y allow · a always · n deny · Esc cancel",
    "y allow · n deny · Esc",
  ];
  const hintText =
    hintCandidates.find((h) => visibleWidth(h) <= innerWidth) ??
    hintCandidates[hintCandidates.length - 1];
  lines.push(boxRow(theme.dim(hintText)));

  const bottomRule = borderChar.repeat(Math.max(0, width - 2));
  lines.push(clampLine(theme.border(`╰${bottomRule}╯`), width));

  return lines;
}
