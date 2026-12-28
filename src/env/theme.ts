import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import type { ThemeFns, ThemePalette } from "../types.js";

export const DEFAULT_PALETTES: Record<string, ThemePalette> = {
  minimal: {
    name: "minimal",
    accent: "#7aa2f7",
    muted: "#9a9a9a",
    dim: "#8c8c8c",
    text: "#c8c8c8",
    success: "#8fbf7f",
    warning: "#c9a86a",
    error: "#e07a7a",
    toolBg: "#1e1e1e",
    userBg: "#262626",
    border: "#3a3a3a",
    diffAdd: "#8fbf7f",
    diffRemove: "#e07a7a",
  },
  tokyonight: {
    name: "tokyonight",
    accent: "#bb9af7",
    muted: "#a9b1d6",
    dim: "#7882a8",
    text: "#c0caf5",
    success: "#9ece6a",
    warning: "#e0af68",
    error: "#f7768e",
    toolBg: "#1f2335",
    userBg: "#292e42",
    border: "#3d59a1",
    diffAdd: "#9ece6a",
    diffRemove: "#f7768e",
  },
  "tokyonight-day": {
    name: "tokyonight-day",
    accent: "#7a3fd0",
    muted: "#4f5d96",
    dim: "#5a628c",
    text: "#3760bf",
    success: "#4a6330",
    warning: "#6b5330",
    error: "#b0184a",
    toolBg: "#d5d6db",
    userBg: "#d0d5e3",
    border: "#7890dd",
    diffAdd: "#4a6330",
    diffRemove: "#b0184a",
  },
};

interface RawTheme {
  name?: string;
  vars?: Record<string, string | number>;
  colors?: Record<string, string | number>;
}

const ANSI_FG_RESET = "\x1b[39m";
const HEX_SHORT_RE = /^#([0-9a-fA-F]{3})$/;
const HEX_FULL_RE = /^#([0-9a-fA-F]{6})$/;
const INT_RE = /^\d{1,3}$/;
const THEME_NAME_RE = /^[A-Za-z0-9._-]+$/;

type ColorMode = "none" | "256" | "truecolor";

function isSafeThemeName(name: string): boolean {
  return (
    name.length > 0 &&
    THEME_NAME_RE.test(name) &&
    name !== "." &&
    name !== ".." &&
    !name.includes("..")
  );
}

function detectColorMode(): ColorMode {
  const noColor = process.env.NO_COLOR;
  if (noColor !== undefined && noColor !== "") return "none";

  const term = (process.env.TERM ?? "").toLowerCase().trim();
  if (term === "dumb") return "none";

  const colorTerm = (process.env.COLORTERM ?? "").toLowerCase().trim();
  if (colorTerm.includes("truecolor") || colorTerm.includes("24bit")) {
    return "truecolor";
  }
  if (term.includes("truecolor") || term.includes("direct") || term.includes("24bit")) {
    return "truecolor";
  }
  if (colorTerm !== "" || term.includes("256color")) {
    return "256";
  }
  return "truecolor";
}

function rgbToAnsi256(r: number, g: number, b: number): number {
  if (r === g && g === b) {
    if (r < 8) return 16;
    if (r > 248) return 231;
    return Math.round(((r - 8) / 247) * 24) + 232;
  }
  // Real xterm 6x6x6 cube levels: 0, 95, 135, 175, 215, 255.
  const q = (v: number) => (v < 48 ? 0 : v < 115 ? 1 : Math.floor((v - 35) / 40));
  return 16 + 36 * q(r) + 6 * q(g) + q(b);
}

function normalizeHex(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (HEX_FULL_RE.test(trimmed)) return trimmed.toLowerCase();
  const shortMatch = HEX_SHORT_RE.exec(trimmed);
  if (shortMatch) {
    const [r, g, b] = shortMatch[1].toLowerCase();
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  return undefined;
}

function parseColorValue(
  raw: string | number | undefined,
  vars: Record<string, string | number>,
  seen = new Set<string>(),
): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "number") {
    if (Number.isInteger(raw) && raw >= 0 && raw <= 255) return String(raw);
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "none") return undefined;

  const hex = normalizeHex(trimmed);
  if (hex) return hex;

  if (INT_RE.test(trimmed)) {
    const n = Number(trimmed);
    if (n >= 0 && n <= 255) return String(n);
  }

  if (trimmed in vars && !seen.has(trimmed)) {
    seen.add(trimmed);
    return parseColorValue(vars[trimmed], vars, seen);
  }
  return undefined;
}

function fgCode(color: string, mode: ColorMode): string {
  const hex = normalizeHex(color);
  if (hex) {
    const r = parseInt(hex.slice(1, 3), 16);
    const g = parseInt(hex.slice(3, 5), 16);
    const b = parseInt(hex.slice(5, 7), 16);
    if (mode === "256") {
      return `\x1b[38;5;${rgbToAnsi256(r, g, b)}m`;
    }
    return `\x1b[38;2;${r};${g};${b}m`;
  }
  if (INT_RE.test(color)) {
    const n = Number(color);
    if (n >= 0 && n <= 255) return `\x1b[38;5;${n}m`;
  }
  return "";
}

function makeColorFn(color: string, mode: ColorMode): (s: string) => string {
  if (mode === "none") return (s) => s;
  const open = fgCode(color, mode);
  if (!open) return (s) => s;
  return (s) => (s.length === 0 ? s : `${open}${s}${ANSI_FG_RESET}`);
}

function makeStyleFn(open: string, close: string, mode: ColorMode): (s: string) => string {
  if (mode === "none" || !open) return (s) => s;
  if (!close) return (s) => (s.length === 0 ? s : `${open}${s}`);
  return (s) => {
    if (s.length === 0) return s;
    const body = s.includes(close) ? s.replaceAll(close, `${close}${open}`) : s;
    return `${open}${body}${close}`;
  };
}

function scanThemeFiles(dir?: string): string[] {
  if (!dir) return [];
  const themesDir = join(dir, "themes");
  if (!existsSync(themesDir)) return [];
  try {
    const names: string[] = [];
    for (const entry of readdirSync(themesDir, { withFileTypes: true })) {
      if (!entry.name.endsWith(".json")) continue;
      const filePath = join(themesDir, entry.name);
      try {
        // statSync follows symlinks (matching config.ts discovery).
        if (!statSync(filePath).isFile()) continue;
      } catch {
        continue;
      }
      names.push(basename(entry.name, ".json"));
    }
    return names;
  } catch {
    return [];
  }
}

export function listThemeNames(
  pileHome?: string,
  extraConfigDir?: string,
  projectConfigDir?: string,
): string[] {
  const names = new Set<string>();
  for (const name of scanThemeFiles(projectConfigDir)) names.add(name);
  for (const name of scanThemeFiles(pileHome)) names.add(name);
  for (const name of scanThemeFiles(extraConfigDir)) names.add(name);
  for (const name of Object.keys(DEFAULT_PALETTES)) names.add(name);
  return [...names].sort((a, b) => a.localeCompare(b));
}

function readThemeFile(
  name: string,
  pileHome?: string,
  extraConfigDir?: string,
  projectConfigDir?: string,
): RawTheme | undefined {
  if (!isSafeThemeName(name)) return undefined;

  const fold = process.platform === "darwin" || process.platform === "win32";
  const dirs: string[] = [];
  if (projectConfigDir) dirs.push(projectConfigDir);
  if (pileHome) dirs.push(pileHome);
  if (extraConfigDir) dirs.push(extraConfigDir);

  for (const dir of dirs) {
    const themesDir = resolve(dir, "themes");
    const filePath = resolve(themesDir, `${name}.json`);
    const prefix = fold ? `${themesDir.toLowerCase()}${sep}` : `${themesDir}${sep}`;
    const target = fold ? filePath.toLowerCase() : filePath;
    if (!target.startsWith(prefix)) continue;
    if (!existsSync(filePath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as RawTheme;
      if (parsed && typeof parsed === "object") return parsed;
      process.stderr.write(`pile: invalid theme file ${filePath}: expected JSON object\n`);
    } catch (err) {
      process.stderr.write(
        `pile: failed to parse theme ${filePath}: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }
  return undefined;
}

function buildPalette(name: string, raw?: RawTheme): ThemePalette {
  const builtIn = DEFAULT_PALETTES[name];
  const fallback = builtIn ?? DEFAULT_PALETTES.minimal;
  if (!raw || !raw.colors || typeof raw.colors !== "object") {
    return { ...fallback, name: raw?.name || (builtIn ? name : "minimal") };
  }

  const vars = raw.vars && typeof raw.vars === "object" ? raw.vars : {};
  const colors = raw.colors;
  const pick = (keys: string[], defaultVal: string): string => {
    for (const key of keys) {
      if (key in colors) {
        const resolved = parseColorValue(colors[key], vars);
        if (resolved) return resolved;
      }
    }
    return defaultVal;
  };
  const pickOptional = (keys: string[], defaultVal?: string): string | undefined => {
    for (const key of keys) {
      if (key in colors) {
        const resolved = parseColorValue(colors[key], vars);
        if (resolved) return resolved;
      }
    }
    return defaultVal;
  };

  return {
    name: raw.name || name,
    accent: pick(["accent", "borderAccent"], fallback.accent),
    muted: pick(["muted", "toolTitle"], fallback.muted),
    dim: pick(["dim", "thinkingText"], fallback.dim),
    text: pick(["text", "userMessageText"], fallback.text),
    success: pick(["success"], fallback.success),
    warning: pick(["warning"], fallback.warning),
    error: pick(["error"], fallback.error),
    toolBg: pickOptional(["toolBg", "toolPendingBg"], fallback.toolBg),
    userBg: pickOptional(["userBg", "userMessageBg"], fallback.userBg),
    border: pick(["border", "borderMuted"], fallback.border),
    diffAdd: pick(["toolDiffAdded", "diffAdd", "success"], fallback.diffAdd),
    diffRemove: pick(["toolDiffRemoved", "diffRemove", "error"], fallback.diffRemove),
  };
}

export function loadTheme(
  name = "minimal",
  pileHome?: string,
  extraConfigDir?: string,
  projectConfigDir?: string,
): ThemeFns {
  const resolvedName = name.trim() || "minimal";
  const raw = readThemeFile(resolvedName, pileHome, extraConfigDir, projectConfigDir);
  const palette = buildPalette(resolvedName, raw);
  const colorMode = detectColorMode();
  const isDumb = (process.env.TERM ?? "").toLowerCase().trim() === "dumb";
  const styleMode: ColorMode = isDumb ? "none" : "truecolor";
  const hasCustomText = Boolean(
    raw?.colors && ("text" in raw.colors || "userMessageText" in raw.colors),
  );
  const textFn =
    palette.name === "minimal" && !hasCustomText
      ? (s: string) => s
      : makeColorFn(palette.text, colorMode);

  return {
    name: palette.name,
    palette,
    accent: makeColorFn(palette.accent, colorMode),
    muted: makeColorFn(palette.muted, colorMode),
    dim: makeColorFn(palette.dim, colorMode),
    text: textFn,
    success: makeColorFn(palette.success, colorMode),
    warning: makeColorFn(palette.warning, colorMode),
    error: makeColorFn(palette.error, colorMode),
    border: makeColorFn(palette.border, colorMode),
    bold: makeStyleFn("\x1b[1m", "\x1b[22m", styleMode),
    italic: makeStyleFn("\x1b[3m", "\x1b[23m", styleMode),
    diffAdd: makeColorFn(palette.diffAdd, colorMode),
    diffRemove: makeColorFn(palette.diffRemove, colorMode),
  };
}
