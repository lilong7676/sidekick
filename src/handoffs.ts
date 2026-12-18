// What went to threads in T3 Code, for the panel's inbox: Slack conversations (handler t3, t3.ts) and
// Linear sessions (linear.ts). sidekick only hands these over, so the panel shows them read-only, with
// where each one stands in T3 and a link that opens its thread in the T3 Code app.

import type { Database } from "bun:sqlite";
import type { EventRow, LinearEventRow, T3ThreadRow, T3TriageRow } from "./db.ts";
import { cachedMe, permalink } from "./slack.ts";
import { conversationKey, listThreads, type ListedThread, type T3Exec } from "./t3.ts";
import { clip } from "./util.ts";

/** How far back the inbox looks. */
export const HANDOFF_DAYS = 3;

/**
 * triage: the triage thread has not decided yet. running / waiting (for my answer) / idle: the thread as
 * T3 lists it. done: settled, or archived (T3 no longer lists it). skipped: triage found no answer needed.
 * unknown: T3 could not be asked (not running).
 */
export type HandoffState = "triage" | "running" | "waiting" | "idle" | "done" | "skipped" | "unknown";

export interface Handoff {
  /** The conversation key (t3.ts conversationKey, or linear:<session>). */
  key: string;
  source: "slack" | "linear";
  thread: string | null;
  state: HandoffState;
  /** Slack: the sender; Linear: who asked. */
  who: string | null;
  /** Slack: "dm" or the channel's name; Linear: the issue key. */
  where: string | null;
  /** Slack: the latest message; Linear: the issue's title. */
  text: string | null;
  messages: number;
  /** The latest activity. */
  at: number;
  /** Opens the thread in the T3 Code app (t3code://threads/<environment>/<thread>). */
  link: string | null;
  /** The Slack message or the Linear issue. */
  sourceLink: string | null;
  /** Why triage found no answer needed. */
  reason: string | null;
  /**
   * Slack: the replies its thread sent through sidekick (desk.ts deskReply, a task each), oldest first,
   * so the inbox shows them on this card rather than as cards of their own.
   */
  replies: Array<{ task: string; at: number }>;
}

export interface ThreadState { status: string; waiting: boolean; settled: boolean; link: string | null; title: string | null }

// A path segment of T3's thread links: ids are UUIDs, or prefixed ones like mcp:<uuid>, the colon %-encoded.
const SEGMENT = "((?:[A-Za-z0-9-]|%[0-9A-Fa-f]{2}){1,160})";
const T3_LINK = new RegExp(`^https://app\\.t3\\.codes/threads/${SEGMENT}/${SEGMENT}$`);

/** T3's own web link to a thread as the desktop app's deep link; null for anything else. */
export function t3Link(link: unknown): string | null {
  const m = typeof link === "string" ? T3_LINK.exec(link) : null;
  return m ? `t3code://threads/${m[1]}/${m[2]}` : null;
}

/** The threads of these projects as T3 lists them (not archived ones); null when T3 could not be asked. */
export async function threadStates(exec: T3Exec, roots: string[]): Promise<Map<string, ThreadState> | null> {
  const out = new Map<string, ThreadState>();
  let any = false;
  for (const root of new Set(roots)) {
    const listed = await listThreads(exec, root);
    if (!listed) continue;
    any = true;
    for (const th of listed as Array<ListedThread & { link?: unknown }>) {
      if (typeof th.threadId !== "string") continue;
      out.set(th.threadId, {
        status: typeof th.status === "string" ? th.status : "",
        waiting: th.waitingForInput === true,
        settled: th.settled === true,
        link: t3Link(th.link),
        title: typeof th.title === "string" ? th.title : null,
      });
    }
  }
  return any ? out : null;
}

/**
 * threadStates kept for a while: each refresh is a `t3` run per project (about half a second of CPU), and
 * the panel and the menu bar ask often. `fresh` waits for a refresh when the copy is over 8 seconds old (the
 * inbox's list, polled while the panel is open); `now` never waits, it answers from the last copy and
 * refreshes behind it once that is over 30 seconds old (the badge, which the menu bar polls every 5 seconds
 * all day). Both are null while nothing went to T3 lately (`worthAsking`).
 */
export function threadStateCache(o: { exec: T3Exec; roots: () => string[]; worthAsking: () => boolean; clock?: () => number }) {
  const clock = o.clock ?? Date.now;
  let at = -Infinity;
  let copy: Map<string, ThreadState> | null = null;
  let pending: Promise<void> | null = null;
  // A failed run keeps the last copy; the next ask tries again.
  const refresh = () => (pending ??= threadStates(o.exec, o.roots())
    .then((s) => { copy = s; at = clock(); }, () => {})
    .finally(() => { pending = null; }));
  const older = (ms: number) => clock() - at > ms;
  return {
    async fresh(): Promise<Map<string, ThreadState> | null> {
      if (!o.worthAsking()) return null;
      if (older(8_000)) await refresh();
      return copy;
    },
    now(): Map<string, ThreadState> | null {
      if (!o.worthAsking()) return null;
      if (older(30_000)) void refresh();
      return copy;
    },
  };
}

/** Handed-off conversations whose T3 thread waits for my answer: they count toward what needs me. */
export const waitingForMe = (items: Handoff[]): number => items.filter((h) => h.state === "waiting").length;

function stateOf(states: Map<string, ThreadState> | null, thread: string): HandoffState {
  if (!states) return "unknown";
  const th = states.get(thread);
  if (!th || th.settled) return "done";
  if (th.status === "running") return "running";
  if (th.waiting) return "waiting";
  return "idle";
}

/** The T3 threads the handoffs since `since` went to: worth asking T3 about only when there are any. */
export function handoffThreads(db: Database, now = Date.now()): string[] {
  const since = now - HANDOFF_DAYS * 86_400_000;
  return (db.prepare("SELECT DISTINCT thread_id FROM t3_threads WHERE sent_at >= ?").all(since) as Array<{ thread_id: string }>).map((r) => r.thread_id);
}

/** Everything handed to T3 lately, newest first. `states` from threadStates (null: T3 not asked or down). */
export function handoffs(db: Database, states: Map<string, ThreadState> | null, now = Date.now()): Handoff[] {
  const since = now - HANDOFF_DAYS * 86_400_000;
  const out: Handoff[] = [];
  const me = cachedMe(db);

  // Slack: messages that went to a T3 thread, or to the triage thread, grouped by conversation.
  const events = db.prepare(`SELECT * FROM events WHERE received_at >= ? AND kind != 'mine'
      AND (t3_thread IS NOT NULL OR delivered_to LIKE 'triage:%') ORDER BY received_at, id`).all(since) as EventRow[];
  const byConversation = new Map<string, EventRow[]>();
  for (const ev of events) {
    if (!ev.channel) continue;
    const key = conversationKey(ev);
    byConversation.set(key, [...(byConversation.get(key) ?? []), ev]);
  }
  const triageRow = db.prepare("SELECT * FROM t3_triage WHERE id = ?");
  const repliesTo = db.prepare("SELECT id AS task, updated_at AS at FROM tasks WHERE event_id IN (SELECT value FROM json_each(?)) ORDER BY created_at");
  const mapped = db.prepare("SELECT * FROM t3_threads WHERE conversation = ?");
  for (const [key, evs] of byConversation) {
    const last = evs[evs.length - 1];
    const first = evs[0];
    let thread = [...evs].reverse().find((e) => e.t3_thread)?.t3_thread ?? null;
    let state: HandoffState;
    let reason: string | null = null;
    const triageId = /^triage:(\d+)$/.exec(last.delivered_to ?? "")?.[1];
    const triage = triageId && !last.t3_thread ? (triageRow.get(Number(triageId)) as T3TriageRow | null) : null;
    if (triage && !triage.done_at) state = "triage";
    else if (triage?.decision === "skip") {
      state = "skipped";
      reason = triage.reason;
    } else {
      thread ??= (mapped.get(key) as T3ThreadRow | null)?.thread_id ?? null;
      state = thread ? stateOf(states, thread) : "triage";
    }
    out.push({
      key,
      source: "slack",
      thread,
      state,
      who: last.user_name,
      where: last.kind === "dm" ? "dm" : last.channel_name,
      text: last.text ? clip(last.text.replace(/\s+/g, " "), 300) : null,
      messages: evs.length,
      at: last.received_at,
      link: thread ? states?.get(thread)?.link ?? null : null,
      sourceLink: me && first.ts ? permalink(me, first.channel!, first.ts, first.thread_ts) : null,
      reason,
      replies: repliesTo.all(JSON.stringify(evs.map((e) => e.id))) as Array<{ task: string; at: number }>,
    });
  }

  // Linear: one session, one thread (linear.ts).
  const sessions = db.prepare("SELECT * FROM t3_threads WHERE conversation LIKE 'linear:%' AND sent_at >= ?").all(since) as T3ThreadRow[];
  const about = db.prepare("SELECT * FROM linear_events WHERE session_id = ? AND issue_key IS NOT NULL ORDER BY id DESC LIMIT 1");
  const count = db.prepare("SELECT COUNT(*) n FROM linear_events WHERE session_id = ? AND thread_id IS NOT NULL");
  for (const row of sessions) {
    const session = row.conversation.slice("linear:".length);
    const ev = about.get(session) as LinearEventRow | null;
    const th = states?.get(row.thread_id);
    out.push({
      key: row.conversation,
      source: "linear",
      thread: row.thread_id,
      state: stateOf(states, row.thread_id),
      who: ev?.user_name ?? null,
      where: ev?.issue_key ?? null,
      text: ev?.issue_title ?? th?.title?.replace(/^Linear：/, "") ?? null,
      messages: (count.get(session) as { n: number }).n,
      at: row.sent_at,
      link: th?.link ?? null,
      sourceLink: ev?.issue_url ?? null,
      reason: null,
      replies: [],
    });
  }

  return out.sort((a, b) => b.at - a.at);
}
