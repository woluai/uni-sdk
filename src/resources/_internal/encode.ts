// JSON-safe encoding of app-supplied bytes (project snapshots, artifact previews,
// reference resyncs). A string is captured as UTF-8.
import { bytesToBase64 } from "../../core/_internal/base64";

export function encodeContent(content: string | Uint8Array | ArrayBuffer): {
  b64: string;
  encoding: "utf8" | "binary" | "arraybuffer";
} {
  if (typeof content === "string") {
    return { b64: bytesToBase64(new TextEncoder().encode(content)), encoding: "utf8" };
  }
  if (content instanceof Uint8Array) return { b64: bytesToBase64(content), encoding: "binary" };
  return { b64: bytesToBase64(new Uint8Array(content)), encoding: "arraybuffer" };
}

export function encodeSnapshot(snapshot: {
  content: string | Uint8Array | ArrayBuffer;
  preview?: string;
}) {
  const { b64, encoding } = encodeContent(snapshot.content);
  return {
    snapshotB64: b64,
    snapshotEncoding: encoding,
    ...(snapshot.preview !== undefined ? { snapshotPreview: snapshot.preview } : {}),
  };
}
