import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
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

function cleanSingleLine(text: string): string {
  return text.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
}

function shortenPath(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 3) return p;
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
  if (tool.locations && tool.locations.length > 0) {
    const loc = tool.locations[0];
    const lineSuffix = loc.line != null ? `:${loc.line}` : "";
    return cleanSingleLine(`${shortenPath(loc.path)}${lineSuffix}`);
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
  const stripped = title.replace(new RegExp(`^${verb}[:\\s]+`, "i"), "").trim();
  return stripped || title;
}

function statusGlyphFor(status: ToolCallState["status"]): string {
  switch (status) {
    case "completed":
      return "✓";
    case "failed":
      return "✗";
    case "in_progress":
      return "⋯";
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
  // Fast fallback for very large files to keep TUI rendering snappy.
  if (oldLines.length * newLines.length > 40_000) {
    const ops: DiffOp[] = [];
    const maxLen = Math.max(oldLines.length, newLines.length);
    for (let i = 0; i < maxLen; i++) {
      const a = oldLines[i];
      const b = newLines[i];
      if (a === b && a !== undefined) {
        ops.push({ type: "ctx", text: a });
      } else {
        if (a !== undefined) ops.push({ type: "del", text: a });
        if (b !== undefined) ops.push({ type: "add", text: b });
      }
    }
    return ops;
  }

  // Trim common prefix & suffix for efficiency.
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
  const safeNew = newText.replace(/\r\n/g, "\n");
  const newLines = safeNew.length === 0 ? [] : safeNew.split("\n");

  const ops: DiffOp[] =
    oldText == null
      ? newLines.map((text) => ({ type: "add", text }))
      : computeLineDiff(
          oldText.replace(/\r\n/g, "\n").length === 0 ? [] : oldText.replace(/\r\n/g, "\n").split("\n"),
          newLines,
        );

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
        lines.push(...block.text.replace(/\r\n/g, "\n").split("\n"));
      } else if (block.type === "resource_link") {
        lines.push(block.name || block.uri);
      } else if (block.type === "image") {
        lines.push(`[image: ${block.mimeType}]`);
      } else if (block.type === "audio") {
        lines.push(`[audio: ${block.mimeType}]`);
      } else if (block.type === "resource") {
        const res = block.resource;
        if ("text" in res && typeof res.text === "string") {
          lines.push(...res.text.replace(/\r\n/g, "\n").split("\n"));
        } else {
          lines.push(`[resource: ${res.uri}]`);
        }
      }
    } else if (item.type === "terminal") {
      lines.push(`[terminal: ${item.terminalId}]`);
    } else if (item.type === "session") {
      lines.push(`[session: ${item.sessionId}]`);
    }
  }
  return lines;
}

function extractRawOutputLines(rawOutput: unknown): string[] {
  if (rawOutput == null) return [];
  if (typeof rawOutput === "string") {
    return rawOutput.replace(/\r\n/g, "\n").split("\n");
  }
  try {
    return JSON.stringify(rawOutput, null, 2).split("\n");
  } catch {
    return [String(rawOutput)];
  }
}

/**
 * Render a compact `pi-look` tool call line plus optional inline diff, failure tail,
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

  const metaParts = [glyphStyled];
  if (elapsed && (tool.finishedAt != null || Date.now() - tool.startedAt >= 100)) {
    metaParts.push(theme.dim(elapsed));
  }
  const sep = theme.dim(" · ");
  const prefix = theme.dim(`${expanded ? "▾" : "▸"} ${verb}`);
  const rightSuffix = `${sep}${metaParts.join(sep)}`;
  const leftReserved = visibleWidth(prefix) + visibleWidth(sep) + visibleWidth(rightSuffix);
  const targetWidth = Math.max(0, width - leftReserved);

  let headerLine: string;
  if (targetWidth >= 4 && target.length > 0) {
    const fittedTarget =
      visibleWidth(target) > targetWidth ? truncateToWidth(target, targetWidth, "…") : target;
    headerLine = `${prefix}${sep}${theme.muted(fittedTarget)}${rightSuffix}`;
  } else {
    headerLine = `${prefix}${rightSuffix}`;
  }

  const lines: string[] = [clampLine(headerLine, width)];

  const diffItems = tool.content.filter(
    (item): item is Extract<ToolCallContent, { type: "diff" }> => item.type === "diff",
  );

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

  // Details: always show tail on failure; otherwise only show when expanded.
  const isFailed = tool.status === "failed";
  if (isFailed || expanded) {
    let textLines = extractTextFromContent(tool.content);
    if (textLines.length === 0 && tool.rawOutput != null) {
      textLines = extractRawOutputLines(tool.rawOutput);
    }
    // Trim leading/trailing blank lines for cleanliness
    while (textLines.length > 0 && textLines[0].trim() === "") textLines.shift();
    while (textLines.length > 0 && textLines[textLines.length - 1].trim() === "") textLines.pop();

    if (textLines.length > 0) {
      const styleLine = isFailed ? theme.error : theme.dim;
      if (isFailed && !expanded) {
        const tail = textLines.slice(-4);
        if (textLines.length > 4) {
          lines.push(clampLine(theme.dim(`  … (${textLines.length - 4} earlier lines)`), width));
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
  switch (kind) {
    case "allow_once":
      return theme.success("allow");
    case "allow_always":
      return theme.success("always");
    case "reject_once":
      return theme.error("deny");
    case "reject_always":
      return theme.error("never");
    default:
      return theme.dim(kind);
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
): string[] {
  if (width <= 0) return [];
  const innerWidth = Math.max(10, width - 4);
  const lines: string[] = [];

  const borderChar = "─";
  const topLabel = req.kind ? ` Permission (${req.kind}) ` : " Permission ";
  const remTop = Math.max(0, width - visibleWidth(topLabel) - 2);
  lines.push(
    clampLine(
      `${theme.border("╭")}${theme.warning(theme.bold(topLabel))}${theme.border(borderChar.repeat(remTop))}${theme.border("╮")}`,
      width,
    ),
  );

  const boxRow = (content: string): string => {
    const fitted = clampLine(content, innerWidth);
    const pad = Math.max(0, innerWidth - visibleWidth(fitted));
    return clampLine(
      `${theme.border("│")} ${fitted}${" ".repeat(pad)} ${theme.border("│")}`,
      width,
    );
  };

  lines.push(boxRow(theme.bold(cleanSingleLine(req.title))));

  if (req.locations && req.locations.length > 0) {
    const loc = req.locations[0];
    const lineSuffix = loc.line != null ? `:${loc.line}` : "";
    lines.push(boxRow(theme.dim(`${shortenPath(loc.path)}${lineSuffix}`)));
  }

  const clampedIdx =
    req.options.length > 0 ? Math.max(0, Math.min(selectedIndex, req.options.length - 1)) : 0;

  for (let i = 0; i < req.options.length; i++) {
    const opt = req.options[i];
    const active = i === clampedIdx;
    const pointer = active ? theme.accent("▸") : " ";
    const num = theme.dim(`${i + 1}.`);
    const label = active ? theme.bold(theme.accent(opt.name)) : theme.text(opt.name);
    const tag = theme.dim("[") + optionTag(opt.kind, theme) + theme.dim("]");
    lines.push(boxRow(`${pointer} ${num} ${label} ${tag}`));
  }

  lines.push(
    boxRow(theme.dim("↑/↓ select · Enter confirm · y allow · n deny · a always · Esc cancel")),
  );

  const bottomRule = borderChar.repeat(Math.max(0, width - 2));
  lines.push(clampLine(theme.border(`╰${bottomRule}╯`), width));

  return lines;
}
