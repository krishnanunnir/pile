import {
  fuzzyFilter,
  sanitizeControl,
  truncateToWidth,
  visibleWidth,
} from "./ansi.js";
import type { Component } from "./engine.js";
import { InputDecoder, matchesKey } from "./keys.js";
import type { ThemeFns } from "../types.js";

export interface DropdownItem {
  id: string;
  label: string;
  description?: string;
  meta?: string;
  group?: string;
  active?: boolean;
  disabled?: boolean;
  keywords?: string;
}

export interface DropdownOptions {
  title: string;
  items: DropdownItem[];
  placeholder?: string;
  maxVisible?: number;
  searchable?: boolean;
  emptyText?: string;
  onSelect: (item: DropdownItem) => void;
  onCancel: () => void;
  onHighlight?: (item: DropdownItem | undefined) => void;
}

interface IndexedEntry {
  item: DropdownItem;
  label: string;
  description: string;
  meta: string;
  group: string;
  fuzzyText: string;
  descLower: string;
  metaLower: string;
}

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/;
const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;
const WHITESPACE_RE = /\s/u;
const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function sanitizeSingleLine(value: string): string {
  return sanitizeControl(value, { multiline: false });
}

function segmentGraphemes(str: string): Array<{ segment: string; index: number }> {
  const out: Array<{ segment: string; index: number }> = [];
  for (const seg of graphemeSegmenter.segment(str)) {
    out.push({ segment: seg.segment, index: seg.index });
  }
  return out;
}

function deleteLastGrapheme(str: string): string {
  if (!str) return "";
  const segs = segmentGraphemes(str);
  if (segs.length <= 1) return "";
  return str.slice(0, segs[segs.length - 1].index);
}

function deleteLastWord(str: string): string {
  if (!str) return "";
  const segs = segmentGraphemes(str);
  let i = segs.length;
  while (i > 0 && WHITESPACE_RE.test(segs[i - 1].segment)) {
    i--;
  }
  if (i === 0) return "";
  const targetIsWord = WORD_CHAR_RE.test(segs[i - 1].segment);
  while (i > 0) {
    const ch = segs[i - 1].segment;
    if (WHITESPACE_RE.test(ch)) break;
    if (WORD_CHAR_RE.test(ch) !== targetIsWord) break;
    i--;
  }
  return str.slice(0, segs[i].index);
}

function buildEntry(item: DropdownItem): IndexedEntry {
  const label = sanitizeSingleLine(item.label);
  const description = item.description ? sanitizeSingleLine(item.description) : "";
  const meta = item.meta ? sanitizeSingleLine(item.meta) : "";
  const group = item.group ? sanitizeSingleLine(item.group) : "";
  const keywords = item.keywords ? sanitizeSingleLine(item.keywords) : "";
  const fuzzyText = [label, keywords].filter(Boolean).join(" ");
  return {
    item,
    label,
    description,
    meta,
    group,
    fuzzyText,
    descLower: description.toLowerCase(),
    metaLower: meta.toLowerCase(),
  };
}

function extractBracketedPaste(data: string): string | null {
  if (!data.startsWith(PASTE_START)) return null;
  const endIdx = data.indexOf(PASTE_END, PASTE_START.length);
  const raw =
    endIdx === -1
      ? data.slice(PASTE_START.length)
      : data.slice(PASTE_START.length, endIdx);
  return sanitizeSingleLine(raw);
}

function extractPrintableText(data: string): string {
  if (!data) return "";

  const pasted = extractBracketedPaste(data);
  if (pasted !== null) return pasted;

  // Handle Kitty CSI u / modifyOtherKeys printable key sequences cleanly.
  if (data.startsWith("\x1b[") && (data.endsWith("u") || data.endsWith("~"))) {
    const decoder = new InputDecoder({ escTimeoutMs: 0 });
    try {
      const events = [...decoder.push(data), ...decoder.flush()];
      let out = "";
      for (const ev of events) {
        if (ev.type === "paste") {
          out += sanitizeSingleLine(ev.text);
        } else if (ev.text !== undefined && !ev.ctrl && !ev.alt) {
          out += ev.text;
        }
      }
      return out;
    } finally {
      decoder.dispose();
    }
  }

  if (data.includes("\x1b") || data.includes("\x9b")) return "";
  if (CONTROL_CHAR_RE.test(data)) return "";
  return data;
}

export class DropdownPicker implements Component {
  private readonly themeSource: ThemeFns | (() => ThemeFns);
  private readonly options: DropdownOptions;
  private readonly title: string;
  private readonly placeholder: string;
  private readonly maxVisible: number;
  private readonly searchable: boolean;
  private readonly emptyText: string;

  private entries: IndexedEntry[] = [];
  private filtered: IndexedEntry[] = [];
  private query = "";
  private selectedIndex = -1;
  private scrollOffset = 0;
  private lastHighlightedId: string | undefined;

  constructor(theme: ThemeFns | (() => ThemeFns), options: DropdownOptions) {
    this.themeSource = theme;
    this.options = options;
    this.title = sanitizeSingleLine(options.title);
    this.placeholder = sanitizeSingleLine(options.placeholder ?? "Type to filter…");
    this.maxVisible = Math.max(1, Math.floor(options.maxVisible ?? 8));
    this.searchable = options.searchable ?? true;
    this.emptyText = sanitizeSingleLine(options.emptyText ?? "No matching items");

    this.setItems(options.items);
  }

  private getTheme(): ThemeFns {
    return typeof this.themeSource === "function" ? this.themeSource() : this.themeSource;
  }

  setItems(items: DropdownItem[]): void {
    const prevId = this.getSelected()?.id;
    this.entries = items.map(buildEntry);
    this.applyFilter(prevId, true);
    this.lastHighlightedId = this.getSelected()?.id;
  }

  getQuery(): string {
    return this.query;
  }

  setQuery(q: string): void {
    const next = sanitizeSingleLine(q);
    if (next === this.query) return;
    this.query = next;
    this.applyFilter(undefined, next.trim().length === 0);
    this.notifyHighlightIfChanged();
  }

  getSelected(): DropdownItem | undefined {
    const entry = this.filtered[this.selectedIndex];
    if (!entry || entry.item.disabled) return undefined;
    return entry.item;
  }

  invalidate(): void {
    // Rendering is stateless relative to cached buffers so live theme getters update immediately.
  }

  handleInput(data: string): void {
    if (!data) return;

    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
      this.options.onCancel();
      return;
    }

    if (matchesKey(data, "enter") || data === "\n") {
      const selected = this.getSelected();
      if (selected) {
        this.options.onSelect(selected);
      }
      return;
    }

    if (matchesKey(data, "up")) {
      this.moveBy(-1);
      return;
    }

    if (matchesKey(data, "down")) {
      this.moveBy(1);
      return;
    }

    if (matchesKey(data, "home")) {
      this.jumpToEdge("start");
      return;
    }

    if (matchesKey(data, "end")) {
      this.jumpToEdge("end");
      return;
    }

    if (matchesKey(data, "pageUp")) {
      this.movePage(-1);
      return;
    }

    if (matchesKey(data, "pageDown")) {
      this.movePage(1);
      return;
    }

    if (!this.searchable) {
      if (data.length === 1 && data >= "1" && data <= "9") {
        this.quickSelect(Number(data));
      }
      return;
    }

    if (matchesKey(data, "ctrl+u")) {
      if (this.query.length > 0) {
        this.setQuery("");
      }
      return;
    }

    if (matchesKey(data, "ctrl+w") || matchesKey(data, "alt+backspace")) {
      const next = deleteLastWord(this.query);
      if (next !== this.query) {
        this.setQuery(next);
      }
      return;
    }

    if (matchesKey(data, "backspace")) {
      const next = deleteLastGrapheme(this.query);
      if (next !== this.query) {
        this.setQuery(next);
      }
      return;
    }

    const printable = extractPrintableText(data);
    if (printable) {
      this.setQuery(this.query + printable);
    }
  }

  render(width: number): string[] {
    const safeWidth = Number.isFinite(width) ? Math.min(Math.floor(width), 120) : 0;
    if (safeWidth <= 0) return [];

    const theme = this.getTheme();
    if (safeWidth < 4) {
      return [truncateToWidth(theme.border("─".repeat(safeWidth)), safeWidth, "")];
    }

    const innerWidth = safeWidth - 2;
    const lines: string[] = [];

    lines.push(this.renderTopBorder(theme, safeWidth, innerWidth));

    if (this.searchable) {
      lines.push(this.renderSearchRow(theme, innerWidth));
      lines.push(this.renderDivider(theme, innerWidth));
    }

    const isFiltering = this.query.trim().length > 0;
    const totalFiltered = this.filtered.length;

    if (totalFiltered === 0) {
      lines.push(this.renderEmptyRow(theme, innerWidth));
    } else {
      this.ensureScroll();
      const hasAnyActive = this.filtered.some((e) => e.item.active);
      const showDigits = !this.searchable && innerWidth >= 24;
      const maxFilteredLabelW = this.filtered.reduce(
        (m, e) => (e.description ? Math.max(m, visibleWidth(e.label)) : m),
        0,
      );

      type BodySlot =
        | { kind: "header"; group: string }
        | { kind: "item"; index: number };

      const slots: BodySlot[] = [];
      let lastGroup: string | undefined;
      for (let i = 0; i < totalFiltered; i++) {
        const entry = this.filtered[i];
        if (!isFiltering && entry.group && entry.group !== lastGroup) {
          slots.push({ kind: "header", group: entry.group });
        }
        if (!isFiltering) {
          lastGroup = entry.group || undefined;
        }
        slots.push({ kind: "item", index: i });
      }

      const bodyHeight = Math.max(1, this.maxVisible);
      let winStart = 0;
      let winEnd = slots.length;

      if (slots.length > bodyHeight) {
        const selectedSlotIdx = Math.max(
          0,
          slots.findIndex((s) => s.kind === "item" && s.index === this.selectedIndex),
        );
        if (bodyHeight === 1) {
          winStart = selectedSlotIdx;
          winEnd = selectedSlotIdx + 1;
        } else if (bodyHeight === 2) {
          if (selectedSlotIdx === 0) {
            winStart = 0;
            winEnd = 1;
          } else {
            winStart = selectedSlotIdx;
            winEnd = selectedSlotIdx + 1;
          }
        } else {
          const anchorSlotIdx = slots.findIndex(
            (s) => s.kind === "item" && s.index === this.scrollOffset,
          );
          let s = anchorSlotIdx >= 0 ? anchorSlotIdx : 0;
          if (s > 0 && slots[s - 1]?.kind === "header") {
            s -= 1;
          }

          const computeEnd = (start: number): { s: number; e: number } => {
            if (start <= 0) {
              return { s: 0, e: bodyHeight - 1 };
            }
            const maxStart = slots.length - (bodyHeight - 1);
            if (start >= maxStart) {
              return { s: maxStart, e: slots.length };
            }
            return { s: start, e: start + (bodyHeight - 2) };
          };

          let win = computeEnd(s);
          if (selectedSlotIdx < win.s) {
            s = selectedSlotIdx;
            if (s > 0 && slots[s - 1]?.kind === "header") {
              s -= 1;
            }
            win = computeEnd(s);
            if (selectedSlotIdx >= win.e) {
              win = computeEnd(selectedSlotIdx);
            }
          } else if (selectedSlotIdx >= win.e) {
            const needTop = selectedSlotIdx - (bodyHeight - 3);
            win = computeEnd(Math.max(1, needTop));
            while (selectedSlotIdx >= win.e && win.s < slots.length - 1) {
              win = computeEnd(win.s + 1);
            }
          }
          winStart = win.s;
          winEnd = win.e;
        }
      }

      const showTopHint = slots.length > bodyHeight && bodyHeight >= 2 && winStart > 0;
      const showBottomHint =
        slots.length > bodyHeight &&
        (bodyHeight >= 3 ? winEnd < slots.length : bodyHeight === 2 && !showTopHint && winEnd < slots.length);

      let itemsAbove = 0;
      if (showTopHint) {
        for (let k = 0; k < winStart; k++) {
          if (slots[k].kind === "item") itemsAbove++;
        }
        lines.push(this.renderScrollHint(theme, innerWidth, `↑ ${itemsAbove} more`));
      }

      let digitCounter = 0;
      for (let k = winStart; k < winEnd; k++) {
        const slot = slots[k];
        if (slot.kind === "header") {
          lines.push(this.renderGroupHeader(theme, innerWidth, slot.group));
          continue;
        }
        const entry = this.filtered[slot.index];
        let digitLabel: string | undefined;
        if (showDigits && !entry.item.disabled) {
          digitCounter++;
          if (digitCounter <= 9) {
            digitLabel = String(digitCounter);
          }
        }
        lines.push(
          this.renderItemRow(theme, innerWidth, entry, slot.index === this.selectedIndex, {
            hasAnyActive,
            showDigits,
            digitLabel,
            maxFilteredLabelW,
          }),
        );
      }

      if (showBottomHint) {
        let itemsBelow = 0;
        for (let k = winEnd; k < slots.length; k++) {
          if (slots[k].kind === "item") itemsBelow++;
        }
        lines.push(this.renderScrollHint(theme, innerWidth, `↓ ${itemsBelow} more`));
      }
    }

    lines.push(this.renderBottomBorder(theme, innerWidth));

    return lines.map((line) =>
      visibleWidth(line) > safeWidth ? truncateToWidth(line, safeWidth, "") : line,
    );
  }

  private applyFilter(preferredId: string | undefined, preferActive: boolean): void {
    const trimmed = this.query.trim();
    if (!trimmed) {
      this.filtered = [...this.entries];
    } else {
      const fuzzyMatches = fuzzyFilter(this.entries, trimmed, (e) => e.fuzzyText);
      const matchedSet = new Set(fuzzyMatches);
      const qLower = trimmed.toLowerCase();
      const subMatches = this.entries.filter(
        (e) =>
          !matchedSet.has(e) &&
          (e.descLower.includes(qLower) || e.metaLower.includes(qLower)),
      );
      this.filtered = [...fuzzyMatches, ...subMatches];
    }

    if (this.filtered.length === 0) {
      this.selectedIndex = -1;
      this.scrollOffset = 0;
      return;
    }

    let nextIdx = -1;
    if (preferredId !== undefined) {
      nextIdx = this.filtered.findIndex(
        (e) => e.item.id === preferredId && !e.item.disabled,
      );
    }
    if (nextIdx === -1 && preferActive) {
      nextIdx = this.filtered.findIndex((e) => e.item.active && !e.item.disabled);
    }
    if (nextIdx === -1) {
      nextIdx = this.filtered.findIndex((e) => !e.item.disabled);
    }

    this.selectedIndex = nextIdx;
    this.ensureScroll();
  }

  private ensureScroll(): void {
    const len = this.filtered.length;
    const maxOffset = Math.max(0, len - this.maxVisible);
    if (len === 0 || this.selectedIndex < 0) {
      this.scrollOffset = 0;
      return;
    }
    if (this.selectedIndex < this.scrollOffset) {
      this.scrollOffset = this.selectedIndex;
    } else if (this.selectedIndex >= this.scrollOffset + this.maxVisible) {
      this.scrollOffset = this.selectedIndex - this.maxVisible + 1;
    }
    if (this.scrollOffset < 0) this.scrollOffset = 0;
    if (this.scrollOffset > maxOffset) this.scrollOffset = maxOffset;
  }

  private notifyHighlightIfChanged(): void {
    const cur = this.getSelected();
    const curId = cur?.id;
    if (curId === this.lastHighlightedId) return;
    this.lastHighlightedId = curId;
    this.options.onHighlight?.(cur);
  }

  private findFirstEnabled(): number {
    return this.filtered.findIndex((e) => !e.item.disabled);
  }

  private findLastEnabled(): number {
    for (let i = this.filtered.length - 1; i >= 0; i--) {
      if (!this.filtered[i].item.disabled) return i;
    }
    return -1;
  }

  private moveBy(delta: 1 | -1): void {
    const len = this.filtered.length;
    if (len === 0) return;

    let idx = this.selectedIndex;
    if (idx < 0 || idx >= len) {
      idx = delta > 0 ? -1 : len;
    }

    for (let step = 0; step < len; step++) {
      idx = (idx + delta + len) % len;
      if (!this.filtered[idx].item.disabled) {
        this.selectedIndex = idx;
        this.ensureScroll();
        this.notifyHighlightIfChanged();
        return;
      }
    }
  }

  private jumpToEdge(edge: "start" | "end"): void {
    const idx = edge === "start" ? this.findFirstEnabled() : this.findLastEnabled();
    if (idx === -1) return;
    this.selectedIndex = idx;
    this.ensureScroll();
    this.notifyHighlightIfChanged();
  }

  private movePage(direction: 1 | -1): void {
    const len = this.filtered.length;
    if (len === 0) return;
    if (this.selectedIndex < 0) {
      this.jumpToEdge(direction > 0 ? "start" : "end");
      return;
    }

    const rawTarget =
      direction > 0
        ? Math.min(len - 1, this.selectedIndex + this.maxVisible)
        : Math.max(0, this.selectedIndex - this.maxVisible);

    let nextIdx = -1;
    if (direction > 0) {
      for (let i = rawTarget; i < len; i++) {
        if (!this.filtered[i].item.disabled) {
          nextIdx = i;
          break;
        }
      }
      if (nextIdx === -1) {
        for (let i = rawTarget - 1; i > this.selectedIndex; i--) {
          if (!this.filtered[i].item.disabled) {
            nextIdx = i;
            break;
          }
        }
      }
    } else {
      for (let i = rawTarget; i >= 0; i--) {
        if (!this.filtered[i].item.disabled) {
          nextIdx = i;
          break;
        }
      }
      if (nextIdx === -1) {
        for (let i = rawTarget + 1; i < this.selectedIndex; i++) {
          if (!this.filtered[i].item.disabled) {
            nextIdx = i;
            break;
          }
        }
      }
    }

    if (nextIdx !== -1 && nextIdx !== this.selectedIndex) {
      this.selectedIndex = nextIdx;
      this.ensureScroll();
      this.notifyHighlightIfChanged();
    }
  }

  private quickSelect(digit: number): void {
    if (digit < 1 || digit > 9 || this.filtered.length === 0) return;
    this.ensureScroll();
    const start = this.scrollOffset;
    const end = Math.min(this.filtered.length, start + this.maxVisible);
    let count = 0;
    for (let i = start; i < end; i++) {
      const entry = this.filtered[i];
      if (entry.item.disabled) continue;
      count++;
      if (count === digit) {
        this.selectedIndex = i;
        this.ensureScroll();
        this.notifyHighlightIfChanged();
        this.options.onSelect(entry.item);
        return;
      }
    }
  }

  private wrapBoxRow(theme: ThemeFns, innerWidth: number, content: string): string {
    const clamped =
      visibleWidth(content) > innerWidth
        ? truncateToWidth(content, innerWidth, "…")
        : content;
    const pad = Math.max(0, innerWidth - visibleWidth(clamped));
    return `${theme.border("│")}${clamped}${" ".repeat(pad)}${theme.border("│")}`;
  }

  private renderTopBorder(theme: ThemeFns, safeWidth: number, innerWidth: number): string {
    const countText = `${this.filtered.length}/${this.entries.length}`;
    const countToken = ` ${countText} `;
    const countWidth = visibleWidth(countToken);

    // Full layout: ╭─ <title> ─...─ <N/total> ─╮
    const minLead = 1; // "─" before title
    const minTail = 1; // "─" after counter
    const minMid = 1; // "─" between title and counter

    const canShowCounter =
      innerWidth >= minLead + 2 + 1 + minMid + countWidth + minTail;
    const canShowTitle = innerWidth >= 4;

    if (!canShowTitle) {
      return `${theme.border("╭" + "─".repeat(Math.max(0, safeWidth - 2)) + "╮")}`;
    }

    if (canShowCounter) {
      const maxTitleWidth = Math.max(
        1,
        innerWidth - (minLead + 2 + minMid + countWidth + minTail),
      );
      const safeTitle = truncateToWidth(this.title, maxTitleWidth, "…");
      const titleToken = ` ${safeTitle} `;
      const used = minLead + visibleWidth(titleToken) + countWidth + minTail;
      const fillCount = Math.max(minMid, innerWidth - used);
      return (
        theme.border("╭─") +
        theme.bold(theme.text(titleToken)) +
        theme.border("─".repeat(fillCount)) +
        theme.dim(countToken) +
        theme.border("─╮")
      );
    }

    const maxTitleWidth = Math.max(1, innerWidth - 4);
    const safeTitle = truncateToWidth(this.title, maxTitleWidth, "…");
    const titleToken = ` ${safeTitle} `;
    const fillCount = Math.max(0, innerWidth - (1 + visibleWidth(titleToken)));
    return (
      theme.border("╭─") +
      theme.bold(theme.text(titleToken)) +
      theme.border("─".repeat(fillCount) + "╮")
    );
  }

  private renderDivider(theme: ThemeFns, innerWidth: number): string {
    return theme.border(`├${"─".repeat(innerWidth)}┤`);
  }

  private renderSearchRow(theme: ThemeFns, innerWidth: number): string {
    // Inner layout: " › <query>█ " or " › <placeholder> "
    const usable = Math.max(0, innerWidth - 2);
    if (usable === 0) {
      return this.wrapBoxRow(theme, innerWidth, "");
    }

    const promptStr = "› ";
    const promptW = visibleWidth(promptStr);
    if (usable <= promptW) {
      return this.wrapBoxRow(theme, innerWidth, ` ${theme.accent(truncateToWidth("›", usable, ""))}`);
    }

    const fieldWidth = usable - promptW;
    let body: string;
    if (!this.query) {
      const ph = truncateToWidth(this.placeholder, fieldWidth, "…");
      body = theme.dim(ph);
    } else {
      const cursorWidth = 1;
      const maxQueryWidth = Math.max(0, fieldWidth - cursorWidth);
      const shownQuery =
        visibleWidth(this.query) > maxQueryWidth
          ? this.sliceEndToWidth(this.query, maxQueryWidth)
          : this.query;
      body = `${theme.text(shownQuery)}${theme.accent("█")}`;
    }

    return this.wrapBoxRow(theme, innerWidth, ` ${theme.accent(promptStr)}${body}`);
  }

  private sliceEndToWidth(str: string, maxWidth: number): string {
    if (maxWidth <= 0) return "";
    if (maxWidth === 1) return "…";
    const segs = segmentGraphemes(str);
    let used = 1; // leading ellipsis
    const kept: string[] = [];
    for (let i = segs.length - 1; i >= 0; i--) {
      const w = visibleWidth(segs[i].segment);
      if (used + w > maxWidth) break;
      kept.push(segs[i].segment);
      used += w;
    }
    kept.reverse();
    return `…${kept.join("")}`;
  }

  private renderEmptyRow(theme: ThemeFns, innerWidth: number): string {
    const usable = Math.max(0, innerWidth - 4);
    if (usable === 0) return this.wrapBoxRow(theme, innerWidth, "");
    const text = truncateToWidth(this.emptyText, usable, "…");
    return this.wrapBoxRow(theme, innerWidth, `   ${theme.dim(text)}`);
  }

  private renderScrollHint(theme: ThemeFns, innerWidth: number, label: string): string {
    const usable = Math.max(0, innerWidth - 4);
    if (usable === 0) return this.wrapBoxRow(theme, innerWidth, "");
    const text = truncateToWidth(label, usable, "…");
    return this.wrapBoxRow(theme, innerWidth, `   ${theme.dim(text)}`);
  }

  private renderGroupHeader(theme: ThemeFns, innerWidth: number, group: string): string {
    const usable = Math.max(0, innerWidth - 2);
    if (usable === 0) return this.wrapBoxRow(theme, innerWidth, "");
    const text = truncateToWidth(group, usable, "…");
    return this.wrapBoxRow(theme, innerWidth, ` ${theme.muted(theme.bold(text))}`);
  }

  private renderItemRow(
    theme: ThemeFns,
    innerWidth: number,
    entry: IndexedEntry,
    isSelected: boolean,
    opts: {
      hasAnyActive: boolean;
      showDigits: boolean;
      digitLabel?: string;
      maxFilteredLabelW?: number;
    },
  ): string {
    const padX = innerWidth >= 6 ? 1 : 0;
    const contentWidth = Math.max(0, innerWidth - padX * 2);
    if (contentWidth === 0) {
      return this.wrapBoxRow(theme, innerWidth, "");
    }

    const leftPad = " ".repeat(padX);
    const rightPad = " ".repeat(padX);

    const cursorPrefix = entry.item.disabled
      ? `${theme.dim("×")} `
      : isSelected
        ? `${theme.accent("▸")} `
        : "  ";
    const digitPrefix = opts.showDigits
      ? opts.digitLabel
        ? `${theme.dim(opts.digitLabel)} `
        : "  "
      : "";
    const bulletPrefix = opts.hasAnyActive
      ? entry.item.active
        ? `${entry.item.disabled ? theme.dim("●") : theme.success("●")} `
        : "  "
      : "";

    const prefixStr = `${cursorPrefix}${digitPrefix}${bulletPrefix}`;
    const prefixWidth = visibleWidth(prefixStr);
    const avail = Math.max(0, contentWidth - prefixWidth);

    if (avail === 0) {
      return this.wrapBoxRow(theme, innerWidth, `${leftPad}${truncateToWidth(prefixStr, contentWidth, "")}${rightPad}`);
    }

    const disabled = Boolean(entry.item.disabled);
    const styleLabel = (s: string): string => {
      if (disabled) return theme.dim(s);
      if (isSelected) return theme.bold(theme.text(s));
      return theme.text(s);
    };

    let metaText = "";
    let metaWidth = 0;
    if (entry.meta) {
      const rawMetaW = visibleWidth(entry.meta);
      const maxMetaW = Math.floor(avail * 0.4);
      if (avail - 6 >= 4 && maxMetaW >= 2) {
        if (rawMetaW <= maxMetaW) {
          metaText = entry.meta;
          metaWidth = rawMetaW;
        } else if (avail >= 20) {
          metaText = truncateToWidth(entry.meta, maxMetaW, "…");
          metaWidth = visibleWidth(metaText);
        }
      }
    }

    const leftBudget = metaWidth > 0 ? Math.max(0, avail - metaWidth - 2) : avail;
    const rawLabelW = visibleWidth(entry.label);

    let labelText = "";
    let descText = "";
    let leftWidth = 0;

    if (!entry.description) {
      labelText = truncateToWidth(entry.label, leftBudget, "…");
      leftWidth = visibleWidth(labelText);
    } else {
      const descColCap = Math.floor(avail * 0.4);
      const maxFilteredLabelW = opts.maxFilteredLabelW ?? rawLabelW;
      const targetLabelCol = Math.min(maxFilteredLabelW, descColCap);
      const alignedDescBudget = leftBudget - targetLabelCol - 2;
      if (targetLabelCol >= 1 && alignedDescBudget >= 4) {
        const clampedLabel = truncateToWidth(entry.label, targetLabelCol, "…");
        const clampedW = visibleWidth(clampedLabel);
        labelText = clampedLabel + " ".repeat(Math.max(0, targetLabelCol - clampedW));
        descText = truncateToWidth(entry.description, alignedDescBudget, "…");
        leftWidth = targetLabelCol + 2 + visibleWidth(descText);
      } else if (rawLabelW >= leftBudget) {
        labelText = truncateToWidth(entry.label, leftBudget, "…");
        leftWidth = visibleWidth(labelText);
      } else {
        labelText = entry.label;
        const labelW = rawLabelW;
        const descBudget = leftBudget - labelW - 2;
        if (descBudget >= 4) {
          descText = truncateToWidth(entry.description, descBudget, "…");
          leftWidth = labelW + 2 + visibleWidth(descText);
        } else {
          leftWidth = labelW;
        }
      }
    }

    const styledLeft = descText
      ? `${styleLabel(labelText)}  ${theme.dim(descText)}`
      : styleLabel(labelText);

    let rowBody: string;
    if (metaText) {
      const gap = Math.max(2, avail - leftWidth - metaWidth);
      rowBody = `${prefixStr}${styledLeft}${" ".repeat(gap)}${theme.dim(metaText)}`;
    } else {
      rowBody = `${prefixStr}${styledLeft}`;
    }

    return this.wrapBoxRow(theme, innerWidth, `${leftPad}${rowBody}${rightPad}`);
  }

  private renderBottomBorder(theme: ThemeFns, innerWidth: number): string {
    const hints = this.searchable
      ? ["↑/↓ · Enter select · Esc cancel", "↑/↓ · ↵ · Esc", "Esc"]
      : [
          "↑/↓ · 1-9 · Enter select · Esc cancel",
          "↑/↓ · Enter select · Esc cancel",
          "↑/↓ · ↵ · Esc",
          "Esc",
        ];

    const chosen = hints.find((h) => visibleWidth(h) + 4 <= innerWidth);
    if (!chosen) {
      return theme.border(`╰${"─".repeat(innerWidth)}╯`);
    }

    const hintToken = ` ${chosen} `;
    const fillCount = Math.max(0, innerWidth - 1 - visibleWidth(hintToken));
    return (
      theme.border("╰─") +
      theme.dim(hintToken) +
      theme.border(`${"─".repeat(fillCount)}╯`)
    );
  }
}
