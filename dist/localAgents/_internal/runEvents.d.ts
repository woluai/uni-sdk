export interface RunEventHandlers {
    onLine(line: string): void;
    onExit(exit: {
        code: number | null;
        canceled: boolean;
        stderr: string;
    }): void;
    onMcpList?(id: string): void;
    onMcpCall?(id: string, name: string, args: unknown): void;
}
/** Route one run event to its handler; anything unknown or malformed is dropped. */
export declare function dispatchRunEvent(name: unknown, data: Record<string, unknown>, handlers: RunEventHandlers): void;
//# sourceMappingURL=runEvents.d.ts.map