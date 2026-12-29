// The big pages a client has read, so that the next time only the rows that changed are sent. An
// app that reads every memory of a space reads about 1.8 MB, nearly always unchanged.
//
// Nothing is answered from here alone. The server is told the ids that are held (`held` of
// `/query-v2`) and says which rows the page has now, in order. An id is one row as it was at one
// write, in one workspace: a held row is used only under its own id, and only when the server
// answers with the same `epoch`, which names the workspace too.
import type { BackendPage, BackendRecord } from "./types";

/** `epoch` is opaque. With nothing held, no ids are sent. */
export interface Held {
  epoch?: string;
  syncIds: number[];
}

type HeldRecord = BackendRecord & { syncId: number };
export type HeldAnswer = { nextCursor?: string } & (
  | { epoch: string; same: true }
  | { epoch: string; syncIds: number[]; records: HeldRecord[] }
  /** A server that does not know `held`, or something in between that made its own answer. */
  | { epoch?: undefined; records: BackendRecord[] }
);

/** The rows as JSON: a caller may change what it was given. */
interface Page {
  epoch: string;
  syncIds: number[];
  json: string;
}

/** A smaller page is read again whole. */
const MIN_CHARS = 64 * 1024;
/** All pages together, 8 to 16 MB of memory. One may take half. */
const MAX_CHARS = 8 * 1024 * 1024;

export class HeldPages {
  /** By query, the oldest use first. */
  private readonly pages = new Map<string, Page>();
  private chars = 0;

  constructor(private readonly maxChars = MAX_CHARS) {}

  /** What to send as `held` with this query. */
  ask(key: string): Held {
    const page = this.pages.get(key);
    if (!page) return { syncIds: [] };
    this.pages.delete(key);
    this.pages.set(key, page);
    return { epoch: page.epoch, syncIds: page.syncIds };
  }

  /**
   * The page, from what `ask` gave (`held`), its answer and the rows here. Null when they do not
   * make it whole (another answer came in between, or it does not say which rows it left out):
   * then it has to be asked for without `held`.
   */
  take(key: string, held: Held, answer: HeldAnswer): BackendPage | null {
    if (answer.epoch === undefined) {
      // Named rows may be missing without a word: the desktop's proxy puts rows of its own into
      // the server's answer and passes on the records alone. Nothing is named the next time.
      this.drop(key);
      return held.syncIds.length ? null : answer;
    }
    const { epoch, nextCursor } = answer;
    // Another account, or a restored workspace: nothing of the one before stays.
    for (const [k, page] of this.pages) if (page.epoch !== epoch) this.drop(k);
    const page = this.pages.get(key);
    // The answer is about the ids that were sent.
    const mine = page?.syncIds === held.syncIds ? page : undefined;
    let records: HeldRecord[] = mine ? JSON.parse(mine.json) : [];
    if ("same" in answer) {
      if (!mine) return null;
    } else {
      const rows = new Map([...records, ...answer.records].map((r) => [r.syncId, r]));
      records = answer.syncIds.flatMap((id) => rows.get(id) ?? []);
      if (records.length !== answer.syncIds.length) return null;
      this.hold(key, { epoch, syncIds: answer.syncIds, json: JSON.stringify(records) });
    }
    return { records, ...(nextCursor === undefined ? {} : { nextCursor }) };
  }

  private hold(key: string, page: Page): void {
    this.drop(key);
    if (page.json.length < MIN_CHARS || page.json.length > this.maxChars / 2) return;
    this.pages.set(key, page);
    this.chars += page.json.length;
    for (const oldest of this.pages.keys()) {
      if (this.chars <= this.maxChars) break;
      this.drop(oldest);
    }
  }

  private drop(key: string): void {
    this.chars -= this.pages.get(key)?.json.length ?? 0;
    this.pages.delete(key);
  }
}
