// Steps shared by the text-generation resources (chat.completions, messages, responses).
import type { Core, RequestOptions } from "../../core/core";

/** Non-streaming POST: `compression` falls back to the client-level default when unset. */
export function generationPost(core: Core, params: { compression?: boolean }): RequestOptions {
  return {
    method: "POST",
    body: { ...params, compression: params.compression ?? core.defaultCompression },
  };
}

/** The SSE `event:` name, else the frame's own `type`. */
export function frameType(
  parsed: Record<string, unknown>,
  eventName: string | undefined,
): string | undefined {
  return eventName ?? (typeof parsed.type === "string" ? parsed.type : undefined);
}

export function streamUsage(input?: number, output?: number, total?: number) {
  const input_tokens = input ?? 0;
  const output_tokens = output ?? 0;
  return { input_tokens, output_tokens, total_tokens: total ?? input_tokens + output_tokens };
}
