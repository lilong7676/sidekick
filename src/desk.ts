// Slack for sessions in the Claude desktop app (settings `handler`, plan §5「交给 Claude 桌面 app」).
//
// sidekick stays the one thing that listens to Slack; Claude Code sessions in the desktop app do the
// work. Nothing outside the app can start or prompt one of its sessions (`claude --desktop` takes no
// prompt), so a session asks instead: it runs `sidekick wait` in the background, which returns when
// there is something for it, and the session wakes up.
//
//   --inbox           every DM / @me no session has claimed (handler desktop only). The inbox session
//                     turns each conversation into a "new session" card.
//   --thread <link>   claims that thread: its DMs, its @me and the replies to me go to this session,
//                     never to the inbox or a task (in either handler). A reply is to me when it comes
//                     from someone my latest turn before it addressed (my messages in a row are one
//                     turn): a person one of them @s, or the author of the message the turn answers;
//                     when the turn opens the thread (I started it), anyone's reply is. With
//                     --all-replies, every reply in it. The daemon reads
//                     every claimed thread (slack.ts collectWatched) to see those replies. Repeat it to
//                     claim several threads in one wait: one process per session, not per thread.
//
//   reply             a session hands over its reply (`sidekick reply`), aimed like its Slack draft would be
//                     (a message's thread, or a DM's main view): in full mode the daemon sends it,
//                     like a reply sidekick's own agent proposed; in approve-first mode nothing is sent and
//                     the session drafts it for me as before. Once I approve a draft in the session,
//                     `--approved --draft-id` hands that draft over the same way, so it goes out signed
//                     like a reply I approved in the panel. See deskReply.
//
//   desk-guide        how a desktop session uses all this (templates/desk.md), printed with this machine's
//                     paths. The workspace's skill slack-desk holds only my rules and has the session run
//                     it first, so a change to these commands reaches the sessions with the next version.
//                     Run in a T3 Code thread, it prints the T3 how-to instead (templates/t3.md, t3.ts).
//
// A waiter renews a heartbeat while it waits. A thread stays claimed for CLAIM_TTL_MS after the last
// one, so its session can work between two waits; a wait that is killed (session archived, background
// task stopped) gives its claims up at once.

import type { Database } from "bun:sqlite";
import { AUTO_NOTE, type ReplyNotes } from "./approvals.ts";
import { ANYONE, type EventRow, type WaiterRow } from "./db.ts";
import { t } from "./i18n.ts";
import { type Me, permalink, type SlackLink } from "./slack.ts";
import { shellQuote } from "./runner.ts";
import { clip, hash, newId, SELF, SLACKCLI } from "./util.ts";
import guide from "../templates/desk.md" with { type: "text" };
import t3Guide from "../templates/t3.md" with { type: "text" };

export const INBOX = "inbox";
/** A thread stays its session's this long after the last heartbeat. */
export const CLAIM_TTL_MS = 60 * 60_000;
/** How often a waiting `sidekick wait` looks for news and renews its heartbeat. */
export const WAIT_POLL_MS = 2_000;
/** The inbox counts as waiting if it beat this recently: its session re-arms the wait right after each delivery. */
export const INBOX_ALIVE_MS = 3 * 60_000;
/** Inbox messages nobody took for this long, with no inbox waiting: the daemon tells me. */
export const INBOX_STALE_MS = 5 * 60_000;
/** Claimed threads are all read this often while the Slack socket is down (slack.ts collectWatched). */
export const WATCH_POLL_MS = 30_000;
/**
 * While the socket is up it says which claimed thread has a new message, and only that one is read; all
 * of them are read this often anyway, in case it missed one. Keeps a dozen claims well inside Slack's limits.
 */
export const WATCH_SAFETY_MS = 5 * 60_000;
/** A new claim reads back this far, to find my own latest message there (who I am waiting on). */
export const CLAIM_LOOKBACK_SEC = 24 * 3600;
/** A conversation is handed over once its latest message is this old, so a burst is one wake-up. */
export const DESK_QUIET_MS = 30_000;
/** The inbox gets at most this many conversations at a time: its session may propose only a few new sessions per turn. */
export const INBOX_MAX_CONVERSATIONS = 3;

export const threadKey = (channel: string, threadTs: string) => `thread:${channel}:${threadTs}`;

/** The thread an event belongs to: the thread it is in, or the one it starts. */
const rootOf = (ev: Pick<EventRow, "ts" | "thread_ts">) => ev.thread_ts ?? ev.ts;

/** One conversation: a thread, or (outside threads) a 1:1 DM. */
const conversationOf = (ev: EventRow) =>
  ev.thread_ts ? `${ev.channel}:${ev.thread_ts}` : ev.kind === "dm" ? `${ev.channel}` : `${ev.channel}:${ev.ts}`;

export interface Claim {
  key: string;
  channel?: string;
  threadTs?: string;
  allReplies?: boolean;
  pid: number;
  /** Read the thread from this Slack ts on; kept when a claim is renewed (the read has moved it on). */
  sinceTs?: string;
}

/**
 * Start or renew waiting: the inbox, or a claim on a thread. The latest waiter on a thread takes it
 * over (the one before stops at its next heartbeat).
 */
export function claim(db: Database, c: Claim, now = Date.now()): void {
  db.prepare(`
    INSERT INTO waiters (key, channel, thread_ts, all_replies, pid, since_ts, created_at, seen_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      since_ts = COALESCE(waiters.since_ts, excluded.since_ts),
      all_replies = excluded.all_replies, pid = excluded.pid, seen_at = excluded.seen_at`)
    .run(c.key, c.channel ?? null, c.threadTs ?? null, c.allReplies ? 1 : 0, c.pid, c.sinceTs ?? null, now, now);
}

/** Still waiting: renew the heartbeat. False when another waiter has taken the claim over. */
export function beat(db: Database, key: string, pid: number, now = Date.now()): boolean {
  return db.prepare("UPDATE waiters SET seen_at = ? WHERE key = ? AND pid = ?").run(now, key, pid).changes > 0;
}

/** Stop waiting. With a pid, only if that waiter still holds the claim. */
export function release(db: Database, key: string, pid?: number): boolean {
  const r = pid === undefined
    ? db.prepare("DELETE FROM waiters WHERE key = ?").run(key)
    : db.prepare("DELETE FROM waiters WHERE key = ? AND pid = ?").run(key, pid);
  return r.changes > 0;
}

/** The live claim on the thread this event belongs to, if a session holds one. */
export function claimOf(db: Database, ev: Pick<EventRow, "channel" | "ts" | "thread_ts">, now = Date.now()): WaiterRow | null {
  const root = rootOf(ev);
  if (!ev.channel || !root) return null;
  return db.prepare("SELECT * FROM waiters WHERE key = ? AND seen_at > ?").get(threadKey(ev.channel, root), now - CLAIM_TTL_MS) as WaiterRow | null;
}

/** Threads a session has claimed: the daemon reads them for replies to me (slack.ts collectWatched). */
export function watchedThreads(db: Database, now = Date.now()): WaiterRow[] {
  return db.prepare("SELECT * FROM waiters WHERE key LIKE 'thread:%' AND seen_at > ?").all(now - CLAIM_TTL_MS) as WaiterRow[];
}

/**
 * Whether a reply in a claimed thread is to me, going by whom my latest message before it addressed
 * (kind "mine", slack.ts pickThreadMessages): the reply's author (I asked someone; they answer without
 * an @), or ANYONE (I started the thread).
 */
export function isReplyToMe(db: Database, ev: Pick<EventRow, "channel" | "thread_ts" | "ts" | "user_id">): boolean {
  if (!ev.channel || !ev.thread_ts || !ev.ts || !ev.user_id) return false;
  const mine = db.prepare(`
    SELECT addressed FROM events
    WHERE kind = 'mine' AND channel = ? AND thread_ts = ? AND CAST(ts AS REAL) < CAST(? AS REAL)
    ORDER BY CAST(ts AS REAL) DESC LIMIT 1`).get(ev.channel, ev.thread_ts, ev.ts) as { addressed: string | null } | null;
  const to = mine?.addressed?.split(",") ?? [];
  return to.includes(ANYONE) || to.includes(ev.user_id);
}

export function inboxWaiting(db: Database, now = Date.now()): boolean {
  return Boolean(db.prepare("SELECT 1 FROM waiters WHERE key = ? AND seen_at > ?").get(INBOX, now - INBOX_ALIVE_MS));
}

/** The inbox is gone this long after its last heartbeat, though nobody stopped its wait. */
export const INBOX_GONE_MS = 10 * 60_000;

/**
 * An inbox session still holds the inbox: it is waiting, or busy between two waits. It is gone once its
 * wait was stopped (the claim is released at once: the desktop app restarted, or I stopped it), or when
 * it has not come back for INBOX_GONE_MS.
 */
export function inboxHeld(db: Database, now = Date.now()): boolean {
  return Boolean(db.prepare("SELECT 1 FROM waiters WHERE key = ? AND seen_at > ?").get(INBOX, now - INBOX_GONE_MS));
}

/** Live thread claims, for diagnosis. */
export function claimedThreads(db: Database, now = Date.now()): number {
  return (db.prepare("SELECT COUNT(*) n FROM waiters WHERE key LIKE 'thread:%' AND seen_at > ?").get(now - CLAIM_TTL_MS) as { n: number }).n;
}

/** What a waiter has not been given yet: Slack events neither delivered nor turned into tasks. */
function pending(db: Database, key: string, now: number): EventRow[] {
  const base = "SELECT * FROM events WHERE source = 'slack' AND task_id IS NULL AND delivered_at IS NULL";
  if (key === INBOX) {
    const rows = db.prepare(`${base} AND kind IN ('dm', 'mention') ORDER BY ts`).all() as EventRow[];
    return rows.filter((ev) => !claimOf(db, ev, now));
  }
  const [, channel, ts] = key.split(":");
  return db.prepare(`${base} AND channel = ? AND (thread_ts = ? OR ts = ?) ORDER BY ts`).all(channel, ts, ts) as EventRow[];
}

export interface TakeOptions {
  now?: number;
  quietMs?: number;
  maxConversations?: number;
  /** A rule leaves this message out: it is marked "skipped" and wakes nobody. */
  skip?: (ev: EventRow) => boolean;
}

/**
 * Hand a waiter what is ready for it, marked delivered so nobody gets it twice. An immediate transaction:
 * it reads, then writes, and a deferred one that reads first cannot wait for the write lock in WAL mode
 * (SQLITE_BUSY at once, whatever busy_timeout says) once a dozen waits and the daemon share the ledger. A conversation is
 * ready once its latest message is quietMs old; the oldest conversations go first.
 */
export function take(db: Database, key: string, o: TakeOptions = {}): EventRow[] {
  const now = o.now ?? Date.now();
  const quietMs = o.quietMs ?? DESK_QUIET_MS;
  return db.transaction(() => {
    const skipped = db.prepare("UPDATE events SET delivered_at = ?, delivered_to = 'skipped' WHERE id = ?");
    const everyReply = key !== INBOX && Boolean((db.prepare("SELECT all_replies FROM waiters WHERE key = ?").get(key) as { all_replies: number } | null)?.all_replies);
    const byConversation = new Map<string, EventRow[]>();
    for (const ev of pending(db, key, now)) {
      // In a claimed thread, someone else's reply wakes the session only when it answers me (or --all-replies).
      const notToMe = ev.kind === "reply" && !everyReply && !isReplyToMe(db, ev);
      if (notToMe || o.skip?.(ev)) {
        skipped.run(now, ev.id);
        continue;
      }
      const k = conversationOf(ev);
      byConversation.set(k, [...(byConversation.get(k) ?? []), ev]);
    }
    const ready = [...byConversation.values()].filter((evs) => Number(evs.at(-1)!.ts) * 1000 <= now - quietMs);
    const chosen = ready.slice(0, o.maxConversations ?? ready.length).flat();
    const mark = db.prepare("UPDATE events SET delivered_at = ?, delivered_to = ? WHERE id = ? AND delivered_at IS NULL");
    for (const ev of chosen) mark.run(now, key, ev.id);
    return chosen;
  }).immediate();
}

export interface Poll {
  events: EventRow[];
  /** Keys another waiter took over (or someone released): the wait ends, and nothing was taken. */
  lost: string[];
}

/**
 * One look by a wait that holds `keys`: renew every heartbeat first, then take what is ready on each.
 * A key it no longer holds ends the wait before anything is taken, so a delivery is never cut in half.
 */
export function poll(db: Database, keys: string[], pid: number, o: TakeOptions = {}): Poll {
  const now = o.now ?? Date.now();
  const lost = keys.filter((key) => !beat(db, key, pid, now));
  if (lost.length) return { events: [], lost };
  return { events: keys.flatMap((key) => take(db, key, { ...o, now })), lost };
}

/** The Slack inbox as the panel and the menu bar show it (handler desktop only): there, or gone, and what waits for it. */
export interface DeskStatus { inbox: "held" | "gone"; waiting: number }

/** Inbox messages no session has taken yet, those a rule leaves out not counted. */
export function inboxBacklog(db: Database, skip: (ev: EventRow) => boolean, now = Date.now()): number {
  return pending(db, INBOX, now).filter((ev) => !skip(ev)).length;
}

/** Inbox messages left waiting with no inbox session to take them, for the daemon to tell me. */
export function strandedInbox(db: Database, skip: (ev: EventRow) => boolean, now = Date.now()): number {
  if (inboxWaiting(db, now)) return 0;
  return pending(db, INBOX, now).filter((ev) => !skip(ev) && now - ev.received_at >= INBOX_STALE_MS).length;
}

/** How long `sidekick reply` waits for the daemon to send: it acts on decisions every 15 s (daemon TICK_MS). */
export const REPLY_WAIT_MS = 60_000;

/** Where a desktop session's reply goes, and the message it answers (its ts) when it names one. */
export interface DeskTarget { channel: string; threadTs: string | null; about: string | null }

/** `--permalink`: in that message's thread, where `slackcli messages draft --permalink` drafts it. */
export function threadTarget(link: SlackLink): DeskTarget {
  return { channel: link.channel, threadTs: link.threadTs ?? link.ts, about: link.ts };
}

/** `--recipient-id <DM id>`: the DM's main view, where `slackcli messages draft --recipient-id` drafts it. DMs only. */
export function dmTarget(channel: string): DeskTarget | null {
  return /^D[A-Z0-9]+$/.test(channel) ? { channel, threadTs: null, about: null } : null;
}

/**
 * A session answers what it took up where this reply goes: in a DM anything taken up so far (one person,
 * one conversation, whichever message it answers under), elsewhere what was taken up in that thread.
 * Any mode: an approve-first draft is an answer too. The pickup reaction stays on these (pickup.ts).
 */
export function markReplied(db: Database, target: Pick<DeskTarget, "channel" | "threadTs">, now = Date.now()): void {
  const inThread = target.threadTs && !target.channel.startsWith("D");
  db.prepare(`UPDATE events SET replied_at = ? WHERE source = 'slack' AND channel = ? AND replied_at IS NULL
              AND delivered_at IS NOT NULL AND delivered_at <= ?${inThread ? " AND (ts = ? OR thread_ts = ?)" : ""}`)
    .run(...([now, target.channel, now, ...(inThread ? [target.threadTs, target.threadTs] : [])] as never[]));
}

/**
 * A desktop session's reply, handed to the daemon as an approval already decided (`sidekick reply`; the
 * caller checks the mode). The session never sends: the daemon sends it like any approved reply
 * (approvals.ts processDecisions). Full mode (`approved` false): signed as unseen, and a copy to me.
 * A draft I approved in the session (`approved`, with its `draftId`): signed as approved, the draft
 * removed; not sent at all if I sent it from Slack myself meanwhile. A task row carries it so the panel
 * and the copy can name it, tied to the message it answers when the ledger has that message, else to
 * the latest one from someone else where the reply goes. `notes` (full mode): what it promised, what is
 * on me, the candidates not sent, for the copy. Returns the approval's id.
 */
export function deskReply(db: Database, target: DeskTarget, text: string, now = Date.now(), o: { approved?: boolean; draftId?: string; blocks?: unknown[]; notes?: ReplyNotes } = {}): string {
  const others = "source = 'slack' AND channel = ? AND kind != 'mine'";
  const ev = ((target.about && db.prepare(`SELECT * FROM events WHERE ${others} AND ts = ?`).get(target.channel, target.about))
    || (target.threadTs
      ? db.prepare(`SELECT * FROM events WHERE ${others} AND (ts = ? OR thread_ts = ?) ORDER BY ts DESC LIMIT 1`).get(target.channel, target.threadTs, target.threadTs)
      : db.prepare(`SELECT * FROM events WHERE ${others} AND thread_ts IS NULL ORDER BY ts DESC LIMIT 1`).get(target.channel))
    || null) as EventRow | null;
  const taskId = newId("t");
  const title = ev ? `${ev.user_name ?? "?"}${t("：", ": ")}${clip(ev.text, 60).replace(/\s+/g, " ")}` : t("桌面会话的回复", "A desktop session's reply");
  db.prepare("INSERT INTO tasks (id, source, kind, title, status, event_id, created_at, updated_at) VALUES (?, 'slack', ?, ?, 'needs_approval', ?, ?, ?)")
    .run(taskId, ev?.kind ?? (target.channel.startsWith("D") ? "dm" : "mention"), title, ev?.id ?? null, now, now);
  const id = newId("a");
  db.prepare(`INSERT INTO approvals (id, task_id, run_id, kind, key, payload, created_at, status, decision_note, decided_at)
              VALUES (?, ?, NULL, 'outbound', ?, ?, ?, 'approved', ?, ?)`)
    .run(id, taskId, hash({ kind: "slack.reply", body: text }), JSON.stringify({ kind: "slack.reply", channel: target.channel, threadTs: target.threadTs, text, reason: "desktop session", draftId: o.draftId ?? null, blocks: o.blocks?.length ? o.blocks : undefined, ...o.notes }),
      now, o.approved ? null : AUTO_NOTE, now);
  return id;
}

/**
 * One message as a session gets it: a JSON line, the same from `sidekick wait` (desktop) and from the
 * daemon handing a conversation to T3 Code (t3.ts).
 */
export function eventLine(me: Me | null, ev: EventRow): string {
  return JSON.stringify({
    kind: ev.kind,
    link: me && ev.channel && ev.ts ? permalink(me, ev.channel, ev.ts, ev.thread_ts) : null,
    channel: ev.channel,
    channel_name: ev.channel_name,
    thread_ts: ev.thread_ts,
    ts: ev.ts,
    user: ev.user_name ?? ev.user_id,
    text: ev.text,
  });
}

/**
 * `sidekick desk-guide`: the sessions' how-to, with the commands as this machine runs them. A thread in
 * T3 Code (T3 puts T3CODE_THREAD_ID in its agents' environment) gets the T3 one (templates/t3.md); a
 * session in the Claude desktop app, the desktop one (templates/desk.md).
 */
export function deskGuide(env: Record<string, string | undefined> = process.env): string {
  return (env.T3CODE_THREAD_ID ? t3Guide : guide)
    .replaceAll("{{sidekick}}", SELF.map(shellQuote).join(" "))
    .replaceAll("{{slackcli}}", shellQuote(SLACKCLI));
}
