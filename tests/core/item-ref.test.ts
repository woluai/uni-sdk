import { describe, expect, test } from "bun:test";
import {
  type ItemRef,
  artifactRefToItemRef,
  formatItemRef,
  itemRefToArtifactRef,
  parseItemRef,
} from "../../src";

const REF: ItemRef = { app: "docs", type: "document", id: "d1", workspaceId: "ws-1" };

describe("ItemRef", () => {
  test("text form", () => {
    expect(formatItemRef(REF)).toBe("wolu://item/ws-1/docs/document/d1");
    expect(parseItemRef("wolu://item/ws-1/docs/document/d1")).toEqual(REF);
  });

  test("every part and the fragment survive the round trip", () => {
    const ref: ItemRef = {
      app: "plugins/whiteboard",
      type: "board",
      id: "a b/c?d#e%f",
      workspaceId: "ws",
      fragment: { ids: ["x?&y", "z"] },
    };
    const text = formatItemRef(ref);
    expect(
      text.startsWith("wolu://item/ws/plugins%2Fwhiteboard/board/a%20b%2Fc%3Fd%23e%25f?f="),
    ).toBe(true);
    expect(parseItemRef(text)).toEqual(ref);
  });

  test("an empty fragment is the whole item", () => {
    expect(formatItemRef({ ...REF, fragment: {} })).toBe(formatItemRef(REF));
    expect(parseItemRef(`${formatItemRef(REF)}?f=%7B%7D`)).toEqual(REF);
  });

  test("refuses anything malformed", () => {
    const base = "wolu://item/ws/docs/document/d1";
    for (const text of [
      "",
      "wolu://item/",
      "wolu://item/ws/docs/document",
      "wolu://item/ws/docs/document/",
      `${base}/`,
      `${base}/extra`,
      "wolu://item//docs/document/d1",
      "uniref://item/ws/docs/document/d1",
      ` ${base}`,
      `${base} `,
      `${base}#x`,
      "wolu://item/ws/docs/document/a b",
      "wolu://item/ws/docs/document/%zz",
      "wolu://item/ws/docs/document/%C3",
      "wolu://item/ws/docs/document/..",
      "wolu://item/ws/docs/document/%2E%2E",
      "wolu://item/ws/docs/document/%00",
      `${base}?`,
      `${base}?f=`,
      `${base}?x=1`,
      `${base}?f=%5B1%5D`,
      `${base}?f=nope`,
      `${base}?f=%7B%7D&g=1`,
      `${base}?f=%7B%7D?`,
    ]) {
      expect(parseItemRef(text)).toBeNull();
    }
  });

  test("formatting refuses a part that could not be read back", () => {
    expect(() => formatItemRef({ ...REF, id: "" })).toThrow(/ItemRef/);
    expect(() => formatItemRef({ ...REF, id: ".." })).toThrow(/ItemRef/);
  });

  test("converts to and from ArtifactRef (kind = type)", () => {
    const ref = { ...REF, fragment: { ids: ["a"] } };
    const artifact = itemRefToArtifactRef(ref);
    expect(artifact).toEqual({
      app: "docs",
      objectId: "d1",
      kind: "document",
      workspaceId: "ws-1",
      fragment: { ids: ["a"] },
    });
    expect(artifactRefToItemRef(artifact)).toEqual(ref);
    expect(artifactRefToItemRef({ app: "docs", objectId: "d1", kind: "document" }, "ws-1")).toEqual(
      REF,
    );
    expect(artifactRefToItemRef({ app: "docs", objectId: "d1", kind: "document" })).toBeNull();
    expect(artifactRefToItemRef({ app: "docs", path: "a.md" }, "ws-1")).toBeNull();
  });
});
