// The run-level events both wires carry under the same names and shapes (bridge:
// SSE events; relay: frame `type`s).

export interface RunEventHandlers {
  onLine(line: string): void;
  onExit(exit: { code: number | null; canceled: boolean; stderr: string }): void;
  onMcpList?(id: string): void;
  onMcpCall?(id: string, name: string, args: unknown): void;
}

/** Route one run event to its handler; anything unknown or malformed is dropped. */
export function dispatchRunEvent(
  name: unknown,
  data: Record<string, unknown>,
  handlers: RunEventHandlers,
): void {
  switch (name) {
    case "line":
      if (typeof data.line === "string") handlers.onLine(data.line);
      break;
    case "exit":
      handlers.onExit({
        code: typeof data.code === "number" ? data.code : null,
        canceled: data.canceled === true,
        stderr: typeof data.stderr === "string" ? data.stderr : "",
      });
      break;
    case "mcp-list":
      if (typeof data.id === "string") handlers.onMcpList?.(data.id);
      break;
    case "mcp-call":
      if (typeof data.id === "string" && typeof data.name === "string") {
        handlers.onMcpCall?.(data.id, data.name, data.arguments);
      }
      break;
  }
}
