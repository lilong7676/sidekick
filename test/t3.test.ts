import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type EventRow, type T3ThreadRow, type WaiterRow } from "../src/db.ts";
import { claim, CLAIM_TTL_MS, claimOf, INBOX, markReplied, threadKey } from "../src/desk.ts";
import { claimForT3, conversationKey, dispatchT3, releaseT3Claims, renewT3Claims, T3_HOLD_MS, T3_PID, type T3Exec, type T3Options } from "../src/t3.ts";

const freshDb = () => openDb(mkdtempSync(join(tmpdir(), "sidekick-t3-")));
type Db = ReturnType<typeof openDb>;
const ME = { userId: "UME", workspace: "acme" };
const HOUR = 3_600_000;

/** A Slack event `ageSec` seconds old (by its Slack ts) at `now`. */
function event(db: Db, now: number, ev: Partial<EventRow> & { ageSec?: number }): number {
  const ts = ev.ts ?? `${Math.floor(now / 1000 - (ev.ageSec ?? 120))}.${String(Math.floor(Math.random() * 1e6)).padStart(6, "0")}`;
  return Number(db.prepare(`INSERT INTO events (source, kind, dedupe_key, channel, ts, thread_ts, user_id, user_name, text, received_at)
    VALUES ('slack', ?, ?, ?, ?, ?, ?, 'Ann', ?, ?)`)
    .run(ev.kind ?? "mention", `slack:${ev.channel ?? "C1"}:${ts}`, ev.channel ?? "C1", ts, ev.thread_ts ?? null, ev.user_id ?? "U1", ev.text ?? "<@UME> look", now - (ev.ageSec ?? 120) * 1000)
    .lastInsertRowid);
}
const row = (db: Db, id: number) => db.prepare("SELECT * FROM events WHERE id = ?").get(id) as EventRow;
const mapped = (db: Db, conversation: string) => db.prepare("SELECT * FROM t3_threads WHERE conversation = ?").get(conversation) as T3ThreadRow | null;
const waiter = (db: Db, key: string) => db.prepare("SELECT * FROM waiters WHERE key = ?").get(key) as WaiterRow | null;

/**
 * A T3 Code that starts threads mcp:t1, mcp:t2 …, knows them, and can be closed or have threads archived.
 * Each start or send is a run, over at once unless `busy` keeps the thread's latest run going.
 */
function fakeT3() {
  const calls: Array<{ args: string[]; input?: string }> = [];
  const known = new Set<string>();
  const archived = new Set<string>();
  const runs = new Map<string, number>();
  const busy = new Set<string>();
  const state = { down: false, n: 0 };
  const exec: T3Exec = async (args, input) => {
    calls.push({ args, input });
    if (state.down) return { code: 1, stdout: "", stderr: "No running T3 Code server uses /Users/x/.t3. Start T3 Code, then retry." };
    const [, sub, id] = args;
    const missing = { code: 1, stdout: "", stderr: "The thread was not found." };
    if (sub === "start") {
      const tid = `mcp:t${++state.n}`;
      known.add(tid);
      runs.set(tid, 1);
      return { code: 0, stdout: `${tid}\n`, stderr: "" };
    }
    if (sub === "show") {
      if (!known.has(id!)) return missing;
      const thread = { threadId: id, archived: archived.has(id!), runCount: runs.get(id!) ?? 0, activeRunId: busy.has(id!) ? "run:x" : null, pendingRequestCount: 0 };
      return { code: 0, stdout: JSON.stringify({ thread, messages: [] }), stderr: "" };
    }
    if (sub === "send") {
      if (!known.has(id!)) return missing;
      runs.set(id!, (runs.get(id!) ?? 0) + 1);
      return { code: 0, stdout: "Queued.\n", stderr: "" };
    }
    return { code: 1, stdout: "", stderr: `unexpected ${args.join(" ")}` };
  };
  const opts = (now: number, more: Partial<T3Options> = {}): T3Options => ({ root: "/ws", me: ME, exec, now, dmMergeHours: 2, ...more });
  return { calls, known, archived, busy, state, opts };
}

describe("handing Slack to T3 Code", () => {
  test("a new conversation gets a thread of its own, and its Slack thread is held for it", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    const id = event(db, now, { ts: "100.000001", text: "<@UME> can you check the deploy?" });
    const r = await dispatchT3(db, t3.opts(now));
    expect(r).toEqual({ sent: 1, started: 1, failed: null, withdrawn: 0 });
    const [start] = t3.calls;
    expect(start!.args).toEqual(["thread", "start", "--title", "Slack：Ann <@UME> can you check the deploy?", "/ws", "-"]);
    expect(start!.input).toStartWith("你接到一个 Slack 对话（Sidekick 派来的）：按 skill slack-desk 的 thread 会话处理。");
    const line = JSON.parse(start!.input!.split("\n").at(-1)!);
    expect(line).toMatchObject({ kind: "mention", link: "https://acme.slack.com/archives/C1/p100000001", ts: "100.000001", user: "Ann", text: "<@UME> can you check the deploy?" });
    expect(mapped(db, threadKey("C1", "100.000001"))?.thread_id).toBe("mcp:t1");
    expect(waiter(db, threadKey("C1", "100.000001"))?.pid).toBe(T3_PID);
    expect(row(db, id).delivered_to).toBe(INBOX); // the pickup reaction (pickup.ts) sees it taken up
  });

  test("more in that Slack thread goes to the same T3 thread, as a new turn", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    event(db, now, { ts: "100.000001", ageSec: 600 });
    await dispatchT3(db, t3.opts(now));
    const more = event(db, now, { thread_ts: "100.000001", ageSec: 60, text: "<@UME> any news?" });
    t3.calls.length = 0;
    const r = await dispatchT3(db, t3.opts(now));
    expect(r).toEqual({ sent: 1, started: 0, failed: null, withdrawn: 0 });
    // the first show sees the last turn is over; the second checks the thread before sending
    expect(t3.calls.map((c) => c.args.slice(0, 3))).toEqual([["thread", "show", "mcp:t1"], ["thread", "show", "mcp:t1"], ["thread", "send", "mcp:t1"]]);
    expect(t3.calls[2]!.input).toStartWith("这个 Slack 对话又有人找你");
    expect(t3.calls[2]!.input).toContain("any news?");
    expect(row(db, more).delivered_to).toBe(threadKey("C1", "100.000001"));
  });

  test("a burst is one turn, sent once the conversation has gone quiet", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    event(db, now, { ts: "100.000001", ageSec: 90 });
    event(db, now, { thread_ts: "100.000001", ageSec: 10 }); // still typing
    expect((await dispatchT3(db, t3.opts(now))).sent).toBe(0);
    const r = await dispatchT3(db, t3.opts(now + 60_000));
    expect(r.started).toBe(1);
    expect(t3.calls[0]!.input!.split("\n").filter((l) => l.startsWith("{"))).toHaveLength(2);
  });

  test("an archived T3 thread is not written to again: a new one starts, told where the old one was", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    event(db, now, { ts: "100.000001", ageSec: 600 });
    await dispatchT3(db, t3.opts(now));
    t3.archived.add("mcp:t1");
    event(db, now, { thread_ts: "100.000001", ageSec: 60 });
    const r = await dispatchT3(db, t3.opts(now));
    expect(r).toEqual({ sent: 1, started: 1, failed: null, withdrawn: 0 });
    expect(t3.calls.at(-1)!.args[1]).toBe("start");
    expect(t3.calls.at(-1)!.input).toContain("之前由 T3 会话 mcp:t1 处理过（已归档）");
    expect(mapped(db, threadKey("C1", "100.000001"))?.thread_id).toBe("mcp:t2");
  });

  test("a T3 thread that is gone gets the same: a new one", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    event(db, now, { ts: "100.000001", ageSec: 600 });
    await dispatchT3(db, t3.opts(now));
    t3.known.delete("mcp:t1");
    event(db, now, { thread_ts: "100.000001", ageSec: 60 });
    expect((await dispatchT3(db, t3.opts(now))).started).toBe(1);
    expect(mapped(db, threadKey("C1", "100.000001"))?.thread_id).toBe("mcp:t2");
  });

  test("a DM's main view goes back to its thread within the merge window, and to a new one after it", async () => {
    const db = freshDb();
    const t0 = Date.now();
    const t3 = fakeT3();
    event(db, t0, { kind: "dm", channel: "D1", text: "hi" });
    await dispatchT3(db, t3.opts(t0));
    expect(mapped(db, "dm:D1")?.thread_id).toBe("mcp:t1");
    event(db, t0 + HOUR, { kind: "dm", channel: "D1", text: "still there?" });
    expect(await dispatchT3(db, t3.opts(t0 + HOUR))).toEqual({ sent: 1, started: 0, failed: null, withdrawn: 0 });
    event(db, t0 + 4 * HOUR, { kind: "dm", channel: "D1", text: "new topic" });
    expect((await dispatchT3(db, t3.opts(t0 + 4 * HOUR))).started).toBe(1);
    expect(mapped(db, "dm:D1")?.thread_id).toBe("mcp:t2");
    expect(waiter(db, "dm:D1")).toBeNull(); // a DM's main view has no thread to claim
  });

  test("a thread inside a DM, with no T3 thread of its own, goes where the DM went", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    event(db, now, { kind: "dm", channel: "D1", ts: "100.000001", ageSec: 600 });
    await dispatchT3(db, t3.opts(now));
    event(db, now, { kind: "dm", channel: "D1", thread_ts: "100.000001", ageSec: 60 });
    expect(await dispatchT3(db, t3.opts(now))).toEqual({ sent: 1, started: 0, failed: null, withdrawn: 0 });
    expect(mapped(db, threadKey("D1", "100.000001"))?.thread_id).toBe("mcp:t1");
  });

  test("T3 not running: nothing is lost, it goes out once T3 is back", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    t3.state.down = true;
    const id = event(db, now, { ts: "100.000001" });
    const r = await dispatchT3(db, t3.opts(now));
    expect(r.sent).toBe(0);
    expect(r.failed).toMatchObject({ down: true, waitingSince: now - 120_000 });
    expect(row(db, id).delivered_at).toBeNull();
    expect(mapped(db, threadKey("C1", "100.000001"))).toBeNull();
    t3.state.down = false;
    expect((await dispatchT3(db, t3.opts(now))).started).toBe(1);
    expect(row(db, id).delivered_to).toBe(INBOX);
  });

  test("another failure stops the pass the same way, with t3's words", async () => {
    const db = freshDb();
    const now = Date.now();
    const id = event(db, now, {});
    const exec: T3Exec = async () => ({ code: 1, stdout: "", stderr: "No T3 Code project matches '/ws'." });
    const r = await dispatchT3(db, { root: "/ws", me: ME, exec, now, dmMergeHours: 2 });
    expect(r.failed).toMatchObject({ down: false, error: "No T3 Code project matches '/ws'." });
    expect(row(db, id).delivered_at).toBeNull();
  });

  test("a desktop inbox still waiting from before the switch lets go; a desktop session's thread stays its own", async () => {
    const db = freshDb();
    const now = Date.now();
    claim(db, { key: INBOX, pid: 55 }, now);
    claim(db, { key: threadKey("C1", "200.000001"), channel: "C1", threadTs: "200.000001", pid: 56 }, now);
    const desktops = event(db, now, { thread_ts: "200.000001" });
    const t3 = fakeT3();
    await dispatchT3(db, t3.opts(now));
    expect(waiter(db, INBOX)).toBeNull();
    expect(t3.calls).toEqual([]);
    expect(row(db, desktops).delivered_at).toBeNull(); // left for that session's wait
  });
});

describe("the Slack threads T3 holds", () => {
  test("stay claimed a day after the last delivery, then lapse like any claim", async () => {
    const db = freshDb();
    const t0 = Date.now();
    const t3 = fakeT3();
    event(db, t0, { ts: "100.000001" });
    await dispatchT3(db, t3.opts(t0));
    const key = threadKey("C1", "100.000001");
    renewT3Claims(db, t0 + 20 * HOUR);
    expect(waiter(db, key)?.seen_at).toBe(t0 + 20 * HOUR);
    renewT3Claims(db, t0 + T3_HOLD_MS + HOUR);
    expect(waiter(db, key)?.seen_at).toBe(t0 + 20 * HOUR);
    expect(claimOf(db, { channel: "C1", ts: "1.1", thread_ts: "100.000001" }, t0 + 20 * HOUR + CLAIM_TTL_MS + 1)).toBeNull();
  });

  test("a later @me there, after the claim lapsed, still goes to the same T3 thread and holds it again", async () => {
    const db = freshDb();
    const t0 = Date.now();
    const t3 = fakeT3();
    event(db, t0, { ts: "100.000001" });
    await dispatchT3(db, t3.opts(t0));
    const later = t0 + 3 * T3_HOLD_MS;
    event(db, later, { thread_ts: "100.000001" });
    expect(await dispatchT3(db, t3.opts(later))).toEqual({ sent: 1, started: 0, failed: null, withdrawn: 0 });
    expect(waiter(db, threadKey("C1", "100.000001"))?.seen_at).toBe(later);
  });

  test("leaving handler t3 lets go of them, and only of them", () => {
    const db = freshDb();
    claim(db, { key: threadKey("C1", "1.1"), channel: "C1", threadTs: "1.1", pid: T3_PID });
    claim(db, { key: threadKey("C1", "2.2"), channel: "C1", threadTs: "2.2", pid: 123 });
    expect(releaseT3Claims(db)).toBe(1);
    expect(waiter(db, threadKey("C1", "1.1"))).toBeNull();
    expect(waiter(db, threadKey("C1", "2.2"))?.pid).toBe(123);
  });

  test("sidekick claim: a T3 thread takes a thread I pasted, and with --all-replies every reply reaches it", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    t3.known.add("mcp:mine");
    claimForT3(db, [{ channel: "C2", root: "300.000001" }], "mcp:mine", { allReplies: true, now });
    expect(waiter(db, threadKey("C2", "300.000001"))).toMatchObject({ pid: T3_PID, all_replies: 1 });
    event(db, now, { kind: "reply", channel: "C2", thread_ts: "300.000001", text: "fyi, merged" });
    expect(await dispatchT3(db, t3.opts(now))).toEqual({ sent: 1, started: 0, failed: null, withdrawn: 0 });
    expect(t3.calls.at(-1)!.args.slice(0, 3)).toEqual(["thread", "send", "mcp:mine"]);
    expect(waiter(db, threadKey("C2", "300.000001"))?.all_replies).toBe(1); // a delivery keeps --all-replies
  });
});

describe("the pickup reaction when a T3 turn is over", () => {
  const EMOJI = "claude-logo-icon";
  /** What reactPickedUp (pickup.ts) leaves on a message it put the emoji on. */
  const reacted = (db: Db, id: number) => db.prepare("UPDATE events SET reacted_at = 1, reaction = ? WHERE id = ?").run(EMOJI, id);
  const unreacts = () => {
    const calls: string[] = [];
    return { calls, fn: async (channel: string, ts: string, emoji: string) => { calls.push(`${channel} ${ts} ${emoji}`); } };
  };

  test("comes off what a finished turn left unanswered, and stays where it answered (a DM, its thread asked after)", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    const un = unreacts();
    const ask = event(db, now, { kind: "dm", channel: "D1", ts: "100.000001", text: "was the handover passed to you?" });
    await dispatchT3(db, t3.opts(now, { unreact: un.fn }));
    reacted(db, ask);
    markReplied(db, { channel: "D1", threadTs: "100.000001" }, now); // the turn answered in the message's thread
    const ok = event(db, now, { kind: "dm", channel: "D1", thread_ts: "100.000001", text: "好的，没事我问问其他人" });
    expect(await dispatchT3(db, t3.opts(now, { unreact: un.fn }))).toEqual({ sent: 1, started: 0, failed: null, withdrawn: 0 });
    expect(t3.calls.at(-1)!.args.slice(0, 3)).toEqual(["thread", "send", "mcp:t1"]); // via the DM's thread
    reacted(db, ok);
    expect(mapped(db, threadKey("D1", "100.000001"))?.turn_from).toBe(1);
    // that turn ended without a reply: the emoji comes off the follow-up, not off what was answered
    expect((await dispatchT3(db, t3.opts(now, { unreact: un.fn }))).withdrawn).toBe(1);
    expect(un.calls).toEqual([`D1 ${row(db, ok).ts} ${EMOJI}`]);
    expect([row(db, ok).reaction, row(db, ask).reaction]).toEqual([null, EMOJI]);
    expect(mapped(db, threadKey("D1", "100.000001"))?.turn_from).toBeNull();
    expect((await dispatchT3(db, t3.opts(now, { unreact: un.fn }))).withdrawn).toBe(0); // once only
  });

  test("stays while the turn runs, and when it answers in approve-first (a draft)", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    const un = unreacts();
    const id = event(db, now, { ts: "200.000001", text: "<@UME> can you review?" });
    await dispatchT3(db, t3.opts(now, { unreact: un.fn }));
    reacted(db, id);
    t3.busy.add("mcp:t1");
    await dispatchT3(db, t3.opts(now, { unreact: un.fn }));
    expect(mapped(db, threadKey("C1", "200.000001"))?.turn_from).toBe(0);
    markReplied(db, { channel: "C1", threadTs: "200.000001" }, now); // `sidekick reply`, exit 2: drafted
    t3.busy.delete("mcp:t1");
    await dispatchT3(db, t3.opts(now, { unreact: un.fn }));
    expect(un.calls).toEqual([]);
    expect(row(db, id).reaction).toBe(EMOJI);
    expect(mapped(db, threadKey("C1", "200.000001"))?.turn_from).toBeNull();
  });

  test("a reply in another thread of the channel is not an answer; an archived thread's turn is over", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    const un = unreacts();
    const id = event(db, now, { ts: "300.000001" });
    await dispatchT3(db, t3.opts(now, { unreact: un.fn }));
    reacted(db, id);
    t3.busy.add("mcp:t1");
    markReplied(db, { channel: "C1", threadTs: "999.000001" }, now);
    t3.archived.add("mcp:t1");
    await dispatchT3(db, t3.opts(now, { unreact: un.fn }));
    expect(un.calls).toEqual([`C1 300.000001 ${EMOJI}`]);
  });

  test("T3 not running: nothing is decided, the emoji stays", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    const un = unreacts();
    const id = event(db, now, { ts: "400.000001" });
    await dispatchT3(db, t3.opts(now, { unreact: un.fn }));
    reacted(db, id);
    t3.state.down = true;
    const r = await dispatchT3(db, t3.opts(now, { unreact: un.fn }));
    expect([r.withdrawn, un.calls.length, row(db, id).reaction]).toEqual([0, 0, EMOJI]);
    expect(mapped(db, threadKey("C1", "400.000001"))?.turn_from).toBe(0);
  });
});

describe("conversationKey", () => {
  test("a thread by its root, an @me outside threads by itself, a DM's main view by the DM", () => {
    expect(conversationKey({ kind: "reply", channel: "C1", ts: "2.2", thread_ts: "1.1" })).toBe(threadKey("C1", "1.1"));
    expect(conversationKey({ kind: "mention", channel: "C1", ts: "2.2", thread_ts: null })).toBe(threadKey("C1", "2.2"));
    expect(conversationKey({ kind: "dm", channel: "D1", ts: "2.2", thread_ts: null })).toBe("dm:D1");
    expect(conversationKey({ kind: "dm", channel: "D1", ts: "2.2", thread_ts: "1.1" })).toBe(threadKey("D1", "1.1"));
  });
});
