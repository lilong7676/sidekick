// Slack for threads in T3 Code (settings `handler: t3`, plan §5「交给 T3 Code」).
//
// sidekick stays the one thing that listens to Slack; threads in T3 Code do the work. Unlike the Claude
// desktop app (desk.ts), T3 lets a program outside it start a thread and message one (`t3 thread start`,
// `t3 thread send`), so there is no inbox session and no `sidekick wait`: each tick the daemon hands every
// conversation that is ready to its T3 thread, and a conversation that has none to the triage thread.
//
//   triage                  a T3 thread of its own ("Slack 分诊", the same one until I archive it or it
//                           gets stuck; plan §5) gets the new conversations and decides with
//                           `sidekick route` (templates/t3-triage.md): to a thread already on it (one I
//                           started myself, too), a new thread, or no answer needed. It only decides: the daemon hands over and remembers, as before. Each
//                           turn lists every thread open in the project, not archived and not settled, with
//                           the conversations sidekick handed each: t3_thread_search finds settled threads
//                           as readily as open ones, and misses sidekick's by Slack ts (plan §5).
//                           Undecided after TRIAGE_TIMEOUT_MS, a conversation gets a new thread anyway.
//
//   conversation → thread   t3_threads remembers which T3 thread a Slack conversation went to: a thread
//                           (or the @me that starts one) by its root, a DM's main view by the DM. A DM's
//                           main view goes back to its thread only within settings dmMergeHours of the
//                           last delivery, like a sidekick task (intake.ts); a thread inside a DM with no
//                           T3 thread of its own goes where the DM went. An archived or deleted T3 thread
//                           is never written to again: a new one starts, told where the old one was.
//   claim                   a Slack thread handed to T3 is claimed like a desktop session claims one
//                           (desk.ts), held by T3_PID instead of a waiting process, and renewed by the
//                           daemon until T3_HOLD_MS after the last delivery: replies to me there reach the
//                           same T3 thread, and the reading of claimed threads (slack.ts collectWatched),
//                           isReplyToMe and the pickup reaction (pickup.ts) work as they do for desktop
//                           sessions. Leaving handler t3 drops these claims at once (releaseT3Claims).
//   T3 not running          `t3` exits 1 saying no server runs: what was taken goes back undelivered and
//                           is tried again next tick (the daemon tells me once it has waited a while).
//
//   records                 each event handed to a thread keeps that thread's id (events.t3_thread), so a
//                           message's way can be traced after its conversation moved on; `sidekick
//                           feedback` keeps where I say one should have gone (table feedback), and moves it.
//
// The thread's agent learns what to do from the workspace's skill slack-desk, which has it run
// `sidekick desk-guide` first: in a T3 thread that prints templates/t3.md (desk.ts deskGuide).

import type { Database } from "bun:sqlite";
import { join } from "node:path";
import { getMeta, setMeta, type EventRow, type FeedbackRow, type T3ThreadRow, type T3TriageRow } from "./db.ts";
import { claim, CLAIM_LOOKBACK_SEC, CLAIM_TTL_MS, claimOf, DESK_QUIET_MS, eventLine, INBOX, INBOX_MAX_CONVERSATIONS, release, take, threadKey } from "./desk.ts";
import { isClosing } from "./intake.ts";
import { normalizeReply } from "./proposals.ts";
import { shellQuote } from "./runner.ts";
import type { Me, SlackLink } from "./slack.ts";
import { clip, HOME, log, runProcess, SELF, VERSION } from "./util.ts";

/** The `t3` the T3 Code desktop app installs for this user. */
export const T3_CLI = join(HOME, ".t3/bin/t3");
/** The waiter "pid" of a Slack thread handed to T3 Code: held by the daemon, not by a process. */
export const T3_PID = 0;
/** A thread handed to T3 stays claimed this long after its last delivery. */
export const T3_HOLD_MS = 24 * 3600_000;
/**
 * A new conversation waits this long for the triage thread's decision, then gets a thread of its own. A
 * triage thread that kept one waiting this long is given up on (dropTriage).
 */
export const TRIAGE_TIMEOUT_MS = 10 * 60_000;
/**
 * The triage thread runs on a quick model: it only reads and decides. On the default Opus 5.5 its first
 * turn took 9 minutes (2026-12-17). If T3 no longer has it, the triage thread starts on the project's default.
 */
export const TRIAGE_MODEL = ["--provider", "claudeAgent", "--model", "claude-sonnet-5-6"];
/**
 * meta: the triage thread new conversations go to, JSON {id, version, model}. It stays the same one:
 * triage keeps nothing in its context (each turn lists the open threads). `version` is the sidekick whose
 * how-to (desk-guide --triage) it last read: after an upgrade the next turn has it read that again. A
 * thread keeps the model it started on, so another TRIAGE_MODEL starts a new one.
 */
export const TRIAGE_META = "t3.triage";
/** A triage turn lists at most this many open threads, the most lately active. */
const TRIAGE_OPEN_MAX = 40;
const TRIAGE_TITLE = "Slack 分诊";

/**
 * I am chatting in a DM myself: its new messages wait until I have been quiet this long, and those I
 * answered are not handed over (plan §5「私聊里我自己在回」).
 */
export const LIVE_MS = 5 * 60_000;

export interface T3Run { code: number | null; stdout: string; stderr: string }
/** Runs `t3` with these arguments (and this stdin). Tests pass a fake. */
export type T3Exec = (args: string[], input?: string) => Promise<T3Run>;

export const t3Exec: T3Exec = (args, input) => runProcess([T3_CLI, ...args], { input, timeoutMs: 60_000 });

/** `t3` says no T3 Code server is running (the app is closed): try again later. */
export const t3Down = (r: T3Run) => /No running T3 Code server/i.test(r.stderr);

/** Where an event's conversation goes in T3: its Slack thread, or (outside threads) its DM. */
export function conversationKey(ev: Pick<EventRow, "kind" | "channel" | "ts" | "thread_ts">): string {
  const root = ev.thread_ts ?? (ev.kind === "dm" ? null : ev.ts);
  return root ? threadKey(ev.channel!, root) : `dm:${ev.channel}`;
}

const threadRow = (db: Database, conversation: string) =>
  db.prepare("SELECT * FROM t3_threads WHERE conversation = ?").get(conversation) as T3ThreadRow | null;

/** The T3 thread this conversation goes back to, if any (see the header for the DM window). */
function mappedThread(db: Database, conversation: string, ev: EventRow, now: number, dmMergeHours: number | null): T3ThreadRow | null {
  const fresh = (row: T3ThreadRow | null) =>
    row && (!row.conversation.startsWith("dm:") || dmMergeHours === null || now - row.sent_at <= dmMergeHours * 3_600_000) ? row : null;
  return fresh(threadRow(db, conversation)) ?? (ev.kind === "dm" && ev.thread_ts ? fresh(threadRow(db, `dm:${ev.channel}`)) : null);
}

/** Remember that the conversation went to this thread, and hold its Slack thread for it. */
function handedTo(db: Database, conversation: string, threadId: string, now: number, o: { allReplies?: boolean } = {}): void {
  db.prepare(`
    INSERT INTO t3_threads (conversation, thread_id, created_at, sent_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(conversation) DO UPDATE SET thread_id = excluded.thread_id, sent_at = excluded.sent_at`)
    .run(conversation, threadId, now, now);
  if (!conversation.startsWith("thread:")) return;
  const [, channel, root] = conversation.split(":");
  const held = db.prepare("SELECT pid FROM waiters WHERE key = ?").get(conversation) as { pid: number | null } | null;
  if (held?.pid === T3_PID && o.allReplies === undefined) {
    db.prepare("UPDATE waiters SET seen_at = ? WHERE key = ?").run(now, conversation);
  } else {
    claim(db, { key: conversation, channel, threadTs: root, allReplies: o.allReplies, pid: T3_PID, sinceTs: String(now / 1000 - CLAIM_LOOKBACK_SEC) }, now);
  }
}

/** Keep holding the Slack threads handed to T3 lately (each tick). */
export function renewT3Claims(db: Database, now = Date.now()): void {
  db.prepare("UPDATE waiters SET seen_at = ? WHERE pid = ? AND key IN (SELECT conversation FROM t3_threads WHERE sent_at > ?)")
    .run(now, T3_PID, now - T3_HOLD_MS);
}

/** Handler is no longer t3: the threads it held go back to the inbox or sidekick at once. */
export function releaseT3Claims(db: Database): number {
  return db.prepare("DELETE FROM waiters WHERE pid = ?").run(T3_PID).changes;
}

/**
 * `sidekick claim --thread`: a T3 thread takes these Slack threads (I pasted a link into it), as
 * `sidekick wait --thread` does for a desktop session.
 */
export function claimForT3(db: Database, threads: Array<{ channel: string; root: string }>, threadId: string, o: { allReplies?: boolean; now?: number } = {}): void {
  const now = o.now ?? Date.now();
  for (const { channel, root } of threads) handedTo(db, threadKey(channel, root), threadId, now, { allReplies: o.allReplies ?? false });
}

const undeliver = (db: Database, events: EventRow[]) => {
  const back = db.prepare("UPDATE events SET delivered_at = NULL, delivered_to = NULL WHERE id = ?");
  for (const ev of events) back.run(ev.id);
};

/** These events went to this T3 thread. */
const sentTo = (db: Database, events: EventRow[], threadId: string) => {
  const mark = db.prepare("UPDATE events SET t3_thread = ? WHERE id = ?");
  for (const ev of events) mark.run(threadId, ev.id);
};

/** The new thread's title, until its agent names it after what the conversation is about. */
export function threadTitle(events: EventRow[]): string {
  const first = events[0]!;
  return clip(`Slack：${first.user_name ?? first.user_id ?? "?"} ${(events.at(-1)!.text ?? "").replace(/\s+/g, " ")}`, 60);
}

export function firstMessage(lines: string[], previous: string | null): string {
  return [
    "你接到一个 Slack 对话（Sidekick 派来的）：按 skill slack-desk 的 thread 会话处理。这个对话之后的新消息，Sidekick 会作为新的一轮发到本会话。",
    ...(previous ? [`这个对话之前由 T3 会话 ${previous} 处理过（已归档）：要上下文就用 t3_thread_read 读它。`] : []),
    "",
    ...lines,
  ].join("\n");
}

export function followUp(lines: string[]): string {
  return ["这个 Slack 对话又有人找你：接着按 skill slack-desk 的 thread 会话处理。", "", ...lines].join("\n");
}

/** A conversation the triage thread sent to a thread already open (often one I started myself). */
export function routedMessage(lines: string[], reason: string | null): string {
  return [
    `Sidekick 分诊转来一个 Slack 对话：分诊判断它和本会话在做的事有关${reason ? `（${reason}）` : ""}。按 skill slack-desk 的 thread 会话处理；这个对话之后的新消息，Sidekick 会作为新的一轮发到本会话。`,
    "",
    ...lines,
  ].join("\n");
}

/** A new conversation for the triage thread: its key (what `sidekick route` names), the archived thread that had it, its messages. */
export interface TriageItem { conversation: string; previous: string | null; lines: string[] }
/** A thread open in the workspace's T3 project, and the Slack conversations sidekick handed it. */
export interface OpenThread { threadId: string; title: string; updatedAt: string | null; pinned: boolean; conversations: string[] }

const pad2 = (n: number) => String(n).padStart(2, "0");
/** An ISO time as local MM-DD HH:MM, or null. */
const localTime = (iso: string | null) => {
  const d = new Date(iso ?? "");
  return Number.isNaN(d.getTime()) ? null : `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};

function openLine(th: OpenThread): string {
  const notes = [localTime(th.updatedAt) && `最近活动 ${localTime(th.updatedAt)}`, th.pinned && "置顶"].filter(Boolean);
  return `- ${th.threadId}「${th.title}」${notes.length ? `（${notes.join("，")}）` : ""}${th.conversations.length ? ` ← ${th.conversations.join("、")}` : ""}`;
}

/**
 * One turn for the triage thread: the new conversations, then the threads open in the project, which are
 * all it may hand one to. The first turn also tells it who it is; the first after a sidekick upgrade has it
 * read its how-to again.
 */
export function triageTurn(items: TriageItem[], open: OpenThread[] | null, turn: "first" | "upgraded" | "next"): string {
  const guide = `\`${[...SELF, "desk-guide", "--triage"].map(shellQuote).join(" ")}\``;
  return [
    {
      first: `你是 Sidekick 的 Slack 分诊会话：先跑 ${guide}，照它做。每个对话跑一次 sidekick route 交结论；你不回复 Slack，也不开会话。`,
      upgraded: `Sidekick 分诊：又来了 ${items.length} 个新对话。Sidekick 升级了，分诊用法可能变了：先重新跑一次 ${guide}，照新的做，每个对话跑一次 sidekick route。`,
      next: `Sidekick 分诊：又来了 ${items.length} 个新对话。照分诊用法处理，每个对话跑一次 sidekick route。上下文压缩过、看不到用法原文的话，先重新跑 ${guide}。`,
    }[turn],
    ...items.flatMap((it) => [
      "",
      `## 对话 ${it.conversation}`,
      ...(it.previous ? [`原来管它的 T3 会话 ${it.previous} 已归档。这不等于要新开：照常在最后那张表里找在做这件事的会话。`] : []),
      ...it.lines,
    ]),
    "",
    "## 开着的会话（本项目里没归档、没标完成的全部会话，最近活动的在前；← 后面是 Sidekick 派给它的对话）",
    ...(open === null
      ? ["（这次没读到：用 t3_thread_list 列本项目的会话，标了完成（settled）的不算）"]
      : open.length ? open.map(openLine) : ["（没有）"]),
  ].join("\n");
}

export interface ListedThread { threadId?: unknown; title?: unknown; updatedAt?: unknown; pinned?: unknown; settled?: unknown; parentThreadId?: unknown; status?: unknown; waitingForInput?: unknown }

/**
 * The project's threads as `t3 thread list` gives them (not archived ones); null when it cannot. `odd` is
 * told when the command did answer, with something that is no list of threads.
 */
export async function listThreads(exec: T3Exec, root: string, odd?: () => void): Promise<ListedThread[] | null> {
  const r = await exec(["thread", "list", "--project", root, "--json"]);
  if (r.code !== 0) return null;
  try {
    const listed: unknown = JSON.parse(r.stdout);
    if (Array.isArray(listed)) return listed as ListedThread[];
  } catch { /* not JSON */ }
  odd?.();
  return null;
}

/**
 * Threads that must not get a turn now: one running (what is sent queues as a turn of its own; held, the
 * messages go as one turn once it is done), or one waiting for my answer (`t3 thread send` would give
 * the message to it as my answer).
 */
export function busyThreads(listed: ListedThread[] | null): Set<string> {
  return new Set((listed ?? []).filter((th) => typeof th.threadId === "string" && (th.status === "running" || th.waitingForInput === true)).map((th) => th.threadId as string));
}

/** The triage thread, and those before it. */
export function triageThreads(db: Database): Set<string> {
  const ids = new Set((db.prepare("SELECT DISTINCT triage_thread FROM t3_triage").all() as Array<{ triage_thread: string }>).map((x) => x.triage_thread));
  try {
    const t = JSON.parse(getMeta(db, TRIAGE_META) ?? "null") as { id?: unknown } | null;
    if (typeof t?.id === "string") ids.add(t.id);
  } catch { /* no triage thread yet */ }
  return ids;
}

/**
 * The threads open in the project (`t3 thread list` leaves out archived ones; settled ones, subagent
 * threads and the triage threads are left out here), most lately active first; null when `t3` cannot list them.
 */
function openThreads(db: Database, listed: ListedThread[] | null): OpenThread[] | null {
  if (!listed) return null;
  const triage = triageThreads(db);
  const held = new Map<string, string[]>();
  for (const row of db.prepare("SELECT conversation, thread_id FROM t3_threads ORDER BY sent_at DESC").all() as T3ThreadRow[]) {
    held.set(row.thread_id, [...(held.get(row.thread_id) ?? []), row.conversation]);
  }
  const open: OpenThread[] = [];
  for (const th of listed) {
    if (typeof th.threadId !== "string" || th.settled === true || th.parentThreadId || triage.has(th.threadId)) continue;
    open.push({
      threadId: th.threadId,
      title: typeof th.title === "string" ? th.title : "",
      updatedAt: typeof th.updatedAt === "string" ? th.updatedAt : null,
      pinned: th.pinned === true,
      conversations: held.get(th.threadId) ?? [],
    });
  }
  open.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
  return open.slice(0, TRIAGE_OPEN_MAX);
}

/**
 * Send a turn to a T3 thread that is still open: true once sent. False when it is archived or gone, or
 * `t3` would not send there: it is not written to again. The failed run when T3 is not running.
 */
export async function sendTo(exec: T3Exec, threadId: string, message: string): Promise<boolean | T3Run> {
  const shown = await exec(["thread", "show", threadId, "--json", "--messages", "0"]);
  if (t3Down(shown)) return shown;
  let archived = true; // not found: as good as archived
  if (shown.code === 0) {
    try {
      archived = Boolean((JSON.parse(shown.stdout) as { thread?: { archived?: boolean } }).thread?.archived);
    } catch { /* unreadable: start a new thread rather than lose the message */ }
  }
  if (archived) return false;
  const sent = await exec(["thread", "send", threadId, "-"], message);
  if (sent.code === 0) return true;
  return t3Down(sent) ? sent : false;
}

/** Start a thread in the workspace (on the model `model` names, else the project's default): its id, or the failed run. */
export async function startThread(exec: T3Exec, root: string, title: string, message: string, model: string[] = []): Promise<string | T3Run> {
  const started = await exec(["thread", "start", "--title", title, ...model, root, "-"], message);
  const threadId = started.stdout.trim().split("\n").at(-1)?.trim() ?? "";
  return started.code === 0 && threadId ? threadId : started;
}

/** The triage thread new conversations go to, if one started on the model in use, and whose how-to it read. */
function currentTriage(db: Database): { id: string; version: unknown } | null {
  try {
    const t = JSON.parse(getMeta(db, TRIAGE_META) ?? "null") as { id?: unknown; version?: unknown; model?: unknown } | null;
    return t && typeof t.id === "string" && t.model === TRIAGE_MODEL.at(-1) ? { id: t.id, version: t.version } : null;
  } catch {
    return null;
  }
}

const setTriage = (db: Database, id: string) => setMeta(db, TRIAGE_META, JSON.stringify({ id, version: VERSION, model: TRIAGE_MODEL.at(-1) }));

/** The triage thread is stuck (failed, or waiting for an answer nobody gives): the next new conversation starts another. */
function dropTriage(db: Database, id: string, why: string): void {
  setMeta(db, TRIAGE_META, "null");
  log(`t3: gave up on triage thread ${id}: ${why}`);
}

/**
 * The triage thread is busy with something other than what it was last handed (that was over
 * TRIAGE_TIMEOUT_MS ago), and a new conversation has waited that long for it to be free. Both: I may be
 * asking it about a decision when one comes in.
 */
function triageStuck(db: Database, id: string, waiting: EventRow[], now: number): boolean {
  const { at } = db.prepare("SELECT MAX(sent_at) AS at FROM t3_triage WHERE triage_thread = ?").get(id) as { at: number | null };
  return (at ?? 0) <= now - TRIAGE_TIMEOUT_MS && waiting.some((ev) => ev.received_at <= now - TRIAGE_TIMEOUT_MS);
}

export type RouteResult = "noted" | "unknown" | "not-yours" | "decided" | "timeout";

/**
 * `sidekick route`: the triage thread's decision on a conversation it was handed. Only the thread it went
 * to decides, once, while it waits: after TRIAGE_TIMEOUT_MS it got a thread of its own (dispatchT3).
 */
export function route(db: Database, conversation: string, caller: string, d: { decision: "to" | "new" | "skip"; target?: string; reason?: string }, now = Date.now()): RouteResult {
  const row = db.prepare("SELECT * FROM t3_triage WHERE conversation = ? ORDER BY id DESC LIMIT 1").get(conversation) as T3TriageRow | null;
  if (!row) return "unknown";
  if (row.triage_thread !== caller) return "not-yours";
  const noted = db.prepare("UPDATE t3_triage SET decision = ?, target = ?, reason = ?, decided_at = ? WHERE id = ? AND decision IS NULL")
    .run(d.decision, d.target ?? null, d.reason ?? null, now, row.id).changes;
  if (noted) return "noted";
  const decision = (db.prepare("SELECT decision FROM t3_triage WHERE id = ?").get(row.id) as { decision: string }).decision;
  return decision === "timeout" ? "timeout" : "decided";
}

export interface T3Options {
  /** The workspace: the T3 project new threads start in. */
  root: string;
  me: Me | null;
  exec?: T3Exec;
  now?: number;
  /** settings dmMergeHours: how long a DM's main view keeps going to the same thread (null: always). */
  dmMergeHours: number | null;
  /** A rule leaves this inbox message out (intake.ts inboxSkip). */
  skip?: (ev: EventRow) => boolean;
  /** My own messages in a DM since then, to see whether I am answering it myself (slack.ts myMessagesSince). */
  myMessages?: MyMessages;
}

/** My messages in a conversation (a thread when `threadTs`) after `sinceSec`, oldest first. */
export type MyMessages = (channel: string, threadTs: string | null, sinceSec: number) => Promise<Array<{ ts: string; text: string }>>;

export interface T3Tick {
  /** Conversations handed to a working thread, and how many of them got a new one. */
  sent: number;
  started: number;
  /** New conversations handed to the triage thread. */
  triaged: number;
  /** DM messages I answered myself in Slack: not handed over. */
  answered: number;
  /** The triage decisions carried out, for the log. */
  routed: Array<Pick<T3TriageRow, "conversation" | "decision" | "target" | "reason">>;
  /** Handing over stopped here: T3 was not running, or `t3` failed. What was left goes back undelivered. */
  failed: { down: boolean; error: string; waitingSince: number } | null;
}

/**
 * Conversations whose messages this pass may hand over (in a Slack thread T3 holds, or the inbox's: no
 * one else claimed them; desk.ts take), oldest message first. The oldest message has to be past
 * DESK_QUIET_MS, not the newest: take skips a reply that is not to me, so a fresh one does not keep the
 * messages before it from going out, and the busy check must not be left out for it.
 */
function readyConversations(db: Database, now: number): Map<string, EventRow[]> {
  const rows = db.prepare(`SELECT * FROM events WHERE source = 'slack' AND task_id IS NULL AND delivered_at IS NULL
                           AND kind IN ('dm', 'mention', 'reply') ORDER BY CAST(ts AS REAL)`).all() as EventRow[];
  const t3Held = new Set((db.prepare("SELECT key FROM waiters WHERE pid = ? AND seen_at > ?").all(T3_PID, now - CLAIM_TTL_MS) as Array<{ key: string }>).map((w) => w.key));
  const by = new Map<string, EventRow[]>();
  for (const ev of rows) {
    const k = conversationKey(ev);
    if (!t3Held.has(k) && (ev.kind === "reply" || claimOf(db, ev, now))) continue;
    by.set(k, [...(by.get(k) ?? []), ev]);
  }
  for (const [k, evs] of by) if (Number(evs[0]!.ts) * 1000 > now - DESK_QUIET_MS) by.delete(k);
  return by;
}

/**
 * In a DM I am chatting in myself, sidekick stays out (2026-12-18). The messages before my latest one I
 * answered: they are settled as "answered" and handed to no one. If I spoke within LIVE_MS, the rest wait
 * for me too; once I have been quiet that long, what I left unanswered is handed over as usual. Replies
 * sidekick sent in my name (approvals) are not me chatting. A DM that cannot be read is handed over as before.
 */
async function answeringMyself(db: Database, ready: Map<string, EventRow[]>, read: MyMessages, now: number): Promise<{ hold: Set<string>; answered: number }> {
  const hold = new Set<string>();
  let answered = 0;
  const settle = db.prepare("UPDATE events SET delivered_at = ?, delivered_to = 'answered' WHERE id = ? AND delivered_at IS NULL");
  for (const [k, evs] of ready) {
    const channel = evs[0]!.channel;
    if (!channel?.startsWith("D")) continue;
    const threadTs = k.startsWith("thread:") ? k.split(":")[2]! : null;
    let mine: Array<{ ts: string; text: string }>;
    try {
      mine = await read(channel, threadTs, Math.floor(Number(evs[0]!.ts) - LIVE_MS / 1000));
    } catch {
      continue;
    }
    // A signed reply reaches Slack with its signature around the text, so a message that contains one
    // of these was sidekick's. A short reply that happens to sit inside one of mine only sends me back
    // to handing the conversation over.
    const sidekicks = (db.prepare(`SELECT COALESCE(json_extract(payload, '$.editedText'), json_extract(payload, '$.text')) AS text FROM approvals
                                   WHERE kind = 'outbound' AND status = 'executed' AND json_extract(payload, '$.channel') = ? AND COALESCE(decided_at, created_at) > ?`)
      .all(channel, now - 24 * 3600_000) as Array<{ text: string | null }>).map((r) => normalizeReply(r.text ?? "")).filter(Boolean);
    const own = mine.filter((m) => !sidekicks.some((s) => normalizeReply(m.text).includes(s)));
    if (!own.length) continue;
    const last = Math.max(...own.map((m) => Number(m.ts)));
    const open = evs.filter((ev) => {
      if (Number(ev.ts) >= last) return true;
      answered += settle.run(now, ev.id).changes;
      return false;
    });
    if (open.length && last * 1000 > now - LIVE_MS) hold.add(k);
  }
  return { hold, answered };
}

/**
 * One pass (handler t3, each daemon tick): hand what is ready to T3 Code. First what the triage thread
 * decided (or left undecided for TRIAGE_TIMEOUT_MS: a thread of its own, as before triage). Then the
 * threads T3 holds (their DMs, @me, and replies to me, as a desktop session's wait would get them), then
 * the inbox, a few conversations at a time, each once it has gone quiet (desk.ts take): those that have
 * an open thread go there, the others to the triage thread in one turn. A conversation waiting for the
 * triage thread keeps its new messages until it is decided. A triage thread that got stuck is given up on,
 * and the next new conversation starts another.
 */
export async function dispatchT3(db: Database, o: T3Options): Promise<T3Tick> {
  const now = o.now ?? Date.now();
  const exec = o.exec ?? t3Exec;
  renewT3Claims(db, now);
  release(db, INBOX); // a desktop inbox still waiting from before the switch lets go (its wait ends)
  const tick: T3Tick = { sent: 0, started: 0, triaged: 0, answered: 0, routed: [], failed: null };
  const stop = (r: T3Run, waiting: EventRow[]) => {
    tick.failed = { down: t3Down(r), error: clip(r.stderr || r.stdout, 300), waitingSince: Math.min(...waiting.map((ev) => ev.received_at)) };
    return tick;
  };

  const late = db.prepare("UPDATE t3_triage SET decision = 'timeout', decided_at = ? WHERE decision IS NULL AND sent_at <= ? RETURNING triage_thread")
    .all(now, now - TRIAGE_TIMEOUT_MS) as Array<{ triage_thread: string }>;
  let triage = currentTriage(db);
  if (triage && late.some((r) => r.triage_thread === triage!.id)) {
    dropTriage(db, triage.id, "a conversation waited too long for its decision");
    triage = null;
  }
  const decided = db.prepare("SELECT * FROM t3_triage WHERE decision IS NOT NULL AND done_at IS NULL ORDER BY id").all() as T3TriageRow[];
  const ready = readyConversations(db, now);
  // Which threads are busy, read once a pass, and only when something may be handed over.
  const listed = ready.size || decided.some((d) => d.decision === "to") ? await listThreads(exec, o.root) : null;
  const busy = busyThreads(listed);
  const live = o.myMessages && ready.size ? await answeringMyself(db, ready, o.myMessages, now) : { hold: new Set<string>(), answered: 0 };
  tick.answered = live.answered;

  const done = db.prepare("UPDATE t3_triage SET done_at = ? WHERE id = ?");
  for (const d of decided) {
    if (d.decision === "to" && d.target && busy.has(d.target)) continue; // once it is free, as one turn
    const events = db.prepare("SELECT * FROM events WHERE delivered_to = ? ORDER BY CAST(ts AS REAL)").all(`triage:${d.id}`) as EventRow[];
    const lines = events.map((ev) => eventLine(o.me, ev));
    let target: string | null = null;
    if (d.decision === "to" && d.target && events.length) {
      const sent = await sendTo(exec, d.target, routedMessage(lines, d.reason));
      if (typeof sent === "object") return stop(sent, events);
      if (sent) target = d.target;
    }
    if (!target && d.decision !== "skip" && events.length) {
      const started = await startThread(exec, o.root, threadTitle(events), firstMessage(lines, d.previous));
      if (typeof started === "object") return stop(started, events);
      target = started;
      tick.started += 1;
    }
    if (target) {
      handedTo(db, d.conversation, target, now);
      sentTo(db, events, target);
      tick.sent += 1;
    }
    done.run(now, d.id);
    tick.routed.push({ conversation: d.conversation, decision: d.decision, target, reason: d.reason });
  }

  const waiting = new Set((db.prepare("SELECT conversation FROM t3_triage WHERE done_at IS NULL").all() as Array<{ conversation: string }>).map((r) => r.conversation));
  const notYet = (k: string) => waiting.has(k) || live.hold.has(k);
  if (triage && busy.has(triage.id)) {
    const forTriage = [...ready].filter(([k, evs]) => !notYet(k) && !mappedThread(db, k, evs[0]!, now, o.dmMergeHours)).flatMap(([, evs]) => evs);
    if (triageStuck(db, triage.id, forTriage, now)) {
      dropTriage(db, triage.id, "busy, and new conversations waited too long for it");
      triage = null;
    }
  }
  /** Not now: waiting for triage, I am answering it myself, or the thread it would go to is busy. */
  const hold = (ev: EventRow) => {
    const k = conversationKey(ev);
    if (notYet(k)) return true;
    const to = mappedThread(db, k, ev, now, o.dmMergeHours)?.thread_id ?? triage?.id;
    return to !== undefined && busy.has(to);
  };
  const batches: Array<{ conversation: string; events: EventRow[] }> = [];
  const held = db.prepare("SELECT key FROM waiters WHERE pid = ? AND key LIKE 'thread:%' AND seen_at > ?").all(T3_PID, now - CLAIM_TTL_MS) as Array<{ key: string }>;
  for (const { key } of held) {
    const events = take(db, key, { now, skip: (ev) => isClosing(ev.text), hold });
    if (events.length) batches.push({ conversation: key, events });
  }
  const byConversation = new Map<string, EventRow[]>();
  for (const ev of take(db, INBOX, { now, skip: o.skip, hold, maxConversations: INBOX_MAX_CONVERSATIONS })) {
    const k = conversationKey(ev);
    byConversation.set(k, [...(byConversation.get(k) ?? []), ev]);
  }
  for (const [conversation, events] of byConversation) batches.push({ conversation, events });

  const toTriage: Array<{ conversation: string; events: EventRow[]; previous: string | null }> = [];
  const fail = (r: T3Run, rest: Array<{ events: EventRow[] }>) => {
    const left = [...toTriage, ...rest].flatMap((b) => b.events);
    undeliver(db, left);
    return stop(r, left);
  };
  for (const [i, b] of batches.entries()) {
    const mapped = mappedThread(db, b.conversation, b.events[0]!, now, o.dmMergeHours);
    if (mapped) {
      const sent = await sendTo(exec, mapped.thread_id, followUp(b.events.map((ev) => eventLine(o.me, ev))));
      if (typeof sent === "object") return fail(sent, batches.slice(i));
      if (sent) {
        handedTo(db, b.conversation, mapped.thread_id, now);
        sentTo(db, b.events, mapped.thread_id);
        tick.sent += 1;
        continue;
      }
    }
    toTriage.push({ ...b, previous: mapped?.thread_id ?? null });
  }
  if (!toTriage.length) return tick;

  const items = toTriage.map((b) => ({ conversation: b.conversation, previous: b.previous, lines: b.events.map((ev) => eventLine(o.me, ev)) }));
  const open = openThreads(db, listed ?? (await listThreads(exec, o.root)));
  let triageId: string | null = null;
  if (triage) {
    const sent = await sendTo(exec, triage.id, triageTurn(items, open, triage.version === VERSION ? "next" : "upgraded"));
    if (typeof sent === "object") return fail(sent, []);
    if (sent) triageId = triage.id;
  }
  if (!triageId) {
    const turn = triageTurn(items, open, "first");
    let started = await startThread(exec, o.root, TRIAGE_TITLE, turn, TRIAGE_MODEL);
    if (typeof started === "object" && !t3Down(started)) started = await startThread(exec, o.root, TRIAGE_TITLE, turn);
    if (typeof started === "object") return fail(started, []);
    triageId = started;
  }
  setTriage(db, triageId);
  const add = db.prepare("INSERT INTO t3_triage (conversation, triage_thread, previous, sent_at) VALUES (?, ?, ?, ?)");
  const mark = db.prepare("UPDATE events SET delivered_to = ? WHERE id = ?");
  db.transaction(() => {
    for (const b of toTriage) {
      const id = Number(add.run(b.conversation, triageId, b.previous, now).lastInsertRowid);
      for (const ev of b.events) mark.run(`triage:${id}`, ev.id);
    }
  })();
  tick.triaged = toTriage.length;
  return tick;
}

/** A conversation I moved to this thread (`sidekick feedback --expected <thread>`). */
export function movedMessage(lines: string[], note: string): string {
  return [
    `Sidekick 按使用者的纠正，把一个 Slack 对话改交给本会话（${note}）。按 skill slack-desk 的 thread 会话处理；这个对话之后的新消息，Sidekick 会作为新的一轮发到本会话。`,
    "",
    ...lines,
  ].join("\n");
}

/** What `sidekick feedback` did: the row it kept and whether the conversation moved; or nothing, T3 being closed. */
export type FeedbackResult =
  | { row: FeedbackRow; move: "moved" | "already" | "closed" | null }
  | { down: T3Run };

/**
 * `sidekick feedback`: where a conversation should have gone (a T3 thread, "new", "skip") or what else
 * went wrong, kept for tuning triage. Expecting a thread that is open moves the conversation there at
 * once: that thread gets it, told why, and its new messages follow. With T3 closed nothing is kept.
 */
export async function feedback(
  db: Database,
  o: { link: SlackLink; note: string; expected: string | null; by: string | null; me: Me | null; exec?: T3Exec; now?: number },
): Promise<FeedbackResult> {
  const now = o.now ?? Date.now();
  const { channel, ts, threadTs } = o.link;
  const ev = db.prepare("SELECT * FROM events WHERE source = 'slack' AND channel = ? AND ts = ?").get(channel, ts) as EventRow | null;
  const conversation = ev ? conversationKey(ev) : threadTs ? threadKey(channel, threadTs) : channel.startsWith("D") ? `dm:${channel}` : threadKey(channel, ts);
  const current = threadRow(db, conversation)?.thread_id ?? null;
  // Where it went: its own record, else (handed before events kept one) the conversation's thread, unless triage skipped it.
  const triaged = ev?.delivered_to?.startsWith("triage:")
    ? db.prepare("SELECT decision FROM t3_triage WHERE id = ?").get(Number(ev.delivered_to.slice("triage:".length))) as { decision: string | null } | null
    : null;
  const went = ev?.t3_thread ?? (triaged?.decision === "skip" ? null : current);
  let move: "moved" | "already" | "closed" | null = null;
  if (o.expected && o.expected !== "new" && o.expected !== "skip") {
    if (o.expected === current) move = "already";
    else {
      const lines = ev ? [eventLine(o.me, ev)] : [JSON.stringify({ link: o.link.url })];
      const sent = await sendTo(o.exec ?? t3Exec, o.expected, movedMessage(lines, o.note));
      if (typeof sent === "object") return { down: sent };
      move = sent ? "moved" : "closed";
      if (sent) handedTo(db, conversation, o.expected, now);
    }
  }
  const id = Number(db.prepare(`
    INSERT INTO feedback (created_at, conversation, event_id, went_to, expected, note, moved_at, by_thread)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(now, conversation, ev?.id ?? null, went, o.expected, o.note, move === "moved" ? now : null, o.by)
    .lastInsertRowid);
  return { row: db.prepare("SELECT * FROM feedback WHERE id = ?").get(id) as FeedbackRow, move };
}

/** For the doctor (handler t3): `t3` is there, T3 Code runs, and the workspace is one of its projects. */
export async function t3Status(root: string, exec: T3Exec = t3Exec): Promise<"ok" | "down" | "no-project" | { error: string }> {
  const r = await exec(["thread", "list", "--project", root]);
  if (r.code === 0) return "ok";
  if (t3Down(r)) return "down";
  if (/No T3 Code project matches/i.test(r.stderr)) return "no-project";
  return { error: clip(r.stderr || r.stdout || `exit ${r.code}`, 300) };
}

/**
 * A thread sidekick handed work to (a Slack conversation, a Linear session, or the triage thread), in
 * the last T3_HOLD_MS, is running a turn in one of these projects.
 */
export async function sidekickThreadsRunning(db: Database, roots: string[], exec: T3Exec = t3Exec, now = Date.now()): Promise<boolean> {
  const ours = new Set([
    ...(db.prepare("SELECT thread_id FROM t3_threads WHERE sent_at > ?").all(now - T3_HOLD_MS) as Array<{ thread_id: string }>).map((r) => r.thread_id),
    ...(db.prepare("SELECT DISTINCT triage_thread FROM t3_triage WHERE sent_at > ?").all(now - T3_HOLD_MS) as Array<{ triage_thread: string }>).map((r) => r.triage_thread),
  ]);
  if (!ours.size) return false;
  for (const root of new Set(roots)) {
    const listed = await listThreads(exec, root);
    if (listed?.some((th) => typeof th.threadId === "string" && ours.has(th.threadId) && th.status === "running")) return true;
  }
  return false;
}

/**
 * While a thread sidekick handed work to runs, the Mac does not idle-sleep (plan §4「Linear」): a
 * `caffeinate -i` tied to the daemon's pid, so it never outlives the daemon. A closed lid still sleeps;
 * what comes meanwhile waits in the relay (Linear) or is collected on waking (Slack).
 */
export class KeepAwake {
  private proc: ReturnType<typeof Bun.spawn> | null = null;

  set(on: boolean): boolean {
    const running = this.proc !== null && this.proc.exitCode === null && !this.proc.killed;
    if (on && !running) {
      this.proc = Bun.spawn(["/usr/bin/caffeinate", "-i", "-w", String(process.pid)], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      return true;
    }
    if (!on && running) {
      this.proc!.kill();
      this.proc = null;
      return true;
    }
    return false;
  }
}
