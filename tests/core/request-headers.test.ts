import { describe, expect, it } from "bun:test";
import { UnifiedAI } from "../../src/index";

const TURN = "9b2f64e0-1111-4222-8333-444444444444";

/** A gateway that answers each model call from `replies` and keeps the headers it saw. */
function gateway(replies: object[]) {
  const seen: Record<string, string>[] = [];
  const fetch = (async (_url: unknown, init: RequestInit) => {
    seen.push(init.headers as Record<string, string>);
    const delta = replies[seen.length - 1] ?? { content: "done" };
    if (!String(init.body).includes('"stream":true')) return Response.json({ choices: [] });
    const finish_reason = "tool_calls" in delta ? "tool_calls" : "stop";
    const chunk = (c: object) => `data: ${JSON.stringify({ choices: [c] })}\n\n`;
    return new Response(
      `${chunk({ index: 0, delta, finish_reason: null })}${chunk({ index: 0, delta: {}, finish_reason })}data: [DONE]\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    );
  }) as unknown as typeof globalThis.fetch;
  return {
    seen,
    sdk: new UnifiedAI({ apiUrl: "https://gateway.test", token: "t", appId: "wolu", fetch }),
  };
}

describe("per-call headers", () => {
  it("reach every step of an agent run", async () => {
    const call = {
      index: 0,
      id: "c1",
      type: "function",
      function: { name: "noop", arguments: "{}" },
    };
    const { sdk, seen } = gateway([{ tool_calls: [call] }, { content: "done" }]);
    const result = await sdk.agent.run({
      prompt: "hi",
      headers: { "X-Wolu-Turn": TURN },
      tools: [
        {
          definition: {
            type: "function",
            function: { name: "noop", description: "", parameters: {} },
          },
          execute: async () => ({ content: "ok" }),
        },
      ],
    });
    expect(result.ok).toBe(true);
    expect(seen.map((h) => h["x-wolu-turn"])).toEqual([TURN, TURN]);
  });

  it("reach a plain completion, and are absent without the option", async () => {
    const { sdk, seen } = gateway([]);
    const params = {
      model: "m",
      messages: [{ role: "user" as const, content: "hi" }],
      stream: false as const,
    };
    await sdk.chat.completions.create(params, { headers: { "x-wolu-turn": TURN } });
    await sdk.chat.completions.create(params);
    expect(seen.map((h) => h["x-wolu-turn"])).toEqual([TURN, undefined]);
  });

  it("cannot carry or replace the SDK's own headers", async () => {
    const { sdk, seen } = gateway([]);
    const mine = {
      Authorization: "Bearer evil",
      "Content-Type": "text/plain",
      accept: "x",
      "X-Unified-App": "other",
      "X-Unified-Caller": "agent",
    };
    await sdk.request("/x", { method: "POST", body: {}, headers: mine });
    for await (const _ of sdk.chat.completions.create(
      { model: "m", messages: [], stream: true },
      { headers: mine },
    )) {
      // drain
    }
    for (const h of seen) {
      expect(h).toMatchObject({
        authorization: "Bearer t",
        "content-type": "application/json",
        "x-unified-app": "wolu",
      });
      expect(Object.values(h).join()).not.toContain("evil");
      expect(h["x-unified-caller"]).toBeUndefined();
    }
    expect(seen[1]!.accept).toBe("text/event-stream");

    // With no token the fetch layer carries auth; a caller still cannot.
    const anon: Record<string, string>[] = [];
    const sdk2 = new UnifiedAI({
      apiUrl: "https://gateway.test",
      token: "",
      fetch: (async (_u: unknown, init: RequestInit) => {
        anon.push(init.headers as never);
        return Response.json({});
      }) as never,
    });
    await sdk2.request("/x", { headers: mine });
    expect(anon[0]!.authorization).toBeUndefined();
  });
});
