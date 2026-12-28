import { expect, test } from "bun:test";
import { UnifiedAI } from "../../src/core/client";
import type { RegisterAppInput } from "../../src/resources/actions";

test("registerApp takes no OAuth client: only an operator links one", async () => {
  // @ts-expect-error unified-api answers 403 oauth_client_taken.
  const refused: RegisterAppInput = { appId: "notes", oauthClientId: "notes" };
  expect(refused.appId).toBe("notes");

  const sent: unknown[] = [];
  const sdk = new UnifiedAI({
    apiUrl: "https://example.test",
    token: "t",
    fetch: (async (url: string, init: RequestInit) => {
      sent.push([init.method, new URL(url).pathname, JSON.parse(String(init.body))]);
      return Response.json({ code: "oauth_client_taken", message: "taken" }, { status: 403 });
    }) as unknown as typeof fetch,
  });
  const input = { appId: "notes", display: { name: "Notes" }, declaredScopes: ["files"] };
  await expect(sdk.actions.registerApp(input)).rejects.toMatchObject({
    status: 403,
    body: { code: "oauth_client_taken" },
  });
  expect(sent).toEqual([["POST", "/api/v1/registry/apps", input]]);
});
