// What the cloud backend keeps of its last answers, so that asking the same query
// again brings only the rows that changed (PROTOCOL.md "Storage"). Reads alone, in
// memory alone: nothing here is unsent, and all of it can be asked for again.
import { base64ToBytes } from "../../core/_internal/base64";
import type { BackendPage, BackendRecord } from "./types";

/** `/query-v2`'s answer. A gateway without `held` sends the plain page: no `epoch`. */
export type QueryAnswer = { nextCursor?: string } & (
  | { epoch: number; same: true }
  | { epoch: number; syncIds: number[]; records: (BackendRecord & { syncId: number })[] }
  | { epoch?: undefined; records: BackendRecord[] }
);

export interface HeldPage {
  epoch: number;
  syncIds: number[];
  /** Sync id → the record as JSON. As text: a caller may change what it is given, and its size is known. */
  rows: Map<number, string>;
  size: number;
}

// ponytail: one budget for all pages, the longest unused go first. 16M characters
// hold about nine lists of 1,000 rows of 1.8 KB.
const MAX_CHARS = 16_000_000;

/**
 * Whose rows a token reads: the person in a JWT, or the API key itself. Null when the
 * token doesn't say. A desktop's launch secret stands for whoever is signed in, and
 * sync ids are small numbers every account has, so a guess could show one person's
 * rows to another. Not a check of the token: that is the server's.
 */
// ponytail: an OAuth app's access token is opaque, so such an app gets whole pages.
// Let the node client say whose it is if one reads big lists again and again.
export function accountOf(token: string): string | null {
  if (/^(uapi|uagt)_/.test(token)) return token;
  try {
    const part = (token.split(".")[1] ?? "").replace(/-/g, "+").replace(/_/g, "/");
    const { sub } = JSON.parse(new TextDecoder().decode(base64ToBytes(part)));
    return typeof sub === "string" && sub ? sub : null;
  } catch {
    return null;
  }
}

/** The pages of one account: another's first question drops them. */
export class HeldPages {
  private account: string | null = null;
  private pages = new Map<string, HeldPage>();
  private size = 0;

  get(account: string | null, key: string): HeldPage | undefined {
    if (account !== this.account) {
      this.account = account;
      this.pages.clear();
      this.size = 0;
    }
    return this.pages.get(key);
  }

  /** The whole page, put together from `answer` and the rows named in the question. Null: rows are missing. */
  take(
    account: string | null,
    key: string,
    named: HeldPage | undefined,
    answer: QueryAnswer,
  ): BackendPage | null {
    const next = answer.nextCursor === undefined ? {} : { nextCursor: answer.nextCursor };
    if (answer.epoch === undefined) {
      this.keep(account, key, null);
      return named ? null : { records: answer.records, ...next };
    }
    // Numbers from another epoch are other rows.
    const old = named?.epoch === answer.epoch ? named.rows : new Map<number, string>();
    const sent = new Map<number, string>();
    let syncIds: number[];
    if ("same" in answer) {
      if (!named) return null;
      syncIds = named.syncIds;
    } else {
      syncIds = answer.syncIds;
      for (const { syncId, ...record } of answer.records) sent.set(syncId, JSON.stringify(record));
    }
    const rows = new Map<number, string>();
    let size = 0;
    for (const id of syncIds) {
      const row = sent.get(id) ?? old.get(id);
      if (row === undefined) {
        this.keep(account, key, null);
        return null;
      }
      rows.set(id, row);
      size += row.length;
    }
    this.keep(account, key, { epoch: answer.epoch, syncIds, rows, size });
    return { records: Array.from(rows.values(), (row) => JSON.parse(row)), ...next };
  }

  private keep(account: string | null, key: string, page: HeldPage | null): void {
    // The account changed while the answer was on its way.
    if (account !== this.account) return;
    this.size += (page?.size ?? 0) - (this.pages.get(key)?.size ?? 0);
    this.pages.delete(key);
    if (page) this.pages.set(key, page);
    for (const [oldest, { size }] of this.pages) {
      if (this.size <= MAX_CHARS) break;
      this.pages.delete(oldest);
      this.size -= size;
    }
  }
}
