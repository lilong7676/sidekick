import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ANYONE, getTask, openDb, type EventRow } from "../src/db.ts";
import {
  deskGuide,
  beat, claim, CLAIM_TTL_MS, claimOf, DESK_QUIET_MS, deskReply, dmTarget, INBOX, INBOX_ALIVE_MS, INBOX_GONE_MS, INBOX_STALE_MS, inboxBacklog, inboxHeld, poll, release, strandedInbox, take, threadKey, threadTarget, watchedThreads,
} from "../src/desk.ts";
import { AUTO_NOTE, processDecisions, replyBlocks, SIGN_APPROVED, SIGN_AUTO } from "../src/approvals.ts";
import type { ApprovalRow } from "../src/db.ts";
import { intakeSlack, isClosing } from "../src/intake.ts";
import { heard } from "../src/listener.ts";
import { pickThreadMessages } from "../src/slack.ts";
import { shellQuote } from "../src/runner.ts";
import { SELF, SLACKCLI } from "../src/util.ts";

const freshDb = () => openDb(mkdtempSync(join(tmpdir(), "sidekick-desk-")));
const RULES = { thread: null, dm: 2, skipUsers: [], skipChannels: [], workHours: null };

/** A Slack event `ageSec` seconds old (by its Slack ts) at `now`. */
function event(db: ReturnType<typeof openDb>, now: number, ev: Partial<EventRow> & { ageSec?: number }): number {
  const ts = ev.ts ?? `${Math.floor(now / 1000 - (ev.ageSec ?? 120))}.${String(Math.floor(Math.random() * 1e6)).padStart(6, "0")}`;
  return Number(db.prepare(`INSERT INTO events (source, kind, dedupe_key, channel, ts, thread_ts, user_id, user_name, text, received_at)
    VALUES ('slack', ?, ?, ?, ?, ?, ?, 'Ann', ?, ?)`)
    .run(ev.kind ?? "mention", `slack:${ev.channel ?? "C1"}:${ts}`, ev.channel ?? "C1", ts, ev.thread_ts ?? null, ev.user_id ?? "U1", ev.text ?? "<@UME> look", ev.received_at ?? now - (ev.ageSec ?? 120) * 1000)
    .lastInsertRowid);
}

/** My own message in thread 100.000001 of C1, as collectWatched keeps it: kind "mine", delivered to nobody. */
function mine(db: ReturnType<typeof openDb>, ts: string, addressed: string): void {
  db.prepare(`INSERT INTO events (source, kind, dedupe_key, channel, ts, thread_ts, user_id, text, received_at, delivered_at, delivered_to, addressed)
    VALUES ('slack', 'mine', ?, 'C1', ?, '100.000001', 'UME', 'mine', 0, 0, 'mine', ?)`).run(`slack:C1:${ts}`, ts, addressed);
}

const row = (db: ReturnType<typeof openDb>, id: number) => db.prepare("SELECT * FROM events WHERE id = ?").get(id) as EventRow;

describe("a thread claimed by a desktop session", () => {
  test("its messages go to the session, not to a sidekick task", () => {
    const db = freshDb();
    const now = Date.now();
    claim(db, { key: threadKey("C1", "100.000001"), channel: "C1", threadTs: "100.000001", pid: 1 }, now);
    const inThread = event(db, now, { thread_ts: "100.000001" });
    const elsewhere = event(db, now, { thread_ts: "200.000001" });
    expect(intakeSlack(db, RULES, new Date(now))).toBe(1);
    expect(row(db, inThread).task_id).toBeNull();
    expect(row(db, elsewhere).task_id).not.toBeNull();

    const got = take(db, threadKey("C1", "100.000001"), { now });
    expect(got.map((e) => e.id)).toEqual([inThread]);
    expect(row(db, inThread).delivered_to).toBe(threadKey("C1", "100.000001"));
    expect(take(db, threadKey("C1", "100.000001"), { now })).toEqual([]); // never twice
  });

  test("a message that starts the claimed thread belongs to it too", () => {
    const db = freshDb();
    const now = Date.now();
    claim(db, { key: threadKey("C1", "100.000001"), channel: "C1", threadTs: "100.000001", pid: 1 }, now);
    const root = event(db, now, { ts: "100.000001" });
    expect(take(db, threadKey("C1", "100.000001"), { now }).map((e) => e.id)).toEqual([root]);
  });

  test("a claim nobody renewed for an hour lets go: the thread is sidekick's again", () => {
    const db = freshDb();
    const now = Date.now();
    claim(db, { key: threadKey("C1", "100.000001"), channel: "C1", threadTs: "100.000001", pid: 1 }, now - CLAIM_TTL_MS - 1);
    const ev = event(db, now, { thread_ts: "100.000001" });
    intakeSlack(db, RULES, new Date(now));
    expect(row(db, ev).task_id).not.toBeNull();
  });

  test("the latest waiter takes the thread over; the one before stops", () => {
    const db = freshDb();
    const key = threadKey("C1", "100.000001");
    claim(db, { key, channel: "C1", threadTs: "100.000001", pid: 1 });
    claim(db, { key, channel: "C1", threadTs: "100.000001", pid: 2 });
    expect(beat(db, key, 1)).toBe(false);
    expect(beat(db, key, 2)).toBe(true);
    expect(release(db, key, 1)).toBe(false); // a stale waiter cannot drop someone else's claim
    expect(release(db, key, 2)).toBe(true);
    expect(claimOf(db, { channel: "C1", ts: "1.1", thread_ts: "100.000001" })).toBeNull();
  });

  test("every claimed thread is read, and a renewed claim keeps where its read got to", () => {
    const db = freshDb();
    const key = threadKey("C1", "100.000001");
    claim(db, { key, channel: "C1", threadTs: "100.000001", pid: 1, sinceTs: "500.0" });
    expect(watchedThreads(db).map((w) => w.since_ts)).toEqual(["500.0"]);
    db.prepare("UPDATE waiters SET since_ts = '650.0'").run(); // collectWatched moved on
    claim(db, { key, channel: "C1", threadTs: "100.000001", allReplies: true, pid: 3, sinceTs: "700.0" });
    expect(watchedThreads(db).map((w) => w.since_ts)).toEqual(["650.0"]);
  });

  test("replies reach the thread's session only, never the inbox or a task", () => {
    const db = freshDb();
    const now = Date.now();
    const reply = event(db, now, { kind: "reply", thread_ts: "100.000001", text: "done, take a look" });
    intakeSlack(db, RULES, new Date(now));
    expect(row(db, reply).task_id).toBeNull();
    claim(db, { key: INBOX, pid: 9 }, now);
    expect(take(db, INBOX, { now })).toEqual([]);
    claim(db, { key: threadKey("C1", "100.000001"), channel: "C1", threadTs: "100.000001", allReplies: true, pid: 1 }, now);
    expect(take(db, threadKey("C1", "100.000001"), { now }).map((e) => e.id)).toEqual([reply]);
  });

  test("without --all-replies, only a reply from someone my latest message addressed wakes the session", () => {
    const db = freshDb();
    const now = Date.now();
    const key = threadKey("C1", "100.000001");
    claim(db, { key, channel: "C1", threadTs: "100.000001", pid: 1 }, now);
    // I asked U1 something; U1 answers without an @, U2 chats on.
    mine(db, String(now / 1000 - 600), "U1");
    const answer = event(db, now, { kind: "reply", thread_ts: "100.000001", text: "mid December", ageSec: 120 });
    const chat = event(db, now, { kind: "reply", thread_ts: "100.000001", user_id: "U2", text: "lunch?", ageSec: 300 });
    expect(take(db, key, { now }).map((e) => e.id)).toEqual([answer]);
    expect(row(db, chat).delivered_to).toBe("skipped");
  });

  test("in a thread I started, anyone's reply to my first message is to me, @ or not", () => {
    const db = freshDb();
    const now = Date.now();
    const key = threadKey("C1", "100.000001");
    claim(db, { key, channel: "C1", threadTs: "100.000001", pid: 1 }, now);
    mine(db, "100.000001", ANYONE); // my question opens the thread and @s nobody
    const answer = event(db, now, { kind: "reply", thread_ts: "100.000001", user_id: "U2", text: "known issue, rebooting fixes it" });
    expect(take(db, key, { now }).map((e) => e.id)).toEqual([answer]);
  });

  test("once I answer someone after my first message, only they reply to me", () => {
    const db = freshDb();
    const now = Date.now();
    const key = threadKey("C1", "100.000001");
    claim(db, { key, channel: "C1", threadTs: "100.000001", pid: 1 }, now);
    mine(db, "100.000001", ANYONE);
    mine(db, String(now / 1000 - 600), "U1"); // I answered U1
    const chat = event(db, now, { kind: "reply", thread_ts: "100.000001", user_id: "U2", text: "same here", ageSec: 300 });
    const answer = event(db, now, { kind: "reply", thread_ts: "100.000001", user_id: "U1", text: "try again now", ageSec: 120 });
    expect(take(db, key, { now }).map((e) => e.id)).toEqual([answer]);
    expect(row(db, chat).delivered_to).toBe("skipped");
  });

  test("a reply before any message of mine in the thread is not to me", () => {
    const db = freshDb();
    const now = Date.now();
    claim(db, { key: threadKey("C1", "100.000001"), channel: "C1", threadTs: "100.000001", pid: 1 }, now);
    event(db, now, { kind: "reply", thread_ts: "100.000001", text: "fyi" });
    expect(take(db, threadKey("C1", "100.000001"), { now })).toEqual([]);
  });
});

describe("one wait holding several threads", () => {
  const A = threadKey("C1", "100.000001");
  const B = threadKey("C2", "200.000001");
  const claimBoth = (db: ReturnType<typeof openDb>, now: number) => {
    claim(db, { key: A, channel: "C1", threadTs: "100.000001", pid: 1 }, now - 60_000);
    claim(db, { key: B, channel: "C2", threadTs: "200.000001", pid: 1 }, now - 60_000);
  };

  test("news in any of its threads wakes it, and every claim is renewed", () => {
    const db = freshDb();
    const now = Date.now();
    claimBoth(db, now);
    const inB = event(db, now, { channel: "C2", thread_ts: "200.000001" });
    const r = poll(db, [A, B], 1, { now });
    expect([r.events.map((e) => e.id), r.lost]).toEqual([[inB], []]);
    expect(row(db, inB).delivered_to).toBe(B);
    expect(watchedThreads(db, now).map((w) => w.seen_at)).toEqual([now, now]);
  });

  test("a thread another session took over ends the wait before anything is taken", () => {
    const db = freshDb();
    const now = Date.now();
    claimBoth(db, now);
    claim(db, { key: A, channel: "C1", threadTs: "100.000001", pid: 2 }, now);
    const inB = event(db, now, { channel: "C2", thread_ts: "200.000001" });
    expect(poll(db, [A, B], 1, { now })).toEqual({ events: [], lost: [A] });
    expect(row(db, inB).delivered_at).toBeNull(); // left for the wait the session starts next
    expect(claimOf(db, { channel: "C2", ts: "1.1", thread_ts: "200.000001" }, now)?.pid).toBe(1);
  });
});

describe("picking what to keep from a claimed thread", () => {
  const w = { channel: "C1", thread_ts: "100.000000", since_ts: "100.000000", created_at: 300_000 };
  const msg = (ts: string, user: string, text = "", extra: Record<string, string> = {}) => ({ ts, user, text, ...extra });

  test("my message addresses the people it @s and the author of the message it answers", () => {
    const got = pickThreadMessages([
      msg("100.000000", "U9", "root"),
      msg("200.000000", "U2", "question for leo"),
      msg("400.000000", "UME", "<@U1> can you check? cc <@UME>"),
      msg("500.000000", "U1", "sure"),
    ], "UME", w, null);
    const mine = got.find((m) => m.kind === "mine")!;
    expect(mine.addressed.sort()).toEqual(["U1", "U2"]);
    expect(got.map((m) => m.kind)).toEqual(["reply", "mine", "reply"]);
  });

  test("my own first message of the thread is kept as mine, with the thread's ts, open to anyone", () => {
    const got = pickThreadMessages([msg("100.000000", "UME", "anyone seen this?"), msg("500.000000", "U1", "yes")], "UME", { ...w, since_ts: "50.000000" }, null);
    expect(got.map((m) => [m.kind, m.ts, m.addressed])).toEqual([["mine", w.thread_ts, [ANYONE]], ["reply", "500.000000", []]]);
  });

  test("my messages in a row are one turn: the later ones keep whom the turn answers and @s", () => {
    const got = pickThreadMessages([
      msg("100.000000", "U9", "root"),
      msg("200.000000", "U2", "what is slow?"),
      msg("300.000000", "UME", "<@U3> fyi"),
      msg("310.000000", "UME", "screenshot"),
      msg("400.000000", "U2", "which folder?"),
      msg("500.000000", "UME", "this one"),
    ], "UME", w, null);
    expect(got.filter((m) => m.kind === "mine").map((m) => [m.ts, m.addressed.sort()])).toEqual([
      ["300.000000", ["U2", "U3"]],
      ["310.000000", ["U2", "U3"]],
      ["500.000000", ["U2"]],
    ]);
  });

  test("the messages I add right after opening the thread keep it open to anyone", () => {
    const got = pickThreadMessages([
      msg("100.000000", "UME", "anyone seen this?"),
      msg("110.000000", "UME", "logs attached"),
      msg("200.000000", "U1", "yes"),
      msg("300.000000", "UME", "thanks"),
    ], "UME", { ...w, since_ts: "50.000000" }, null);
    expect(got.filter((m) => m.kind === "mine").map((m) => m.addressed)).toEqual([[ANYONE], [ANYONE], ["U1"]]);
  });

  test("the thread's first message is no reply, bots are left out, an @ to me is a mention", () => {
    const got = pickThreadMessages([
      msg("100.000000", "U9", "root"),
      msg("400.000000", "U3", "build done", { bot_id: "B1" }),
      msg("500.000000", "U1", "<@UME> look"),
    ], "UME", w, null);
    expect(got.map((m) => [m.kind, m.user])).toEqual([["mention", "U1"]]);
  });

  test("a reply sent through an assistant app counts when its author is a person", () => {
    const got = pickThreadMessages([msg("500.000000", "U1", "sure", { bot_id: "B9" })], "UME", w, null, (id) => (id === "U1" ? false : undefined));
    expect(got.map((m) => [m.kind, m.user])).toEqual([["reply", "U1"]]);
  });

  test("replies from before the claim are kept as context only, and the last author carries over a read", () => {
    const got = pickThreadMessages([msg("250.000000", "U2", "old"), msg("400.000000", "UME", "ok")], "UME", w, null);
    expect(got[0].beforeClaim).toBe(true);
    const next = pickThreadMessages([msg("600.000000", "UME", "and this?")], "UME", { ...w, since_ts: "500.000000" }, { user_id: "U4", addressed: null });
    expect(next[0].addressed).toEqual(["U4"]);
  });

  test("a turn of mine that began before this read carries on", () => {
    const next = pickThreadMessages([msg("600.000000", "UME", "one more thing")], "UME", { ...w, since_ts: "500.000000" }, { user_id: "UME", addressed: "U4,U5" });
    expect(next[0].addressed).toEqual(["U4", "U5"]);
  });
});

describe("the desktop inbox", () => {
  test("takes what nobody claimed, once each conversation has gone quiet", () => {
    const db = freshDb();
    const now = Date.now();
    const old = event(db, now, { thread_ts: "100.000001", ageSec: 120 });
    event(db, now, { thread_ts: "200.000001", ageSec: (DESK_QUIET_MS / 1000) / 2 }); // still being written
    claim(db, { key: threadKey("C1", "300.000001"), channel: "C1", threadTs: "300.000001", pid: 1 }, now);
    event(db, now, { thread_ts: "300.000001", ageSec: 120 }); // claimed by a session
    expect(take(db, INBOX, { now }).map((e) => e.id)).toEqual([old]);
  });

  test("a conversation comes whole, and at most a few conversations at a time", () => {
    const db = freshDb();
    const now = Date.now();
    const a1 = event(db, now, { thread_ts: "100.000001", ageSec: 300 });
    const a2 = event(db, now, { thread_ts: "100.000001", ageSec: 200 });
    const b = event(db, now, { channel: "D1", kind: "dm", text: "hi", ageSec: 250 });
    event(db, now, { thread_ts: "400.000001", ageSec: 100 });
    expect(take(db, INBOX, { now, maxConversations: 2 }).map((e) => e.id).sort()).toEqual([a1, a2, b].sort());
    expect(take(db, INBOX, { now, maxConversations: 2 })).toHaveLength(1);
  });

  test("a message a rule leaves out wakes nobody", () => {
    const db = freshDb();
    const now = Date.now();
    const thanks = event(db, now, { channel: "D1", kind: "dm", text: "谢谢！", ageSec: 120 });
    expect(take(db, INBOX, { now, skip: (ev) => isClosing(ev.text) })).toEqual([]);
    expect(row(db, thanks).delivered_to).toBe("skipped");
  });

  test("messages left with no inbox waiting are counted for a reminder", () => {
    const db = freshDb();
    const now = Date.now();
    event(db, now, { thread_ts: "100.000001", received_at: now - INBOX_STALE_MS - 1 });
    event(db, now, { thread_ts: "200.000001", received_at: now - 1000 });
    const none = () => false;
    expect(strandedInbox(db, none, now)).toBe(1);
    claim(db, { key: INBOX, pid: 9 }, now - INBOX_ALIVE_MS + 1000);
    expect(strandedInbox(db, none, now)).toBe(0);
  });

  test("the inbox is gone when its wait is stopped, not while it is busy between two waits", () => {
    const db = freshDb();
    const now = Date.now();
    claim(db, { key: INBOX, pid: 9 }, now - INBOX_ALIVE_MS - 60_000); // busy handling messages for a while
    expect(inboxHeld(db, now)).toBe(true);
    expect(inboxHeld(db, now + INBOX_GONE_MS)).toBe(false); // never came back
    release(db, INBOX, 9); // its wait was stopped: the desktop app restarted
    expect(inboxHeld(db, now)).toBe(false);
  });

  test("a task already made from a message is not handed over", () => {
    const db = freshDb();
    const now = Date.now();
    event(db, now, { thread_ts: "100.000001" });
    intakeSlack(db, RULES, new Date(now));
    expect(take(db, INBOX, { now })).toEqual([]);
    expect(getTask(db, (db.prepare("SELECT task_id FROM events").get() as { task_id: string }).task_id)).not.toBeNull();
  });
});

describe("the Slack socket and watched threads", () => {
  test("someone else's reply reaches the daemon, which reads its thread when a session claimed it", () => {
    const state = { droppedSinceHello: false };
    const line = { type: "message", channel_id: "C1", ts: "100.000002", thread_ts: "100.000001", user: "U1", is_dm: false, mentions_me: false };
    expect(heard(line, "UME", state)).toBe("message");
    expect(heard({ ...line, user: "UME" }, "UME", state)).toBe("mine");
    const db = freshDb();
    claim(db, { key: threadKey("C1", "100.000001"), channel: "C1", threadTs: "100.000001", pid: 1 });
    const claimed = (threadTs: string) => claimOf(db, { channel: "C1", ts: threadTs, thread_ts: threadTs })?.key ?? null;
    expect(claimed("100.000001")).toBe(threadKey("C1", "100.000001"));
    expect(claimed("200.000001")).toBeNull();
  });
});

describe("the inbox backlog the menu bar shows", () => {
  test("what no session took yet; a rule's skip, a claimed thread and a delivered message do not count", () => {
    const db = freshDb();
    const now = Date.now();
    event(db, now, { kind: "dm", channel: "D1" });
    event(db, now, { kind: "dm", channel: "D2", user_id: "U9" });
    event(db, now, { thread_ts: "100.000001" });
    claim(db, { key: threadKey("C1", "100.000001"), channel: "C1", threadTs: "100.000001", pid: 1 }, now);
    const taken = event(db, now, { kind: "mention", channel: "C2" });
    db.prepare("UPDATE events SET delivered_at = ?, delivered_to = 'inbox' WHERE id = ?").run(now, taken);
    expect(inboxBacklog(db, (ev) => ev.user_id === "U9", now)).toBe(1);
  });
});

describe("a desktop session's reply in full mode", () => {
  const sender = (log: string[]) => ({
    sendDraft: () => {},
    deleteDraft: () => {},
    sendMessage: (c: string, ts: string | null, body: string, blocks?: unknown[]) =>
      void log.push(`send ${c} ${ts} ${body}${blocks ? ` [${(blocks[0] as { elements: Array<{ text: string }> }).elements[0].text}]` : ""}`),
    liveDrafts: () => null,
    mineSince: () => null,
  });
  const link = (channel: string, ts: string, threadTs: string | null = null) => ({ url: "", channel, ts, threadTs });

  test("goes in as a reply full mode approved: the daemon sends it signed, under a task named after the message", async () => {
    const db = freshDb();
    const now = Date.now();
    const asked = event(db, now, { ts: "100.000002", thread_ts: "100.000001", text: "can you check?" });
    const id = deskReply(db, threadTarget(link("C1", "100.000002", "100.000001")), "checked", now);
    const a = db.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as ApprovalRow;
    expect([a.status, a.decision_note]).toEqual(["approved", AUTO_NOTE]);
    const task = getTask(db, a.task_id)!;
    expect(task.event_id).toBe(asked);
    expect(task.title).toContain("can you check?");
    expect(task.status).not.toBe("queued"); // nothing for an agent to run

    const log: string[] = [];
    await processDecisions(db, () => false, sender(log), undefined, { sign: true });
    expect(log).toEqual([`send C1 100.000001 checked [${SIGN_AUTO}]`]);
    expect(getTask(db, a.task_id)!.status).toBe("done");
  });

  test("a full-auto reply keeps what it promised and the candidates not sent, for the copy", () => {
    const db = freshDb();
    const id = deskReply(db, threadTarget(link("C1", "100.000001")), "A", Date.now(), { notes: { commits: "马上改", alternatives: ["B"] } });
    const p = JSON.parse((db.prepare("SELECT payload FROM approvals WHERE id = ?").get(id) as { payload: string }).payload);
    expect([p.text, p.commits, p.alternatives]).toEqual(["A", "马上改", ["B"]]);
  });

  test("a link goes to that message's thread, a DM root included, as its draft would", async () => {
    const db = freshDb();
    deskReply(db, threadTarget(link("D9", "300.000001")), "ok");
    const log: string[] = [];
    await processDecisions(db, () => false, sender(log), undefined, { sign: false });
    expect(log).toEqual(["send D9 300.000001 ok"]);
  });

  test("--recipient-id is a DM's main view, named after the latest message there from someone else", async () => {
    expect(dmTarget("C1")).toBeNull();
    const db = freshDb();
    const now = Date.now();
    const asked = event(db, now, { kind: "dm", channel: "D9", text: "you there?" });
    db.prepare(`INSERT INTO events (source, kind, dedupe_key, channel, ts, thread_ts, user_id, text, received_at)
      VALUES ('slack', 'mine', 'mine1', 'D9', '9999999999.000001', NULL, 'UME', 'on it', 0)`).run();
    const id = deskReply(db, dmTarget("D9")!, "yes", now);
    const a = db.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as ApprovalRow;
    expect(getTask(db, a.task_id)!.event_id).toBe(asked);
    const log: string[] = [];
    await processDecisions(db, () => false, sender(log), undefined, { sign: false });
    expect(log).toEqual(["send D9 null yes"]);
  });

  test("a draft I approved in the session goes out signed as approved, and the draft is removed", async () => {
    const db = freshDb();
    const id = deskReply(db, { channel: "C1", threadTs: "100.000001", about: null }, "fixed", Date.now(), { approved: true, draftId: "Dr1" });
    const a = db.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as ApprovalRow;
    expect([a.status, a.decision_note]).toEqual(["approved", null]);
    const log: string[] = [];
    await processDecisions(db, () => false, { ...sender(log), deleteDraft: (d: string) => void log.push(`delete-draft ${d}`) }, undefined, { sign: true });
    expect(log).toEqual(["delete-draft Dr1", `send C1 100.000001 fixed [${SIGN_APPROVED}]`]);
  });

  test("an approved draft goes as Slack holds it, links included: its text is only a preview", async () => {
    const draft = [{
      type: "rich_text",
      elements: [{ type: "rich_text_section", elements: [
        { type: "text", text: "see " },
        { type: "link", url: "https://example.com/prd.md", text: "the PRD" },
      ] }],
    }];
    const db = freshDb();
    const id = deskReply(db, { channel: "C1", threadTs: "100.000001", about: null }, "see the PRD", Date.now(), { approved: true, draftId: "Dr1", blocks: draft });
    expect(JSON.parse((db.prepare("SELECT payload FROM approvals WHERE id = ?").get(id) as { payload: string }).payload).blocks).toEqual(draft);
    const sent: Array<{ body: string; blocks?: unknown[] }> = [];
    const capture = { ...sender([]), sendMessage: (_c: string, _ts: string | null, body: string, blocks?: unknown[]) => void sent.push({ body, blocks }) };
    await processDecisions(db, () => false, capture, undefined, { sign: true });
    expect(sent).toEqual([{ body: "see the PRD", blocks: [{ type: "context", elements: [{ type: "mrkdwn", text: SIGN_APPROVED }] }, ...draft] }]);

    // Signing off and the draft already deleted in Slack (nothing of mine there since): still its blocks, unsigned.
    const gone = freshDb();
    deskReply(gone, { channel: "C1", threadTs: "100.000001", about: null }, "see the PRD", Date.now() - 5_000, { approved: true, draftId: "Dr1", blocks: draft });
    const plain: Array<{ body: string; blocks?: unknown[] }> = [];
    await processDecisions(gone, () => false, { ...capture, liveDrafts: () => new Set<string>(), sendMessage: (_c: string, _ts: string | null, body: string, blocks?: unknown[]) => void plain.push({ body, blocks }) }, undefined, { sign: false });
    expect(plain).toEqual([{ body: "see the PRD", blocks: draft }]);
  });

  test("a reply without draft blocks is signed text in sections, as before", () => {
    const db = freshDb();
    const id = deskReply(db, { channel: "C1", threadTs: "100.000001", about: null }, "fixed", Date.now(), { approved: true, draftId: "Dr1", blocks: [] });
    expect("blocks" in JSON.parse((db.prepare("SELECT payload FROM approvals WHERE id = ?").get(id) as { payload: string }).payload)).toBe(false);
    expect(replyBlocks("fixed", SIGN_APPROVED, [])).toEqual([
      { type: "context", elements: [{ type: "mrkdwn", text: SIGN_APPROVED }] },
      { type: "section", text: { type: "mrkdwn", text: "fixed" } },
    ]);
  });

  test("with signing off the approved draft itself is sent; if I sent it from Slack meanwhile, nothing goes twice", async () => {
    const plain = freshDb();
    deskReply(plain, { channel: "C1", threadTs: "100.000001", about: null }, "fixed", Date.now(), { approved: true, draftId: "Dr1" });
    const a: string[] = [];
    await processDecisions(plain, () => false, { ...sender(a), sendDraft: (d: string) => void a.push(`send-draft ${d}`) }, undefined, { sign: false });
    expect(a).toEqual(["send-draft Dr1"]);

    const mine = freshDb();
    const id = deskReply(mine, { channel: "C1", threadTs: "100.000001", about: null }, "fixed", Date.now() - 5_000, { approved: true, draftId: "Dr1" });
    const b: string[] = [];
    await processDecisions(mine, () => false, { ...sender(b), liveDrafts: () => new Set<string>(), mineSince: () => "fixed" }, undefined, { sign: true });
    expect(b).toEqual([]);
    expect((mine.prepare("SELECT status FROM approvals WHERE id = ?").get(id) as { status: string }).status).not.toBe("approved");
  });

  test("a message the ledger never saw still gets its reply, under a generic title", () => {
    const db = freshDb();
    const id = deskReply(db, threadTarget(link("C7", "400.000001")), "ok");
    const a = db.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as ApprovalRow;
    expect(getTask(db, a.task_id)!.event_id).toBeNull();
    expect(getTask(db, a.task_id)!.kind).toBe("mention");
  });
});

describe("desk-guide", () => {
  test("prints the how-to with this machine's commands, and nothing of the user's", () => {
    const g = deskGuide({});
    expect(g).not.toContain("{{");
    expect(g).toContain(`${SELF.join(" ")} wait --inbox`);
    expect(g).toContain(`${SLACKCLI} conversations read --permalink`);
    expect(g).toContain("skill `slack-desk`");
  });

  test("a session in the Claude desktop app gets the desktop how-to, exactly as the template has it", () => {
    const desktop = readFileSync(join(import.meta.dir, "../templates/desk.md"), "utf8")
      .replaceAll("{{sidekick}}", SELF.map(shellQuote).join(" ")).replaceAll("{{slackcli}}", shellQuote(SLACKCLI));
    expect(deskGuide({ HOME: "/Users/x" })).toBe(desktop);
  });

  test("a thread in T3 Code gets the T3 how-to: claim instead of wait, no inbox", () => {
    const g = deskGuide({ T3CODE_THREAD_ID: "thread-1" });
    expect(g).not.toContain("{{");
    expect(g).toContain("在 T3 Code 里接 Slack");
    expect(g).toContain(`${SELF.join(" ")} claim --thread`);
    expect(g).toContain(`${SELF.join(" ")} reply --permalink`);
    expect(g).not.toContain("wait --inbox");
    expect(g).not.toContain("wrap_up");
  });

  test("--triage: the T3 triage thread's how-to, which decides with route and answers nobody", () => {
    const g = deskGuide({ T3CODE_THREAD_ID: "thread-1" }, { triage: true });
    expect(g).not.toContain("{{");
    expect(g).toContain("Slack 分诊会话");
    expect(g).toContain(`${SELF.join(" ")} route --conversation <key> --to`);
    expect(g).toContain(`${SELF.join(" ")} route --conversation <key> --new --reason`);
    expect(g).toContain(`${SELF.join(" ")} route --conversation <key> --skip`);
    expect(g).not.toContain("reply --permalink");
  });
});
