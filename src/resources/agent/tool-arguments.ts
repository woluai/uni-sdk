// The arguments of a streamed tool call: merging the deltas providers send, and
// reading the result.
//
// A large `write_file` arrives in thousands of deltas, so nothing here may
// re-read the whole text for each one. `ToolArgumentsStream` scans every
// character once and parses the accumulated text at most once, when its
// outermost value closes.

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const OPEN_BRACKET = 0x5b;
const CLOSE_BRACKET = 0x5d;
const OPEN_BRACE = 0x7b;
const CLOSE_BRACE = 0x7d;

/** The four characters JSON allows between tokens. */
function isJsonSpace(code: number): boolean {
  return code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09;
}

function dropTrailingCommas(text: string): string {
  return text.replace(/,\s*([}\]])/g, "$1");
}

function parses(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** A complete value followed by other text counts only from this length up, so a
 *  leading `{}` is not mistaken for the payload. */
const MIN_PREFIX = 10;

/**
 * Tells whether a growing text is JSON that `parseJsonLenient` can read, without
 * reading it again after each append.
 *
 * Only the first complete object or array can be a readable prefix, and dropping
 * trailing commas never moves a quote, an escape or a bracket. So one scan finds
 * the only place worth parsing.
 */
class JsonScan {
  private kind: "blank" | "container" | "string" | "word" | "unreadable" = "blank";
  private depth = 0;
  private inString = false;
  private escaped = false;
  /** The outermost value closed and parses. */
  private closed = false;
  /** Length of that value with its trailing commas dropped. */
  private closedLength = 0;
  /** Only whitespace has followed the outermost value. */
  private onlySpaceAfter = true;
  private wordParses = false;

  /** Whether `parseJsonLenient` would return a value for the text so far. */
  get readable(): boolean {
    if (this.kind === "word") return this.wordParses;
    if (!this.closed) return false;
    if (this.onlySpaceAfter) return true;
    return this.kind === "container" && this.closedLength >= MIN_PREFIX;
  }

  /** `text` is the whole text; its characters before `from` were scanned already. */
  append(text: string, from: number, added: string): void {
    let i = 0;
    if (this.kind === "blank") {
      while (i < added.length && isJsonSpace(added.charCodeAt(i))) i++;
      if (i === added.length) return;
      this.start(added.charCodeAt(i));
    }
    if (this.kind === "unreadable") return;
    if (this.kind === "word") {
      // A number, `true`, `false` or `null`: any other character ends it for good.
      if (/[^\w+\-.\s]/.test(added)) this.kind = "unreadable";
      else this.wordParses = parses(text);
      return;
    }
    for (; i < added.length; i++) {
      const code = added.charCodeAt(i);
      if (this.closed) {
        if (isJsonSpace(code)) continue;
        this.onlySpaceAfter = false;
        return;
      }
      if (this.inString) {
        if (this.escaped) this.escaped = false;
        else if (code === BACKSLASH) this.escaped = true;
        else if (code === QUOTE) {
          this.inString = false;
          if (this.kind === "string" && !this.close(text, from + i + 1)) return;
        }
      } else if (code === QUOTE) this.inString = true;
      else if (code === OPEN_BRACE || code === OPEN_BRACKET) this.depth++;
      else if (code === CLOSE_BRACE || code === CLOSE_BRACKET) {
        this.depth--;
        if (this.depth === 0 && !this.close(text, from + i + 1)) return;
      }
    }
  }

  private start(code: number): void {
    if (code === OPEN_BRACE || code === OPEN_BRACKET) this.kind = "container";
    else if (code === QUOTE) this.kind = "string";
    else if (/[-\dtfn]/.test(String.fromCharCode(code))) this.kind = "word";
    else this.kind = "unreadable";
  }

  /** The outermost value ends at `end`: the one place its text is parsed. */
  private close(text: string, end: number): boolean {
    const value = dropTrailingCommas(text.slice(0, end));
    this.closed = parses(value);
    this.closedLength = value.length;
    if (!this.closed) this.kind = "unreadable";
    return this.closed;
  }
}

function scanJson(text: string): JsonScan {
  const scan = new JsonScan();
  scan.append(text, 0, text);
  return scan;
}

/**
 * The accumulated arguments of one streamed tool call.
 *
 * Providers mix shapes: empty object `{}` on the first delta, then a JSON
 * string; or incremental strings; or a complete object on the finalized
 * `tool-call` event after `tool-input-start` already opened the call with "".
 * Appending `{}` + `{"cards":[...]}` produces unparseable JSON that collapses
 * back to `{}`. Replace empty/incomplete current text with a richer complete
 * payload; otherwise concatenate string chunks.
 */
export class ToolArgumentsStream {
  text = "";
  private scan = new JsonScan();

  merge(incoming: unknown): void {
    if (incoming == null) return;

    if (typeof incoming === "object") {
      const json = JSON.stringify(incoming);
      if (json === "{}" || json === "[]") {
        if (!this.text) this.replace(json);
      } else if (
        !this.text ||
        this.text === "{}" ||
        !this.scan.readable ||
        json.length >= this.text.length
      ) {
        this.replace(json);
      }
      return;
    }

    if (typeof incoming !== "string" || incoming === "") return;
    if (!this.text) {
      this.replace(incoming);
      return;
    }
    if (this.text === "{}") {
      const trimmed = incoming.trimStart();
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) this.replace(incoming);
      else this.append(incoming);
      return;
    }
    const incomingScan = scanJson(incoming);
    if (incomingScan.readable) {
      if (!this.scan.readable || incoming.length >= this.text.length) {
        this.replace(incoming, incomingScan);
      }
      return;
    }
    // Current is already valid JSON — appending a fragment would produce `}{...}`
    // and 500 the follow-up turn. Ignore the extra chunk.
    if (!this.scan.readable) this.append(incoming);
  }

  private replace(text: string, scan = scanJson(text)): void {
    this.text = text;
    this.scan = scan;
  }

  private append(added: string): void {
    const from = this.text.length;
    this.text += added;
    this.scan.append(this.text, from, added);
  }
}

/** Parse model tool-call JSON, recovering from trailing commas, truncated objects, and double-encoded strings. */
export function parseToolArguments(raw?: string): Record<string, unknown> {
  if (!raw?.trim()) return {};
  let value: unknown = unwrapToolArgText(raw);
  for (let i = 0; i < 3 && typeof value === "string"; i++) {
    const next = parseJsonLenient(value);
    if (next === undefined) break;
    value = next;
  }
  if (Array.isArray(value)) return value as unknown as Record<string, unknown>;
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    // `{}` + the real payload concatenated (`{}{"cards":[...]}`) parses as the
    // leading empty object. Prefer the richest complete object in the raw text.
    if (Object.keys(rec).length === 0) {
      return richestJsonObject(unwrapToolArgText(raw)) ?? rec;
    }
    return rec;
  }
  return richestJsonObject(unwrapToolArgText(raw)) ?? {};
}

function unwrapToolArgText(raw: string): string {
  let text = raw.trim();
  const fenced = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced?.[1]) text = fenced[1].trim();
  return text;
}

/** Exported for the test that compares it with the version that tried every bracket. */
export function parseJsonLenient(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    /* try repairs */
  }
  const noTrailing = dropTrailingCommas(raw);
  try {
    return JSON.parse(noTrailing);
  } catch {
    /* try a complete prefix */
  }
  const end = firstValueEnd(noTrailing);
  if (end < MIN_PREFIX) return undefined;
  try {
    return JSON.parse(noTrailing.slice(0, end));
  } catch {
    return undefined;
  }
}

/** Where the first object or array of `text` ends, or -1 when it never closes. */
function firstValueEnd(text: string): number {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (inString) {
      if (code === BACKSLASH) i++;
      else if (code === QUOTE) inString = false;
    } else if (code === OPEN_BRACE || code === OPEN_BRACKET) depth++;
    else if (code === CLOSE_BRACE || code === CLOSE_BRACKET) {
      if (--depth <= 0) return i + 1;
    } else if (code === QUOTE) inString = true;
    // Anything else before the first bracket means the text is not JSON.
    if (depth === 0 && !isJsonSpace(code)) return -1;
  }
  return -1;
}

function richestJsonObject(text: string): Record<string, unknown> | undefined {
  let best: Record<string, unknown> | undefined;
  let bestLen = 0;
  let depth = 0;
  let start = -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}" && depth > 0) {
      depth--;
      if (depth === 0 && start >= 0) {
        const slice = text.slice(start, i + 1);
        try {
          const parsed = JSON.parse(slice) as unknown;
          if (
            parsed &&
            typeof parsed === "object" &&
            !Array.isArray(parsed) &&
            slice.length > bestLen
          ) {
            best = parsed as Record<string, unknown>;
            bestLen = slice.length;
          }
        } catch {
          /* skip incomplete object */
        }
        start = -1;
      }
    }
  }
  return best;
}
