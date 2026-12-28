// When the board does its work (board.ts): list the sessions now and then, send the answers that are due,
// have what was newly said read. The daemon ticks it; the panel's requests refresh it.

import type { Database } from "bun:sqlite";
import { asks, type Ask, type BoardColumns, boardColumns, type BoardSource, keepSessions, recoverSends, sendAnswers, UNDO_MS } from "./board.ts";
import { askModel, type AskModel, dueMatters, readDue } from "./board-read.ts";
import type { ThreadState } from "./handoffs.ts";
import { log } from "./util.ts";

/** Listing the sessions costs about half a second of CPU: this often on its own, sooner while the panel shows the board. */
const LIST_EVERY_MS = 30_000;
const LIST_FRESH_MS = 8_000;

export interface BoardOptions {
  source: BoardSource;
  /** settings boardMiscGroups. */
  miscGroups: () => string[];
  ask?: AskModel;
  undoMs?: number;
}

export class Board {
  private listedAt = -Infinity;
  private up: boolean | null = null;
  private listing: Promise<void> | null = null;
  private sending: Promise<void> | null = null;
  private reading: Promise<void> | null = null;
  private timers = new Set<ReturnType<typeof setTimeout>>();

  constructor(private readonly db: Database, private readonly o: BoardOptions) {
    const back = recoverSends(db);
    if (back) log(`board: ${back} answer(s) were being sent when the daemon stopped; checking whether they arrived`);
  }

  /** One daemon tick: never waits for the model. `on` false (another handler): only answers already given go out. */
  async tick(on: boolean): Promise<void> {
    if (on) await this.list(LIST_EVERY_MS);
    await this.send();
    if (!on || this.reading || !this.up || !dueMatters(this.db, this.o.miscGroups()).length) return;
    this.reading = readDue(this.db, this.o.source, this.o.miscGroups(), this.o.ask ?? askModel)
      .then((n) => log(`board: read ${n} matter(s)`), (e) => log(`board: reading failed: ${String((e as Error).stack ?? e).slice(0, 400)}`))
      .finally(() => { this.reading = null; });
  }

  /** For the panel: list again if the last look is over a few seconds old. False when the source is closed. */
  async refresh(): Promise<boolean> {
    await this.list(LIST_FRESH_MS);
    return this.up === true;
  }

  private list(olderThan: number): Promise<void> {
    if (Date.now() - this.listedAt < olderThan) return Promise.resolve();
    this.listing ??= this.o.source.list().then((listed) => {
      this.up = listed !== null;
      this.listedAt = Date.now();
      if (listed) keepSessions(this.db, this.o.source.name, listed);
    }).catch((e) => log(`board: listing failed: ${String(e).slice(0, 200)}`)).finally(() => { this.listing = null; });
    return this.listing;
  }

  /** Answers one pass at a time: two could both look for the same answer and both send it. */
  private send(): Promise<void> {
    this.sending ??= sendAnswers(this.db, this.o.source).then((r) => {
      if (r.sent || r.failed) {
        log(`board: ${r.sent} answer(s) sent${r.failed ? `, ${r.failed} failed` : ""}`);
        this.listedAt = -Infinity; // the sessions are at work now
      }
    }).catch((e) => log(`board: sending failed: ${String(e).slice(0, 200)}`)).finally(() => { this.sending = null; });
    return this.sending;
  }

  /** I answered: send once it can no longer be taken back, not at the next tick. The ledger holds the time, so a restart only makes it late. */
  answered(inMs = UNDO_MS): void {
    const timer = setTimeout(async () => {
      this.timers.delete(timer);
      await this.sending; // a pass under way began before this one was due
      await this.send();
    }, inMs + 50);
    this.timers.add(timer);
  }

  columns(threads: Map<string, ThreadState> | null): BoardColumns {
    return boardColumns(this.db, { miscGroups: this.o.miscGroups(), threads });
  }

  /** What waits for me; null while a round of reading is under way, so what it finds is told of at once. */
  asks(): Ask[] | null {
    return this.reading ? null : asks(this.db, this.o.miscGroups());
  }

  get isReading(): boolean {
    return this.reading !== null;
  }

  stop(): void {
    for (const timer of this.timers) clearTimeout(timer);
  }
}
