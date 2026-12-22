export declare function encodeContent(content: string | Uint8Array | ArrayBuffer): {
    b64: string;
    encoding: "utf8" | "binary" | "arraybuffer";
};
export declare function encodeSnapshot(snapshot: {
    content: string | Uint8Array | ArrayBuffer;
    preview?: string;
}): {
    snapshotPreview?: string;
    snapshotB64: string;
    snapshotEncoding: "utf8" | "binary" | "arraybuffer";
};
//# sourceMappingURL=encode.d.ts.map