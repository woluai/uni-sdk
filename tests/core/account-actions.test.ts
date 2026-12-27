import { expect, test } from "bun:test";
import { UnifiedAI } from "../../src/index";

test("sdk.actions.runAccount sends the arguments, then only the approval", async () => {
  const sent: { url: string; body: unknown }[] = [];
  const sdk = new UnifiedAI({
    apiUrl: "https://example.test",
    token: "t",
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input as string, init);
      sent.push({ url: req.url, body: await req.json() });
      return Response.json({ status: "done", result: 1 });
    }) as unknown as typeof fetch,
  });
  await sdk.actions.runAccount("peak", "setWeek", { days: [] });
  await sdk.actions.runAccount("peak", "setWeek", { days: [] }, { approvalId: "a1" });
  const url = "https://example.test/api/v1/apps/peak/actions/setWeek";
  expect(sent).toEqual([
    { url, body: { args: { days: [] } } },
    { url, body: { approvalId: "a1" } },
  ]);
});
