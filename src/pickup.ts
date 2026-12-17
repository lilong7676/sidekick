// The pickup reaction (profile slack.pickupReaction): an emoji on a message that will be answered, so
// whoever wrote it knows it is being worked on before the reply comes. It goes on once that is decided:
// a desktop or T3 session that will answer says so with `sidekick ack` (acknowledge); sidekick's own task
// when its run starts. Never the moment a session is handed a message: it may find nothing to answer (I
// already did, or it only closes the talk), and an emoji put on and taken off again in front of the
// writer says "on it" and takes it back (2026-12-17).
// The daemon reacts, as me, on its next pass: like every other write to Slack, never the agent.

import type { Database } from "bun:sqlite";
import { getMeta, setMeta, type EventRow } from "./db.ts";
import { isClosing } from "./intake.ts";
import { cachedMe, react } from "./slack.ts";
import { log } from "./util.ts";

/** A pickup older than this (the daemon was down) gets no reaction: by now it would only confuse. */
export const PICKUP_WINDOW_MS = 10 * 60_000;
/** The last reaction tried, for the doctor: `{ at, emoji, error? }`. */
export const REACTION_META = "slack.reaction";

/**
 * A session will answer this message (`sidekick ack`): the daemon reacts to it on its next pass.
 * "unknown": the ledger does not have it (it keeps DMs, @me and the replies in claimed threads).
 */
export function acknowledge(db: Database, channel: string, ts: string, now = Date.now()): "acked" | "already" | "unknown" {
  const where = "source = 'slack' AND channel = ? AND ts = ?";
  if (db.prepare(`UPDATE events SET acked_at = ? WHERE ${where} AND acked_at IS NULL`).run(now, channel, ts).changes) return "acked";
  return db.prepare(`SELECT 1 FROM events WHERE ${where}`).get(channel, ts) ? "already" : "unknown";
}

/**
 * Messages from someone else to react to, not yet tried: one a session said it will answer, or a DM or
 * an @ of me whose sidekick task is now running. An acknowledged one can be any reply: the session read
 * it and found it is to me. A task's needs the DM or the @: a reply in a thread I am in may be talking
 * to someone else, and an emoji from me there would claim what is not mine.
 */
export function pickedUp(db: Database, me: string | null, now = Date.now()): EventRow[] {
  const since = now - PICKUP_WINDOW_MS;
  return db.prepare(`
    SELECT e.* FROM events e LEFT JOIN tasks t ON t.id = e.task_id
    WHERE e.source = 'slack' AND e.reacted_at IS NULL
      AND e.channel IS NOT NULL AND e.ts IS NOT NULL AND (e.user_id IS NULL OR e.user_id != ?)
      AND (e.acked_at >= ? OR (e.kind IN ('dm', 'mention') AND t.status = 'running' AND t.updated_at >= ?))
    ORDER BY e.ts`).all(me ?? "", since, since) as EventRow[];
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

/** React to what is to be answered; each message is tried once, whatever comes of it. Returns how many went on. */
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

/** The last reaction tried, as the doctor reports it. */
export function lastReaction(db: Database): { at: number; emoji: string; error?: string } | null {
  const v = getMeta(db, REACTION_META);
  return v ? JSON.parse(v) : null;
}
