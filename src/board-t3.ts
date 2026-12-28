// The board's sessions from T3 Code (board.ts BoardSource): the threads of the workspace's project, through
// the `t3` command only (t3.ts), never T3's own database.

import type { Database } from "bun:sqlite";
import { answeredIn, type BoardMessage, type BoardSession, type BoardSource, type SessionState } from "./board.ts";
import { t3Link } from "./handoffs.ts";
import { t } from "./i18n.ts";
import { type ListedThread, listThreads, t3Down, t3Exec, type T3Exec, triageThreads } from "./t3.ts";
import { clip } from "./util.ts";

/** `thread show` prints at most this many of the latest messages: weeks of the longest threads, in half a second. */
const MESSAGES = 400;

type Thread = ListedThread & { latestRunId?: unknown; group?: unknown; settledAt?: unknown; snoozed?: unknown; link?: unknown };

const text = (v: unknown) => (typeof v === "string" && v ? v : null);
const time = (v: unknown) => {
  const ms = Date.parse(text(v) ?? "");
  return Number.isNaN(ms) ? null : ms;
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
  const msgs = raw.filter((m): m is { role: string; runId?: unknown; creationSource?: unknown; text: string } => {
    const x = m as { role?: unknown; text?: unknown } | null;
    return (x?.role === "user" || x?.role === "assistant") && typeof x.text === "string" && x.text.trim() !== "";
  });
  const last = new Map<string, number>();
  msgs.forEach((m, i) => { if (m.role === "assistant" && text(m.runId)) last.set(text(m.runId)!, i); });
  return msgs.flatMap((m, i): BoardMessage[] => {
    const turn = text(m.runId);
    if (m.role === "assistant") return turn && last.get(turn) !== i ? [] : [{ who: "session", turn, text: m.text }];
    const me = m.creationSource === "web" || m.creationSource === "mobile" || fromBoard(m.text);
    return [{ who: me ? "me" : "relayed", turn, text: m.text }];
  });
}

export function t3Source(db: Database, root: string, exec: T3Exec = t3Exec): BoardSource {
  return {
    name: "t3",
    async list() {
      const listed = await listThreads(exec, root);
      if (!listed) return null;
      const triage = triageThreads(db);
      return (listed as Thread[]).flatMap((th) => toSession(th) ?? []).filter((s) => !triage.has(s.id));
    },
    async messages(session) {
      const r = await exec(["thread", "show", session, "--json", "--messages", String(MESSAGES)]);
      if (r.code !== 0) return null;
      try {
        const { messages } = JSON.parse(r.stdout) as { messages?: unknown };
        return Array.isArray(messages) ? toMessages(messages, (said) => answeredIn(db, session, said)) : null;
      } catch {
        return null;
      }
    },
    async send(session, message) {
      const r = await exec(["thread", "send", session, "-"], message);
      if (r.code === 0) return { ok: true };
      return { ok: false, down: t3Down(r), error: clip(r.stderr || r.stdout, 300) || t("t3 命令没有回应", "The t3 command gave no answer") };
    },
  };
}
