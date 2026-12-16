// Slack for threads in T3 Code (settings `handler: t3`, plan §5「交给 T3 Code」).
//
// sidekick stays the one thing that listens to Slack; threads in T3 Code do the work. Unlike the Claude
// desktop app (desk.ts), T3 lets a program outside it start a thread and message one (`t3 thread start`,
// `t3 thread send`), so there is no inbox session and no `sidekick wait`: each tick the daemon hands every
// conversation that is ready to its T3 thread, and starts one for a conversation that has none.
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
//   turn over               a hand-off notes the thread's run count (turn_from); once a later run has
//                           ended and nothing runs or waits for an answer, the turn is over, and the
//                           pickup reaction comes off what it left unanswered (pickup.ts withdrawUnanswered).
//   T3 not running          `t3` exits 1 saying no server runs: what was taken goes back undelivered and
//                           is tried again next tick (the daemon tells me once it has waited a while).
//
// The thread's agent learns what to do from the workspace's skill slack-desk, which has it run
// `sidekick desk-guide` first: in a T3 thread that prints templates/t3.md (desk.ts deskGuide).

import type { Database } from "bun:sqlite";
import { join } from "node:path";
import type { EventRow, T3ThreadRow } from "./db.ts";
import { claim, CLAIM_LOOKBACK_SEC, CLAIM_TTL_MS, eventLine, INBOX, INBOX_MAX_CONVERSATIONS, release, take, threadKey } from "./desk.ts";
import { isClosing } from "./intake.ts";
import { withdrawUnanswered } from "./pickup.ts";
import { unreact, type Me } from "./slack.ts";
import { clip, HOME, runProcess } from "./util.ts";

/** The `t3` the T3 Code desktop app installs for this user. */
export const T3_CLI = join(HOME, ".t3/bin/t3");
/** The waiter "pid" of a Slack thread handed to T3 Code: held by the daemon, not by a process. */
export const T3_PID = 0;
/** A thread handed to T3 stays claimed this long after its last delivery. */
export const T3_HOLD_MS = 24 * 3600_000;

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

/**
 * Remember that the conversation went to this thread, and hold its Slack thread for it. `turnFrom`: the
 * thread's run count before this hand-off, to see its turn end (none when a thread claims it itself).
 */
function handedTo(db: Database, conversation: string, threadId: string, now: number, o: { allReplies?: boolean; turnFrom?: number } = {}): void {
  db.prepare(`
    INSERT INTO t3_threads (conversation, thread_id, created_at, sent_at, turn_from) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(conversation) DO UPDATE SET thread_id = excluded.thread_id, sent_at = excluded.sent_at,
      turn_from = coalesce(excluded.turn_from, turn_from)`)
    .run(conversation, threadId, now, now, o.turnFrom ?? null);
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

/** What `t3 thread show --json` says about a thread; null when it cannot be read. */
interface ShownThread { archived?: boolean; runCount?: number; activeRunId?: string | null; pendingRequestCount?: number }
function shownThread(r: T3Run): ShownThread | null {
  if (r.code !== 0) return null;
  try {
    return (JSON.parse(r.stdout) as { thread?: ShownThread }).thread ?? null;
  } catch {
    return null;
  }
}

/**
 * Hand-offs whose turn is over: a run after it has ended, and nothing runs or waits for my answer (or the
 * thread is archived or gone). What the turn left unanswered loses its pickup reaction. Returns how many.
 */
async function settleTurns(db: Database, exec: T3Exec, unreactFn: typeof unreact): Promise<number> {
  const watched = db.prepare("SELECT * FROM t3_threads WHERE turn_from IS NOT NULL").all() as T3ThreadRow[];
  let withdrawn = 0;
  for (const row of watched) {
    const shown = await exec(["thread", "show", row.thread_id, "--json", "--messages", "0"]);
    if (t3Down(shown)) break;
    const t = shownThread(shown);
    const over = !t || t.archived || ((t.runCount ?? 0) > row.turn_from! && !t.activeRunId && !t.pendingRequestCount);
    if (!over) continue;
    db.prepare("UPDATE t3_threads SET turn_from = NULL WHERE conversation = ?").run(row.conversation);
    withdrawn += await withdrawUnanswered(db, row.conversation, unreactFn);
  }
  return withdrawn;
}

export function followUp(lines: string[]): string {
  return ["这个 Slack 对话又有人找你：接着按 skill slack-desk 的 thread 会话处理。", "", ...lines].join("\n");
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
  /** Takes a pickup reaction off (slack.ts unreact). Tests pass a fake. */
  unreact?: typeof unreact;
}

export interface T3Tick {
  /** Conversations handed over, and how many of them got a new thread. */
  sent: number;
  started: number;
  /** Handing over stopped here: T3 was not running, or `t3` failed. What was left goes back undelivered. */
  failed: { down: boolean; error: string; waitingSince: number } | null;
  /** Pickup reactions taken off messages a finished turn left unanswered. */
  withdrawn: number;
}

/**
 * One pass (handler t3, each daemon tick): hand what is ready to T3 Code. First the threads T3 holds
 * (their DMs, @me, and replies to me, as a desktop session's wait would get them), then the inbox: new
 * conversations, a few at a time, each once it has gone quiet (desk.ts take).
 */
export async function dispatchT3(db: Database, o: T3Options): Promise<T3Tick> {
  const now = o.now ?? Date.now();
  const exec = o.exec ?? t3Exec;
  renewT3Claims(db, now);
  release(db, INBOX); // a desktop inbox still waiting from before the switch lets go (its wait ends)
  const withdrawn = await settleTurns(db, exec, o.unreact ?? unreact);

  const batches: Array<{ conversation: string; events: EventRow[] }> = [];
  const held = db.prepare("SELECT key FROM waiters WHERE pid = ? AND key LIKE 'thread:%' AND seen_at > ?").all(T3_PID, now - CLAIM_TTL_MS) as Array<{ key: string }>;
  for (const { key } of held) {
    const events = take(db, key, { now, skip: (ev) => isClosing(ev.text) });
    if (events.length) batches.push({ conversation: key, events });
  }
  const byConversation = new Map<string, EventRow[]>();
  for (const ev of take(db, INBOX, { now, skip: o.skip, maxConversations: INBOX_MAX_CONVERSATIONS })) {
    const k = conversationKey(ev);
    byConversation.set(k, [...(byConversation.get(k) ?? []), ev]);
  }
  for (const [conversation, events] of byConversation) batches.push({ conversation, events });

  const tick: T3Tick = { sent: 0, started: 0, failed: null, withdrawn };
  for (const [i, b] of batches.entries()) {
    const lines = b.events.map((ev) => eventLine(o.me, ev));
    const fail = (r: T3Run) => {
      const left = batches.slice(i).flatMap((x) => x.events);
      undeliver(db, left);
      tick.failed = { down: t3Down(r), error: clip(r.stderr || r.stdout, 300), waitingSince: Math.min(...left.map((ev) => ev.received_at)) };
      return tick;
    };
    const mapped = mappedThread(db, b.conversation, b.events[0]!, now, o.dmMergeHours);
    let previous: string | null = null;
    if (mapped) {
      const shown = await exec(["thread", "show", mapped.thread_id, "--json", "--messages", "0"]);
      if (t3Down(shown)) return fail(shown);
      const t = shownThread(shown); // not found or unreadable: as good as archived, start a new thread rather than lose the message
      if (t && !t.archived) {
        const sent = await exec(["thread", "send", mapped.thread_id, "-"], followUp(lines));
        if (sent.code === 0) {
          handedTo(db, b.conversation, mapped.thread_id, now, { turnFrom: t.runCount ?? 0 });
          tick.sent += 1;
          continue;
        }
        if (t3Down(sent)) return fail(sent);
      }
      previous = mapped.thread_id;
    }
    const started = await exec(["thread", "start", "--title", threadTitle(b.events), o.root, "-"], firstMessage(lines, previous));
    const threadId = started.stdout.trim().split("\n").at(-1)?.trim() ?? "";
    if (started.code !== 0 || !threadId) return fail(started);
    handedTo(db, b.conversation, threadId, now, { turnFrom: 0 });
    tick.sent += 1;
    tick.started += 1;
  }
  return tick;
}

/** For the doctor (handler t3): `t3` is there, T3 Code runs, and the workspace is one of its projects. */
export async function t3Status(root: string, exec: T3Exec = t3Exec): Promise<"ok" | "down" | "no-project" | { error: string }> {
  const r = await exec(["thread", "list", "--project", root]);
  if (r.code === 0) return "ok";
  if (t3Down(r)) return "down";
  if (/No T3 Code project matches/i.test(r.stderr)) return "no-project";
  return { error: clip(r.stderr || r.stdout || `exit ${r.code}`, 300) };
}
