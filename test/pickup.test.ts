import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, setMeta } from "../src/db.ts";
import { lastReaction, PICKUP_WINDOW_MS, pickedUp, reactPickedUp, toReact } from "../src/pickup.ts";

const freshDb = () => {
  const db = openDb(mkdtempSync(join(tmpdir(), "sidekick-pickup-")));
  setMeta(db, "slack.whoami", JSON.stringify({ userId: "UME", workspace: "acme" }));
  return db;
};
let seq = 0;

/** A Slack event, taken up `agoMs` ago by `to` (a desk waiter), or left to a task. */
function event(db: ReturnType<typeof openDb>, ev: { kind?: string; channel?: string; ts?: string; thread_ts?: string | null; user_id?: string; text?: string; to?: string | null; agoMs?: number; task?: string }, now: number): number {
  seq += 1;
  const ts = ev.ts ?? `100.${String(seq).padStart(6, "0")}`;
  return Number(db.prepare(`INSERT INTO events (source, kind, dedupe_key, channel, ts, thread_ts, user_id, text, received_at, delivered_at, delivered_to, task_id)
    VALUES ('slack', ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`)
    .run(ev.kind ?? "mention", `k${seq}`, ev.channel ?? "C1", ts, ev.thread_ts ?? null, ev.user_id ?? "U1", ev.text ?? "can you look?",
      ev.to === null || ev.task ? null : now - (ev.agoMs ?? 1_000), ev.to === null || ev.task ? null : ev.to ?? "inbox", ev.task ?? null).lastInsertRowid);
}

function task(db: ReturnType<typeof openDb>, id: string, status: string, now: number): void {
  db.prepare("INSERT INTO tasks (id, source, kind, title, status, created_at, updated_at) VALUES (?, 'slack', 'mention', 'x', ?, ?, ?)").run(id, status, now, now);
}

describe("the pickup reaction", () => {
  test("goes on what a desktop session or a running task just took up, from someone else", () => {
    const db = freshDb();
    const now = Date.now();
    const inbox = event(db, {}, now);
    const thread = event(db, { to: "thread:C1:100.000001" }, now);
    event(db, { to: "skipped" }, now);
    event(db, { to: null }, now); // nobody took it yet
    event(db, { agoMs: PICKUP_WINDOW_MS + 1_000 }, now); // the daemon was down: too late
    event(db, { user_id: "UME" }, now);
    event(db, { kind: "mine" }, now);
    event(db, { kind: "reply", to: "thread:C1:100.000001" }, now); // in my thread, but no @ of me
    task(db, "t1", "running", now);
    task(db, "t2", "queued", now);
    const running = event(db, { task: "t1" }, now);
    event(db, { task: "t2" }, now);
    expect(pickedUp(db, "UME", now).map((e) => e.id)).toEqual([inbox, thread, running]);
  });

  test("one per conversation: the latest message that is more than a closing word", () => {
    const db = freshDb();
    const now = Date.now();
    const ask = event(db, { kind: "dm", channel: "D1", text: "hi" }, now);
    const more = event(db, { kind: "dm", channel: "D1", text: "can you check the deploy?" }, now);
    event(db, { kind: "dm", channel: "D1", text: "thanks!" }, now);
    const t1 = event(db, { thread_ts: "100.000001" }, now);
    const t2 = event(db, { thread_ts: "100.000002" }, now);
    const picked = toReact(pickedUp(db, "UME", now)).map((e) => e.id);
    expect(picked).toEqual([more, t1, t2]);
    expect(picked).not.toContain(ask);
  });

  test("each message is tried once; a failure is kept for the doctor", async () => {
    const db = freshDb();
    const now = Date.now();
    event(db, {}, now);
    event(db, {}, now);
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
