// `ItemRef` — the one way to point at an item: projects, chat attachments,
// @-mentions, memory provenance and other apps all use it (PROTOCOL.md §Items).
//
//   wolu://item/<workspaceId>/<app>/<type>/<id>[?f=<fragment JSON>]
//
// every part percent-encoded. Imports nothing at runtime, so any entry can use it.
import { UnifiedError } from "../core/errors";
import type { ArtifactRef } from "./openArtifact";

export interface ItemRef {
  /** The app's id: "docs", "todo", or "plugins/<id>". */
  app: string;
  /** The declared item type name, not the storage collection. */
  type: string;
  id: string;
  /** The workspace holding the record: the owner's. */
  workspaceId: string;
  /** The app's own locator of a part. Absent or `{}` = the whole item. */
  fragment?: Record<string, unknown>;
}

const PREFIX = "wolu://item/";
/** What `encodeURIComponent` can produce. */
const ENCODED = /^(?:[A-Za-z0-9\-_.!~*'()]|%[0-9A-Fa-f]{2})+$/;

/** A part that can stand in a URL path: not empty, `.`, `..` or holding control characters. */
function isPart(v: unknown): v is string {
  if (typeof v !== "string" || v === "" || v === "." || v === "..") return false;
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i);
    if (c < 32 || c === 127) return false;
  }
  return true;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function decode(part: string): string | null {
  if (!ENCODED.test(part)) return null;
  try {
    return decodeURIComponent(part);
  } catch {
    return null;
  }
}

/** The text form of a reference. Throws `invalid_input` for a part that can't stand in it. */
export function formatItemRef(ref: ItemRef): string {
  const parts = [ref.workspaceId, ref.app, ref.type, ref.id];
  if (!parts.every(isPart)) {
    throw new UnifiedError("invalid_input", "an ItemRef needs workspaceId, app, type and id");
  }
  const fragment = ref.fragment && Object.keys(ref.fragment).length ? ref.fragment : null;
  return `${PREFIX}${parts.map(encodeURIComponent).join("/")}${
    fragment ? `?f=${encodeURIComponent(JSON.stringify(fragment))}` : ""
  }`;
}

/** Read the text form. Null for anything malformed: nothing is guessed or repaired. */
export function parseItemRef(text: string): ItemRef | null {
  if (typeof text !== "string" || !text.startsWith(PREFIX)) return null;
  const [path = "", query, extra] = text.slice(PREFIX.length).split("?");
  if (extra !== undefined) return null;
  const parts = path.split("/").map(decode);
  if (parts.length !== 4 || !parts.every(isPart)) return null;
  const [workspaceId, app, type, id] = parts as [string, string, string, string];
  const ref: ItemRef = { app, type, id, workspaceId };
  if (query === undefined) return ref;
  const json = query.startsWith("f=") ? decode(query.slice(2)) : null;
  if (json === null) return null;
  let fragment: unknown;
  try {
    fragment = JSON.parse(json);
  } catch {
    return null;
  }
  if (!isObject(fragment)) return null;
  if (Object.keys(fragment).length) ref.fragment = fragment;
  return ref;
}

/** The same item as an `ArtifactRef` (its `kind` is the item type). */
export function itemRefToArtifactRef(ref: ItemRef): ArtifactRef {
  return {
    app: ref.app,
    objectId: ref.id,
    kind: ref.type,
    workspaceId: ref.workspaceId,
    ...(ref.fragment && Object.keys(ref.fragment).length ? { fragment: ref.fragment } : {}),
  };
}

/**
 * An `ArtifactRef` as an item reference, or null when it does not name one
 * (no app, id, kind or workspace). `workspaceId` is used when the ref has none.
 */
export function artifactRefToItemRef(ref: ArtifactRef, workspaceId?: string): ItemRef | null {
  const ws = ref.workspaceId ?? workspaceId;
  if (!isPart(ref.app) || !isPart(ref.kind) || !isPart(ref.objectId) || !isPart(ws)) return null;
  return {
    app: ref.app,
    type: ref.kind,
    id: ref.objectId,
    workspaceId: ws,
    ...(ref.fragment && Object.keys(ref.fragment).length ? { fragment: ref.fragment } : {}),
  };
}
