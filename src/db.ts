// The ledger. All state lives here, not in any session (plan §3): swap the model, restart the
// daemon, come back tomorrow, and the same ledger gives the same answer.

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

export type TaskStatus =
  | "queued" | "running" | "needs_approval" | "needs_me" | "paused"
  | "done" | "closed" | "failed" | "cancelled";

export const OPEN_STATUSES: TaskStatus[] = ["queued", "running", "needs_approval", "needs_me", "paused"];

export interface EventRow {
  id: number;
  source: string;
  kind: string;
  dedupe_key: string;
  channel: string | null;
  channel_name: string | null;
  ts: string | null;
  thread_ts: string | null;
  user_id: string | null;
  user_name: string | null;
  text: string | null;
  received_at: number;
  task_id: string | null;
  /** When a Claude desktop session took it through `sidekick wait` (desk.ts), instead of a task. */
  delivered_at: number | null;
  /**
   * The waiter that took it ("inbox", "thread:<channel>:<ts>"); "triage:<id>" when it went to the T3
   * triage thread (t3_triage row id, t3.ts); "skipped" when a rule left it out; "before-claim" for a reply
   * older than its thread's claim; "mine" for my own message (kind "mine").
   */
  delivered_to: string | null;
  /**
   * Kind "mine" only: the user ids my message is addressed to, comma-separated, or ANYONE
   * (slack.ts pickThreadMessages).
   */
  addressed: string | null;
  /** When a session said it will answer this message (`sidekick ack`): the pickup reaction goes on (pickup.ts). */
  acked_at: number | null;
  /** When the pickup reaction was tried on it (pickup.ts), whether or not it went through. */
  reacted_at: number | null;
  /**
   * Handler t3: the T3 thread it was handed to, once that went through (t3.ts): straight to the
   * conversation's thread, or as the triage thread decided. Null when it went nowhere ("skip").
   */
  t3_thread: string | null;
}

/** In `addressed`: my message opens the thread (alone or with the ones I sent right after it), so any reply answers me. */
export const ANYONE = "*";

/**
 * A Claude desktop session waiting on `sidekick wait` (desk.ts): the inbox, or one thread it claimed.
 * The claim outlives the wait process by desk.ts CLAIM_TTL_MS, so the session can work between waits.
 */
export interface WaiterRow {
  /** "inbox", or "thread:<channel>:<thread ts>". */
  key: string;
  channel: string | null;
  thread_ts: string | null;
  /** Every reply in the thread wakes the session, not only DMs, @me and replies to me (desk.ts take). */
  all_replies: number;
  /** The waiting `sidekick wait`; 0 (t3.ts T3_PID) for a thread handed to T3 Code, held by the daemon. */
  pid: number | null;
  /** The thread is read from this Slack ts on (slack.ts collectWatched moves it on). */
  since_ts: string | null;
  created_at: number;
  seen_at: number;
}

/** The T3 Code thread a Slack conversation went to (handler t3, t3.ts). */
export interface T3ThreadRow {
  /** "thread:<channel>:<thread ts>", or "dm:<channel>" for a DM's main view. */
  conversation: string;
  thread_id: string;
  created_at: number;
  /** The last time a message of the conversation went to the thread. */
  sent_at: number;
}

/** A new Slack conversation handed to the T3 triage thread, and what became of it (handler t3, t3.ts). */
export interface T3TriageRow {
  id: number;
  /** As in t3_threads. Its messages are the events delivered to "triage:<id>". */
  conversation: string;
  /** The triage thread it went to: only that thread decides it (`sidekick route`). */
  triage_thread: string;
  /** The archived T3 thread that had the conversation before, if any: a new thread is told of it. */
  previous: string | null;
  sent_at: number;
  /** "to" (target, an open thread), "new", "skip", or "timeout" (no decision in time: a new thread). Null until then. */
  decision: string | null;
  target: string | null;
  /** The triage thread's evidence for "to", the threads it compared for "new", or why "skip" needs no answer. */
  reason: string | null;
  decided_at: number | null;
  /** When the daemon carried the decision out. */
  done_at: number | null;
}

/** `sidekick feedback`: where I say a conversation should have gone, or what went wrong (handler t3, t3.ts). */
export interface FeedbackRow {
  id: number;
  created_at: number;
  /** As in t3_threads. */
  conversation: string;
  /** The message the link names, if the ledger has it. */
  event_id: number | null;
  /** The T3 thread it had gone to (events.t3_thread, else the conversation's thread then). */
  went_to: string | null;
  /** A T3 thread id, "new", "skip", or null when the note is about something else. */
  expected: string | null;
  note: string;
  /** When the conversation moved to the expected thread. */
  moved_at: number | null;
  /** The T3 thread that ran the command (T3CODE_THREAD_ID). */
  by_thread: string | null;
}

/**
 * A Linear agent session event the relay delivered (linear.ts): kept here before it is acked, so the
 * relay may drop it, and handled from here (at once, and again each tick until it is done).
 */
export interface LinearEventRow {
  id: number;
  /** "<session id>:<activity id>" (adr/0005 实测 4): a redelivery, whatever its delivery id, is the same row. */
  dedupe_key: string;
  /** The relay's id for it (Linear-Delivery), which the ack names. */
  bell_id: string;
  /** "created" or "prompted". */
  action: string;
  session_id: string;
  /** The prompt activity: the delegation, the @mention, a follow-up, or a stop. */
  activity_id: string | null;
  activity_user_id: string | null;
  /** "stop" when I stopped the session in Linear. */
  signal: string | null;
  issue_id: string | null;
  creator_id: string | null;
  comment_id: string | null;
  /** When the relay got it from Linear. */
  received_at: number;
  kept_at: number;
  /** When sidekick first answered it in Linear (a thought, or a refusal), so a retry does not answer twice. */
  answered_at: number | null;
  done_at: number | null;
  /** What became of it: started, sent, stopped, refused, ignored, skipped, failed. */
  outcome: string | null;
  /** The T3 thread it went to. */
  thread_id: string | null;
  tries: number;
  /** When its tries started failing (linear.ts GIVE_UP_MS). */
  failing_since: number | null;
  /** Why the last try did not finish. */
  error: string | null;
  /** For the panel's list (linear.ts handle): the issue, as read when the event was handled. */
  issue_key: string | null;
  issue_title: string | null;
  issue_url: string | null;
  /** Who asked: the prompt's author, else the session's creator. */
  user_name: string | null;
}

/**
 * The board (board.ts): a work session as its source last listed it, and what the last reading of it
 * found (board-read.ts).
 */
export interface BoardSessionRow {
  id: string;
  /** Which adapter it came from (board.ts BoardSource); "t3" is the only one. */
  source: string;
  title: string;
  /** The group it is in at the source, if any: sessions of one group are one card. */
  group_id: string | null;
  group_name: string | null;
  /** running, stopped, failed, or waiting (for an answer only its own app can take). */
  state: string;
  /** Its latest turn: a new value means something was said since. */
  turn: string | null;
  link: string | null;
  updated_at: number | null;
  settled_at: number | null;
  snoozed: number;
  /** The source no longer lists it (archived, deleted): kept for the answers already given, not shown. */
  gone: number;
  /** The last turn read, and when. */
  read_turn: string | null;
  read_at: number | null;
  /** Where the matter stands in a sentence, whom it waits for (JSON [{who, what}]), what comes next by itself. */
  summary: string | null;
  waiting: string | null;
  next: string | null;
}

/** A question a session asked me (board-read.ts), my answer, and its way back to the session (board.ts). */
export interface BoardQuestionRow {
  id: string;
  session: string;
  question: string;
  /** JSON array: the first is what the session suggests. */
  options: string;
  kind: string;
  /** 0: asked in passing, nothing waits for it, so it does not count as waiting for me. */
  stalled: number;
  /** The session's own words, found in what it said. */
  quote: string;
  due: string | null;
  /** When it was asked, or first seen; null when a first reading could not tell. */
  asked_at: number | null;
  created_at: number;
  updated_at: number;
  /**
   * open; answered (goes out at send_at); sending; sent; failed (error says why, I can retry);
   * closed (the conversation answered it: closed_why, evidence); dropped (I took it off the board).
   */
  status: string;
  closed_why: string | null;
  evidence: string | null;
  /** What the session suggested when I answered, and what I chose: kept to compare them later. */
  suggested: string | null;
  answer: string | null;
  answered_at: number | null;
  send_at: number | null;
  sent_at: number | null;
  tries: number;
  /** Why it has not gone yet: down (T3 is closed), waiting (the session waits for another answer), running (making sure the last try did not go through). */
  hold: string | null;
  error: string | null;
  /**
   * 「晚点再说」: off the board until then, still open (board.ts putOff). Null: never put off. Once set it
   * stays set, as its coming back is no news to me (board.ts asks), unless the question comes to ask
   * something else: that one I have not put off (board-read.ts applyUpdate).
   */
  later_until: number | null;
}

/** One reading of sessions by the model (board-read.ts), for `sidekick doctor`. */
export interface BoardReadRow {
  id: number;
  at: number;
  ms: number;
  card: string;
  calls: number;
  cost_usd: number;
  error: string | null;
}

export interface TaskRow {
  id: string;
  source: string;
  kind: string;
  title: string;
  status: TaskStatus;
  event_id: number | null;
  session_id: string | null;
  /** Text appended to the next run (approval results, my feedback). Cleared when consumed. */
  next_prompt: string | null;
  outcome: string | null;
  summary: string | null;
  attempts: number;
  created_at: number;
  updated_at: number;
  /** Last status I was notified about, so each needs_me / failed is announced once. */
  notified_status: string | null;
  /**
   * When I took its session into the Claude desktop app (queries.ts continueInClaude). That session is
   * mine from then on: the task's next run starts a session of its own instead of resuming it.
   */
  handed_off_at: number | null;
  /** Off-hours Slack work waits until then (intake.ts, settings workHours); null: runs when its turn comes. */
  not_before: number | null;
  /** The tools its session was given (handle.ts ToolSet); null: a session from before tool sets, given everything. */
  tool_set: string | null;
  /** When I muted its thread (queries.ts mute): new messages there are kept with it, never worked on. */
  muted_at: number | null;
}

export interface RunRow {
  id: string;
  task_id: string | null;
  /** Kind of run ("agent"). */
  stage: string;
  session_id: string | null;
  pid: number | null;
  started_at: number;
  ended_at: number | null;
  exit_code: number | null;
  cost_usd: number | null;
  turns: number | null;
  log_path: string | null;
  error: string | null;
}

export interface ApprovalRow {
  id: string;
  task_id: string;
  run_id: string | null;
  kind: "tool" | "outbound";
  /** Same tool + same input → same key; used to auto-allow on resume and to dedupe retries. */
  key: string;
  payload: string;
  status: "pending" | "approved" | "denied" | "executed" | "failed";
  decision_note: string | null;
  created_at: number;
  decided_at: number | null;
  /** "inline" when the waiting run got the answer itself; "requeued" / "executed: …" once the daemon acted on it. */
  result: string | null;
  notified: number;
}

export function openDb(stateDir: string): Database {
  mkdirSync(stateDir, { recursive: true });
  const db = new Database(join(stateDir, "sidekick.db"));
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;

    CREATE TABLE IF NOT EXISTS events (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      source          TEXT NOT NULL,
      kind            TEXT NOT NULL,
      dedupe_key      TEXT NOT NULL UNIQUE,
      channel         TEXT,
      channel_name    TEXT,
      ts              TEXT,
      thread_ts       TEXT,
      user_id         TEXT,
      user_name       TEXT,
      text            TEXT,
      received_at     INTEGER NOT NULL,
      task_id         TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_events_task ON events(task_id, received_at);

    CREATE TABLE IF NOT EXISTS tasks (
      id          TEXT PRIMARY KEY,
      source      TEXT NOT NULL,
      kind        TEXT NOT NULL,
      title       TEXT NOT NULL,
      status      TEXT NOT NULL,
      event_id    INTEGER,
      session_id  TEXT,
      next_prompt TEXT,
      outcome     TEXT,
      summary     TEXT,
      attempts    INTEGER NOT NULL DEFAULT 0,
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL,
      notified_status TEXT,
      handed_off_at INTEGER,
      not_before  INTEGER,
      tool_set    TEXT,
      muted_at    INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, updated_at);

    CREATE TABLE IF NOT EXISTS runs (
      id          TEXT PRIMARY KEY,
      task_id     TEXT,
      stage       TEXT NOT NULL,
      session_id  TEXT,
      pid         INTEGER,
      started_at  INTEGER NOT NULL,
      ended_at    INTEGER,
      exit_code   INTEGER,
      cost_usd    REAL,
      turns       INTEGER,
      log_path    TEXT,
      error       TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_runs_task ON runs(task_id, started_at);

    CREATE TABLE IF NOT EXISTS approvals (
      id            TEXT PRIMARY KEY,
      task_id       TEXT NOT NULL,
      run_id        TEXT,
      kind          TEXT NOT NULL,
      key           TEXT NOT NULL,
      payload       TEXT NOT NULL,
      status        TEXT NOT NULL DEFAULT 'pending',
      decision_note TEXT,
      created_at    INTEGER NOT NULL,
      decided_at    INTEGER,
      result        TEXT,
      notified      INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status, created_at);
    CREATE INDEX IF NOT EXISTS idx_approvals_key ON approvals(task_id, key);

    CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);

    CREATE TABLE IF NOT EXISTS waiters (
      key         TEXT PRIMARY KEY,
      channel     TEXT,
      thread_ts   TEXT,
      all_replies INTEGER NOT NULL DEFAULT 0,
      pid         INTEGER,
      since_ts    TEXT,
      created_at  INTEGER NOT NULL,
      seen_at     INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS t3_threads (
      conversation TEXT PRIMARY KEY,
      thread_id    TEXT NOT NULL,
      created_at   INTEGER NOT NULL,
      sent_at      INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS t3_triage (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation  TEXT NOT NULL,
      triage_thread TEXT NOT NULL,
      previous      TEXT,
      sent_at       INTEGER NOT NULL,
      decision      TEXT,
      target        TEXT,
      reason        TEXT,
      decided_at    INTEGER,
      done_at       INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_t3_triage_open ON t3_triage(done_at, conversation);

    CREATE TABLE IF NOT EXISTS feedback (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at   INTEGER NOT NULL,
      conversation TEXT NOT NULL,
      event_id     INTEGER,
      went_to      TEXT,
      expected     TEXT,
      note         TEXT NOT NULL,
      moved_at     INTEGER,
      by_thread    TEXT
    );

    CREATE TABLE IF NOT EXISTS proposals (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at   INTEGER NOT NULL,
      channel      TEXT NOT NULL,
      thread_ts    TEXT,
      about        TEXT,
      kind         TEXT,
      text         TEXT NOT NULL,
      alternatives TEXT,
      commits      TEXT,
      mode         TEXT NOT NULL,
      outcome      TEXT,
      similarity   REAL,
      base         INTEGER,
      final_text   TEXT,
      tried_at     INTEGER,
      settled_at   INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_proposals_open ON proposals(settled_at, created_at);

    CREATE TABLE IF NOT EXISTS linear_events (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      dedupe_key       TEXT NOT NULL UNIQUE,
      bell_id          TEXT NOT NULL,
      action           TEXT NOT NULL,
      session_id       TEXT NOT NULL,
      activity_id      TEXT,
      activity_user_id TEXT,
      signal           TEXT,
      issue_id         TEXT,
      creator_id       TEXT,
      comment_id       TEXT,
      received_at      INTEGER NOT NULL,
      kept_at          INTEGER NOT NULL,
      answered_at      INTEGER,
      done_at          INTEGER,
      outcome          TEXT,
      thread_id        TEXT,
      tries            INTEGER NOT NULL DEFAULT 0,
      failing_since    INTEGER,
      error            TEXT,
      issue_key        TEXT,
      issue_title      TEXT,
      issue_url        TEXT,
      user_name        TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_linear_events_open ON linear_events(done_at, id);
    CREATE INDEX IF NOT EXISTS idx_linear_events_session ON linear_events(session_id, id);

    CREATE TABLE IF NOT EXISTS board_sessions (
      id         TEXT PRIMARY KEY,
      source     TEXT NOT NULL,
      title      TEXT NOT NULL,
      group_id   TEXT,
      group_name TEXT,
      state      TEXT NOT NULL,
      turn       TEXT,
      link       TEXT,
      updated_at INTEGER,
      settled_at INTEGER,
      snoozed    INTEGER NOT NULL DEFAULT 0,
      gone       INTEGER NOT NULL DEFAULT 0,
      read_turn  TEXT,
      read_at    INTEGER,
      summary    TEXT,
      waiting    TEXT,
      next       TEXT
    );

    CREATE TABLE IF NOT EXISTS board_questions (
      id          TEXT PRIMARY KEY,
      session     TEXT NOT NULL,
      question    TEXT NOT NULL,
      options     TEXT NOT NULL,
      kind        TEXT NOT NULL,
      stalled     INTEGER NOT NULL,
      quote       TEXT NOT NULL,
      due         TEXT,
      asked_at    INTEGER,
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL,
      status      TEXT NOT NULL DEFAULT 'open',
      closed_why  TEXT,
      evidence    TEXT,
      suggested   TEXT,
      answer      TEXT,
      answered_at INTEGER,
      send_at     INTEGER,
      sent_at     INTEGER,
      tries       INTEGER NOT NULL DEFAULT 0,
      hold        TEXT,
      error       TEXT,
      later_until INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_board_questions_status ON board_questions(status, session);

    CREATE TABLE IF NOT EXISTS board_reads (
      id       INTEGER PRIMARY KEY AUTOINCREMENT,
      at       INTEGER NOT NULL,
      ms       INTEGER NOT NULL,
      card     TEXT NOT NULL,
      calls    INTEGER NOT NULL,
      cost_usd REAL NOT NULL,
      error    TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_board_reads_card ON board_reads(card, id);
  `);
  const eventColumns = (db.prepare("PRAGMA table_info(events)").all() as Array<{ name: string }>).map((c) => c.name);
  if (!eventColumns.includes("delivered_at")) db.exec("ALTER TABLE events ADD COLUMN delivered_at INTEGER");
  if (!eventColumns.includes("delivered_to")) db.exec("ALTER TABLE events ADD COLUMN delivered_to TEXT");
  if (!eventColumns.includes("addressed")) db.exec("ALTER TABLE events ADD COLUMN addressed TEXT");
  if (!eventColumns.includes("reacted_at")) db.exec("ALTER TABLE events ADD COLUMN reacted_at INTEGER");
  if (!eventColumns.includes("acked_at")) db.exec("ALTER TABLE events ADD COLUMN acked_at INTEGER");
  if (!eventColumns.includes("t3_thread")) db.exec("ALTER TABLE events ADD COLUMN t3_thread TEXT");
  // Columns added after the first release: CREATE TABLE IF NOT EXISTS leaves an older ledger without them.
  const taskColumns = (db.prepare("PRAGMA table_info(tasks)").all() as Array<{ name: string }>).map((c) => c.name);
  for (const col of ["handed_off_at", "not_before", "muted_at"]) {
    if (!taskColumns.includes(col)) db.exec(`ALTER TABLE tasks ADD COLUMN ${col} INTEGER`);
  }
  if (!taskColumns.includes("tool_set")) db.exec("ALTER TABLE tasks ADD COLUMN tool_set TEXT");
  const linearColumns = (db.prepare("PRAGMA table_info(linear_events)").all() as Array<{ name: string }>).map((c) => c.name);
  for (const col of ["issue_key", "issue_title", "issue_url", "user_name"]) {
    if (!linearColumns.includes(col)) db.exec(`ALTER TABLE linear_events ADD COLUMN ${col} TEXT`);
  }
  const questionColumns = (db.prepare("PRAGMA table_info(board_questions)").all() as Array<{ name: string }>).map((c) => c.name);
  if (!questionColumns.includes("later_until")) db.exec("ALTER TABLE board_questions ADD COLUMN later_until INTEGER");
  return db;
}

export function getMeta(db: Database, k: string): string | null {
  return (db.prepare("SELECT v FROM meta WHERE k = ?").get(k) as { v: string } | null)?.v ?? null;
}

export function setMeta(db: Database, k: string, v: string): void {
  db.prepare("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(k, v);
}

export function setTaskStatus(db: Database, id: string, status: TaskStatus, extra: Partial<Pick<TaskRow, "outcome" | "summary" | "next_prompt" | "session_id" | "handed_off_at" | "not_before">> = {}): void {
  const sets = ["status = ?", "updated_at = ?"];
  const args: unknown[] = [status, Date.now()];
  for (const [k, v] of Object.entries(extra)) {
    sets.push(`${k} = ?`);
    args.push(v);
  }
  db.prepare(`UPDATE tasks SET ${sets.join(", ")} WHERE id = ?`).run(...(args as never[]), id);
}

export function getTask(db: Database, id: string): TaskRow | null {
  return db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as TaskRow | null;
}
