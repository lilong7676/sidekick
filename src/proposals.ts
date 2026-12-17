// What became of the replies desktop and T3 sessions hand over (`sidekick reply`), so that which kinds of
// reply may go out on their own is decided from how I treated them (plan §5「回复的结局」).
//
// Approve first: `reply` records the session's draft (the recommended text and the candidates it was
// picked over) before it exits 2. A day later the daemon reads the conversation once and compares my
// first message after the draft:
//   as_is       the recommended text, as written
//   alt         one of the other candidates, as written
//   edited      close to one of them, but changed
//   rewritten   something else
//   unsent      nothing from me
//   superseded  a newer draft for the same conversation came before my message
//   unknown     the conversation could not be read for days
// Full mode: recorded as "auto" once it is sent; only my corrections (`sidekick feedback`) tell how it went.

import type { Database } from "bun:sqlite";

/** What a reply does, given by the session (`reply --kind`). A reply that promises something is a commit. */
export const REPLY_KINDS = ["fact", "judgment", "commit", "nudge", "handoff"] as const;
export type ReplyKind = (typeof REPLY_KINDS)[number];

/** A draft gets its outcome this long after it was handed over: a draft can wait in the composer overnight. */
export const SETTLE_AFTER_MS = 24 * 3600_000;
/** A conversation that could not be read is tried again after this long. */
const RETRY_MS = 3600_000;
/** Still unreadable this long after the draft: given up as "unknown". */
const GIVE_UP_MS = 3 * 24 * 3600_000;
/** Slack reads per daemon pass. */
const SETTLE_PER_PASS = 3;
/** Similarity (character bigrams, 0–1) from which a different message counts as an edited candidate. */
export const EDITED_MIN = 0.6;

export interface ProposalRow {
  id: number;
  created_at: number;
  channel: string;
  thread_ts: string | null;
  /** The message it answers, when the session gave a permalink. */
  about: string | null;
  kind: ReplyKind | null;
  text: string;
  /** JSON array of the candidates it was picked over. */
  alternatives: string | null;
  commits: string | null;
  mode: "semi" | "full";
  outcome: string | null;
  /** How close my message came to the nearest candidate. */
  similarity: number | null;
  /** That candidate: 0 the recommended text, n the nth alternative. */
  base: number | null;
  final_text: string | null;
  tried_at: number | null;
  settled_at: number | null;
}

/** The kind to record: a reply that promises something is a commit; an unknown kind is left out. */
export function replyKind(given: string | undefined, commits: string | undefined): { kind: ReplyKind | null; unknown: string | null } {
  if (commits?.trim()) return { kind: "commit", unknown: null };
  if (!given) return { kind: null, unknown: null };
  return (REPLY_KINDS as readonly string[]).includes(given) ? { kind: given as ReplyKind, unknown: null } : { kind: null, unknown: given };
}

export function recordProposal(
  db: Database,
  p: { channel: string; threadTs: string | null; about: string | null; kind: ReplyKind | null; text: string; alternatives: string[]; commits: string | null; mode: "semi" | "full" },
  now = Date.now(),
): number {
  const auto = p.mode === "full";
  return Number(db.prepare(`INSERT INTO proposals (created_at, channel, thread_ts, about, kind, text, alternatives, commits, mode, outcome, settled_at)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(now, p.channel, p.threadTs, p.about, p.kind, p.text, p.alternatives.length ? JSON.stringify(p.alternatives) : null, p.commits, p.mode, auto ? "auto" : null, auto ? now : null)
    .lastInsertRowid);
}

/**
 * Text as compared: what Slack and a markdown draft write differently is left out (link markup and URLs,
 * list markers, entities, emoji, emphasis, whitespace), so a draft sent as written compares equal.
 */
export function normalizeReply(s: string): string {
  return s
    .replace(/<(?:https?|mailto):[^|>]*\|([^>]*)>/g, "$1")
    .replace(/<(?:https?|mailto):[^>]*>/g, "")
    .replace(/\[([^\]]*)\]\((?:https?|mailto):[^)]*\)/g, "$1")
    .replace(/(?:https?|mailto):\/?\/?\S+/g, "")
    // List markers: at a line start in the markdown, after a space in Slack's text, which joins lines with spaces.
    .replace(/(^|\s)(?:[-*•]|\d+[.)])\s+/g, "$1")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
    // Emoji: Slack keeps 🙏 as :pray:.
    .replace(/:[a-z0-9_+'-]+:/g, "")
    .replace(/[\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}\u200d\ufe0f]/gu, "")
    .replace(/[*_~`]/g, "")
    .replace(/\s+/g, "");
}

/** Dice coefficient over character bigrams of two normalized texts. */
function similarity(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const grams = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i++) grams.set(a.slice(i, i + 2), (grams.get(a.slice(i, i + 2)) ?? 0) + 1);
  let shared = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const g = b.slice(i, i + 2);
    const n = grams.get(g) ?? 0;
    if (n > 0) {
      shared++;
      grams.set(g, n - 1);
    }
  }
  return (2 * shared) / (a.length - 1 + b.length - 1);
}

/** How my message relates to the candidates: the recommended text first, then the alternatives. */
export function judge(final: string, recommended: string, alternatives: string[]): { outcome: "as_is" | "alt" | "edited" | "rewritten"; similarity: number; base: number } {
  const f = normalizeReply(final);
  const candidates = [recommended, ...alternatives].map(normalizeReply);
  const exact = candidates.indexOf(f);
  if (exact >= 0) return { outcome: exact === 0 ? "as_is" : "alt", similarity: 1, base: exact };
  let best = 0;
  let base = 0;
  candidates.forEach((c, i) => {
    const s = similarity(f, c);
    if (s > best) [best, base] = [s, i];
  });
  return { outcome: best >= EDITED_MIN ? "edited" : "rewritten", similarity: Math.round(best * 1000) / 1000, base };
}

export type MineSince = (channel: string, threadTs: string | null, sinceSec: number) => Promise<{ ts: string; text: string } | null>;

/** Give drafts old enough their outcome, reading each conversation once. Returns how many got one. */
export async function settleProposals(db: Database, mineSince: MineSince, now = Date.now()): Promise<number> {
  const due = db.prepare(`SELECT * FROM proposals WHERE settled_at IS NULL AND created_at <= ? AND (tried_at IS NULL OR tried_at <= ?)
                          ORDER BY created_at LIMIT ?`).all(now - SETTLE_AFTER_MS, now - RETRY_MS, SETTLE_PER_PASS) as ProposalRow[];
  const settle = (id: number, outcome: string, more: { similarity?: number; base?: number; final?: string } = {}) =>
    db.prepare("UPDATE proposals SET outcome = ?, similarity = ?, base = ?, final_text = ?, settled_at = ? WHERE id = ?")
      .run(outcome, more.similarity ?? null, more.base ?? null, more.final ?? null, now, id);
  let n = 0;
  for (const p of due) {
    db.prepare("UPDATE proposals SET tried_at = ? WHERE id = ?").run(now, p.id);
    let mine: Awaited<ReturnType<MineSince>>;
    try {
      mine = await mineSince(p.channel, p.thread_ts, Math.floor(p.created_at / 1000));
    } catch {
      if (now - p.created_at >= GIVE_UP_MS) {
        settle(p.id, "unknown");
        n++;
      }
      continue;
    }
    if (!mine) settle(p.id, "unsent");
    else if (db.prepare("SELECT 1 FROM proposals WHERE channel = ? AND thread_ts IS ? AND created_at > ? AND created_at < ?").get(p.channel, p.thread_ts, p.created_at, Number(mine.ts) * 1000)) {
      settle(p.id, "superseded", { final: mine.text });
    } else {
      const j = judge(mine.text, p.text, p.alternatives ? (JSON.parse(p.alternatives) as string[]) : []);
      settle(p.id, j.outcome, { similarity: j.similarity, base: j.base, final: mine.text });
    }
    n++;
  }
  return n;
}
