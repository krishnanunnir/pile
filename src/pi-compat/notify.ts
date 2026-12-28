/** Curated pool of single-codepoint emojis for visually distinct sessions. */
const SESSION_EMOJIS = [
  "🦊", "🦁", "🐯", "🐨", "🐼", "🐸", "🐙", "🦉",
  "🦅", "🦆", "🦜", "🐝", "🦋", "🐞", "🦄", "🐲",
  "🦖", "🦕", "🐳", "🦈", "🐬", "🦭", "🦦", "🦥",
  "🦔", "🐿️", "🐧", "🐺", "🦘", "🦩", "🦚", "🦢",
  "🌵", "🌴", "🌲", "🌻", "🌸", "🌺", "🍀", "🍁",
  "🍄", "🌶️", "🍋", "🍊", "🍉", "🍇", "🫐", "🥝",
  "🥥", "🍍", "🥭", "🍑", "🍒", "🍓", "🥑", "🌽",
  "☕", "🍵", "🍺", "🍷", "🧋", "🎈", "🎨", "🧩",
] as const;

/** 8-dot braille spinner survives cmux OSC 0 stripping (unlike U+2800–U+283F). */
const SPINNER_FRAMES = ["⣾", "⣽", "⣻", "⢿", "⡿", "⣟", "⣯", "⣷"] as const;

const DEFAULT_THRESHOLD_MS = 60_000;

export type TabState = "idle" | "busy" | "blocked";

function djb2(input: string): number {
  let h = 5381;
  for (let i = 0; i < input.length; i++) {
    h = ((h << 5) + h + input.charCodeAt(i)) | 0;
  }
  return Math.abs(h);
}

function sanitizeOsc(text: string, replaceSemicolons = false): string {
  // Strip C0/C1 control characters so ESC/BEL cannot terminate an OSC sequence early.
  let out = text.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
  if (replaceSemicolons) out = out.replaceAll(";", ",");
  return out.trim();
}

function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return remainder ? `${minutes}m ${remainder}s` : `${minutes}m`;
}

export function sessionEmoji(sessionId: string): string {
  if (!sessionId) return "🤖";
  return SESSION_EMOJIS[djb2(sessionId) % SESSION_EMOJIS.length];
}

export class TabTitleController {
  readonly emoji: string;
  private state: TabState = "idle";
  private name: string;
  private frameIdx = 0;

  constructor(sessionId: string, initialName = "pi-lite") {
    this.emoji = sessionEmoji(sessionId);
    this.name = initialName.trim() || "pi-lite";
  }

  setState(state: TabState): void {
    this.state = state;
    if (state === "busy") {
      this.frameIdx = (this.frameIdx + 1) % SPINNER_FRAMES.length;
    }
  }

  setName(name: string): void {
    this.name = name.trim() || "pi-lite";
  }

  render(): string {
    const scope = sanitizeOsc(this.name) || "pi-lite";
    if (this.state === "busy") {
      const frame = SPINNER_FRAMES[this.frameIdx % SPINNER_FRAMES.length];
      return `${frame} · ${this.emoji} ${scope}`;
    }
    if (this.state === "blocked") {
      return `❓ awaiting input · ${this.emoji} ${scope}`;
    }
    return `pi-lite · ${this.emoji} ${scope}`;
  }

  write(stream: NodeJS.WriteStream = process.stdout): void {
    if (!stream.isTTY) return;
    const title = sanitizeOsc(this.render());
    try {
      stream.write(`\x1b]0;${title}\x07`);
    } catch {
      // Ignore closed/non-writable streams.
    }
  }

  reset(stream: NodeJS.WriteStream = process.stdout): void {
    this.state = "idle";
    if (!stream.isTTY) return;
    try {
      stream.write("\x1b]0;\x07");
    } catch {
      // Ignore closed/non-writable streams.
    }
  }
}

export function notifyTurnComplete(opts: {
  emoji: string;
  sessionName: string;
  elapsedMs: number;
  thresholdMs?: number;
  stream?: NodeJS.WriteStream;
}): boolean {
  const threshold = opts.thresholdMs ?? DEFAULT_THRESHOLD_MS;
  if (opts.elapsedMs < threshold) return false;

  const stream = opts.stream ?? process.stdout;
  if (!stream.isTTY) return false;

  const header = sanitizeOsc(`${opts.emoji} ${opts.sessionName}`, true);
  const body = sanitizeOsc(formatElapsed(opts.elapsedMs), true);
  try {
    stream.write(`\x1b]777;notify;${header};${body}\x07`);
    return true;
  } catch {
    return false;
  }
}
