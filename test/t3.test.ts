import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getMeta, openDb, setMeta, type EventRow, type FeedbackRow, type T3ThreadRow, type T3TriageRow, type WaiterRow } from "../src/db.ts";
import { claim, CLAIM_TTL_MS, claimOf, INBOX, threadKey } from "../src/desk.ts";
import { triageCheck } from "../src/doctor.ts";
import { VERSION } from "../src/util.ts";
import { claimForT3, conversationKey, dispatchT3, feedback, LIVE_MS, type MyMessages, releaseT3Claims, renewT3Claims, route, T3_HOLD_MS, T3_PID, TRIAGE_META, TRIAGE_MODEL, TRIAGE_TIMEOUT_MS, type T3Exec, type T3Options } from "../src/t3.ts";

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
const triageRows = (db: Db) => db.prepare("SELECT * FROM t3_triage ORDER BY id").all() as T3TriageRow[];

/**
 * A T3 Code that starts threads mcp:t1, mcp:t2 …, knows them, their titles and what else `thread list`
 * says of them (`listed`), and can be closed, have threads archived, or fail to list.
 */
function fakeT3() {
  const calls: Array<{ args: string[]; input?: string }> = [];
  const known = new Set<string>();
  const archived = new Set<string>();
  const titles = new Map<string, string>();
  const listed = new Map<string, Record<string, unknown>>();
  const state = { down: false, n: 0, noModel: false, noList: false };
  const exec: T3Exec = async (args, input) => {
    calls.push({ args, input });
    if (state.down) return { code: 1, stdout: "", stderr: "No running T3 Code server uses /Users/x/.t3. Start T3 Code, then retry." };
    const [, sub, id] = args;
    const missing = { code: 1, stdout: "", stderr: "The thread was not found." };
    if (sub === "start") {
      if (state.noModel && args.includes("--model")) return { code: 1, stdout: "", stderr: "Unknown model for provider claudeAgent." };
      const tid = `mcp:t${++state.n}`;
      known.add(tid);
      titles.set(tid, args[3]!);
      return { code: 0, stdout: `${tid}\n`, stderr: "" };
    }
    if (sub === "list") {
      if (state.noList) return { code: 1, stdout: "", stderr: "list failed" };
      return { code: 0, stdout: JSON.stringify([...known].filter((t) => !archived.has(t)).map((t) => ({ threadId: t, title: titles.get(t) ?? "", settled: false, ...listed.get(t) }))), stderr: "" };
    }
    if (sub === "show") return known.has(id!) ? { code: 0, stdout: JSON.stringify({ thread: { threadId: id, archived: archived.has(id!) }, messages: [] }), stderr: "" } : missing;
    if (sub === "send") return known.has(id!) ? { code: 0, stdout: "Queued.\n", stderr: "" } : missing;
    return { code: 1, stdout: "", stderr: `unexpected ${args.join(" ")}` };
  };
  const opts = (now: number, more: Partial<T3Options> = {}): T3Options => ({ root: "/ws", me: ME, exec, now, dmMergeHours: 2, ...more });
  /** The triage thread decides every conversation waiting for it the same way, and the next pass carries it out. */
  const decideAll = async (db: Db, now: number, d: Parameters<typeof route>[3] = { decision: "new" }) => {
    for (const r of triageRows(db).filter((x) => x.decision === null)) expect(route(db, r.conversation, r.triage_thread, d, now)).toBe("noted");
    return dispatchT3(db, opts(now));
  };
  /** New conversations through triage into threads of their own (the way most go). */
  const through = async (db: Db, now: number) => {
    await dispatchT3(db, opts(now));
    return decideAll(db, now);
  };
  return { calls, known, archived, titles, listed, state, opts, decideAll, through };
}

describe("new conversations go to the triage thread", () => {
  test("the first one starts the triage thread, which gets the conversation and is told who it is", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    const id = event(db, now, { ts: "100.000001", text: "<@UME> can you check the deploy?" });
    const r = await dispatchT3(db, t3.opts(now));
    expect(r).toEqual({ sent: 0, started: 0, triaged: 1, answered: 0, routed: [], failed: null });
    const start = t3.calls.find((c) => c.args[1] === "start")!;
    expect(start.args).toEqual(["thread", "start", "--title", "Slack 分诊", ...TRIAGE_MODEL, "/ws", "-"]);
    expect(start.input).toStartWith("你是 Sidekick 的 Slack 分诊会话：");
    expect(start.input).toContain("desk-guide --triage");
    expect(start.input).toContain("## 对话 thread:C1:100.000001");
    expect(start.input).toContain('"text":"<@UME> can you check the deploy?"');
    expect(JSON.parse(getMeta(db, TRIAGE_META)!)).toMatchObject({ id: "mcp:t1" });
    expect(row(db, id).delivered_to).toBe(`triage:${triageRows(db)[0]!.id}`);
    expect(mapped(db, threadKey("C1", "100.000001"))).toBeNull(); // no working thread yet
    expect(waiter(db, threadKey("C1", "100.000001"))).toBeNull();
  });

  test("T3 without the triage model: the triage thread starts on the project's default instead", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    t3.state.noModel = true;
    event(db, now, { ts: "100.000001" });
    expect(await dispatchT3(db, t3.opts(now))).toMatchObject({ triaged: 1, failed: null });
    const starts = t3.calls.filter((c) => c.args[1] === "start");
    expect(starts.map((c) => c.args.includes("--model"))).toEqual([true, false]);
    expect(JSON.parse(getMeta(db, TRIAGE_META)!)).toMatchObject({ id: "mcp:t1" });
  });

  test("later ones go to the same triage thread as a new turn, days later too", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    event(db, now, { ts: "100.000001" });
    await dispatchT3(db, t3.opts(now));
    await t3.decideAll(db, now, { decision: "skip", reason: "x" });
    const later = now + 9 * 24 * HOUR;
    event(db, later, { ts: "200.000001", channel: "C2" });
    t3.calls.length = 0;
    expect((await dispatchT3(db, t3.opts(later))).triaged).toBe(1);
    const send = t3.calls.find((c) => c.args[1] === "send")!;
    expect(send.args[2]).toBe("mcp:t1");
    expect(send.input).toStartWith("Sidekick 分诊：又来了 1 个新对话。");
    expect(send.input).toContain("## 对话 thread:C2:200.000001");
    expect(triageRows(db).map((r) => r.triage_thread)).toEqual(["mcp:t1", "mcp:t1"]);
  });

  test("the triage thread archived: the next new conversation starts another; the old one still decides what it got", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    event(db, now, { ts: "100.000001" });
    await dispatchT3(db, t3.opts(now));
    t3.archived.add("mcp:t1");
    event(db, now, { ts: "200.000001", channel: "C2" });
    await dispatchT3(db, t3.opts(now));
    expect(triageRows(db).map((r) => r.triage_thread)).toEqual(["mcp:t1", "mcp:t2"]);
    expect(route(db, threadKey("C1", "100.000001"), "mcp:t1", { decision: "new" }, now)).toBe("noted");
  });

  test("after a sidekick upgrade the same triage thread is told once to read its how-to again", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    event(db, now, { ts: "100.000001" });
    await dispatchT3(db, t3.opts(now));
    setMeta(db, TRIAGE_META, JSON.stringify({ ...JSON.parse(getMeta(db, TRIAGE_META)!), version: "0.0.1" }));
    event(db, now, { ts: "200.000001", channel: "C2" });
    await dispatchT3(db, t3.opts(now));
    expect(t3.calls.at(-1)!.input).toContain("Sidekick 升级了");
    expect(JSON.parse(getMeta(db, TRIAGE_META)!)).toMatchObject({ id: "mcp:t1", version: VERSION });
    event(db, now, { ts: "300.000001", channel: "C3" });
    await dispatchT3(db, t3.opts(now));
    expect(t3.calls.at(-1)!.input).not.toContain("Sidekick 升级了");
    expect(triageRows(db).map((r) => r.triage_thread)).toEqual(["mcp:t1", "mcp:t1", "mcp:t1"]);
  });

  test("another triage model starts a new triage thread: an open one keeps the model it started on", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    event(db, now, { ts: "100.000001" });
    await dispatchT3(db, t3.opts(now));
    setMeta(db, TRIAGE_META, JSON.stringify({ ...JSON.parse(getMeta(db, TRIAGE_META)!), model: "claude-older" }));
    event(db, now, { ts: "200.000001", channel: "C2" });
    await dispatchT3(db, t3.opts(now));
    expect(triageRows(db).map((r) => r.triage_thread)).toEqual(["mcp:t1", "mcp:t2"]);
  });

  test("each turn lists every thread open in the project, mine too, the most lately active first", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    event(db, now, { ts: "100.000001" });
    event(db, now, { ts: "200.000001", channel: "C2" });
    await t3.through(db, now); // mcp:t1 triage, mcp:t2 and mcp:t3 for the two
    t3.archived.add("mcp:t3");
    t3.titles.set("mcp:t2", "Slack：Ann deploy check");
    t3.listed.set("mcp:t2", { updatedAt: new Date(2026, 11, 17, 9, 5).toISOString() });
    for (const [id, title, more] of [
      ["local-mine", "Checkout widget rollout", { updatedAt: new Date(2026, 11, 17, 15, 54).toISOString(), pinned: true }],
      ["local-done", "Checkout widget rollout", { updatedAt: new Date(2026, 11, 17, 16, 0).toISOString(), settled: true }],
      ["local-sub", "a subagent", { parentThreadId: "local-mine" }],
    ] as const) {
      t3.known.add(id);
      t3.titles.set(id, title);
      t3.listed.set(id, more);
    }
    event(db, now, { ts: "300.000001", channel: "C3" });
    t3.calls.length = 0;
    await dispatchT3(db, t3.opts(now));
    const turn = t3.calls.find((c) => c.args[1] === "send")!.input!;
    const open = turn.slice(turn.indexOf("## 开着的会话")).split("\n").slice(1);
    expect(open).toEqual([
      "- local-mine「Checkout widget rollout」（最近活动 12-17 15:54，置顶）", // one I started myself
      `- mcp:t2「Slack：Ann deploy check」（最近活动 12-17 09:05） ← ${threadKey("C1", "100.000001")}`,
    ]); // not the archived mcp:t3, the settled one, the subagent's, or the triage thread mcp:t1
  });

  test("T3 cannot list its threads: the turn still goes out, telling triage to list them itself", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    t3.state.noList = true;
    event(db, now, { ts: "100.000001" });
    expect(await dispatchT3(db, t3.opts(now))).toMatchObject({ triaged: 1, failed: null });
    expect(t3.calls.find((c) => c.args[1] === "start")!.input).toContain("（这次没读到：用 t3_thread_list 列本项目的会话");
  });

  test("a burst is one conversation, sent once it has gone quiet", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    event(db, now, { ts: "100.000001", ageSec: 90 });
    event(db, now, { thread_ts: "100.000001", ageSec: 10 }); // still typing
    expect((await dispatchT3(db, t3.opts(now))).triaged).toBe(0);
    expect((await dispatchT3(db, t3.opts(now + 60_000))).triaged).toBe(1);
    const turn = t3.calls.find((c) => c.args[1] === "start")!.input!;
    expect(turn.split("\n").filter((l) => l.startsWith("{"))).toHaveLength(2);
  });
});

describe("the triage thread decides (sidekick route)", () => {
  test("--new: the next pass starts a thread of its own and holds its Slack thread", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    const id = event(db, now, { ts: "100.000001", text: "<@UME> can you check the deploy?" });
    await dispatchT3(db, t3.opts(now));
    t3.calls.length = 0;
    const r = await t3.decideAll(db, now);
    expect(r).toMatchObject({ sent: 1, started: 1, triaged: 0, failed: null });
    expect(r.routed).toEqual([{ conversation: threadKey("C1", "100.000001"), decision: "new", target: "mcp:t2", reason: null }]);
    const [start] = t3.calls;
    expect(start!.args).toEqual(["thread", "start", "--title", "Slack：Ann <@UME> can you check the deploy?", "/ws", "-"]);
    expect(start!.input).toStartWith("你接到一个 Slack 对话（Sidekick 派来的）：按 skill slack-desk 的 thread 会话处理。");
    expect(JSON.parse(start!.input!.split("\n").at(-1)!)).toMatchObject({ kind: "mention", link: "https://acme.slack.com/archives/C1/p100000001", user: "Ann" });
    expect(mapped(db, threadKey("C1", "100.000001"))?.thread_id).toBe("mcp:t2");
    expect(waiter(db, threadKey("C1", "100.000001"))?.pid).toBe(T3_PID);
    expect(triageRows(db)[0]!.done_at).toBe(now);
    expect(row(db, id).delivered_to).toBe(`triage:${triageRows(db)[0]!.id}`);
  });

  test("--to: the conversation goes to that open thread, told why, and stays with it", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    t3.known.add("import:claudeAgent:mine");
    event(db, now, { ts: "100.000001", ageSec: 600 });
    await dispatchT3(db, t3.opts(now));
    t3.calls.length = 0;
    const r = await t3.decideAll(db, now, { decision: "to", target: "import:claudeAgent:mine", reason: "同一个工单 PROJ-123" });
    expect(r).toMatchObject({ sent: 1, started: 0 });
    // Whether the thread is busy first (thread list), then the turn.
    expect(t3.calls.map((c) => c.args.slice(0, 3))).toEqual([["thread", "list", "--project"], ["thread", "show", "import:claudeAgent:mine"], ["thread", "send", "import:claudeAgent:mine"]]);
    expect(t3.calls[2]!.input).toStartWith("Sidekick 分诊转来一个 Slack 对话：分诊判断它和本会话在做的事有关（同一个工单 PROJ-123）。");
    expect(mapped(db, threadKey("C1", "100.000001"))?.thread_id).toBe("import:claudeAgent:mine");
    expect(waiter(db, threadKey("C1", "100.000001"))?.pid).toBe(T3_PID);
    // more there goes straight to it, not through triage
    event(db, now, { thread_ts: "100.000001", ageSec: 60, text: "<@UME> any news?" });
    t3.calls.length = 0;
    expect(await dispatchT3(db, t3.opts(now))).toMatchObject({ sent: 1, triaged: 0 });
    expect(t3.calls.at(-1)!.args.slice(0, 3)).toEqual(["thread", "send", "import:claudeAgent:mine"]);
    expect(t3.calls.at(-1)!.input).toStartWith("这个 Slack 对话又有人找你");
  });

  test("--to a thread that is archived or gone: a new thread instead", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    event(db, now, { ts: "100.000001" });
    await dispatchT3(db, t3.opts(now));
    const r = await t3.decideAll(db, now, { decision: "to", target: "mcp:gone", reason: "same PR" });
    expect(r).toMatchObject({ sent: 1, started: 1 });
    expect(r.routed[0]).toMatchObject({ decision: "to", target: "mcp:t2" });
    expect(mapped(db, threadKey("C1", "100.000001"))?.thread_id).toBe("mcp:t2");
  });

  test("--skip: nothing is sent and nothing held; a new message there comes back to triage", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    event(db, now, { ts: "100.000001", text: "<@UME> fyi, shipped" });
    await dispatchT3(db, t3.opts(now));
    t3.calls.length = 0;
    const r = await t3.decideAll(db, now, { decision: "skip", reason: "只是通知" });
    expect(r).toMatchObject({ sent: 0, started: 0, routed: [{ decision: "skip", target: null, reason: "只是通知" }] });
    expect(t3.calls).toEqual([]);
    expect(mapped(db, threadKey("C1", "100.000001"))).toBeNull();
    expect(waiter(db, threadKey("C1", "100.000001"))).toBeNull();
    event(db, now, { thread_ts: "100.000001", ageSec: 60, text: "<@UME> one question though" });
    expect((await dispatchT3(db, t3.opts(now))).triaged).toBe(1);
    expect(triageRows(db)).toHaveLength(2);
  });

  test("undecided for TRIAGE_TIMEOUT_MS: a thread of its own anyway, and route then says so", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    event(db, now, { ts: "100.000001" });
    await dispatchT3(db, t3.opts(now));
    expect((await dispatchT3(db, t3.opts(now + TRIAGE_TIMEOUT_MS - 1))).started).toBe(0);
    const r = await dispatchT3(db, t3.opts(now + TRIAGE_TIMEOUT_MS));
    expect(r).toMatchObject({ sent: 1, started: 1, routed: [{ decision: "timeout", target: "mcp:t2" }] });
    expect(route(db, threadKey("C1", "100.000001"), "mcp:t1", { decision: "skip", reason: "x" })).toBe("timeout");
  });

  test("a triage thread that let a conversation time out is given up on: the next new one starts another", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    event(db, now, { ts: "100.000001" });
    await dispatchT3(db, t3.opts(now));
    const later = now + TRIAGE_TIMEOUT_MS;
    await dispatchT3(db, t3.opts(later)); // C1 gets mcp:t2
    expect(triageCheck(db, later)).toMatchObject({ status: "warn", detail: expect.stringMatching(/^现在没有分诊会话.*超时 1 个/) });
    event(db, later, { ts: "200.000001", channel: "C2" });
    expect(await dispatchT3(db, t3.opts(later))).toMatchObject({ triaged: 1 });
    expect(triageRows(db).map((r) => r.triage_thread)).toEqual(["mcp:t1", "mcp:t3"]);
    expect(t3.titles.get("mcp:t3")).toBe("Slack 分诊");
    expect(t3.calls.at(-1)!.input).not.toContain("- mcp:t1「"); // the one given up on is no thread to hand to
    // mcp:t3 decides in time, and stays
    await t3.decideAll(db, later, { decision: "skip", reason: "x" });
    event(db, later + HOUR, { ts: "300.000001", channel: "C3" });
    await dispatchT3(db, t3.opts(later + HOUR));
    expect(triageRows(db).at(-1)!.triage_thread).toBe("mcp:t3");
  });

  test("messages in a conversation waiting for triage wait with it, then follow its decision", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    event(db, now, { ts: "100.000001", ageSec: 600 });
    await dispatchT3(db, t3.opts(now));
    const more = event(db, now, { thread_ts: "100.000001", ageSec: 60, text: "<@UME> also this" });
    expect(await dispatchT3(db, t3.opts(now))).toMatchObject({ sent: 0, triaged: 0 });
    expect(row(db, more).delivered_at).toBeNull();
    t3.calls.length = 0;
    expect(await t3.decideAll(db, now)).toMatchObject({ sent: 2, started: 1 });
    expect(t3.calls.map((c) => c.args[1])).toEqual(["list", "start", "show", "send"]);
    expect(t3.calls.at(-1)!.input).toContain("also this");
    expect(row(db, more).delivered_to).toBe(threadKey("C1", "100.000001"));
  });

  test("only the triage thread a conversation went to decides it, once", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    event(db, now, { ts: "100.000001" });
    await dispatchT3(db, t3.opts(now));
    const key = threadKey("C1", "100.000001");
    expect(route(db, key, "mcp:other", { decision: "new" })).toBe("not-yours");
    expect(route(db, threadKey("C9", "9.9"), "mcp:t1", { decision: "new" })).toBe("unknown");
    expect(route(db, key, "mcp:t1", { decision: "skip", reason: "thanks only" })).toBe("noted");
    expect(route(db, key, "mcp:t1", { decision: "new" })).toBe("decided");
    expect(triageRows(db)[0]).toMatchObject({ decision: "skip", reason: "thanks only" });
  });
});

describe("conversations that have a thread", () => {
  test("more in that Slack thread goes to the same T3 thread, as a new turn", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    event(db, now, { ts: "100.000001", ageSec: 600 });
    await t3.through(db, now);
    const more = event(db, now, { thread_ts: "100.000001", ageSec: 60, text: "<@UME> any news?" });
    t3.calls.length = 0;
    const r = await dispatchT3(db, t3.opts(now));
    expect(r).toEqual({ sent: 1, started: 0, triaged: 0, answered: 0, routed: [], failed: null });
    expect(t3.calls.map((c) => c.args.slice(0, 3))).toEqual([["thread", "list", "--project"], ["thread", "show", "mcp:t2"], ["thread", "send", "mcp:t2"]]);
    expect(t3.calls[2]!.input).toStartWith("这个 Slack 对话又有人找你");
    expect(t3.calls[2]!.input).toContain("any news?");
    expect(row(db, more).delivered_to).toBe(threadKey("C1", "100.000001"));
  });

  test("its T3 thread archived: back to triage, told where it was; --new tells the new thread too", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    event(db, now, { ts: "100.000001", ageSec: 600 });
    await t3.through(db, now);
    t3.archived.add("mcp:t2");
    event(db, now, { thread_ts: "100.000001", ageSec: 60 });
    expect(await dispatchT3(db, t3.opts(now))).toMatchObject({ sent: 0, triaged: 1 });
    expect(t3.calls.at(-1)!.input).toContain("原来管它的 T3 会话 mcp:t2 已归档。这不等于要新开");
    expect(triageRows(db).at(-1)!.previous).toBe("mcp:t2");
    t3.calls.length = 0;
    expect(await t3.decideAll(db, now)).toMatchObject({ started: 1 });
    expect(t3.calls[0]!.input).toContain("之前由 T3 会话 mcp:t2 处理过（已归档）");
    expect(mapped(db, threadKey("C1", "100.000001"))?.thread_id).toBe("mcp:t3");
  });

  test("a T3 thread that is gone gets the same", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    event(db, now, { ts: "100.000001", ageSec: 600 });
    await t3.through(db, now);
    t3.known.delete("mcp:t2");
    event(db, now, { thread_ts: "100.000001", ageSec: 60 });
    expect((await dispatchT3(db, t3.opts(now))).triaged).toBe(1);
    expect(triageRows(db).at(-1)!.previous).toBe("mcp:t2");
  });

  test("a DM's main view goes back to its thread within the merge window, and to triage after it", async () => {
    const db = freshDb();
    const t0 = Date.now();
    const t3 = fakeT3();
    event(db, t0, { kind: "dm", channel: "D1", text: "hi" });
    await t3.through(db, t0);
    expect(mapped(db, "dm:D1")?.thread_id).toBe("mcp:t2");
    event(db, t0 + HOUR, { kind: "dm", channel: "D1", text: "still there?" });
    expect(await dispatchT3(db, t3.opts(t0 + HOUR))).toMatchObject({ sent: 1, started: 0, triaged: 0 });
    event(db, t0 + 4 * HOUR, { kind: "dm", channel: "D1", text: "new topic" });
    expect(await dispatchT3(db, t3.opts(t0 + 4 * HOUR))).toMatchObject({ sent: 0, triaged: 1 });
    expect(t3.calls.at(-1)!.input).toContain("← dm:D1"); // its old thread is still open: triage can send it back there
    expect(waiter(db, "dm:D1")).toBeNull(); // a DM's main view has no thread to claim
  });

  test("a thread inside a DM, with no T3 thread of its own, goes where the DM went", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    event(db, now, { kind: "dm", channel: "D1", ts: "100.000001", ageSec: 600 });
    await t3.through(db, now);
    event(db, now, { kind: "dm", channel: "D1", thread_ts: "100.000001", ageSec: 60 });
    expect(await dispatchT3(db, t3.opts(now))).toMatchObject({ sent: 1, started: 0, triaged: 0 });
    expect(mapped(db, threadKey("D1", "100.000001"))?.thread_id).toBe("mcp:t2");
  });
});

describe("when T3 fails", () => {
  test("T3 not running: nothing is lost, it goes to triage once T3 is back", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    t3.state.down = true;
    const id = event(db, now, { ts: "100.000001" });
    const r = await dispatchT3(db, t3.opts(now));
    expect(r).toMatchObject({ sent: 0, triaged: 0 });
    expect(r.failed).toMatchObject({ down: true, waitingSince: now - 120_000 });
    expect(row(db, id).delivered_at).toBeNull();
    expect(triageRows(db)).toEqual([]);
    t3.state.down = false;
    expect((await dispatchT3(db, t3.opts(now))).triaged).toBe(1);
  });

  test("T3 down when a decision is due: it waits with the decision, and goes out once T3 is back", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    event(db, now, { ts: "100.000001" });
    await dispatchT3(db, t3.opts(now));
    expect(route(db, threadKey("C1", "100.000001"), "mcp:t1", { decision: "new" }, now)).toBe("noted");
    t3.state.down = true;
    expect((await dispatchT3(db, t3.opts(now))).failed).toMatchObject({ down: true });
    expect(triageRows(db)[0]!.done_at).toBeNull();
    t3.state.down = false;
    expect(await dispatchT3(db, t3.opts(now))).toMatchObject({ started: 1, failed: null });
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
    await t3.through(db, t0);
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
    await t3.through(db, t0);
    const later = t0 + 3 * T3_HOLD_MS;
    event(db, later, { thread_ts: "100.000001" });
    expect(await dispatchT3(db, t3.opts(later))).toMatchObject({ sent: 1, started: 0, triaged: 0, failed: null });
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
    expect(await dispatchT3(db, t3.opts(now))).toMatchObject({ sent: 1, started: 0, triaged: 0 });
    expect(t3.calls.at(-1)!.args.slice(0, 3)).toEqual(["thread", "send", "mcp:mine"]);
    expect(waiter(db, threadKey("C2", "300.000001"))?.all_replies).toBe(1); // a delivery keeps --all-replies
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

describe("where each message went", () => {
  test("each event keeps the thread it went to: straight, as triage decided, a new one, or none when skipped", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    const a = event(db, now, { ts: "100.000001", ageSec: 600 });
    await t3.through(db, now); // mcp:t1 triage, mcp:t2 for C1
    expect(row(db, a).t3_thread).toBe("mcp:t2");
    const reply = event(db, now, { thread_ts: "100.000001", ageSec: 300 });
    await dispatchT3(db, t3.opts(now));
    expect(row(db, reply).t3_thread).toBe("mcp:t2"); // straight to the conversation's thread
    const b = event(db, now, { ts: "200.000001", channel: "C2", ageSec: 300 });
    const c = event(db, now, { ts: "300.000001", channel: "C3", ageSec: 300 });
    await dispatchT3(db, t3.opts(now));
    const [rb, rc] = triageRows(db).slice(-2);
    expect(route(db, rb!.conversation, "mcp:t1", { decision: "to", target: "mcp:t2", reason: "same deploy" }, now)).toBe("noted");
    expect(route(db, rc!.conversation, "mcp:t1", { decision: "skip", reason: "thanks" }, now)).toBe("noted");
    await dispatchT3(db, t3.opts(now));
    expect(row(db, b).t3_thread).toBe("mcp:t2");
    expect(row(db, c).t3_thread).toBeNull();
    t3.archived.add("mcp:t2");
    const d = event(db, now, { ts: "400.000001", channel: "C4", ageSec: 300 });
    await dispatchT3(db, t3.opts(now));
    await t3.decideAll(db, now, { decision: "to", target: "mcp:t2", reason: "same deploy" });
    expect(row(db, d).t3_thread).toBe("mcp:t3"); // its target archived: the new thread it got instead
  });

  test("handed nowhere because T3 is closed: no thread kept", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    const a = event(db, now, { ts: "100.000001", ageSec: 600 });
    await t3.through(db, now);
    t3.state.down = true;
    const reply = event(db, now, { thread_ts: "100.000001", ageSec: 300 });
    await dispatchT3(db, t3.opts(now));
    expect(row(db, a).t3_thread).toBe("mcp:t2");
    expect(row(db, reply).t3_thread).toBeNull();
  });
});

describe("sidekick feedback", () => {
  const link = (channel: string, ts: string, threadTs: string | null = null) =>
    ({ url: `https://acme.slack.com/archives/${channel}/p${ts.replace(".", "")}`, channel, ts, threadTs });
  const kept = (db: Db) => db.prepare("SELECT * FROM feedback ORDER BY id").all() as FeedbackRow[];

  test("expecting an open thread: kept with where it went, and the conversation moves there now", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    const a = event(db, now, { ts: "100.000001", ageSec: 600, text: "<@UME> claim amount with shipping?" });
    await t3.through(db, now); // mcp:t2, the wrong one
    t3.known.add("local-mine");
    t3.calls.length = 0;
    const r = await feedback(db, { link: link("C1", "100.000001"), note: "该给需求会话", expected: "local-mine", by: "mcp:t9", me: ME, exec: t3.opts(now).exec, now });
    expect(r).toMatchObject({ move: "moved" });
    expect(kept(db)).toEqual([{ id: 1, created_at: now, conversation: threadKey("C1", "100.000001"), event_id: a, went_to: "mcp:t2", expected: "local-mine", note: "该给需求会话", moved_at: now, by_thread: "mcp:t9" }]);
    const sent = t3.calls.find((c) => c.args[1] === "send")!;
    expect(sent.args[2]).toBe("local-mine");
    expect(sent.input).toStartWith("Sidekick 按使用者的纠正，把一个 Slack 对话改交给本会话（该给需求会话）。");
    expect(sent.input).toContain("claim amount with shipping?");
    expect(mapped(db, threadKey("C1", "100.000001"))?.thread_id).toBe("local-mine");
    expect(waiter(db, threadKey("C1", "100.000001"))?.pid).toBe(T3_PID);
    const reply = event(db, now, { thread_ts: "100.000001", ageSec: 300 });
    await dispatchT3(db, t3.opts(now));
    expect(row(db, reply).t3_thread).toBe("local-mine"); // what comes next follows it
  });

  test("expecting new or skip, or nothing: only kept", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    event(db, now, { ts: "100.000001", ageSec: 600 });
    await t3.through(db, now);
    t3.calls.length = 0;
    for (const expected of ["new", "skip", null]) {
      expect(await feedback(db, { link: link("C1", "100.000001"), note: "x", expected, by: null, me: ME, exec: t3.opts(now).exec, now })).toMatchObject({ move: null });
    }
    expect(kept(db).map((f) => [f.expected, f.went_to, f.moved_at])).toEqual([["new", "mcp:t2", null], ["skip", "mcp:t2", null], [null, "mcp:t2", null]]);
    expect(t3.calls).toEqual([]);
    expect(mapped(db, threadKey("C1", "100.000001"))?.thread_id).toBe("mcp:t2");
  });

  test("expecting a thread archived or gone, or the one it already goes to: kept, not moved", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    event(db, now, { ts: "100.000001", ageSec: 600 });
    await t3.through(db, now);
    const exec = t3.opts(now).exec;
    expect(await feedback(db, { link: link("C1", "100.000001"), note: "x", expected: "local-gone", by: null, me: ME, exec, now })).toMatchObject({ move: "closed" });
    expect(await feedback(db, { link: link("C1", "100.000001"), note: "x", expected: "mcp:t2", by: null, me: ME, exec, now })).toMatchObject({ move: "already" });
    expect(kept(db)).toHaveLength(2);
    expect(mapped(db, threadKey("C1", "100.000001"))?.thread_id).toBe("mcp:t2");
  });

  test("T3 closed while moving: nothing kept, so it can simply be run again", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    event(db, now, { ts: "100.000001", ageSec: 600 });
    await t3.through(db, now);
    t3.state.down = true;
    expect(await feedback(db, { link: link("C1", "100.000001"), note: "x", expected: "local-mine", by: null, me: ME, exec: t3.opts(now).exec, now })).toHaveProperty("down");
    expect(kept(db)).toEqual([]);
  });

  test("a message triage skipped went nowhere, even if an archived thread had its conversation", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    event(db, now, { ts: "100.000001", ageSec: 600 });
    await t3.through(db, now);
    t3.archived.add("mcp:t2");
    const reply = event(db, now, { thread_ts: "100.000001", ageSec: 300 });
    await dispatchT3(db, t3.opts(now));
    await t3.decideAll(db, now, { decision: "skip", reason: "thanks" });
    await feedback(db, { link: link("C1", row(db, reply).ts!, "100.000001"), note: "要回的", expected: "new", by: null, me: ME, exec: t3.opts(now).exec, now });
    expect(kept(db)[0]).toMatchObject({ event_id: reply, went_to: null, expected: "new" });
  });

  test("a message the ledger lacks: the conversation comes from the link", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    const exec = t3.opts(now).exec;
    await feedback(db, { link: link("D9", "500.000001"), note: "x", expected: null, by: null, me: ME, exec, now });
    await feedback(db, { link: link("C9", "600.000002", "600.000001"), note: "x", expected: null, by: null, me: ME, exec, now });
    await feedback(db, { link: link("C9", "700.000001"), note: "x", expected: null, by: null, me: ME, exec, now });
    expect(kept(db).map((f) => [f.conversation, f.event_id, f.went_to])).toEqual([
      ["dm:D9", null, null],
      [threadKey("C9", "600.000001"), null, null],
      [threadKey("C9", "700.000001"), null, null],
    ]);
  });
});

describe("a busy thread gets nothing until it is free", () => {
  /** A conversation already in its own thread (mcp:t2; mcp:t1 is the triage thread). */
  async function inThread(t3: ReturnType<typeof fakeT3>, db: Db, now: number) {
    event(db, now, { ts: "100.000001", ageSec: 900 });
    await t3.through(db, now);
    t3.calls.length = 0;
  }
  const sends = (t3: ReturnType<typeof fakeT3>) => t3.calls.filter((c) => c.args[1] === "send");

  test("running: what comes meanwhile waits, then goes as one turn", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    await inThread(t3, db, now);
    t3.listed.set("mcp:t2", { status: "running" });
    const one = event(db, now, { thread_ts: "100.000001", ageSec: 300, text: "<@UME> one" });
    expect(await dispatchT3(db, t3.opts(now))).toMatchObject({ sent: 0 });
    expect(row(db, one).delivered_at).toBeNull();
    event(db, now, { thread_ts: "100.000001", ageSec: 200, text: "<@UME> two" });
    await dispatchT3(db, t3.opts(now));
    expect(sends(t3)).toEqual([]);
    t3.listed.set("mcp:t2", { status: "idle" });
    expect(await dispatchT3(db, t3.opts(now))).toMatchObject({ sent: 1 });
    expect(sends(t3)).toHaveLength(1);
    expect(sends(t3)[0]!.input).toContain("one");
    expect(sends(t3)[0]!.input).toContain("two");
  });

  test("waiting for my answer: a message would answer the question, so it waits", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    await inThread(t3, db, now);
    t3.listed.set("mcp:t2", { status: "idle", waitingForInput: true });
    event(db, now, { thread_ts: "100.000001", ageSec: 300, text: "<@UME> any news?" });
    expect(await dispatchT3(db, t3.opts(now))).toMatchObject({ sent: 0 });
    t3.listed.set("mcp:t2", { status: "idle", waitingForInput: false });
    expect(await dispatchT3(db, t3.opts(now))).toMatchObject({ sent: 1 });
  });

  test("a fresh reply that is not to me does not let a held message through", async () => {
    for (const state of [{ status: "idle", waitingForInput: true }, { status: "running" }]) {
      const db = freshDb();
      const now = Date.now();
      const t3 = fakeT3();
      await inThread(t3, db, now);
      t3.listed.set("mcp:t2", state);
      const held = event(db, now, { thread_ts: "100.000001", ageSec: 60, text: "<@UME> any news?" });
      event(db, now, { kind: "reply", thread_ts: "100.000001", ageSec: 1, text: "someone else, to someone else" });
      expect(await dispatchT3(db, t3.opts(now))).toMatchObject({ sent: 0 });
      expect(row(db, held).delivered_at).toBeNull();
    }
  });

  test("a busy triage thread: new conversations wait, then go in one triage turn", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    event(db, now, { ts: "100.000001", ageSec: 900 });
    await dispatchT3(db, t3.opts(now)); // the triage thread mcp:t1
    t3.listed.set("mcp:t1", { status: "running" });
    event(db, now, { channel: "C2", ts: "200.000001" });
    event(db, now, { channel: "C3", ts: "300.000001" });
    t3.calls.length = 0;
    expect(await dispatchT3(db, t3.opts(now))).toMatchObject({ triaged: 0 });
    t3.listed.set("mcp:t1", { status: "idle" });
    expect(await dispatchT3(db, t3.opts(now))).toMatchObject({ triaged: 2 });
    expect(sends(t3)).toHaveLength(1);
    expect(sends(t3)[0]!.input).toContain("## 对话 thread:C2:200.000001");
    expect(sends(t3)[0]!.input).toContain("## 对话 thread:C3:300.000001");
  });

  test("a triage thread stuck after its decisions: a new conversation that waited TRIAGE_TIMEOUT_MS starts another", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    event(db, now, { ts: "100.000001", ageSec: 900 });
    await dispatchT3(db, t3.opts(now));
    await t3.decideAll(db, now, { decision: "skip", reason: "x" });
    t3.listed.set("mcp:t1", { status: "idle", waitingForInput: true });
    const later = now + HOUR;
    event(db, later, { channel: "C2", ts: "200.000001", ageSec: 60 });
    // Only just come: I may be talking to the triage thread myself.
    expect(await dispatchT3(db, t3.opts(later))).toMatchObject({ triaged: 0 });
    expect(await dispatchT3(db, t3.opts(later + TRIAGE_TIMEOUT_MS - 60_001))).toMatchObject({ triaged: 0 });
    expect(await dispatchT3(db, t3.opts(later + TRIAGE_TIMEOUT_MS - 60_000))).toMatchObject({ triaged: 1 });
    expect(triageRows(db).map((r) => r.triage_thread)).toEqual(["mcp:t1", "mcp:t2"]);
  });

  test("a triage thread at work on what it was just handed is not stuck, however old the message that waits", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    event(db, now, { ts: "100.000001", ageSec: 900 });
    await dispatchT3(db, t3.opts(now));
    t3.listed.set("mcp:t1", { status: "running" });
    event(db, now, { channel: "C2", ts: "200.000001", ageSec: 3600 });
    expect(await dispatchT3(db, t3.opts(now + 60_000))).toMatchObject({ triaged: 0 });
    t3.listed.set("mcp:t1", { status: "idle" });
    expect(await dispatchT3(db, t3.opts(now + 60_000))).toMatchObject({ triaged: 1 });
    expect(triageRows(db).map((r) => r.triage_thread)).toEqual(["mcp:t1", "mcp:t1"]);
  });

  test("triage's decision for a busy thread is carried out once it is free", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    t3.known.add("import:claudeAgent:mine");
    t3.listed.set("import:claudeAgent:mine", { status: "running" });
    event(db, now, { ts: "100.000001", ageSec: 600 });
    await dispatchT3(db, t3.opts(now));
    expect(await t3.decideAll(db, now, { decision: "to", target: "import:claudeAgent:mine", reason: "同一个 PR" })).toMatchObject({ sent: 0, routed: [] });
    t3.listed.set("import:claudeAgent:mine", { status: "idle" });
    expect(await dispatchT3(db, t3.opts(now))).toMatchObject({ sent: 1, started: 0 });
    expect(mapped(db, "thread:C1:100.000001")?.thread_id).toBe("import:claudeAgent:mine");
  });

  test("when T3 cannot list its threads, messages go as before", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    await inThread(t3, db, now);
    t3.state.noList = true;
    event(db, now, { thread_ts: "100.000001", ageSec: 300 });
    expect(await dispatchT3(db, t3.opts(now))).toMatchObject({ sent: 1 });
  });
});

describe("a DM I am answering myself", () => {
  const sec = (ms: number) => Math.floor(ms / 1000);
  /** My messages in the DM, `ago` seconds before `now`. */
  const mine = (now: number, list: Array<[number, string]>): MyMessages => async () => list.map(([ago, text]) => ({ ts: `${sec(now) - ago}.000100`, text }));

  test("what I answered is settled as answered and handed to no one", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    const asked = event(db, now, { kind: "dm", channel: "D1", ageSec: 600, text: "在吗" });
    const r = await dispatchT3(db, t3.opts(now, { myMessages: mine(now, [[580, "在"]]) }));
    expect(r).toMatchObject({ answered: 1, sent: 0, triaged: 0 });
    expect(row(db, asked)).toMatchObject({ delivered_to: "answered", t3_thread: null });
    expect(t3.calls.filter((c) => c.args[1] !== "list")).toEqual([]);
  });

  test("while I am chatting, their new messages wait; once I have been quiet five minutes, they go", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    const read = mine(now, [[200, "我看下"]]);
    const said = event(db, now, { kind: "dm", channel: "D1", ageSec: 120, text: "好的，那 staging 呢" });
    expect(await dispatchT3(db, t3.opts(now, { myMessages: read }))).toMatchObject({ answered: 0, triaged: 0 });
    expect(row(db, said).delivered_at).toBeNull();
    const later = now + LIVE_MS - 200_000 + 1_000;
    expect(await dispatchT3(db, t3.opts(later, { myMessages: read }))).toMatchObject({ triaged: 1 });
  });

  test("a reply sidekick sent in my name is not me chatting", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    db.prepare(`INSERT INTO approvals (id, task_id, kind, key, payload, status, created_at) VALUES ('a1', 't1', 'outbound', 'k', ?, 'executed', ?)`)
      .run(JSON.stringify({ kind: "slack.reply", channel: "D1", threadTs: null, text: "部署好了，见 [PR](https://x/1)" }), now - 250_000);
    event(db, now, { kind: "dm", channel: "D1", ageSec: 300, text: "部署了吗" });
    const said = event(db, now, { kind: "dm", channel: "D1", ageSec: 120, text: "谢谢，那 staging 呢" });
    const r = await dispatchT3(db, t3.opts(now, { myMessages: mine(now, [[240, "部署好了，见 <https://x/1|PR>"]]) }));
    expect(r).toMatchObject({ answered: 0, triaged: 1 });
    expect(row(db, said).delivered_to).toStartWith("triage:");
  });

  test("a signed reply, its signature around the text in Slack, is sidekick's too", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    db.prepare(`INSERT INTO approvals (id, task_id, kind, key, payload, status, created_at, decided_at) VALUES ('a1', 't1', 'outbound', 'k', ?, 'executed', ?, ?)`)
      .run(JSON.stringify({ kind: "slack.reply", channel: "D1", threadTs: null, text: "草稿", editedText: "改过的：staging 也好了" }), now - 30 * 3600_000, now - 250_000);
    const said = event(db, now, { kind: "dm", channel: "D1", ageSec: 300, text: "staging 呢" });
    const r = await dispatchT3(db, t3.opts(now, { myMessages: mine(now, [[240, "全托管已代你回复 · Sidekick：staging 呢 &gt; 改过的：staging 也好了"]]) }));
    expect(r).toMatchObject({ answered: 0, triaged: 1 });
    expect(row(db, said).delivered_to).toStartWith("triage:");
  });

  test("a DM that cannot be read, and a channel, are handed over as before", async () => {
    const db = freshDb();
    const now = Date.now();
    const t3 = fakeT3();
    let reads = 0;
    const failing: MyMessages = async () => {
      reads++;
      throw new Error("ratelimited");
    };
    event(db, now, { kind: "dm", channel: "D1", ageSec: 120 });
    event(db, now, { channel: "C1", ageSec: 120 });
    expect(await dispatchT3(db, t3.opts(now, { myMessages: failing }))).toMatchObject({ triaged: 2 });
    expect(reads).toBe(1); // only the DM is read
  });
});
