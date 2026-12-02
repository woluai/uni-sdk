import { type LocalAgentDirListing } from "./dirListing.js";
/** Ports the desktop server tries, in order (agent-bridge.md § Discovery). */
export declare const BRIDGE_PORTS: readonly [47825, 47826, 47827, 47828, 47829];
export interface BridgeDetectResult {
    claudeCode: {
        found: boolean;
        path: string | null;
    };
    cursor: {
        found: boolean;
        path: string | null;
    };
    /**
     * This machine's identity — the SAME `deviceId` the desktop registers with on
     * the agent relay, plus the account's name for it. Present only on the
     * AUTHENTICATED `/detect` (never on the unauthenticated `/health`), and null
     * on a desktop that has no auth state yet.
     *
     * Their whole purpose is de-duplication: a browser paired to this desktop can
     * see that a relay host in its `GET /hosts` listing IS the machine on the
     * other end of the loopback bridge, and offer one device row instead of two.
     */
    deviceId?: string | null;
    deviceName?: string | null;
}
export interface BridgeStartBody {
    lane: "claude-code" | "cursor";
    runId: string;
    prompt: string;
    model: string | null;
    effort?: string | null;
    /** Claude Code only; the caller's system instructions. */
    systemPrompt?: string | null;
    resume?: string | null;
    workspace?: string | null;
    trustWorkspace?: boolean;
    extraDirs?: string[];
    mcp: boolean;
}
export interface BridgeRunHandlers {
    onLine(line: string): void;
    onExit(exit: {
        code: number | null;
        canceled: boolean;
        stderr: string;
    }): void;
    onMcpList?(id: string): void;
    onMcpCall?(id: string, name: string, args: unknown): void;
    /** Transport-level failure (stream died before `exit`). */
    onError?(message: string): void;
}
export interface BridgeEventStream {
    close(): void;
}
export declare function bridgeOrigin(port: number): string;
/**
 * A human label for the consent modal — the browser's origin is shown by the
 * desktop alongside it. `configureLocalAgents({ clientName })` overrides the
 * generic product name, so a surface the user already recognizes (the web
 * client, a named marketplace app) is named as itself on the card rather than
 * as "some UnifiedAI app".
 */
export declare function defaultPairName(): string;
interface RequestOptions {
    method?: string;
    body?: unknown;
    /** Omit the timeout — used by `pick-folder`, which blocks on a native dialog. */
    noTimeout?: boolean;
}
/** What makes a bridge client other than the default one. */
export interface BridgeClientOptions {
    /**
     * Where this client's bridge listens on loopback: a port, or a function asked
     * again after a network failure (a tunnel that was reopened on a new port).
     * Given, the client never probes the port range and keeps its token in memory
     * instead of in this origin's localStorage, so it never touches the pairing
     * with the bridge on this machine.
     */
    port: number | ((fresh: boolean) => number | Promise<number>);
    /**
     * Get a token from the bridge at `origin` (its `POST /pair`), however this
     * bridge is paired with. Omitted, the client pairs like the default one: by
     * account credential, else the host's consent prompt.
     */
    pair?: (origin: string) => Promise<string>;
}
/**
 * One bridge, one port, one token. `createBridgeClient()` with no options is
 * the bridge on this machine, found by probing and paired by origin — the
 * module-level exports below are that instance. With `{ port, pair }` it is a
 * second, independent client for a bridge reached some other way (a forwarded
 * port to another machine's agent host), sharing no state with the first.
 */
export declare function createBridgeClient(options?: BridgeClientOptions): {
    token: () => string | null;
    /**
     * Whether this origin has paired before. Source selection uses this as the
     * auto-activation gate: a page that has never paired must not probe its way
     * into raising a consent modal on somebody's desktop at page load.
     */
    hasToken: () => boolean;
    /** Forget the token ("Disconnect", or a 401 we could not re-pair through). */
    clearToken: () => void;
    discover: (force?: boolean) => Promise<number | null>;
    invalidatePort: () => void;
    health: () => Promise<{
        ok: boolean;
        port: number | null;
    }>;
    pair: (name?: string, silent?: boolean) => Promise<string>;
    ensureToken: () => Promise<string>;
    request: <T>(path: string, opts?: RequestOptions) => Promise<T>;
    detect: () => Promise<BridgeDetectResult>;
    cursorModels(json: boolean): Promise<string>;
    startRun(body: BridgeStartBody): Promise<void>;
    stopRun(runId: string): Promise<void>;
    mcpResult(id: string, result: unknown): Promise<void>;
    /** List a directory on the bridge's machine (omit `path` for the default root). */
    listDir(path?: string): Promise<LocalAgentDirListing>;
    /** Opens the host's native folder dialog. Long request; one at a time. */
    pickFolder(): Promise<string | null>;
    openRunEvents: (runId: string, handlers: BridgeRunHandlers) => Promise<BridgeEventStream>;
};
export type BridgeClient = ReturnType<typeof createBridgeClient>;
export declare const bridgeToken: () => string | null;
export declare const hasBridgeToken: () => boolean;
export declare const clearBridgeToken: () => void;
export declare const discoverBridge: (force?: boolean) => Promise<number | null>;
export declare const invalidateBridgePort: () => void;
export declare const bridgeHealth: () => Promise<{
    ok: boolean;
    port: number | null;
}>;
export declare const pairBridge: (name?: string, silent?: boolean) => Promise<string>;
export declare const ensureBridgeToken: () => Promise<string>;
export declare const bridgeDetect: () => Promise<BridgeDetectResult>;
export declare const bridgeCursorModels: (json: boolean) => Promise<string>;
export declare const bridgeStartRun: (body: BridgeStartBody) => Promise<void>;
export declare const bridgeStopRun: (runId: string) => Promise<void>;
export declare const bridgeMcpResult: (id: string, result: unknown) => Promise<void>;
export declare const bridgeListDir: (path?: string) => Promise<LocalAgentDirListing>;
export declare const bridgePickFolder: () => Promise<string | null>;
export declare const openRunEvents: (runId: string, handlers: BridgeRunHandlers) => Promise<BridgeEventStream>;
/** Parse one `event:`/`data:` frame and route it. Exported for tests. */
export declare function dispatchFrame(frame: string, handlers: BridgeRunHandlers): void;
export {};
//# sourceMappingURL=bridgeClient.d.ts.map