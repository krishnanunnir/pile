/**
 * Zero-dependency terminal key definitions, Kitty/VT key matching, and stateful
 * chunk input decoder (split UTF-8, split escape sequences, bracketed paste).
 */

import { StringDecoder } from "node:string_decoder";
import { stripTerminalSequences } from "./ansi.js";

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

export const Key = {
  escape: "escape",
  enter: "enter",
  return: "return",
  tab: "tab",
  space: "space",
  backspace: "backspace",
  delete: "delete",
  insert: "insert",
  clear: "clear",
  up: "up",
  down: "down",
  left: "left",
  right: "right",
  home: "home",
  end: "end",
  pageUp: "pageUp",
  pageDown: "pageDown",
  ctrl: (key: string): string => `ctrl+${key.toLowerCase()}`,
  alt: (key: string): string => `alt+${key.toLowerCase()}`,
  shift: (key: string): string => `shift+${key.toLowerCase()}`,
  ctrlShift: (key: string): string => `ctrl+shift+${key.toLowerCase()}`,
  shiftAlt: (key: string): string => `shift+alt+${key.toLowerCase()}`,
  ctrlAlt: (key: string): string => `ctrl+alt+${key.toLowerCase()}`,
  ctrlShiftAlt: (key: string): string => `ctrl+shift+alt+${key.toLowerCase()}`,
  super: (key: string): string => `super+${key.toLowerCase()}`,
} as const;

export type InputEvent =
  | {
      type: "key";
      data: string;
      name?: string;
      ctrl?: boolean;
      alt?: boolean;
      shift?: boolean;
      text?: string;
    }
  | {
      type: "paste";
      text: string;
    };

export interface InputDecoderOptions {
  escTimeoutMs?: number;
  onEvent?: (event: InputEvent) => void;
}

interface ParsedKey {
  name: string;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  super: boolean;
  text?: string;
  /** True for Kitty key-release events (`event === 3`). */
  isRelease?: boolean;
  /** Optional alternate legacy names this raw sequence also satisfies (e.g. \r -> enter & ctrl+m). */
  aliases?: string[];
}

const KEY_ALIASES: Record<string, string> = {
  esc: "escape",
  escape: "escape",
  enter: "enter",
  return: "enter",
  cr: "enter",
  lf: "enter",
  tab: "tab",
  space: "space",
  spc: "space",
  " ": "space",
  bs: "backspace",
  backspace: "backspace",
  del: "delete",
  delete: "delete",
  ins: "insert",
  insert: "insert",
  pgup: "pageup",
  pageup: "pageup",
  page_up: "pageup",
  "page-up": "pageup",
  pgdn: "pagedown",
  pagedown: "pagedown",
  page_down: "pagedown",
  "page-down": "pagedown",
  up: "up",
  down: "down",
  left: "left",
  right: "right",
  home: "home",
  end: "end",
  clear: "clear",
};

function canonicalizeKeyName(raw: string): string {
  const lower = raw.toLowerCase();
  return KEY_ALIASES[lower] ?? lower;
}

function parseKeyId(keyId: string): {
  name: string;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  super: boolean;
} | null {
  const trimmed = keyId.trim();
  if (!trimmed) return null;

  const lower = trimmed.toLowerCase();
  // Handle standalone "+"
  if (lower === "+") {
    return { name: "+", ctrl: false, alt: false, shift: false, super: false };
  }

  let ctrl = false;
  let alt = false;
  let shift = false;
  let sup = false;

  // Support trailing literal plus like "ctrl++"
  let working = lower;
  let trailingPlus = false;
  if (working.endsWith("++")) {
    trailingPlus = true;
    working = working.slice(0, -2);
  }

  const parts = working.split("+").filter((p) => p.length > 0);
  if (trailingPlus) {
    parts.push("+");
  }
  if (parts.length === 0) return null;

  const keyPart = parts.pop()!;
  for (const mod of parts) {
    if (mod === "ctrl" || mod === "control") ctrl = true;
    else if (mod === "alt" || mod === "option" || mod === "meta" || mod === "opt") alt = true;
    else if (mod === "shift") shift = true;
    else if (mod === "super" || mod === "cmd" || mod === "command") sup = true;
    else return null;
  }

  return {
    name: canonicalizeKeyName(keyPart),
    ctrl,
    alt,
    shift,
    super: sup,
  };
}

function decodeModifierMask(modsParam: number | undefined): {
  shift: boolean;
  alt: boolean;
  ctrl: boolean;
  super: boolean;
} {
  const mask = Math.max(0, (modsParam ?? 1) - 1);
  return {
    shift: (mask & 1) !== 0,
    alt: (mask & 2) !== 0,
    ctrl: (mask & 4) !== 0,
    super: (mask & 8) !== 0,
  };
}

const KITTY_NUMPAD_MAP: Record<number, { name: string; text?: string }> = {
  57399: { name: "0", text: "0" },
  57400: { name: "1", text: "1" },
  57401: { name: "2", text: "2" },
  57402: { name: "3", text: "3" },
  57403: { name: "4", text: "4" },
  57404: { name: "5", text: "5" },
  57405: { name: "6", text: "6" },
  57406: { name: "7", text: "7" },
  57407: { name: "8", text: "8" },
  57408: { name: "9", text: "9" },
  57409: { name: ".", text: "." },
  57410: { name: "/", text: "/" },
  57411: { name: "*", text: "*" },
  57412: { name: "-", text: "-" },
  57413: { name: "+", text: "+" },
  57414: { name: "enter" },
  57415: { name: "=", text: "=" },
  57416: { name: ",", text: "," },
  57417: { name: "left" },
  57418: { name: "right" },
  57419: { name: "up" },
  57420: { name: "down" },
  57421: { name: "pageup" },
  57422: { name: "pagedown" },
  57423: { name: "home" },
  57424: { name: "end" },
  57425: { name: "insert" },
  57426: { name: "delete" },
  57427: { name: "clear" },
};

function keyNameFromCodepoint(code: number): { name: string; printable: boolean; text?: string } {
  const kp = KITTY_NUMPAD_MAP[code];
  if (kp) {
    return { name: kp.name, printable: kp.text !== undefined, text: kp.text };
  }
  switch (code) {
    case 9:
      return { name: "tab", printable: false };
    case 13:
      return { name: "enter", printable: false };
    case 27:
      return { name: "escape", printable: false };
    case 32:
      return { name: "space", printable: true };
    case 8:
    case 127:
      return { name: "backspace", printable: false };
    default: {
      if (code >= 0 && code <= 0x10ffff) {
        const ch = String.fromCodePoint(code);
        // Kitty functional keys occupy the BMP Private Use Area (U+E000..U+F8FF).
        const isPua = code >= 0xe000 && code <= 0xf8ff;
        return { name: ch.toLowerCase(), printable: code >= 32 && !isPua };
      }
      return { name: "", printable: false };
    }
  }
}

const TILDE_KEY_MAP: Record<number, string> = {
  1: "home",
  2: "insert",
  3: "delete",
  4: "end",
  5: "pageup",
  6: "pagedown",
  7: "home",
  8: "end",
  11: "f1",
  12: "f2",
  13: "f3",
  14: "f4",
  15: "f5",
  17: "f6",
  18: "f7",
  19: "f8",
  20: "f9",
  21: "f10",
  23: "f11",
  24: "f12",
};

const CSI_ALPHA_KEY_MAP: Record<string, string> = {
  A: "up",
  B: "down",
  C: "right",
  D: "left",
  E: "clear",
  F: "end",
  H: "home",
  P: "f1",
  Q: "f2",
  R: "f3",
  S: "f4",
};

const SS3_KEY_MAP: Record<string, string> = {
  A: "up",
  B: "down",
  C: "right",
  D: "left",
  F: "end",
  H: "home",
  M: "enter",
  P: "f1",
  Q: "f2",
  R: "f3",
  S: "f4",
};

function parseModsAndEvent(param: string | undefined): { mods: number; event: number } {
  if (!param) return { mods: 1, event: 1 };
  const [modsStr, eventStr] = param.split(":");
  const mods = modsStr ? Number(modsStr) : 1;
  const event = eventStr ? Number(eventStr) : 1;
  return {
    mods: Number.isFinite(mods) ? mods : 1,
    event: Number.isFinite(event) ? event : 1,
  };
}

function parseSingleKeySequence(data: string): ParsedKey | null {
  if (!data) return null;

  // Normalize 8-bit C1 CSI (\x9b) to 7-bit ESC [
  if (data[0] === "\x9b") {
    data = `\x1b[${data.slice(1)}`;
  }

  // Single character / control byte
  if (data.length === 1) {
    const code = data.charCodeAt(0);
    if (code === 0x1b) {
      return { name: "escape", ctrl: false, alt: false, shift: false, super: false };
    }
    if (code === 0x0d) {
      return { name: "enter", ctrl: false, alt: false, shift: false, super: false, aliases: ["ctrl+m"] };
    }
    if (code === 0x0a) {
      return { name: "j", ctrl: true, alt: false, shift: false, super: false };
    }
    if (code === 0x09) {
      return { name: "tab", ctrl: false, alt: false, shift: false, super: false, aliases: ["ctrl+i"] };
    }
    if (code === 0x7f) {
      return { name: "backspace", ctrl: false, alt: false, shift: false, super: false };
    }
    if (code === 0x08) {
      return { name: "backspace", ctrl: false, alt: false, shift: false, super: false, aliases: ["ctrl+h"] };
    }
    if (code === 0x00) {
      return { name: "space", ctrl: true, alt: false, shift: false, super: false, aliases: ["ctrl+@"] };
    }
    if (code === 0x1f) {
      return { name: "_", ctrl: true, alt: false, shift: false, super: false, aliases: ["ctrl+/", "ctrl+-"] };
    }
    if (code >= 0x01 && code <= 0x1a) {
      const letter = String.fromCharCode(code + 96);
      return { name: letter, ctrl: true, alt: false, shift: false, super: false };
    }
    if (code === 0x20) {
      return { name: "space", ctrl: false, alt: false, shift: false, super: false, text: " " };
    }
    if (code >= 0x21 && code <= 0x7e) {
      const isUpper = code >= 0x41 && code <= 0x5a;
      return {
        name: data.toLowerCase(),
        ctrl: false,
        alt: false,
        shift: isUpper,
        super: false,
        text: data,
      };
    }
    return { name: data.toLowerCase(), ctrl: false, alt: false, shift: false, super: false, text: data };
  }

  // Kitty CSI u: \x1b[code(:shifted(:base))?(;mods(:event)?)?(;text)?u
  const csiUMatch = /^\x1b\[(\d+)(?::(\d*))?(?::(\d*))?(?:;(\d*(?::\d+)?))?(?:;([\d:]*))?u$/.exec(data);
  if (csiUMatch) {
    const code = Number(csiUMatch[1]);
    const shiftedCode = csiUMatch[2] ? Number(csiUMatch[2]) : undefined;
    const { mods, event } = parseModsAndEvent(csiUMatch[4]);
    const textParam = csiUMatch[5];
    const flags = decodeModifierMask(mods);
    const { name, printable, text: mappedText } = keyNameFromCodepoint(code);
    if (!name) return null;

    if (code === 45 && flags.ctrl && flags.shift && !flags.alt && !flags.super) {
      return {
        name: "_",
        ctrl: true,
        alt: false,
        shift: false,
        super: false,
        isRelease: event === 3,
        aliases: ["ctrl+shift+-"],
      };
    }

    let text: string | undefined;
    if (!flags.ctrl && !flags.alt && !flags.super) {
      if (textParam) {
        const cps = textParam
          .split(":")
          .filter((s) => s.length > 0)
          .map((s) => Number(s));
        if (
          cps.length > 0 &&
          cps.every(
            (cp) =>
              Number.isInteger(cp) &&
              cp >= 32 &&
              cp <= 0x10ffff &&
              !(cp >= 0x7f && cp <= 0x9f) &&
              !(cp >= 0xe000 && cp <= 0xf8ff),
          )
        ) {
          text = String.fromCodePoint(...cps);
        }
      }
      if (text === undefined && printable) {
        if (mappedText !== undefined) {
          text = mappedText;
        } else {
          const emitCode = flags.shift && shiftedCode ? shiftedCode : code;
          text =
            flags.shift && !shiftedCode && emitCode >= 97 && emitCode <= 122
              ? String.fromCodePoint(emitCode - 32)
              : String.fromCodePoint(emitCode);
        }
      }
    }

    return {
      name,
      ctrl: flags.ctrl,
      alt: flags.alt,
      shift: flags.shift,
      super: flags.super,
      text,
      isRelease: event === 3,
    };
  }

  // xterm modifyOtherKeys: \x1b[27;mods;code~
  const modOtherMatch = /^\x1b\[27;(\d+);(\d+)~$/.exec(data);
  if (modOtherMatch) {
    const mods = Number(modOtherMatch[1]);
    const code = Number(modOtherMatch[2]);
    const flags = decodeModifierMask(mods);
    const { name, printable, text: mappedText } = keyNameFromCodepoint(code);
    if (!name) return null;
    if (code === 45 && flags.ctrl && flags.shift && !flags.alt && !flags.super) {
      return {
        name: "_",
        ctrl: true,
        alt: false,
        shift: false,
        super: false,
        aliases: ["ctrl+shift+-"],
      };
    }
    const text =
      printable && !flags.ctrl && !flags.alt && !flags.super
        ? mappedText !== undefined
          ? mappedText
          : flags.shift && code >= 97 && code <= 122
            ? String.fromCodePoint(code - 32)
            : String.fromCodePoint(code)
        : undefined;
    return {
      name,
      ctrl: flags.ctrl,
      alt: flags.alt,
      shift: flags.shift,
      super: flags.super,
      text,
    };
  }

  // CSI Shift+Tab: \x1b[Z
  if (data === "\x1b[Z") {
    return { name: "tab", ctrl: false, alt: false, shift: true, super: false };
  }

  // Double-ESC arrow/nav (rxvt / iTerm legacy Alt+arrow): \x1b\x1b[A..D
  const escCsiArrow = /^\x1b\x1b\[([A-DFH])$/.exec(data);
  if (escCsiArrow) {
    const name = CSI_ALPHA_KEY_MAP[escCsiArrow[1]];
    if (name) return { name, ctrl: false, alt: true, shift: false, super: false };
  }

  // CSI alpha with optional modifiers/event: \x1b[(1;mods(:event)?)?[A-EFHPQRS]
  const csiAlphaMatch = /^\x1b\[(?:(\d+)(?:;(\d+(?::\d+)?))?)?([A-EFHPQRS])$/.exec(data);
  if (csiAlphaMatch) {
    const firstParam = csiAlphaMatch[1];
    const finalChar = csiAlphaMatch[3];
    // Cursor Position Report (CPR): \x1b[row;colR is not F3 when row !== 1
    if (finalChar === "R" && firstParam !== undefined && firstParam !== "1") {
      return null;
    }
    const name = CSI_ALPHA_KEY_MAP[finalChar];
    if (name) {
      const { mods, event } = parseModsAndEvent(csiAlphaMatch[2]);
      const flags = decodeModifierMask(mods);
      return {
        name,
        ctrl: flags.ctrl,
        alt: flags.alt,
        shift: flags.shift,
        super: flags.super,
        isRelease: event === 3,
      };
    }
  }

  // rxvt shift+arrows: \x1b[a..d
  const rxvtShiftArrow = /^\x1b\[([abcd])$/.exec(data);
  if (rxvtShiftArrow) {
    const map: Record<string, string> = { a: "up", b: "down", c: "right", d: "left" };
    return { name: map[rxvtShiftArrow[1]], ctrl: false, alt: false, shift: true, super: false };
  }

  // CSI tilde keys: \x1b[<num>(;<mods>(:<event>)?)?~
  const csiTildeMatch = /^\x1b\[(\d+)(?:;(\d+(?::\d+)?))?~$/.exec(data);
  if (csiTildeMatch) {
    const num = Number(csiTildeMatch[1]);
    const name = TILDE_KEY_MAP[num];
    if (name) {
      const { mods, event } = parseModsAndEvent(csiTildeMatch[2]);
      const flags = decodeModifierMask(mods);
      return {
        name,
        ctrl: flags.ctrl,
        alt: flags.alt,
        shift: flags.shift,
        super: flags.super,
        isRelease: event === 3,
      };
    }
  }

  // SS3 sequences: \x1bO<char>
  const ss3Match = /^\x1bO([ABCDFHMPQRS])$/.exec(data);
  if (ss3Match) {
    const name = SS3_KEY_MAP[ss3Match[1]];
    if (name) return { name, ctrl: false, alt: false, shift: false, super: false };
  }

  // rxvt ctrl+arrows: \x1bO[abcd]
  const rxvtCtrlArrow = /^\x1bO([abcd])$/.exec(data);
  if (rxvtCtrlArrow) {
    const map: Record<string, string> = { a: "up", b: "down", c: "right", d: "left" };
    return { name: map[rxvtCtrlArrow[1]], ctrl: true, alt: false, shift: false, super: false };
  }

  // Legacy Alt+key: \x1b<single code point> (supports UTF-16 surrogate pairs)
  if (
    data[0] === "\x1b" &&
    (data.length === 2 ||
      (data.length === 3 && (data.codePointAt(1) ?? 0) > 0xffff))
  ) {
    const ch = data.slice(1);
    const code = ch.codePointAt(0)!;
    if (code === 0x7f || code === 0x08) {
      return { name: "backspace", ctrl: false, alt: true, shift: false, super: false };
    }
    if (code === 0x0d) {
      return { name: "enter", ctrl: false, alt: true, shift: false, super: false };
    }
    if (code === 0x0a) {
      return { name: "enter", ctrl: false, alt: true, shift: false, super: false, aliases: ["ctrl+alt+j"] };
    }
    if (code === 0x09) {
      return { name: "tab", ctrl: false, alt: true, shift: false, super: false };
    }
    if (code === 0x1b) {
      return { name: "escape", ctrl: false, alt: false, shift: false, super: false };
    }
    if (code >= 0x01 && code <= 0x1a) {
      return { name: String.fromCharCode(code + 96), ctrl: true, alt: true, shift: false, super: false };
    }
    if (code === 0x20) {
      return { name: "space", ctrl: false, alt: true, shift: false, super: false };
    }
    const isUpper = code >= 0x41 && code <= 0x5a;
    return { name: ch.toLowerCase(), ctrl: false, alt: true, shift: isUpper, super: false };
  }

  // Multi-code-unit single grapheme (non-ASCII Unicode character / emoji cluster)
  if (!data.startsWith("\x1b")) {
    return { name: data.toLowerCase(), ctrl: false, alt: false, shift: false, super: false, text: data };
  }

  return null;
}

/**
 * Returns true if raw terminal sequence `data` matches `keyId` (case-insensitive).
 * Supports legacy VT sequences, Ctrl/Alt/Shift codes, and Kitty CSI u (ignoring release events).
 */
export function matchesKey(data: string, keyId: string): boolean {
  const target = parseKeyId(keyId);
  if (!target) return false;
  const parsed = parseSingleKeySequence(data);
  if (!parsed || parsed.isRelease) return false;

  if (
    parsed.name === target.name &&
    parsed.ctrl === target.ctrl &&
    parsed.alt === target.alt &&
    parsed.shift === target.shift &&
    parsed.super === target.super
  ) {
    return true;
  }

  if (parsed.aliases) {
    const normalizedTarget = [
      target.ctrl ? "ctrl" : "",
      target.alt ? "alt" : "",
      target.shift ? "shift" : "",
      target.super ? "super" : "",
      target.name,
    ]
      .filter(Boolean)
      .join("+");
    if (parsed.aliases.includes(normalizedTarget)) {
      return true;
    }
  }

  return false;
}

function parsedKeyToEvent(data: string, parsed: ParsedKey): InputEvent {
  const ev: InputEvent = { type: "key", data };
  if (parsed.name) ev.name = parsed.name;
  if (parsed.ctrl) ev.ctrl = true;
  if (parsed.alt) ev.alt = true;
  if (parsed.shift) ev.shift = true;
  if (parsed.text !== undefined) ev.text = parsed.text;
  return ev;
}

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const PRINTABLE_ASCII_RE = /^[\x20-\x7e]*$/;

/**
 * Stateful terminal input decoder handling split UTF-8 byte chunks, split VT/Kitty
 * escape sequences, ESC disambiguation timeout, and bracketed paste assembly.
 */
export class InputDecoder {
  private readonly escTimeoutMs: number;
  private readonly onEvent?: (event: InputEvent) => void;
  private readonly utf8 = new StringDecoder("utf8");

  private buf = "";
  private inPaste = false;
  private pasteBuf = "";
  private escTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingTimedEvents: InputEvent[] = [];
  private disposed = false;

  constructor(opts?: InputDecoderOptions) {
    this.escTimeoutMs = Math.max(0, opts?.escTimeoutMs ?? 20);
    this.onEvent = opts?.onEvent;
  }

  push(chunk: Buffer | string): InputEvent[] {
    if (this.disposed) return [];
    this.clearEscTimer();

    const text = typeof chunk === "string" ? chunk : this.utf8.write(chunk);
    if (text) {
      if (this.inPaste) {
        this.pasteBuf += text;
      } else {
        this.buf += text;
      }
    }

    const events: InputEvent[] = [];
    if (this.pendingTimedEvents.length > 0) {
      events.push(...this.pendingTimedEvents);
      this.pendingTimedEvents = [];
    }

    this.drain(events, false);
    if (this.onEvent) {
      for (const ev of events) {
        this.onEvent(ev);
      }
    }
    return events;
  }

  /**
   * Flush any buffered incomplete escape sequence (e.g. bare `Esc`) or pending
   * timer-flushed events immediately.
   */
  flush(): InputEvent[] {
    if (this.disposed) return [];
    this.clearEscTimer();

    const events: InputEvent[] = [];
    if (this.pendingTimedEvents.length > 0) {
      events.push(...this.pendingTimedEvents);
      this.pendingTimedEvents = [];
    }

    const trailingUtf8 = this.utf8.end();
    if (trailingUtf8) {
      if (this.inPaste) this.pasteBuf += trailingUtf8;
      else this.buf += trailingUtf8;
    }

    this.drain(events, true);
    if (this.onEvent) {
      for (const ev of events) {
        this.onEvent(ev);
      }
    }
    return events;
  }

  dispose(): void {
    this.disposed = true;
    this.clearEscTimer();
    this.buf = "";
    this.pasteBuf = "";
    this.inPaste = false;
    this.pendingTimedEvents = [];
  }

  private clearEscTimer(): void {
    if (this.escTimer !== null) {
      clearTimeout(this.escTimer);
      this.escTimer = null;
    }
  }

  private scheduleEscTimer(): void {
    if (this.disposed || this.escTimer !== null || this.escTimeoutMs <= 0) return;
    this.escTimer = setTimeout(() => {
      this.escTimer = null;
      if (this.disposed || this.inPaste || this.buf.length === 0) return;
      const emitted: InputEvent[] = [];
      this.drain(emitted, true);
      if (emitted.length === 0) return;
      if (this.onEvent) {
        for (const ev of emitted) {
          this.onEvent(ev);
        }
      } else {
        this.pendingTimedEvents.push(...emitted);
      }
    }, this.escTimeoutMs);
    if (typeof this.escTimer.unref === "function") {
      this.escTimer.unref();
    }
  }

  private drain(events: InputEvent[], flushIncomplete: boolean): void {
    while (true) {
      if (this.inPaste) {
        const endIdx = this.pasteBuf.indexOf(PASTE_END);
        if (endIdx !== -1) {
          const raw = this.pasteBuf.slice(0, endIdx);
          const rest = this.pasteBuf.slice(endIdx + PASTE_END.length);
          this.pasteBuf = "";
          this.inPaste = false;
          this.buf = rest + this.buf;
          events.push({
            type: "paste",
            text: stripTerminalSequences(raw.replace(/\r\n?/g, "\n")),
          });
          continue;
        }
        if (flushIncomplete) {
          const raw = this.pasteBuf;
          this.pasteBuf = "";
          this.inPaste = false;
          if (raw.length > 0) {
            events.push({
              type: "paste",
              text: stripTerminalSequences(raw.replace(/\r\n?/g, "\n")),
            });
          }
        }
        break;
      }

      if (this.buf.length === 0) break;

      if (this.buf[0] === "\x1b") {
        // Check exact bracketed paste start
        if (this.buf.startsWith(PASTE_START)) {
          this.inPaste = true;
          this.pasteBuf = this.buf.slice(PASTE_START.length);
          this.buf = "";
          continue;
        }

        // Wait for more bytes if buffer is a strict prefix of PASTE_START
        if (!flushIncomplete && PASTE_START.startsWith(this.buf) && this.buf.length > 1) {
          this.scheduleEscTimer();
          break;
        }

        // Bare ESC at end of chunk
        if (this.buf.length === 1) {
          if (!flushIncomplete) {
            this.scheduleEscTimer();
            break;
          }
          this.buf = "";
          events.push({ type: "key", data: "\x1b", name: "escape" });
          continue;
        }

        const next = this.buf[1];

        // CSI sequence: ESC [
        if (next === "[") {
          // X10 mouse sequence: ESC [ M <cb> <cx> <cy> (3 payload bytes).
          if (this.buf.startsWith("\x1b[M")) {
            if (this.buf.length < 6) {
              if (!flushIncomplete) {
                this.scheduleEscTimer();
                break;
              }
              this.buf = "";
              break;
            }
            this.buf = this.buf.slice(6);
            continue;
          }
          const csiMatch = /^\x1b\[[0-?]*[ -/]*[@-~]/.exec(this.buf);
          if (csiMatch) {
            const raw = csiMatch[0];
            this.buf = this.buf.slice(raw.length);
            const parsed = parseSingleKeySequence(raw);
            if (parsed && !parsed.isRelease) {
              events.push(parsedKeyToEvent(raw, parsed));
            }
            continue;
          }
          // Incomplete CSI sequence
          if (!flushIncomplete && /^\x1b\[[0-?]*[ -/]*$/.test(this.buf)) {
            this.scheduleEscTimer();
            break;
          }
          // Malformed CSI: emit ESC and continue parsing rest
          this.buf = this.buf.slice(1);
          events.push({ type: "key", data: "\x1b", name: "escape" });
          continue;
        }

        // SS3 sequence: ESC O <char>
        if (next === "O") {
          if (this.buf.length === 2) {
            if (!flushIncomplete) {
              this.scheduleEscTimer();
              break;
            }
            this.buf = "";
            events.push({ type: "key", data: "\x1bO", name: "o", alt: true, shift: true });
            continue;
          }
          const raw = this.buf.slice(0, 3);
          const parsed = parseSingleKeySequence(raw);
          if (parsed) {
            this.buf = this.buf.slice(3);
            if (!parsed.isRelease) {
              events.push(parsedKeyToEvent(raw, parsed));
            }
            continue;
          }
          // Fallback: treat as Alt+O
          this.buf = this.buf.slice(2);
          events.push({ type: "key", data: "\x1bO", name: "o", alt: true, shift: true });
          continue;
        }

        // Double ESC followed by CSI (legacy Alt+arrow: \x1b\x1b[A)
        if (next === "\x1b") {
          if (this.buf.length === 2) {
            if (!flushIncomplete) {
              this.scheduleEscTimer();
              break;
            }
            this.buf = this.buf.slice(1);
            events.push({ type: "key", data: "\x1b", name: "escape" });
            continue;
          }
          if (this.buf[2] === "[") {
            const dblMatch = /^\x1b\x1b\[([A-DFH])/.exec(this.buf);
            if (dblMatch) {
              const raw = dblMatch[0];
              this.buf = this.buf.slice(raw.length);
              const parsed = parseSingleKeySequence(raw);
              if (parsed) events.push(parsedKeyToEvent(raw, parsed));
              continue;
            }
            if (!flushIncomplete && this.buf.length === 3) {
              this.scheduleEscTimer();
              break;
            }
          }
          // First ESC is standalone escape, keep second ESC for next iteration
          this.buf = this.buf.slice(1);
          events.push({ type: "key", data: "\x1b", name: "escape" });
          continue;
        }

        // OSC / DCS / APC / PM / SOS string sequences sent on stdin.
        // Only swallow terminated sequences or wait on plausible introducers so
        // Alt+], Alt+_, Alt+Shift+P/X/^ and subsequent typing are never dropped.
        if (next === "]" || next === "P" || next === "_" || next === "^" || next === "X") {
          const termRe =
            next === "]"
              ? /^\x1b\][\s\S]*?(?:\x07|\x1b\\|\x9c)/
              : /^\x1b[P_^X][\s\S]*?(?:\x1b\\|\x9c)/;
          const m = termRe.exec(this.buf);
          if (m) {
            this.buf = this.buf.slice(m[0].length);
            continue;
          }
          if (!flushIncomplete) {
            const isPlausible =
              this.buf.length === 2 ||
              (next === "]" && /^\x1b\](?:\d*(?:;[\s\S]*)?)?$/.test(this.buf)) ||
              (next === "_" && this.buf[2] === "G") ||
              (next === "P" && /[>|+=!$\d]/.test(this.buf[2]));
            if (isPlausible) {
              this.scheduleEscTimer();
              break;
            }
          }
          // Not a plausible terminal string response, or timed out: fall through to Alt+<key>.
        }

        // Legacy Alt+key (\x1b + single code point)
        const cp = this.buf.codePointAt(1);
        const sliceLen = cp !== undefined && cp > 0xffff ? 3 : 2;
        const raw = this.buf.slice(0, sliceLen);
        this.buf = this.buf.slice(sliceLen);
        const parsed = parseSingleKeySequence(raw);
        if (parsed) {
          events.push(parsedKeyToEvent(raw, parsed));
        }
        continue;
      }

      // 8-bit C1 CSI sequence: 0x9B
      if (this.buf[0] === "\x9b") {
        // X10 mouse sequence via C1 CSI: 0x9B M <cb> <cx> <cy>.
        if (this.buf.startsWith("\x9bM")) {
          if (this.buf.length < 5) {
            if (!flushIncomplete) {
              this.scheduleEscTimer();
              break;
            }
            this.buf = "";
            break;
          }
          this.buf = this.buf.slice(5);
          continue;
        }
        const csiMatch = /^\x9b[0-?]*[ -/]*[@-~]/.exec(this.buf);
        if (csiMatch) {
          const raw = csiMatch[0];
          this.buf = this.buf.slice(raw.length);
          const parsed = parseSingleKeySequence(raw);
          if (parsed && !parsed.isRelease) {
            events.push(parsedKeyToEvent(raw, parsed));
          }
          continue;
        }
        if (!flushIncomplete && /^\x9b[0-?]*[ -/]*$/.test(this.buf)) {
          this.scheduleEscTimer();
          break;
        }
        // Malformed C1 CSI: drop introducer and continue draining
        this.buf = this.buf.slice(1);
        continue;
      }

      // Non-ESC run: read up to next ESC or C1 CSI
      const nextEsc = this.buf.indexOf("\x1b");
      const nextC1 = this.buf.indexOf("\x9b");
      const nextIntro =
        nextEsc === -1 ? nextC1 : nextC1 === -1 ? nextEsc : Math.min(nextEsc, nextC1);
      const plain = nextIntro === -1 ? this.buf : this.buf.slice(0, nextIntro);
      this.buf = nextIntro === -1 ? "" : this.buf.slice(nextIntro);

      if (PRINTABLE_ASCII_RE.test(plain)) {
        for (let i = 0; i < plain.length; i++) {
          const ch = plain[i];
          const parsed = parseSingleKeySequence(ch)!;
          events.push(parsedKeyToEvent(ch, parsed));
        }
        continue;
      }

      for (const { segment } of graphemeSegmenter.segment(plain)) {
        const parsed = parseSingleKeySequence(segment);
        if (parsed) {
          events.push(parsedKeyToEvent(segment, parsed));
        }
      }
    }
  }
}
