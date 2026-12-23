import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
const BROWSER_BUNDLE = join(ROOT, "dist", "index.browser.js");
const NODE_BUNDLE = join(ROOT, "dist", "node", "index.js");

// These tests assert the structural invariants of the dual-entry build. They
// run AFTER `bun run build` — in CI, the build step always precedes the test
// step. Locally, run `bun run build && bun test tests/bundle` to refresh.

describe("browser bundle is node-free", () => {
  if (!existsSync(BROWSER_BUNDLE)) {
    test.skip("dist/index.browser.js not built yet — run `bun run build`", () => {});
    return;
  }

  const source = readFileSync(BROWSER_BUNDLE, "utf8");

  test("contains no `node:*` specifiers", () => {
    const matches = source.match(/\bnode:[a-z/]+/g);
    expect(matches).toBeNull();
  });

  test("contains no `@napi-rs/keyring` imports", () => {
    expect(source).not.toContain("@napi-rs/keyring");
  });

  test("contains no CommonJS require() calls", () => {
    expect(source).not.toMatch(/\brequire\s*\(/);
  });

  test("UnifiedAI in browser bundle errors on OAuth bootstrap without token", async () => {
    const mod = await import(BROWSER_BUNDLE);
    const sdk = new mod.UnifiedAI();
    await expect(sdk.bootstrap()).rejects.toMatchObject({
      code: "not_implemented",
    });
  });

  test("UnifiedAI in browser bundle accepts trusted-token mode", async () => {
    const mod = await import(BROWSER_BUNDLE);
    const sdk = new mod.UnifiedAI({ token: "test" });
    await expect(sdk.bootstrap()).resolves.toBeUndefined();
  });
});

describe("node bundle has OAuth surface", () => {
  if (!existsSync(NODE_BUNDLE)) {
    test.skip("dist/node/index.js not built yet — run `bun run build`", () => {});
    return;
  }

  test("exports UnifiedAI with OAuth-capable subclass", async () => {
    const mod = await import(NODE_BUNDLE);
    const tokens = {
      access_token: "a",
      refresh_token: "r",
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      user_id: "u",
      client_id: "app_test",
    };
    const sdk = new mod.UnifiedAI({
      appId: "app_test",
      keychain: {
        get: async () => tokens,
        set: async () => {},
        clear: async () => {},
      },
    });
    // The base class ignores the keychain and rejects bootstrap() without a token.
    await sdk.bootstrap();
    expect(sdk.identity()).toEqual({ user_id: "u", client_id: "app_test" });
  });
});
