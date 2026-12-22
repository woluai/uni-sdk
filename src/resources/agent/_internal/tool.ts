// Plumbing shared by the tool packs and the loop.
import type { ToolResult, ToolSpec } from "../types";

export function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function failed(e: unknown): ToolResult {
  return { content: errText(e), isError: true };
}

export function tool(
  name: string,
  description: string,
  parameters: Record<string, unknown>,
  execute: ToolSpec["execute"],
): ToolSpec {
  return { definition: { type: "function", function: { name, description, parameters } }, execute };
}

/** Turn a throw or rejection into an error result. A sync `run` stays sync. */
export function attempt(run: ToolSpec["execute"]): ToolSpec["execute"] {
  return (input, signal) => {
    try {
      const out = run(input, signal);
      return out instanceof Promise ? out.catch(failed) : out;
    } catch (e) {
      return failed(e);
    }
  };
}

/** A model-supplied argument that should be an object, else undefined. */
export function objectArg(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

/** Reads a collection-name argument, throwing when it is outside the allowlist. */
export function allowlist(collections?: readonly string[]): (name: unknown) => string {
  const allowed = collections ? new Set(collections) : null;
  return (name) => {
    const collection = String(name ?? "");
    if (allowed && !allowed.has(collection)) {
      throw new Error(`collection "${collection}" is not in the tool allowlist`);
    }
    return collection;
  };
}
