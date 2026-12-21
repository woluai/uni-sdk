import { describe, expect, spyOn, test } from "bun:test";
import {
  ToolArgumentsStream,
  parseJsonLenient,
  parseToolArguments,
} from "../../src/resources/agent/tool-arguments";

// The merge and the repair as they were before they became linear. Every result
// of the current code must equal theirs.
function oldParseJsonLenient(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {}
  const noTrailing = raw.replace(/,\s*([}\]])/g, "$1");
  try {
    return JSON.parse(noTrailing);
  } catch {}
  for (let i = noTrailing.length - 1; i > 8; i--) {
    const ch = noTrailing[i];
    if (ch !== "}" && ch !== "]") continue;
    try {
      return JSON.parse(noTrailing.slice(0, i + 1));
    } catch {}
  }
  return undefined;
}

function oldMerge(current: string, incoming: unknown): string {
  if (incoming == null) return current;
  if (typeof incoming === "object") {
    const json = JSON.stringify(incoming);
    if (json === "{}" || json === "[]") return current || json;
    if (
      !current ||
      current === "{}" ||
      oldParseJsonLenient(current) === undefined ||
      json.length >= current.length
    ) {
      return json;
    }
    return current;
  }
  if (typeof incoming !== "string" || incoming === "") return current;
  if (!current) return incoming;
  if (current === "{}") {
    const trimmed = incoming.trimStart();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) return incoming;
    return current + incoming;
  }
  const incomingParsed = oldParseJsonLenient(incoming);
  const currentParsed = oldParseJsonLenient(current);
  if (incomingParsed !== undefined) {
    if (currentParsed === undefined || incoming.length >= current.length) return incoming;
    return current;
  }
  if (currentParsed !== undefined) return current;
  return current + incoming;
}

function oldRichest(text: string): Record<string, unknown> | undefined {
  let best: Record<string, unknown> | undefined;
  let bestLen = 0;
  let depth = 0;
  let start = -1;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (text[i] === "}" && depth > 0) {
      depth--;
      if (depth === 0 && start >= 0) {
        const slice = text.slice(start, i + 1);
        try {
          const parsed = JSON.parse(slice);
          if (slice.length > bestLen) {
            best = parsed;
            bestLen = slice.length;
          }
        } catch {}
        start = -1;
      }
    }
  }
  return best;
}

function oldParseToolArguments(raw: string): unknown {
  if (!raw.trim()) return {};
  let text = raw.trim();
  const fenced = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced?.[1]) text = fenced[1].trim();
  let value: unknown = text;
  for (let i = 0; i < 3 && typeof value === "string"; i++) {
    const next = oldParseJsonLenient(value);
    if (next === undefined) break;
    value = next;
  }
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object") {
    return Object.keys(value).length === 0 ? (oldRichest(text) ?? value) : value;
  }
  return oldRichest(text) ?? {};
}

/** Repeatable random numbers, so a failure can be run again. */
function randomFrom(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const below = (n: number) => Math.floor(next() * n);
  const pick = <T>(list: readonly T[]): T => list[below(list.length)] as T;
  return { below, pick };
}
type Random = ReturnType<typeof randomFrom>;

const STRINGS = [
  "",
  "a",
  "hello world",
  "}",
  "{",
  "]}",
  '{"in":"side"}',
  'say "hi"',
  "back\\slash\\",
  "one, }",
  ",\n ]",
  "line\nbreak\ttab",
  "caf\u00e9 \ud83d\ude00 \u2028",
  "```json",
  "// no, comment",
];

function randomValue(random: Random, depth: number): unknown {
  const kind = random.below(depth > 0 ? 8 : 5);
  if (kind === 0) return random.pick([null, true, false]);
  if (kind === 1) return random.pick([0, -1, 12, 3.5, 1e21]);
  if (kind < 5) return random.pick(STRINGS);
  if (kind === 5)
    return Array.from({ length: random.below(4) }, () => randomValue(random, depth - 1));
  return randomObject(random, depth - 1);
}

function randomObject(random: Random, depth: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (let i = random.below(4); i > 0; i--) {
    out[random.pick(["path", "content", "a", "cards", "x}", "q\"'"])] = randomValue(random, depth);
  }
  return out;
}

function randomJson(random: Random, value: unknown): string {
  let json = JSON.stringify(value, null, random.pick([0, 0, 2, "\t"]));
  if (random.below(3) === 0) {
    json = json.replace(/[}\]]/g, (end) =>
      random.below(2) ? `${random.pick([",", ", ", ",\n"])}${end}` : end,
    );
  }
  return json;
}

/** The text of one tool call as a provider might send it, some of it malformed. */
function randomText(random: Random): string {
  const value = random.below(5) === 0 ? randomValue(random, 3) : randomObject(random, 3);
  const json = randomJson(random, value);
  switch (random.below(12)) {
    case 0:
      return `\`\`\`json\n${json}\n\`\`\``;
    case 1:
      return json + randomJson(random, randomObject(random, 2));
    case 2:
      return JSON.stringify(json);
    case 3:
      return json.slice(0, random.below(json.length + 1));
    case 4:
      return `${random.pick([" ", "\n\t", "\u00a0", "\ufeff", "Here: "])}${json}${random.pick(["", " ", "\n", "}", ",", "\u00a0"])}`;
    case 5:
      return `{}${json}`;
    case 6: {
      const at = random.below(json.length + 1);
      return json.slice(0, at) + random.pick(["\\", '"', "}", "{", "]", ",", " "]) + json.slice(at);
    }
    default:
      return json;
  }
}

function split(random: Random, text: string): string[] {
  const largest = random.pick([1, 2, 5, 20, 200]);
  const parts: string[] = [];
  for (let at = 0; at < text.length; ) {
    const size = 1 + random.below(largest);
    parts.push(text.slice(at, at + size));
    at += size;
  }
  return parts;
}

function randomStream(random: Random): unknown[] {
  const text = randomText(random);
  const deltas: unknown[] = split(random, text);
  if (random.below(4) === 0) deltas.unshift(random.pick<unknown>([{}, "{}", "", null, [], "[]"]));
  if (random.below(3) === 0) {
    // The finalized event repeats the call: the same text, or the object itself.
    let whole: unknown = text;
    if (random.below(2)) {
      try {
        whole = JSON.parse(text);
      } catch {}
    }
    deltas.push(whole);
  }
  if (random.below(6) === 0) deltas.push(...split(random, randomText(random)));
  if (random.below(8) === 0) {
    deltas.splice(
      random.below(deltas.length + 1),
      0,
      random.pick<unknown>([{}, [], null, undefined, 7, "", " ", "{}", "1", { a: 1 }, "null"]),
    );
  }
  return deltas;
}

function compare(deltas: unknown[]): void {
  const stream = new ToolArgumentsStream();
  let old = "";
  for (const [index, delta] of deltas.entries()) {
    old = oldMerge(old, delta);
    stream.merge(delta);
    if (stream.text !== old) {
      throw new Error(
        `delta ${index} of ${JSON.stringify(deltas)}: got ${JSON.stringify(stream.text)}, expected ${JSON.stringify(old)}`,
      );
    }
  }
  expect(parseToolArguments(stream.text)).toEqual(oldParseToolArguments(old) as never);
}

describe("streamed tool arguments", () => {
  test("every delta of generated streams merges as before", () => {
    const random = randomFrom(1);
    for (let i = 0; i < 20_000; i++) compare(randomStream(random));
  });

  test("streams of random JSON punctuation merge as before", () => {
    const random = randomFrom(2);
    const alphabet = [
      "{",
      "}",
      "[",
      "]",
      '"',
      "\\",
      ",",
      ":",
      " ",
      "\n",
      "1",
      "a",
      '"k":',
      "\u00a0",
    ];
    for (let i = 0; i < 40_000; i++) {
      const length = 1 + random.below(24);
      compare(Array.from({ length }, () => random.pick(alphabet)));
    }
  });

  test("the repair of any text reads the same value as before", () => {
    const random = randomFrom(3);
    for (let i = 0; i < 40_000; i++) {
      const text = randomText(random);
      expect(parseJsonLenient(text)).toEqual(oldParseJsonLenient(text) as never);
    }
  });

  test.each<[string, unknown[], string]>([
    ["{} then a string", ["{}", '{"a":', '"b"}'], '{"a":"b"}'],
    ["a full object on finalize", ["", '{"a":"b', '"}', { a: "b" }], '{"a":"b"}'],
    ["a truncated text, then the object", ['{"a":"b', { a: "bc" }], '{"a":"bc"}'],
    ["two objects in a row", ['{"a":"first"}', '{"b":"'], '{"a":"first"}'],
  ])("%s", (_name, deltas, expected) => {
    compare(deltas);
    const stream = new ToolArgumentsStream();
    for (const delta of deltas) stream.merge(delta);
    expect(stream.text).toBe(expected);
  });

  test("a 200 KB argument in 20-byte deltas is parsed once, not once per delta", () => {
    const line = 'const x = { a: [1, 2], b: "}" };\n';
    const text = JSON.stringify({ path: "a.ts", content: line.repeat(6_000) });
    const stream = new ToolArgumentsStream();
    let parsed = 0;
    const parse = JSON.parse;
    const spy = spyOn(JSON, "parse").mockImplementation((raw: string) => {
      parsed += raw.length;
      return parse(raw);
    });
    try {
      for (let at = 0; at < text.length; at += 20) stream.merge(text.slice(at, at + 20));
    } finally {
      spy.mockRestore();
    }
    expect(stream.text).toBe(text);
    expect(text.length).toBeGreaterThan(200_000);
    expect(parsed).toBeLessThan(text.length * 2);
  });
});
