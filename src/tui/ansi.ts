/**
 * Zero-dependency ANSI / terminal sequence utilities, Unicode grapheme display width,
 * ANSI-preserving wrap/truncate, and fuzzy matching for Pile.
 */

// 7-bit and 8-bit C1 CSI sequences: ESC [ params intermediates final, or 0x9B ...
const CSI_PATTERN = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g;

// OSC sequences: ESC ] ... (BEL | ST | C1 ST | newline | EOF), or C1 0x9D ...
// Exclude \n from body so unterminated sequences cannot swallow subsequent lines.
const OSC_PATTERN = /(?:\x1b\]|\x9d)[^\n]*?(?:\x07|\x1b\\|\x9c|(?=\n)|$)/g;

// DCS (P / 0x90), APC (_ / 0x9F), PM (^ / 0x9E), SOS (X / 0x98) string sequences.
// Exclude \n from body so unterminated sequences cannot swallow subsequent lines.
const STRING_SEQ_PATTERN = /(?:\x1b[P_^X]|[\x90\x9f\x9e\x98])[^\n]*?(?:\x1b\\|\x9c|(?=\n)|$)/g;

// Remaining 2-byte Fe escape sequences (ESC 0x40..0x5F).
const FE_ESC_PATTERN = /\x1b[@-Z\\-_]/g;

// Remaining C0 controls (except \t=0x09 and \n=0x0A), DEL (0x7F), and C1 controls (0x80..0x9F).
const CONTROL_EXCEPT_TAB_NL_PATTERN = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

// Single-pass tokenizer matching ANSI sequences (including unterminated trailing sequences at newline/EOF).
const ANSI_TOKEN_RE =
  /(\x1b\]8;[^;\x07\x1b\x9c\n]*;[^\x07\x1b\x9c\n]*(?:\x07|\x1b\\|\x9c|(?=\n)|$)|\x9d8;[^;\x07\x1b\x9c\n]*;[^\x07\x1b\x9c\n]*(?:\x07|\x1b\\|\x9c|(?=\n)|$)|(?:\x1b\[|\x9b)[0-?]*[ -/]*(?:[@-~]|$)|(?:\x1b\]|\x9d)[^\n]*?(?:\x07|\x1b\\|\x9c|(?=\n)|$)|(?:\x1b[P_^X]|[\x90\x9f\x9e\x98])[^\n]*?(?:\x1b\\|\x9c|(?=\n)|$)|\x1b[@-Z\\-_])/g;

// Bidi formatting/embedding/override/isolate characters (Trojan Source / spoofing).
const BIDI_OVERRIDE_PATTERN = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

const PRINTABLE_ASCII_RE = /^[\x20-\x7e]*$/;
const EMOJI_PRESENTATION_RE = /\p{Emoji_Presentation}/u;
const EXTENDED_PICTOGRAPHIC_RE = /\p{Extended_Pictographic}/u;
const ZERO_WIDTH_CODE_POINT_RE = /^[\p{Mn}\p{Me}\p{Cf}\p{Default_Ignorable_Code_Point}]$/u;

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * Strip terminal escape and control sequences while preserving `\n` and `\t`.
 * Uses explicit regexes rather than `util.stripVTControlCharacters`, which misses
 * APC/Kitty graphics, C1 OSC, and raw `\r`/`\b` on Node v26.
 */
export function stripTerminalSequences(input: string): string {
  if (!input) return "";
  return input
    .replace(OSC_PATTERN, "")
    .replace(STRING_SEQ_PATTERN, "")
    .replace(CSI_PATTERN, "")
    .replace(FE_ESC_PATTERN, "")
    .replace(CONTROL_EXCEPT_TAB_NL_PATTERN, "");
}

/**
 * Sanitize untrusted text for terminal display.
 * Normalizes `\r\n?` -> `\n`, strips terminal/control sequences, expands `\t`
 * (default width 2), and replaces `\n` with spaces when `multiline` is false.
 */
export function sanitizeControl(
  input: string,
  opts?: { multiline?: boolean; tabWidth?: number },
): string {
  if (!input) return "";
  const multiline = opts?.multiline ?? false;
  const tabWidth = Math.max(0, Math.floor(opts?.tabWidth ?? 2));
  let out = input.replace(/\r\n?/g, "\n");
  out = stripTerminalSequences(out).replace(BIDI_OVERRIDE_PATTERN, "");
  if (out.includes("\t")) {
    out = out.replace(/\t/g, " ".repeat(tabWidth));
  }
  if (!multiline) {
    out = out.replace(/\n+/g, " ");
  }
  return out;
}

function isRegionalIndicator(cp: number): boolean {
  return cp >= 0x1f1e6 && cp <= 0x1f1ff;
}

function isZeroWidthCodePoint(cp: number): boolean {
  // C0, DEL, C1
  if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) return true;
  // Common zero-width / formatting / selectors fast path
  if (
    cp === 0x200b ||
    cp === 0x200c ||
    cp === 0x200d ||
    cp === 0x2060 ||
    cp === 0xfeff ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0x1160 && cp <= 0x11ff) ||
    (cp >= 0x200e && cp <= 0x200f) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2061 && cp <= 0x206f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  ) {
    return true;
  }
  // Combining marks fast path
  if (cp >= 0x0300 && cp <= 0x036f) return true;
  if (cp === 0x20e3) return true;
  if (cp < 0x80) return false;
  return ZERO_WIDTH_CODE_POINT_RE.test(String.fromCodePoint(cp));
}

/**
 * Compact East Asian Width `W` / `F` lookup table.
 */
function isEastAsianWide(cp: number): boolean {
  if (cp < 0x1100) return false;
  return (
    (cp >= 0x1100 && cp <= 0x115f) || // Hangul Jamo init
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) || // CJK radicals, symbols, punctuation
    (cp >= 0x3040 && cp <= 0xa4cf) || // Kana, Bopomofo, CJK Unified Ext A & main, Yi
    (cp >= 0xac00 && cp <= 0xd7a3) || // Hangul Syllables
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK Compatibility Ideographs
    (cp >= 0xfe10 && cp <= 0xfe19) || // Vertical Forms
    (cp >= 0xfe30 && cp <= 0xfe6f) || // CJK Compatibility / Small Forms
    (cp >= 0xff01 && cp <= 0xff60) || // Fullwidth ASCII & symbols
    (cp >= 0xffe0 && cp <= 0xffe6) || // Fullwidth currency/signs
    (cp >= 0x16fe0 && cp <= 0x16fe4) ||
    (cp >= 0x16ff0 && cp <= 0x16ff1) ||
    (cp >= 0x17000 && cp <= 0x187f7) || // Tangut
    (cp >= 0x18800 && cp <= 0x18aff) || // Tangut Components
    (cp >= 0x1b000 && cp <= 0x1b122) ||
    cp === 0x1b132 ||
    (cp >= 0x1b150 && cp <= 0x1b152) ||
    cp === 0x1b155 ||
    (cp >= 0x1b164 && cp <= 0x1b167) ||
    (cp >= 0x1b170 && cp <= 0x1b2ff) || // Nüshu
    (cp >= 0x1f200 && cp <= 0x1f251) ||
    (cp >= 0x20000 && cp <= 0x2fffd) || // CJK Unified Ext B–F
    (cp >= 0x30000 && cp <= 0x3fffd) // CJK Unified Ext G–I
  );
}

function graphemeWidth(grapheme: string): number {
  if (!grapheme) return 0;
  // Fast path: single printable ASCII char
  if (grapheme.length === 1) {
    const code = grapheme.charCodeAt(0);
    if (code >= 0x20 && code <= 0x7e) return 1;
    if (code <= 0x1f || code === 0x7f) return 0;
  }

  let hasZWJ = false;
  let hasVS15 = false;
  let hasVS16 = false;
  let hasKeycap = false;
  let regionalCount = 0;
  let firstVisibleCp = -1;

  for (let i = 0; i < grapheme.length; ) {
    const cp = grapheme.codePointAt(i)!;
    i += cp > 0xffff ? 2 : 1;

    if (cp === 0x200d) {
      hasZWJ = true;
    } else if (cp === 0xfe0e) {
      hasVS15 = true;
    } else if (cp === 0xfe0f) {
      hasVS16 = true;
    } else if (cp === 0x20e3) {
      hasKeycap = true;
    } else if (isRegionalIndicator(cp)) {
      regionalCount++;
    }

    if (firstVisibleCp === -1 && !isZeroWidthCodePoint(cp)) {
      firstVisibleCp = cp;
    }
  }

  if (firstVisibleCp === -1) return 0;

  // Combining keycap sequences like 1️⃣, #️⃣
  if (hasKeycap) return 2;

  // Regional indicator flag pairs like 🇺🇸 (width 2) vs unpaired indicator like 🇺 (width 1)
  if (regionalCount >= 2) return 2;
  if (regionalCount === 1) return 1;

  // Explicit VS15 text presentation selector forces width 1 (e.g. ❤︎)
  if (hasVS15 && !hasVS16) return 1;

  // Explicit VS16 emoji presentation selector widens pictographic characters (e.g. ⚠️)
  if (hasVS16 && (EXTENDED_PICTOGRAPHIC_RE.test(grapheme) || EMOJI_PRESENTATION_RE.test(grapheme))) {
    return 2;
  }

  // Emoji ZWJ sequences (e.g. 👨‍👩‍👧‍👦)
  if (hasZWJ && (EMOJI_PRESENTATION_RE.test(grapheme) || EXTENDED_PICTOGRAPHIC_RE.test(grapheme))) {
    return 2;
  }

  // Default Emoji_Presentation characters (without VS15)
  if (EMOJI_PRESENTATION_RE.test(grapheme)) {
    return 2;
  }

  // Non-emoji path: sum widths of code points so Indic spacing marks (Mc),
  // conjunct consonants, Thai sara am (U+0E33), and halfwidth kana marks
  // (U+FF9E/U+FF9F) contribute >= 1 while Mn/Me/Cf/Default_Ignorable stay 0.
  let total = 0;
  for (let i = 0; i < grapheme.length; ) {
    const cp = grapheme.codePointAt(i)!;
    i += cp > 0xffff ? 2 : 1;
    if (isZeroWidthCodePoint(cp)) continue;
    if (cp === 0x0e33 || cp === 0xff9e || cp === 0xff9f) {
      total += 1;
      continue;
    }
    total += isEastAsianWide(cp) ? 2 : 1;
  }
  return total;
}

function segmentPlainWidth(segment: string): number {
  if (!segment) return 0;
  if (PRINTABLE_ASCII_RE.test(segment)) {
    return segment.length;
  }
  let width = 0;
  for (const { segment: grapheme } of graphemeSegmenter.segment(segment)) {
    width += graphemeWidth(grapheme);
  }
  return width;
}

/**
 * Compute visible terminal column width of a string, ignoring ANSI sequences
 * and properly accounting for grapheme clusters, East Asian Wide/Fullwidth, and Emoji.
 */
export function visibleWidth(str: string): number {
  if (!str) return 0;
  if (PRINTABLE_ASCII_RE.test(str)) {
    return str.length;
  }

  // Fast path when no escape/C1 introducers are present
  if (
    !str.includes("\x1b") &&
    !str.includes("\x9b") &&
    !str.includes("\x9d") &&
    !str.includes("\x90") &&
    !str.includes("\x9f") &&
    !str.includes("\x9e") &&
    !str.includes("\x98")
  ) {
    return segmentPlainWidth(str);
  }

  let width = 0;
  let lastIndex = 0;
  ANSI_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ANSI_TOKEN_RE.exec(str)) !== null) {
    if (match.index > lastIndex) {
      width += segmentPlainWidth(str.slice(lastIndex, match.index));
    }
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < str.length) {
    width += segmentPlainWidth(str.slice(lastIndex));
  }
  return width;
}

/**
 * Tracks active SGR attributes and OSC 8 hyperlink state so wrapped/truncated
 * lines close cleanly and never bleed styles or hyperlinks across lines.
 */
class AnsiStyleTracker {
  private boldOrDim: string | null = null;
  private italic: string | null = null;
  private underline: string | null = null;
  private blink: string | null = null;
  private inverse: string | null = null;
  private hidden: string | null = null;
  private strike: string | null = null;
  private overline: string | null = null;
  private fg: string | null = null;
  private bg: string | null = null;
  private underlineColor: string | null = null;
  private extras: string[] = [];
  private osc8Open: string | null = null;

  hasSgr(): boolean {
    return Boolean(
      this.boldOrDim ||
        this.italic ||
        this.underline ||
        this.blink ||
        this.inverse ||
        this.hidden ||
        this.strike ||
        this.overline ||
        this.fg ||
        this.bg ||
        this.underlineColor ||
        this.extras.length > 0,
    );
  }

  hasOsc8(): boolean {
    return this.osc8Open !== null;
  }

  hasAny(): boolean {
    return this.hasSgr() || this.hasOsc8();
  }

  clearSgr(): void {
    this.boldOrDim = null;
    this.italic = null;
    this.underline = null;
    this.blink = null;
    this.inverse = null;
    this.hidden = null;
    this.strike = null;
    this.overline = null;
    this.fg = null;
    this.bg = null;
    this.underlineColor = null;
    this.extras = [];
  }

  apply(seq: string): void {
    // Check OSC 8 hyperlink: ESC ] 8 ; params ; uri (BEL | ST | C1 ST)
    if (
      (seq.startsWith("\x1b]8;") || seq.startsWith("\x9d8;")) &&
      (seq.endsWith("\x07") || seq.endsWith("\x1b\\") || seq.endsWith("\x9c"))
    ) {
      const prefixLen = seq.startsWith("\x1b]8;") ? 4 : 3;
      const terminatorLen = seq.endsWith("\x1b\\") ? 2 : 1;
      const body = seq.slice(prefixLen, seq.length - terminatorLen);
      const semi = body.indexOf(";");
      const uri = semi >= 0 ? body.slice(semi + 1) : "";
      if (uri.length === 0) {
        this.osc8Open = null;
      } else {
        this.osc8Open = seq;
      }
      return;
    }

    // Check SGR: (ESC [ | 0x9B) params m
    const isCsi7 = seq.startsWith("\x1b[");
    const isCsi8 = seq.startsWith("\x9b");
    if ((!isCsi7 && !isCsi8) || !seq.endsWith("m")) {
      return;
    }

    const body = seq.slice(isCsi7 ? 2 : 1, -1);
    if (body === "" || body === "0") {
      this.clearSgr();
      return;
    }

    const parts = body.split(";");
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (part === "" || part === "0") {
        this.clearSgr();
        continue;
      }

      // Colon-separated subparameters (e.g. 4:3, 38:2::r:g:b, 58:5:n)
      if (part.includes(":")) {
        const base = Number(part.split(":")[0]);
        if (base === 4) {
          this.underline = part === "4:0" ? null : part;
        } else if (base === 38) {
          this.fg = part;
        } else if (base === 48) {
          this.bg = part;
        } else if (base === 58) {
          this.underlineColor = part;
        } else {
          this.extras.push(part);
        }
        continue;
      }

      const code = Number(part);
      if (!Number.isInteger(code)) {
        this.extras.push(part);
        continue;
      }

      if (code === 1 || code === 2) {
        this.boldOrDim = part;
      } else if (code === 22) {
        this.boldOrDim = null;
      } else if (code === 3) {
        this.italic = part;
      } else if (code === 23) {
        this.italic = null;
      } else if (code === 4) {
        this.underline = part;
      } else if (code === 24) {
        this.underline = null;
      } else if (code === 5 || code === 6) {
        this.blink = part;
      } else if (code === 25) {
        this.blink = null;
      } else if (code === 7) {
        this.inverse = part;
      } else if (code === 27) {
        this.inverse = null;
      } else if (code === 8) {
        this.hidden = part;
      } else if (code === 28) {
        this.hidden = null;
      } else if (code === 9) {
        this.strike = part;
      } else if (code === 29) {
        this.strike = null;
      } else if (code === 53) {
        this.overline = part;
      } else if (code === 55) {
        this.overline = null;
      } else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
        this.fg = part;
      } else if (code === 39) {
        this.fg = null;
      } else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) {
        this.bg = part;
      } else if (code === 49) {
        this.bg = null;
      } else if (code === 59) {
        this.underlineColor = null;
      } else if (code === 38 || code === 48 || code === 58) {
        const mode = Number(parts[i + 1]);
        let consumed = part;
        if (mode === 5 && i + 2 < parts.length) {
          consumed = `${part};${parts[i + 1]};${parts[i + 2]}`;
          i += 2;
        } else if (mode === 2 && parts[i + 2] === "" && i + 5 < parts.length) {
          consumed = `${part};${parts[i + 1]};${parts[i + 2]};${parts[i + 3]};${parts[i + 4]};${parts[i + 5]}`;
          i += 5;
        } else if (mode === 2 && i + 4 < parts.length) {
          consumed = `${part};${parts[i + 1]};${parts[i + 2]};${parts[i + 3]};${parts[i + 4]}`;
          i += 4;
        }
        if (code === 38) this.fg = consumed;
        else if (code === 48) this.bg = consumed;
        else this.underlineColor = consumed;
      } else {
        this.extras.push(part);
      }
    }
  }

  openSequence(): string {
    let out = "";
    const sgrCodes: string[] = [];
    if (this.boldOrDim) sgrCodes.push(this.boldOrDim);
    if (this.italic) sgrCodes.push(this.italic);
    if (this.underline) sgrCodes.push(this.underline);
    if (this.blink) sgrCodes.push(this.blink);
    if (this.inverse) sgrCodes.push(this.inverse);
    if (this.hidden) sgrCodes.push(this.hidden);
    if (this.strike) sgrCodes.push(this.strike);
    if (this.overline) sgrCodes.push(this.overline);
    if (this.fg) sgrCodes.push(this.fg);
    if (this.bg) sgrCodes.push(this.bg);
    if (this.underlineColor) sgrCodes.push(this.underlineColor);
    if (this.extras.length > 0) sgrCodes.push(...this.extras);
    if (sgrCodes.length > 0) {
      out += `\x1b[${sgrCodes.join(";")}m`;
    }
    if (this.osc8Open) {
      out += this.osc8Open;
    }
    return out;
  }

  closeSequence(): string {
    let out = "";
    if (this.osc8Open) out += "\x1b]8;;\x07";
    if (this.hasSgr()) out += "\x1b[0m";
    return out;
  }
}

type Token = { kind: "ansi"; value: string } | { kind: "text"; value: string; width: number };

function tokenizeAnsi(str: string): Token[] {
  const tokens: Token[] = [];
  ANSI_TOKEN_RE.lastIndex = 0;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  const pushPlain = (plain: string) => {
    if (!plain) return;
    if (PRINTABLE_ASCII_RE.test(plain)) {
      for (let i = 0; i < plain.length; i++) {
        tokens.push({ kind: "text", value: plain[i], width: 1 });
      }
      return;
    }
    for (const { segment } of graphemeSegmenter.segment(plain)) {
      tokens.push({ kind: "text", value: segment, width: graphemeWidth(segment) });
    }
  };

  while ((match = ANSI_TOKEN_RE.exec(str)) !== null) {
    if (match.index > lastIndex) {
      pushPlain(str.slice(lastIndex, match.index));
    }
    tokens.push({ kind: "ansi", value: match[0] });
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < str.length) {
    pushPlain(str.slice(lastIndex));
  }
  return tokens;
}

/**
 * Truncate a string to at most `maxWidth` visible columns while preserving ANSI
 * SGR sequences, closing open styles/hyperlinks, and never splitting a grapheme.
 */
export function truncateToWidth(str: string, maxWidth: number, ellipsis = "…"): string {
  const limit = Number.isFinite(maxWidth) ? Math.max(0, Math.floor(maxWidth)) : 0;
  if (limit === 0 || !str) return "";
  if (visibleWidth(str) <= limit) return str;

  const ellipsisWidth = visibleWidth(ellipsis);
  if (ellipsisWidth >= limit) {
    if (ellipsisWidth === limit) return ellipsis;
    let out = "";
    let used = 0;
    for (const { segment } of graphemeSegmenter.segment(ellipsis)) {
      const w = graphemeWidth(segment);
      if (used + w > limit) break;
      out += segment;
      used += w;
    }
    return out;
  }

  const budget = limit - ellipsisWidth;
  const tokens = tokenizeAnsi(str);
  const tracker = new AnsiStyleTracker();
  let out = "";
  let used = 0;
  let pendingAnsi: string[] = [];

  for (const tok of tokens) {
    if (tok.kind === "ansi") {
      pendingAnsi.push(tok.value);
      continue;
    }

    if (used + tok.width > budget) {
      break;
    }
    if (pendingAnsi.length > 0) {
      for (const seq of pendingAnsi) {
        out += seq;
        tracker.apply(seq);
      }
      pendingAnsi = [];
    }
    out += tok.value;
    used += tok.width;
  }

  // Close any open OSC 8 hyperlink before appending the ellipsis, and close SGR after.
  if (tracker.hasOsc8()) {
    out += "\x1b]8;;\x07";
  }
  out += ellipsis;
  if (tracker.hasSgr()) {
    out += "\x1b[0m";
  }
  return out;
}

function isWhitespaceGrapheme(value: string): boolean {
  return value === " " || value === "\t" || /^\s+$/.test(value);
}

/**
 * Word-wrap text containing ANSI SGR codes and OSC 8 hyperlinks so each line fits
 * within `Math.max(1, width)` visible columns. Hard `\n` breaks are preserved,
 * overlong words are broken on grapheme boundaries, and open styles/hyperlinks are
 * closed at line end and reopened on the following line.
 */
export function wrapTextWithAnsi(str: string, width: number): string[] {
  const maxWidth = Number.isFinite(width) ? Math.max(1, Math.floor(width)) : 1;
  if (str === "") return [""];

  const hardLines = str.replace(/\r\n?/g, "\n").split("\n");
  const result: string[] = [];
  const tracker = new AnsiStyleTracker();

  for (let h = 0; h < hardLines.length; h++) {
    const rawLine = hardLines[h];
    const tokens = tokenizeAnsi(rawLine);

    if (tokens.length === 0) {
      result.push("");
      continue;
    }

    // Group tokens into whitespace runs and non-whitespace words (keeping ANSI codes inline).
    type Unit = { isSpace: boolean; tokens: Token[]; width: number };
    const units: Unit[] = [];
    let current: Unit | null = null;
    let pendingPrefixAnsi: Token[] = [];

    for (const tok of tokens) {
      if (tok.kind === "ansi") {
        if (current) {
          current.tokens.push(tok);
        } else {
          pendingPrefixAnsi.push(tok);
        }
        continue;
      }

      const isSpace = isWhitespaceGrapheme(tok.value);
      const isCjkWide =
        !isSpace &&
        tok.width >= 2 &&
        isEastAsianWide(tok.value.codePointAt(0)!);
      if (isCjkWide) {
        current = { isSpace: false, tokens: [...pendingPrefixAnsi, tok], width: tok.width };
        pendingPrefixAnsi = [];
        units.push(current);
        current = null;
      } else if (!current || current.isSpace !== isSpace) {
        current = { isSpace, tokens: [...pendingPrefixAnsi, tok], width: tok.width };
        pendingPrefixAnsi = [];
        units.push(current);
      } else {
        current.tokens.push(tok);
        current.width += tok.width;
      }
    }

    if (pendingPrefixAnsi.length > 0) {
      if (current) {
        current.tokens.push(...pendingPrefixAnsi);
      } else {
        units.push({ isSpace: true, tokens: pendingPrefixAnsi, width: 0 });
      }
    }

    let line = "";
    let lineWidth = 0;
    let pendingSpace = "";
    let pendingSpaceWidth = 0;
    let pendingSpaceAnsi: Token[] = [];
    let lineHasContent = false;

    const ensureOpen = () => {
      if (!lineHasContent && line === "") {
        line = tracker.openSequence();
      }
    };

    const flushLine = () => {
      if (lineHasContent && tracker.hasAny()) {
        line += tracker.closeSequence();
      }
      result.push(line);
      line = "";
      lineWidth = 0;
      lineHasContent = false;
    };

    const emitTokens = (toks: Token[]) => {
      for (const tok of toks) {
        if (tok.kind === "ansi") {
          ensureOpen();
          line += tok.value;
          tracker.apply(tok.value);
          lineHasContent = true;
        } else {
          ensureOpen();
          line += tok.value;
          lineWidth += tok.width;
          lineHasContent = true;
        }
      }
    };

    const flushPendingSpace = () => {
      if (pendingSpace || pendingSpaceAnsi.length > 0) {
        ensureOpen();
        line += pendingSpace;
        lineWidth += pendingSpaceWidth;
        for (const a of pendingSpaceAnsi) {
          line += a.value;
          tracker.apply(a.value);
        }
        lineHasContent = true;
        pendingSpace = "";
        pendingSpaceWidth = 0;
        pendingSpaceAnsi = [];
      }
    };

    const discardPendingSpace = () => {
      for (const a of pendingSpaceAnsi) {
        tracker.apply(a.value);
      }
      pendingSpace = "";
      pendingSpaceWidth = 0;
      pendingSpaceAnsi = [];
    };

    for (const unit of units) {
      if (unit.isSpace) {
        if (unit.width === 0) {
          // Pure ANSI unit (no visible characters)
          emitTokens(unit.tokens);
          continue;
        }
        if (lineWidth === 0) {
          // Leading indentation: keep only what fits on the line
          for (const tok of unit.tokens) {
            if (tok.kind === "ansi") {
              emitTokens([tok]);
            } else if (lineWidth + tok.width <= maxWidth) {
              ensureOpen();
              line += tok.value;
              lineWidth += tok.width;
              lineHasContent = true;
            }
          }
        } else {
          for (const tok of unit.tokens) {
            if (tok.kind === "ansi") {
              pendingSpaceAnsi.push(tok);
            } else {
              pendingSpace += tok.value;
              pendingSpaceWidth += tok.width;
            }
          }
        }
        continue;
      }

      // Non-whitespace word
      if (lineWidth + pendingSpaceWidth + unit.width <= maxWidth) {
        flushPendingSpace();
        emitTokens(unit.tokens);
        continue;
      }

      // Word doesn't fit on current line
      if (lineWidth > 0) {
        flushLine();
      }
      discardPendingSpace();

      if (unit.width <= maxWidth) {
        emitTokens(unit.tokens);
      } else {
        // Break overlong word by grapheme
        for (const tok of unit.tokens) {
          if (tok.kind === "ansi") {
            ensureOpen();
            line += tok.value;
            tracker.apply(tok.value);
            lineHasContent = true;
            continue;
          }
          if (lineWidth > 0 && lineWidth + tok.width > maxWidth) {
            flushLine();
          }
          ensureOpen();
          line += tok.value;
          lineWidth += tok.width;
          lineHasContent = true;
        }
      }
    }

    if (lineHasContent || result.length === 0 || h < hardLines.length) {
      if (lineHasContent && tracker.hasAny()) {
        line += tracker.closeSequence();
      }
      result.push(line);
    }
    discardPendingSpace();
  }

  return result;
}

function isBoundaryChar(prev: string, curr: string): boolean {
  if (prev === "" || prev === "/" || prev === "\\" || prev === "_" || prev === "-" || prev === "." || prev === " ") {
    return true;
  }
  // camelCase transition: lowercase/digit -> uppercase
  return prev >= "a" && prev <= "z" && curr >= "A" && curr <= "Z";
}

function scoreCandidate(
  text: string,
  textLower: string,
  query: string,
  queryLower: string,
  startIdx: number,
  lastSlash: number,
): number | null {
  let qi = 0;
  let score = 0;
  let prevMatchIdx = -1;
  let consecutive = 0;
  let firstMatchIdx = -1;

  for (let ti = startIdx; ti < textLower.length && qi < queryLower.length; ti++) {
    if (textLower[ti] !== queryLower[qi]) continue;

    if (firstMatchIdx === -1) {
      firstMatchIdx = ti;
    }

    if (prevMatchIdx === ti - 1) {
      consecutive++;
      score -= 10 + Math.min(consecutive, 6) * 2;
    } else {
      consecutive = 0;
      if (prevMatchIdx !== -1) {
        const gap = ti - prevMatchIdx - 1;
        score += Math.min(gap * 2, 24);
      }
    }

    const prevChar = ti > 0 ? text[ti - 1] : "";
    if (isBoundaryChar(prevChar, text[ti])) {
      score -= 10;
    }

    if (lastSlash >= 0 && ti > lastSlash) {
      score -= 4;
    }

    if (text[ti] === query[qi]) {
      score -= 1;
    }

    prevMatchIdx = ti;
    qi++;
  }

  if (qi < queryLower.length) return null;

  // Penalize starting deep inside the string (relative to basename when path-like)
  const effectiveStart = lastSlash >= 0 && firstMatchIdx > lastSlash ? firstMatchIdx - lastSlash - 1 : firstMatchIdx;
  score += Math.min(effectiveStart * 0.5, 20);

  return score;
}

function fuzzyScore(text: string, query: string): number | null {
  const qLower = query.toLowerCase();
  const tLower = text.toLowerCase();
  if (qLower.length === 0) return 0;
  if (tLower.length < qLower.length) return null;

  const lastSlash = tLower.lastIndexOf("/");
  const baseName = lastSlash >= 0 ? tLower.slice(lastSlash + 1) : tLower;
  const firstChar = qLower[0];

  // Collect candidate starting positions so we don't fall for suboptimal greedy matches
  // (e.g. matching "app" across "src/adapters/app.ts" instead of the basename).
  const starts: number[] = [];
  const exactSub = tLower.indexOf(qLower);
  if (exactSub >= 0) starts.push(exactSub);
  if (lastSlash >= 0) {
    const baseSub = baseName.indexOf(qLower);
    if (baseSub >= 0) {
      const idx = lastSlash + 1 + baseSub;
      if (!starts.includes(idx)) starts.push(idx);
    }
    const baseFirst = baseName.indexOf(firstChar);
    if (baseFirst >= 0) {
      const idx = lastSlash + 1 + baseFirst;
      if (!starts.includes(idx)) starts.push(idx);
    }
  }

  let searchFrom = 0;
  while (starts.length < 16) {
    const idx = tLower.indexOf(firstChar, searchFrom);
    if (idx === -1) break;
    if (!starts.includes(idx)) starts.push(idx);
    searchFrom = idx + 1;
  }

  if (starts.length === 0) return null;

  let best: number | null = null;
  for (const s of starts) {
    const candidate = scoreCandidate(text, tLower, query, qLower, s, lastSlash);
    if (candidate !== null && (best === null || candidate < best)) {
      best = candidate;
    }
  }

  if (best === null) return null;

  // High-value exact / prefix / basename bonuses (lower score = better rank).
  if (tLower === qLower) {
    best -= 100;
  } else if (tLower.startsWith(qLower)) {
    best -= 50;
  }

  if (lastSlash >= 0 && !qLower.includes("/")) {
    if (baseName === qLower) {
      best -= 80;
    } else if (baseName.startsWith(qLower)) {
      best -= 40;
    } else if (baseName.includes(qLower)) {
      best -= 15;
    }
  }

  // Gentle length tiebreaker.
  best += text.length * 0.01;
  return best;
}

/**
 * Filter and rank `items` by fuzzy matching `query` against `getText(item)`.
 * Supports 3-arg and 4-arg signatures where lower score (and lower `penaltyFn`)
 * ranks higher.
 */
export function fuzzyFilter<T>(
  items: readonly T[],
  query: string,
  getText: (item: T) => string,
  penaltyFn?: (item: T, text: string) => number,
): T[] {
  const trimmed = query.trim();
  if (!trimmed) {
    if (!penaltyFn) return [...items];
    return items
      .map((item, index) => ({ item, index, score: penaltyFn(item, getText(item)) }))
      .sort((a, b) => a.score - b.score || a.index - b.index)
      .map((entry) => entry.item);
  }

  const scored: Array<{ item: T; index: number; score: number }> = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const text = getText(item);
    const base = fuzzyScore(text, trimmed);
    if (base === null) continue;
    const penalty = penaltyFn ? penaltyFn(item, text) : 0;
    scored.push({ item, index: i, score: base + penalty });
  }

  scored.sort((a, b) => a.score - b.score || a.index - b.index);
  return scored.map((entry) => entry.item);
}
