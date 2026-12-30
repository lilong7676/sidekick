// The board (settings `handler: t3`, plan §5「看板」): every matter I have a work session on, as one card,
// in the column that says who it waits for: me, nobody (under way), or someone else.
//
//   sessions    what a source (BoardSource) lists, kept in board_sessions. The board knows nothing of
//               where they come from; board-t3.ts, threads in T3 Code, is the only source.
//   cards       one matter, one card: the sessions of a group are one, except in the groups that hold
//               odds and ends (settings boardMiscGroups), where each session is its own, as is a
//               session in no group. Which card a session is on is worked out each time, never stored.
//   questions   what a session asked me, found by a model in what was said (board-read.ts), kept in
//               board_questions until I answer, the conversation does, or I take it off the board. One I
//               put off (「晚点再说」) stays open and is off the board until the next morning (putOff).
//   answers     what I click goes back to the session that asked, as a message from me. It waits UNDO_MS
//               first, on the ledger: a daemon restart neither loses it nor sends it twice (sendAnswers).
//
// board-run.ts decides when each of these happens.

import type { Database } from "bun:sqlite";
import answerTemplate from "../templates/board-answer.md" with { type: "text" };
import type { BoardQuestionRow, BoardSessionRow } from "./db.ts";
import { handoffs, type Handoff, type ThreadState } from "./handoffs.ts";
import { t } from "./i18n.ts";
import { type ApprovalView, listTasks, pendingApprovals, type TaskSummary } from "./queries.ts";
import { clip, newId } from "./util.ts";

/** How long I can take an answer back before it goes out. */
export const UNDO_MS = 5_000;
/** How far back 「最近办完」 looks. */
export const DONE_DAYS = 3;
const DONE_MAX = 40;

// ---- where sessions come from ---------------------------------------------------------------------------

/** waiting: a question tool holds the session, and anything sent to it is taken as the answer to that. */
export type SessionState = "running" | "stopped" | "failed" | "waiting";

export interface BoardSession {
  id: string;
  title: string;
  group: { id: string; name: string } | null;
  state: SessionState;
  /** The latest turn; what was said since the last reading is what follows the turn read then. */
  turn: string;
  /** Opens the session in its own app. */
  link: string | null;
  updatedAt: number | null;
  /** When it was marked finished; null while it is not. */
  settledAt: number | null;
  /** Put off to a later day: off the board until then. */
  snoozed: boolean;
}

/** me: I said it (in the session's app, or by answering on the board). relayed: another session or a program did. */
export interface BoardMessage { who: "me" | "relayed" | "session"; turn: string | null; text: string }

export type SendResult = { ok: true } | { ok: false; /** Certainly not delivered: the app is closed. */ down: boolean; error: string };

export interface BoardSource {
  name: string;
  /** The sessions I work with, finished ones too; null when the source cannot be asked now. */
  list(): Promise<BoardSession[] | null>;
  /**
   * The latest things said, oldest first, of a session's own words only each turn's last; null when it cannot
   * be asked. Throws when it answered with what cannot be made out: that is not a session that said nothing.
   */
  messages(session: string): Promise<BoardMessage[] | null>;
  send(session: string, text: string): Promise<SendResult>;
}

/** Take in what the source lists. One it no longer lists is off the board. */
export function keepSessions(db: Database, source: string, listed: BoardSession[], now = Date.now()): void {
  const known = new Set((db.prepare("SELECT id FROM board_sessions WHERE source = ?").all(source) as Array<{ id: string }>).map((r) => r.id));
  const put = db.prepare(`
    INSERT INTO board_sessions (id, source, title, group_id, group_name, state, turn, link, updated_at, settled_at, snoozed)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET title = excluded.title, group_id = excluded.group_id, group_name = excluded.group_name, state = excluded.state,
      turn = excluded.turn, link = excluded.link, updated_at = excluded.updated_at, settled_at = excluded.settled_at, snoozed = excluded.snoozed, gone = 0`);
  db.transaction(() => {
    for (const s of listed) {
      if (s.settledAt !== null && s.settledAt < now - DONE_DAYS * 86_400_000 && !known.has(s.id)) continue; // long finished
      put.run(s.id, source, s.title, s.group?.id ?? null, s.group?.name ?? null, s.state, s.turn, s.link, s.updatedAt, s.settledAt, s.snoozed ? 1 : 0);
    }
    db.prepare("UPDATE board_sessions SET gone = 1 WHERE source = ? AND gone = 0 AND id NOT IN (SELECT value FROM json_each(?))")
      .run(source, JSON.stringify(listed.map((s) => s.id)));
  })();
}

// ---- cards ----------------------------------------------------------------------------------------------

/** Sessions on one matter: a group's, or one of its own. `sessions` latest active last. */
export interface Matter { key: string; title: string; sessions: BoardSessionRow[] }

export function matters(sessions: BoardSessionRow[], miscGroups: string[]): Matter[] {
  const by = new Map<string, Matter>();
  const inOrder = [...sessions].sort((a, b) => (a.updated_at ?? 0) - (b.updated_at ?? 0));
  for (const s of inOrder) {
    const grouped = s.group_id !== null && !miscGroups.includes(s.group_name ?? "");
    const key = grouped ? `g:${s.group_id}` : `s:${s.id}`;
    const m = by.get(key) ?? { key, title: (grouped ? s.group_name : null) || s.title, sessions: [] };
    m.sessions.push(s);
    by.set(key, m);
  }
  return [...by.values()];
}

/** The matters still going: not finished, not put off, not archived. */
export function openMatters(db: Database, miscGroups: string[]): Matter[] {
  return matters(db.prepare("SELECT * FROM board_sessions WHERE gone = 0 AND settled_at IS NULL AND snoozed = 0").all() as BoardSessionRow[], miscGroups);
}

const inSessions = (sessions: BoardSessionRow[]) => JSON.stringify(sessions.map((s) => s.id));

/** A matter's questions in these states, first asked first. */
export function questionsOf(db: Database, m: Matter, statuses: string[]): BoardQuestionRow[] {
  return db.prepare(`SELECT * FROM board_questions WHERE session IN (SELECT value FROM json_each(?)) AND status IN (SELECT value FROM json_each(?))
                     ORDER BY COALESCE(asked_at, 0), created_at, rowid`).all(inSessions(m.sessions), JSON.stringify(statuses)) as BoardQuestionRow[];
}

export interface Waiting { who: string; what: string }

/** Whom the matter waits for, as last read. The column is JSON this program wrote. */
export const waitingOf = (s: Pick<BoardSessionRow, "waiting"> | undefined): Waiting[] => (s?.waiting ? (JSON.parse(s.waiting) as Waiting[]) : []);

/** The last reading of the matter: each one covers all of it (board-read.ts), so the latest stands. */
export const lastRead = (m: Matter): BoardSessionRow | undefined =>
  m.sessions.filter((s) => s.read_at !== null).reduce<BoardSessionRow | undefined>((a, b) => (!a || b.read_at! >= a.read_at! ? b : a), undefined);

// ---- what the panel shows ---------------------------------------------------------------------------------

export interface CardQuestion {
  id: string;
  question: string;
  options: string[];
  kind: string;
  due: string | null;
  askedAt: number | null;
  /** The session's own words that ask it. */
  quote: string;
  /** Its session has gone on since the last reading: I may have answered there already. */
  unread: boolean;
  /** open; leaving: my answer can still be taken back; failed: it did not go through. */
  state: "open" | "leaving" | "failed";
  answer: string | null;
  sendAt: number | null;
  error: string | null;
  /** On a failed one: the session may have got the answer all the same. */
  mayHaveArrived: boolean;
}

/** An answer I gave that is on its way or went out after the last reading. `hold`: why it is still here; `undoable`: none of it can have arrived. */
export interface CardAnswer { id: string; question: string; answer: string; sent: boolean; hold: string | null; undoable: boolean }

/** A question I put off: not among `questions` until the next morning, unless I have it back before. */
export interface CardLater { id: string; question: string }

export interface MatterCard {
  type: "matter";
  key: string;
  title: string;
  questions: CardQuestion[];
  /** Asked in passing: shown with the background, waits for nothing. */
  asides: string[];
  answers: CardAnswer[];
  later: CardLater[];
  sessions: Array<{ id: string; title: string; state: SessionState; link: string | null }>;
  summary: string | null;
  waiting: Waiting[];
  next: string | null;
  at: number;
  /** On a finished card: how many questions I never answered. */
  unanswered: number;
}
export interface TaskItem { type: "task"; key: string; at: number; task: TaskSummary; approvals: ApprovalView[] }
export interface HandoffItem { type: "handoff"; key: string; at: number; handoff: Handoff }
export type BoardItem = MatterCard | TaskItem | HandoffItem;

/** The board's columns. `me` is what the badge counts. */
export interface BoardColumns { me: BoardItem[]; doing: BoardItem[]; waiting: BoardItem[]; done: BoardItem[] }

const optionsOf = (q: BoardQuestionRow) => JSON.parse(q.options) as string[];

function matterCard(db: Database, m: Matter, now: number): { card: MatterCard; column: keyof BoardColumns } {
  const read = lastRead(m);
  const rows = questionsOf(db, m, ["open", "answered", "sending", "sent", "failed"]);
  /** Put off, and not due back yet: the card stands where it would without the question. */
  const later = (q: BoardQuestionRow) => q.status === "open" && (q.later_until ?? 0) > now;
  /** Still mine to deal with: not answered, or my answer can be taken back, or it did not go through. */
  const mine = (q: BoardQuestionRow) => q.stalled === 1 && !later(q) && (q.status === "open" || q.status === "failed" || (q.status === "answered" && q.send_at! > now));
  const unread = new Set(m.sessions.filter((s) => s.turn !== s.read_turn).map((s) => s.id));
  const questions = rows.filter(mine).map((q): CardQuestion => ({
    id: q.id, question: q.question, options: optionsOf(q), kind: q.kind, due: q.due, askedAt: q.asked_at,
    quote: q.quote, unread: unread.has(q.session),
    state: q.status === "answered" ? "leaving" : (q.status as "open" | "failed"),
    answer: q.answer, sendAt: q.send_at, error: q.error, mayHaveArrived: q.status === "failed" && q.tries > 0,
  }));
  const answers = rows
    .filter((q) => !mine(q) && q.answer !== null && (q.status !== "sent" || (q.sent_at ?? 0) > (read?.read_at ?? 0)))
    .map((q): CardAnswer => ({ id: q.id, question: q.question, answer: q.answer!, sent: q.status === "sent", hold: q.hold, undoable: q.status === "answered" && q.tries === 0 }));
  const waiting = waitingOf(read);
  const card: MatterCard = {
    type: "matter", key: m.key, title: m.title, questions, answers,
    later: rows.filter((q) => q.stalled === 1 && later(q)).map((q) => ({ id: q.id, question: q.question })),
    asides: rows.filter((q) => q.stalled === 0 && q.status === "open").map((q) => q.question),
    sessions: m.sessions.map((s) => ({ id: s.id, title: s.title, state: s.state as SessionState, link: s.link })).reverse(),
    summary: read?.summary ?? null, waiting, next: read?.next ?? null,
    at: Math.max(...m.sessions.map((s) => s.updated_at ?? 0)),
    unanswered: 0,
  };
  const moving = m.sessions.some((s) => s.state === "running") || answers.length > 0;
  const column = questions.length || m.sessions.some((s) => s.state === "waiting") ? "me" : !moving && waiting.length ? "waiting" : "doing";
  return { card, column };
}

/** Finished matters: all their sessions are, the last of them lately. */
function doneCards(db: Database, miscGroups: string[], open: Matter[], now: number): MatterCard[] {
  const settled = db.prepare("SELECT * FROM board_sessions WHERE gone = 0 AND settled_at > ?").all(now - DONE_DAYS * 86_400_000) as BoardSessionRow[];
  const going = new Set(open.map((m) => m.key));
  return matters(settled, miscGroups).filter((m) => !going.has(m.key)).map((m) => ({
    ...matterCard(db, m, now).card,
    questions: [], asides: [], answers: [], later: [],
    at: Math.max(...m.sessions.map((s) => s.settled_at!)),
    unanswered: questionsOf(db, m, ["open", "failed"]).filter((q) => q.stalled === 1).length,
  }));
}

/**
 * The whole board: the matters, and what is not on one of them: tasks sidekick works on itself (the ones
 * I hand it, with their reply drafts), and conversations handed to T3 whose thread the source does not
 * list (still being triaged, or in a Linear team's own project).
 */
export function boardColumns(db: Database, o: { miscGroups: string[]; threads: Map<string, ThreadState> | null; now?: number }): BoardColumns {
  const now = o.now ?? Date.now();
  const col: BoardColumns = { me: [], doing: [], waiting: [], done: [] };
  const open = openMatters(db, o.miscGroups);
  for (const m of open) {
    const { card, column } = matterCard(db, m, now);
    col[column].push(card);
  }
  col.done.push(...doneCards(db, o.miscGroups, open, now));

  const handed = handoffs(db, o.threads, now);
  const known = new Set((db.prepare("SELECT id FROM board_sessions").all() as Array<{ id: string }>).map((r) => r.id));
  for (const h of handed) {
    if (h.thread && known.has(h.thread)) continue;
    const column = h.state === "waiting" ? "me" : h.state === "done" || h.state === "skipped" ? "done" : "doing";
    col[column].push({ type: "handoff", key: h.key, at: h.at, handoff: h });
  }

  const approvals = pendingApprovals(db);
  const task = (x: TaskSummary): TaskItem => ({ type: "task", key: x.id, at: x.updated_at, task: x, approvals: approvals.filter((a) => a.task_id === x.id) });
  const mine = listTasks(db, "attention");
  // A run still going may already wait for me on a draft or an action.
  const active = listTasks(db, "active").map(task);
  col.me.push(...mine.map(task), ...active.filter((x) => x.approvals.length));
  col.doing.push(...active.filter((x) => !x.approvals.length));
  // A reply a session sent through sidekick is a task of its own in the ledger, not a matter.
  const replies = new Set((db.prepare("SELECT t.id FROM tasks t JOIN events e ON e.id = t.event_id WHERE e.t3_thread IS NOT NULL").all() as Array<{ id: string }>).map((r) => r.id));
  col.done.push(...listTasks(db, "closed").filter((x) => x.updated_at > now - DONE_DAYS * 86_400_000 && !replies.has(x.id)).map(task));

  const asked = (x: BoardItem) => (x.type === "matter" ? Math.min(...x.questions.map((q) => q.askedAt ?? 0), x.at) : x.at);
  const troubled = (x: BoardItem) => Number(x.type === "matter" && x.questions.some((q) => q.state === "failed"));
  const running = (x: BoardItem) => Number(x.type === "matter" ? x.sessions.some((s) => s.state === "running") : x.type === "task" && x.task.status === "running");
  col.me.sort((a, b) => troubled(b) - troubled(a) || asked(a) - asked(b)); // the longest waiting first
  col.doing.sort((a, b) => running(b) - running(a) || b.at - a.at);
  col.waiting.sort((a, b) => b.at - a.at);
  col.done.sort((a, b) => b.at - a.at);
  col.done = col.done.slice(0, DONE_MAX);
  return col;
}

// ---- telling me -------------------------------------------------------------------------------------------

/** Something new that waits for me: one notification per round, however many (board-run.ts, Notifier.swift). */
export interface Ask { id: string; title: string; text: string }

/**
 * What waits for me on the matters. An id stands for one thing to tell me: an answer that failed is another.
 * A question I ever put off is not among them, now or once it is back: I have seen it, whether or not I
 * was told of it before (a reading was under way, the menu bar app was closed). One that has come to ask
 * something else since is as if never put off (board-read.ts applyUpdate).
 */
export function asks(db: Database, miscGroups: string[]): Ask[] {
  return openMatters(db, miscGroups).flatMap((m) => [
    ...questionsOf(db, m, ["open", "failed"]).filter((q) => q.stalled === 1 && (q.status === "failed" || q.later_until === null)).map((q) => (q.status === "failed"
      ? { id: `${q.id}:failed:${q.tries}`, title: m.title, text: q.tries > 0 ? t(`不确定你的答案发到没有：${q.answer}`, `Your answer may not have arrived: ${q.answer}`) : t(`你的答案没发出去：${q.answer}`, `Your answer did not go out: ${q.answer}`) }
      : { id: q.id, title: m.title, text: q.question })),
    ...m.sessions.filter((s) => s.state === "waiting").map((s) => ({ id: `${s.id}:${s.turn}`, title: m.title, text: t("会话在等你回答", "The session is waiting for your answer") })),
  ]);
}

// ---- my answers -------------------------------------------------------------------------------------------

/** The action does not fit the question's state any more (it went out, the conversation answered it). */
export class BoardConflict extends Error {}

function change(db: Database, id: string, from: string[], set: Partial<BoardQuestionRow>, now: number, late: string): void {
  const cols = Object.keys(set) as Array<keyof BoardQuestionRow>; // names from this file only
  const changed = db.prepare(`UPDATE board_questions SET ${cols.map((c) => `${c} = ?`).join(", ")}, updated_at = ? WHERE id = ? AND status IN (SELECT value FROM json_each(?))`)
    .run(...cols.map((c) => set[c] ?? null), now, id, JSON.stringify(from)).changes;
  if (!changed) throw new BoardConflict(late);
}

export const getQuestion = (db: Database, id: string) => db.prepare("SELECT * FROM board_questions WHERE id = ?").get(id) as BoardQuestionRow | null;

const isAnswered = () => t("这个问题已经有答案了", "This question has been answered already");

/** I picked an answer or wrote one: it goes to the session once UNDO_MS is over. */
export function answerQuestion(db: Database, id: string, answer: string, now = Date.now()): void {
  const q = getQuestion(db, id);
  if (!q) throw new BoardConflict(t("没有这个问题", "No such question"));
  change(db, id, ["open", "failed"], { status: "answered", suggested: optionsOf(q)[0] ?? null, answer, answered_at: now, send_at: now + UNDO_MS, hold: null, error: null }, now, isAnswered());
}

/**
 * Take it back: until it is being sent, or when it failed, to choose again. Not one in line that was tried
 * before (a restart while sending): it may be in the session already, and a card that says it was taken back would be wrong.
 */
export function undoAnswer(db: Database, id: string, now = Date.now()): void {
  const q = getQuestion(db, id);
  if (q?.status === "answered" && q.tries > 0 && q.send_at! <= now) throw new BoardConflict(t("上次可能已经发到会话了，撤不回来", "It may have reached the session already"));
  change(db, id, ["answered", "failed"], { status: "open", answer: null, answered_at: null, send_at: null, hold: null, error: null }, now,
    t("已经发给会话了，撤不回来", "It has gone to the session already"));
}

/** Send an answer that failed again, now. */
export function retryAnswer(db: Database, id: string, now = Date.now()): void {
  change(db, id, ["failed"], { status: "answered", send_at: now, hold: null, error: null }, now, t("它没有在等重发", "It is not waiting to be sent again"));
}

/** Off the board, the session not told. */
export function dropQuestion(db: Database, id: string, now = Date.now()): void {
  change(db, id, ["open", "failed"], { status: "dropped" }, now, isAnswered());
}

/** The hour a question put off comes back, here: not midnight, when someone still at work would get it straight back. */
const LATER_HOUR = 5;

/** The next time it is LATER_HOUR o'clock here. */
export function nextMorning(now: number): number {
  const d = new Date(now);
  d.setHours(LATER_HOUR, 0, 0, 0);
  if (d.getTime() <= now) d.setDate(d.getDate() + 1);
  return d.getTime();
}

/**
 * 「晚点再说」: off the board until the next morning, the session not told. It stays open: readings go on
 * showing it to the model, so an answer I give in the session closes it and it never comes back.
 */
export function putOff(db: Database, id: string, now = Date.now()): void {
  change(db, id, ["open"], { later_until: nextMorning(now) }, now, isAnswered());
}

/** Have a question I put off back on the board now. */
export function bringBack(db: Database, id: string, now = Date.now()): void {
  change(db, id, ["open"], { later_until: now }, now, isAnswered());
}

/** How a message from the board names its question: how the board finds it again in the session (sendAnswers, board-t3.ts). */
export const answerMark = (id: string) => `Sidekick 看板 ${id}`;
const words = (s: string) => s.replace(/\s+/g, " ").trim();
/**
 * The question this message in the session answers, as the ledger holds its answer: the whole message, as
 * this program would send it. Anyone could write the mark, and an earlier answer to the same question
 * carries it too. Null when it is no such message. Which question matters: a session gets an answer for
 * each thing it asked, and one that arrived says nothing of another (sendAnswers).
 */
export function answeredQuestion(db: Database, session: string, text: string): string | null {
  const id = /Sidekick 看板 (q_[a-z0-9]+)）\s*$/.exec(text)?.[1];
  const q = id ? getQuestion(db, id) : null;
  return q && q.session === session && q.answer !== null && words(text) === words(answerMessage(q)) ? q.id : null;
}

/** Fill a template's {{NAMES}} in one pass, so text that itself holds a {{NAME}} stays as it is. */
export const fill = (template: string, values: Record<string, string>) => template.replace(/\{\{([A-Z]+)\}\}/g, (whole, name: string) => values[name] ?? whole);

/** What the session gets (templates/board-answer.md): that it is from the board, its question, my answer. */
export function answerMessage(q: Pick<BoardQuestionRow, "id" | "question" | "quote" | "answer">): string {
  return fill(answerTemplate, { QUESTION: words(q.question), QUOTE: words(q.quote), ANSWER: q.answer ?? "", MARK: answerMark(q.id) }).trim();
}

/** After a restart: an answer caught while being sent goes back in line. It counts as tried, so sendAnswers looks before it sends. */
export function recoverSends(db: Database, now = Date.now()): number {
  return db.prepare("UPDATE board_questions SET status = 'answered', updated_at = ? WHERE status = 'sending'").run(now).changes;
}

/**
 * Send the answers whose time to be taken back is over. One stays in line (`hold`) while its source is
 * closed, and while the session waits on a question tool: that would take it as the answer to something
 * else. A running session is no reason to wait: the source queues it as the next turn.
 *
 * An answer tried before may have arrived without this program learning of it (a restart, a timeout), so
 * the session's messages are searched for it before another try. A message queued behind a running
 * turn shows up only when its own turn starts (seen with T3 0.1.18), so that search waits until the session stops.
 */
export async function sendAnswers(db: Database, source: BoardSource, clock: () => number = Date.now): Promise<{ sent: number; failed: number; held: number }> {
  const out = { sent: 0, failed: 0, held: 0 };
  const due = db.prepare("SELECT * FROM board_questions WHERE status = 'answered' AND send_at <= ? ORDER BY answered_at, rowid").all(clock()) as BoardQuestionRow[];
  if (!due.length) return out;
  const hold = (q: BoardQuestionRow, why: "down" | "waiting" | "running") => {
    out.held += 1;
    if (q.hold !== why) db.prepare("UPDATE board_questions SET hold = ?, updated_at = ? WHERE id = ? AND status = 'answered'").run(why, clock(), q.id);
  };
  const sent = (q: BoardQuestionRow) => {
    out.sent += 1;
    db.prepare("UPDATE board_questions SET status = 'sent', sent_at = ?, hold = NULL, error = NULL, updated_at = ? WHERE id = ?").run(clock(), clock(), q.id);
  };
  const fail = (q: BoardQuestionRow, error: string) => { // one taken back meanwhile stays taken back
    out.failed += db.prepare("UPDATE board_questions SET status = 'failed', error = ?, hold = NULL, updated_at = ? WHERE id = ? AND status IN ('answered', 'sending') AND answer = ?")
      .run(clip(error, 300), clock(), q.id, q.answer).changes;
  };
  const listed = await source.list();
  if (listed) keepSessions(db, source.name, listed, clock());
  for (const q of due) {
    const s = listed?.find((x) => x.id === q.session);
    if (!listed) hold(q, "down");
    else if (!s) fail(q, t("会话已经归档或删除了", "The session is archived or deleted"));
    else if (s.state === "waiting") hold(q, "waiting");
    else {
      if (q.tries > 0) {
        if (s.state === "running") { hold(q, "running"); continue; }
        const said = await source.messages(q.session).catch(() => null); // not made out: no telling either
        if (!said) { hold(q, "down"); continue; }
        if (said.some((m) => m.who !== "session" && answeredQuestion(db, q.session, m.text) === q.id)) { sent(q); continue; }
      }
      // Taken here, in one step: an undo that came meanwhile wins, and a restart from now on finds it marked.
      const taken = db.prepare("UPDATE board_questions SET status = 'sending', tries = tries + 1, hold = NULL, updated_at = ? WHERE id = ? AND status = 'answered' AND answer = ? AND send_at <= ?")
        .run(clock(), q.id, q.answer, clock()).changes;
      if (!taken) continue;
      const r = await source.send(q.session, answerMessage(q));
      if (r.ok) sent(q);
      else if (r.down) {
        db.prepare("UPDATE board_questions SET status = 'answered', tries = tries - 1 WHERE id = ?").run(q.id);
        hold(q, "down");
      } else fail(q, r.error);
    }
  }
  return out;
}

/** A new question from a reading (board-read.ts). */
export function addQuestion(db: Database, q: Pick<BoardQuestionRow, "session" | "question" | "kind" | "quote" | "due" | "asked_at"> & { options: string[]; stalled: boolean }, now = Date.now()): string {
  const id = newId("q");
  db.prepare(`INSERT INTO board_questions (id, session, question, options, kind, stalled, quote, due, asked_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, q.session, q.question, JSON.stringify(q.options), q.kind, q.stalled ? 1 : 0, q.quote, q.due, q.asked_at, now, now);
  return id;
}
