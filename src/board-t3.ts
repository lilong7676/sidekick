// The board's sessions from T3 Code (board.ts BoardSource): the threads of the workspace's project, through
// the `t3` command only (t3.ts), never T3's own database.

import type { Database } from "bun:sqlite";
import { answeredQuestion, type BoardMessage, type BoardSession, type BoardSource, type SessionState } from "./board.ts";
import { RETRY_MS } from "./board-read.ts";
import { getMeta, setMeta } from "./db.ts";
import { t3Link } from "./handoffs.ts";
import { t } from "./i18n.ts";
import { type ListedThread, listThreads, t3Down, t3Exec, type T3Exec, triageThreads } from "./t3.ts";
import { clip } from "./util.ts";

/** `thread show` prints at most this many of the latest messages: weeks of the longest threads, in half a second. */
const MESSAGES = 400;

type Thread = ListedThread & { latestRunId?: unknown; group?: unknown; settledAt?: unknown; snoozed?: unknown; link?: unknown };
type Message = { role: "user" | "assistant"; runId?: unknown; creationSource?: unknown; text: string };

const text = (v: unknown) => (typeof v === "string" && v ? v : null);
const time = (v: unknown) => {
  const ms = Date.parse(text(v) ?? "");
  return Number.isNaN(ms) ? null : ms;
};

/**
 * meta: how much of what `t3 thread list` and `t3 thread show` last printed is of the shape this file reads
 * (isThread, isMessage), JSON {all, known}, for `show` with the time. Something there and none of it of that
 * shape is no error of the command's: most likely T3's output is no longer what toSession and toMessages
 * expect (an upgrade). Taken as it comes it would empty the board as if nothing waited for me, and have a
 * reading find that a session said nothing. So the source then cannot be asked (t3Source), and the doctor
 * and the panel say why (t3Unknown).
 */
const LISTED_META = "board.t3.listed";
const SHOWN_META = "board.t3.shown";
/**
 * How long messages not made out go on counting: while they are not, the reading that failed on them is
 * tried again every RETRY_MS and says so anew. Without that, nothing waits to be read any more.
 */
const SHOWN_FOR_MS = 2 * RETRY_MS;

function note(db: Database, key: string, all: number, known: number, at?: number): void {
  const v = JSON.stringify({ all, known, at });
  if (getMeta(db, key) !== v) setMeta(db, key, v);
}

/**
 * What of T3's output the board makes nothing of: the `threads` it listed when last asked (not so when
 * one was of the shape it knows, when there were none, as in a new project, or when T3 did not answer), a
 * thread's `messages` when last read, if that was lately.
 */
export function t3Unknown(db: Database, now = Date.now()): { threads: boolean; messages: boolean } {
  const lost = (key: string, since = -Infinity) => {
    try {
      const v = JSON.parse(getMeta(db, key) ?? "null") as { all?: unknown; known?: unknown; at?: unknown } | null;
      return typeof v?.all === "number" && v.all > 0 && v.known === 0 && (typeof v.at !== "number" || v.at > since);
    } catch {
      return false;
    }
  };
  return { threads: lost(LISTED_META), messages: lost(SHOWN_META, now - SHOWN_FOR_MS) };
}

/**
 * A thread of the shape toSession reads (T3 0.1.18), a matter of mine or not: imported history has both
 * keys and no run, so a project of nothing else is an empty board, not output the board cannot make out.
 */
const isThread = (th: unknown): th is Thread => typeof th === "object" && th !== null && text((th as Thread).threadId) !== null && "latestRunId" in th;

/** A message of the shape toMessages reads, whatever it says. */
const isMessage = (m: unknown): m is Message => {
  const x = m as { role?: unknown; text?: unknown } | null;
  return (x?.role === "user" || x?.role === "assistant") && typeof x.text === "string";
};

/** A turn under way: one about to start is no more over than one at work (T3 0.1.18). */
const UNDER_WAY = ["preparing", "queued", "starting", "running", "waiting"];

/** A thread as the board sees it; null for one that is not a matter of mine: never run in T3 (imported history), or a subagent's. */
export function toSession(th: Thread): BoardSession | null {
  const id = text(th.threadId);
  const turn = text(th.latestRunId);
  if (!id || !turn || th.parentThreadId) return null;
  const g = th.group as { id?: unknown; name?: unknown } | null | undefined;
  const state: SessionState = th.waitingForInput === true ? "waiting" : UNDER_WAY.includes(String(th.status)) ? "running" : th.status === "failed" ? "failed" : "stopped";
  return {
    id, turn, state,
    title: text(th.title) ?? t("没有标题", "Untitled"),
    group: text(g?.id) && text(g?.name) ? { id: text(g!.id)!, name: text(g!.name)! } : null,
    link: t3Link(th.link),
    updatedAt: time(th.updatedAt),
    settledAt: th.settled === true ? time(th.settledAt) ?? time(th.updatedAt) ?? 0 : null,
    snoozed: th.snoozed === true,
  };
}

/**
 * What was said, from `thread show`: a turn has a message for each step of its work, and only the last
 * says how it ended. What came from T3's own window or phone app is me, and so is an answer I gave on the
 * board (`fromBoard`); the rest another session or a program sent.
 */
export function toMessages(raw: unknown[], fromBoard: (text: string) => boolean = () => false): BoardMessage[] {
  const msgs = raw.filter(isMessage).filter((m) => m.text.trim() !== "");
  const last = new Map<string, number>();
  msgs.forEach((m, i) => { if (m.role === "assistant" && text(m.runId)) last.set(text(m.runId)!, i); });
  return msgs.flatMap((m, i): BoardMessage[] => {
    const turn = text(m.runId);
    if (m.role === "assistant") return turn && last.get(turn) !== i ? [] : [{ who: "session", turn, text: m.text }];
    const me = m.creationSource === "web" || m.creationSource === "mobile" || fromBoard(m.text);
    return [{ who: me ? "me" : "relayed", turn, text: m.text }];
  });
}

export function t3Source(db: Database, root: string, exec: T3Exec = t3Exec, clock: () => number = Date.now): BoardSource {
  return {
    name: "t3",
    async list() {
      let odd = false;
      const listed = await listThreads(exec, root, () => { odd = true; });
      // No answer at all (T3 is closed) is not output the board makes nothing of.
      if (!listed) { note(db, LISTED_META, Number(odd), 0); return null; }
      const threads = listed.filter(isThread);
      note(db, LISTED_META, listed.length, threads.length);
      // Threads, and not one of the shape the board knows: not asked rather than none, so the board stands as it was.
      if (listed.length && !threads.length) return null;
      const triage = triageThreads(db);
      return threads.flatMap((th) => toSession(th) ?? []).filter((s) => !triage.has(s.id));
    },
    async messages(session) {
      const r = await exec(["thread", "show", session, "--json", "--messages", String(MESSAGES)]);
      if (r.code !== 0) return null;
      let shown: unknown[] | null = null;
      try {
        const { messages } = JSON.parse(r.stdout) as { messages?: unknown };
        if (Array.isArray(messages)) shown = messages;
      } catch { /* not JSON: no messages to be made out either */ }
      const known = shown?.filter(isMessage).length ?? 0;
      note(db, SHOWN_META, shown ? shown.length : 1, known, clock());
      // Not a session that said nothing: a reading taking it so would count the turn as read, and what it asks would never show.
      if (!shown || (shown.length > 0 && !known)) throw new Error(t("T3 Code 给的消息，看板一条都认不出", "The board could make out none of the messages T3 Code gave"));
      return toMessages(shown, (text) => answeredQuestion(db, session, text) !== null);
    },
    async send(session, message) {
      const r = await exec(["thread", "send", session, "-"], message);
      if (r.code === 0) return { ok: true };
      return { ok: false, down: t3Down(r), error: clip(r.stderr || r.stdout, 300) || t("t3 命令没有回应", "The t3 command gave no answer") };
    },
  };
}
