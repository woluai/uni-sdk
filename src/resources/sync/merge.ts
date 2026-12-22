// The metadata-merge primitives shared by the CLIENT optimistic path
// (`WorkspaceSync.apply`) and the in-memory `FakeSyncServer`. Kept in ONE place
// so the local optimistic result can never drift from the server's merge — the
// "mirror the server merge in JS exactly" requirement (incl. `null` removing a
// key) is enforced by both sides calling the same function.

/**
 * The metadata a write leaves behind. `replace` swaps it wholesale; otherwise
 * `patch` is shallow-merged over `current`, where a JSON `null` value REMOVES
 * that key (the documented delete-a-field convention). `current` is not mutated.
 */
export function nextMetadata(
  current: Record<string, unknown> | undefined,
  replace: Record<string, unknown> | undefined,
  patch: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (replace !== undefined) return { ...replace };
  const out: Record<string, unknown> = { ...current };
  if (patch !== undefined) {
    for (const key of Object.keys(patch)) {
      const value = patch[key];
      if (value === null) delete out[key];
      else out[key] = value;
    }
  }
  return out;
}
