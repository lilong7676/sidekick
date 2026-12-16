// The pickup reaction (profile slack.pickupReaction): an emoji on a message the moment a session takes
// it up, so whoever wrote it knows it is being worked on before the reply comes. A desktop session takes
// a message through `sidekick wait` (desk.ts, delivered_at); sidekick's own task when its run starts.
// The daemon reacts, as me, on its next pass: like every other write to Slack, never the agent.
//
// "On it" has to end. A reply ends it; a session that decides to say nothing (a "好的，我问问别人") ends
// with the emoji taken off again, as Slack's own "is thinking…" goes when no reply comes. A T3 thread's
// turn ending tells the daemon when (t3.ts); desktop sessions and sidekick's own tasks keep it for now.

import type { Database } from "bun:sqlite";
import { getMeta, setMeta, type EventRow } from "./db.ts";
import { INBOX } from "./desk.ts";
import { isClosing } from "./intake.ts";
import { cachedMe, react, unreact } from "./slack.ts";
import { log } from "./util.ts";

/** A pickup older than this (the daemon was down) gets no reaction: by now it would only confuse. */
export const PICKUP_WINDOW_MS = 10 * 60_000;
/** The last reaction tried, for the doctor: `{ at, emoji, error? }`. */
export const REACTION_META = "slack.reaction";

/**
 * Messages from someone else just taken up, not yet reacted to: by a desktop session (inbox or a
 * claimed thread), or by a sidekick task now running. Only a DM or an @ of me: a reply in a thread I
 * am in may be talking to someone else, and an emoji from me there would claim what is not mine.
 */
export function pickedUp(db: Database, me: string | null, now = Date.now()): EventRow[] {
  const since = now - PICKUP_WINDOW_MS;
  return db.prepare(`
    SELECT e.* FROM events e LEFT JOIN tasks t ON t.id = e.task_id
    WHERE e.source = 'slack' AND e.reacted_at IS NULL AND e.kind IN ('dm', 'mention')
      AND e.channel IS NOT NULL AND e.ts IS NOT NULL AND (e.user_id IS NULL OR e.user_id != ?)
      AND ((e.delivered_at >= ? AND (e.delivered_to = ? OR e.delivered_to LIKE 'thread:%'))
        OR (t.status = 'running' AND t.updated_at >= ?))
    ORDER BY e.ts`).all(me ?? "", since, INBOX, since) as EventRow[];
}

/**
 * Which of them to react to: one per conversation (a burst of three messages gets one emoji), the latest
 * that is not just a closing word ("thanks", "ok"): nothing is left to work on after those.
 */
export function toReact(events: EventRow[]): EventRow[] {
  const latest = new Map<string, EventRow>();
  for (const ev of events) {
    if (isClosing(ev.text)) continue;
    // A top-level DM message is the DM's conversation; anywhere else a top-level message starts its own thread.
    const key = `${ev.channel}:${ev.thread_ts ?? (ev.channel!.startsWith("D") ? "" : ev.ts)}`;
    latest.set(key, ev); // in ts order: the last one wins
  }
  return [...latest.values()];
}

/** React to what was just taken up; each message is tried once, whatever comes of it. Returns how many went on. */
export async function reactPickedUp(db: Database, emoji: string | null, reactFn = react, now = Date.now()): Promise<number> {
  if (!emoji) return 0;
  const events = pickedUp(db, cachedMe(db)?.userId ?? null, now);
  if (!events.length) return 0;
  const mark = db.prepare("UPDATE events SET reacted_at = ? WHERE id = ?");
  db.transaction(() => { for (const ev of events) mark.run(now, ev.id); })();
  let n = 0;
  for (const ev of toReact(events)) {
    try {
      await reactFn(ev.channel!, ev.ts!, emoji);
      db.prepare("UPDATE events SET reaction = ? WHERE id = ?").run(emoji, ev.id);
      setMeta(db, REACTION_META, JSON.stringify({ at: now, emoji }));
      n += 1;
    } catch (e) {
      const error = String((e as Error).message ?? e).slice(0, 300);
      setMeta(db, REACTION_META, JSON.stringify({ at: now, emoji, error }));
      log(`pickup: :${emoji}: on ${ev.channel} ${ev.ts} failed: ${error}`);
    }
  }
  return n;
}

/**
 * A session took up this conversation and its turn is over: take the pickup reaction off what it left
 * unanswered (no `sidekick reply` since it was taken up). Each is tried once: a failure is logged and the
 * emoji forgotten, never retried. Returns how many came off.
 */
export async function withdrawUnanswered(db: Database, conversation: string, unreactFn = unreact): Promise<number> {
  const [scope, channel, root] = conversation.split(":");
  const where = scope === "dm" ? "channel = ? AND thread_ts IS NULL" : "channel = ? AND (ts = ? OR thread_ts = ?)";
  const args = scope === "dm" ? [channel!] : [channel!, root!, root!];
  const left = db.prepare(`SELECT * FROM events WHERE source = 'slack' AND reaction IS NOT NULL AND replied_at IS NULL AND ${where}`)
    .all(...args) as EventRow[];
  let n = 0;
  for (const ev of left) {
    db.prepare("UPDATE events SET reaction = NULL WHERE id = ?").run(ev.id);
    try {
      await unreactFn(ev.channel!, ev.ts!, ev.reaction!);
      n += 1;
    } catch (e) {
      log(`pickup: taking :${ev.reaction}: off ${ev.channel} ${ev.ts} failed: ${String((e as Error).message ?? e).slice(0, 300)}`);
    }
  }
  return n;
}

/** The last reaction tried, as the doctor reports it. */
export function lastReaction(db: Database): { at: number; emoji: string; error?: string } | null {
  const v = getMeta(db, REACTION_META);
  return v ? JSON.parse(v) : null;
}
