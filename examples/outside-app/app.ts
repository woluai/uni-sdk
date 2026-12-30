// What this app is, to Wolu: one item type and two actions. `server.ts` serves
// them and `register.ts` declares them. Only the public package is imported.
import type { ItemType } from "@unifiedai/sdk";
import { type Action, ActionError, write } from "@unifiedai/sdk/server";

/** Your own id once you register it. */
export const APP_ID = "todo-example";

export const itemTypes: ItemType[] = [
  {
    type: "list",
    label: "To-do list",
    collection: "lists",
    titleField: "title",
    previewField: "preview",
  },
];

export interface Task {
  text: string;
  done: boolean;
}

const open = (tasks: unknown) =>
  ((tasks ?? []) as Task[]).filter((t) => !t.done).map((t) => t.text);

export const actions: Record<string, Action> = {
  open_tasks: {
    description: "The tasks still to do on each to-do list, with the list's id.",
    effect: "read",
    params: { type: "object", properties: {}, additionalProperties: false },
    async run(_args, { data }) {
      const { records } = await data.list("lists");
      return { result: records.map((l) => ({ id: l.id, title: l.title, open: open(l.tasks) })) };
    },
  },
  add_task: {
    description: "Add a task to a to-do list.",
    effect: "edit",
    params: {
      type: "object",
      properties: {
        listId: { type: "string", description: "A list's id, from open_tasks." },
        text: { type: "string", minLength: 1, maxLength: 500 },
      },
      required: ["listId", "text"],
      additionalProperties: false,
    },
    async run({ listId, text }, { data }) {
      const list = await data.get("lists", listId);
      if (!list) throw new ActionError("That list no longer exists.");
      const tasks = [...((list.tasks ?? []) as Task[]), { text, done: false }];
      // The app never writes: it answers with the write, and Wolu makes it.
      return {
        writes: [write.patch("lists", listId, { tasks, preview: open(tasks).join("\n") })],
        summary: `Add “${text}” to ${list.title}`,
      };
    },
  },
};
