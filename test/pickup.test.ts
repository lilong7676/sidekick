import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, setMeta, type EventRow } from "../src/db.ts";
import { acknowledge, lastReaction, PICKUP_WINDOW_MS, pickedUp, reactPickedUp, toReact } from "../src/pickup.ts";

const freshDb = () => {
  const db = openDb(mkdtempSync(join(tmpdir(), "sidekick-pickup-")));
  setMeta(db, "slack.whoami", JSON.stringify({ userId: "UME", workspace: "acme" }));
  return db;
};
let seq = 0;

/**
 * A Slack event handed to a session (desk waiter `to`, "inbox" by default) or left to a task, and, with
 * `ackedAgoMs`, one the session said it will answer that long ago.
 */
function event(db: ReturnType<typeof openDb>, ev: { kind?: string; channel?: string; ts?: string; thread_ts?: string | null; user_id?: string; text?: string; to?: string; ackedAgoMs?: number; task?: string }, now: number): number {
  seq += 1;
  const ts = ev.ts ?? `100.${String(seq).padStart(6, "0")}`;
  return Number(db.prepare(`INSERT INTO events (source, kind, dedupe_key, channel, ts, thread_ts, user_id, text, received_at, delivered_at, delivered_to, acked_at, task_id)
    VALUES ('slack', ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`)
    .run(ev.kind ?? "mention", `k${seq}`, ev.channel ?? "C1", ts, ev.thread_ts ?? null, ev.user_id ?? "U1", ev.text ?? "can you look?",
      ev.task ? null : now - 60_000, ev.task ? null : ev.to ?? "inbox", ev.ackedAgoMs === undefined ? null : now - ev.ackedAgoMs, ev.task ?? null).lastInsertRowid);
}

function task(db: ReturnType<typeof openDb>, id: string, status: string, now: number): void {
  db.prepare("INSERT INTO tasks (id, source, kind, title, status, created_at, updated_at) VALUES (?, 'slack', 'mention', 'x', ?, ?, ?)").run(id, status, now, now);
}

describe("the pickup reaction", () => {
  test("goes on what a session said it will answer, or a DM or @ of me whose task runs; never on a mere hand-off", () => {
    const db = freshDb();
    const now = Date.now();
    const acked = event(db, { ackedAgoMs: 1_000 }, now);
    const reply = event(db, { kind: "reply", to: "thread:C1:100.000001", ackedAgoMs: 1_000 }, now); // the session found it is to me
    event(db, {}, now); // handed to a session, which said nothing: maybe nothing to answer
    event(db, { kind: "dm", channel: "D1", to: "thread:D1:100.000001" }, now);
    event(db, { ackedAgoMs: PICKUP_WINDOW_MS + 1_000 }, now); // the daemon was down: too late
    event(db, { user_id: "UME", ackedAgoMs: 1_000 }, now);
    task(db, "t1", "running", now);
    task(db, "t2", "queued", now);
    task(db, "t3", "running", now);
    const running = event(db, { task: "t1" }, now);
    event(db, { task: "t2" }, now);
    event(db, { kind: "reply", task: "t3" }, now); // in my thread, but no @ of me
    expect(pickedUp(db, "UME", now).map((e) => e.id)).toEqual([acked, reply, running]);
  });

  test("one per conversation: the latest message that is more than a closing word", () => {
    const db = freshDb();
    const now = Date.now();
    const ask = event(db, { kind: "dm", channel: "D1", text: "hi", ackedAgoMs: 1_000 }, now);
    const more = event(db, { kind: "dm", channel: "D1", text: "can you check the deploy?", ackedAgoMs: 1_000 }, now);
    event(db, { kind: "dm", channel: "D1", text: "好的收到", ackedAgoMs: 1_000 }, now); // several closing words are still closing
    const t1 = event(db, { thread_ts: "100.000001", ackedAgoMs: 1_000 }, now);
    const t2 = event(db, { thread_ts: "100.000002", ackedAgoMs: 1_000 }, now);
    const picked = toReact(pickedUp(db, "UME", now)).map((e) => e.id);
    expect(picked).toEqual([more, t1, t2]);
    expect(picked).not.toContain(ask);
  });

  test("each message is tried once; a failure is kept for the doctor", async () => {
    const db = freshDb();
    const now = Date.now();
    event(db, { ackedAgoMs: 1_000 }, now);
    event(db, { ackedAgoMs: 1_000 }, now);
    const calls: string[] = [];
    const n = await reactPickedUp(db, "claude-logo-icon", async (c, ts, emoji) => {
      calls.push(`${c} ${ts} ${emoji}`);
      if (calls.length === 2) throw new Error("invalid_name");
    }, now);
    expect([n, calls.length]).toEqual([1, 2]);
    expect(lastReaction(db)).toMatchObject({ emoji: "claude-logo-icon", error: "invalid_name" });
    expect(await reactPickedUp(db, "claude-logo-icon", async () => { throw new Error("not again"); }, now)).toBe(0);
    expect(await reactPickedUp(db, null, async () => { throw new Error("off"); }, now)).toBe(0);
  });
});

describe("sidekick ack", () => {
  test("marks the one message a session will answer, once; a message the ledger lacks is unknown", () => {
    const db = freshDb();
    const now = Date.now();
    const ask = event(db, { kind: "dm", channel: "D1", ts: "200.000001" }, now);
    const earlier = event(db, { kind: "dm", channel: "D1", ts: "100.000001" }, now);
    expect(acknowledge(db, "D1", "200.000001", now)).toBe("acked");
    expect(acknowledge(db, "D1", "200.000001", now + 5_000)).toBe("already");
    expect(acknowledge(db, "D1", "300.000001", now)).toBe("unknown");
    const ackedAt = (id: number) => (db.prepare("SELECT acked_at FROM events WHERE id = ?").get(id) as Pick<EventRow, "acked_at">).acked_at;
    expect([ackedAt(ask), ackedAt(earlier)]).toEqual([now, null]);
    expect(pickedUp(db, "UME", now).map((e) => e.id)).toEqual([ask]);
  });
});
