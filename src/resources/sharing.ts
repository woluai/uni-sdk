// The in-process namespace grants the test doubles check (MemoryBackend,
// FakeSyncServer). On the server, one app reaches another's records only with
// the person's approval (`app.read:` / `app.write:`, PROTOCOL.md §Access).
export { MemoryGrantStore, namespaceAccess, notGrantedError } from "./_kv/sharing";
export type {
  NamespaceGrant,
  NamespaceGrantMode,
  NamespaceGrantee,
  SharingCaller,
} from "./_kv/sharing";
