// Reading sessions for the board (board.ts, plan §5「看板」): a model goes through what was said since the
// last reading and says which of the known questions got an answer, which changed, and what is new
// (templates/board.md).
//
// What a session holds is not to be trusted, and neither is what a model makes of it. The conversation
// goes in as marked text, the model has no tools, and nothing it says is taken without the words it
// quotes being there: no new question, no question closed, without a quote found in what it was shown.

import type { Database } from "bun:sqlite";
import promptTemplate from "../templates/board.md" with { type: "text" };
import { addQuestion, type BoardMessage, type BoardSource, fill, lastRead, type Matter, openMatters, questionsOf, waitingOf } from "./board.ts";
import type { BoardQuestionRow, BoardSessionRow } from "./db.ts";
import { oneShot, OneShotError } from "./runner.ts";
import { clip, extractJson, log } from "./util.ts";

/**
 * Sonnet: Haiku, on the same conversations, did not tell a matter waiting for me from a remark in
 * passing, and left answered questions open (2026-12-28).
 */
export const BOARD_MODEL = "claude-sonnet-5-6";
/** A session is read once it has stopped and been quiet this long, so a talk going back and forth is read once. */
export const QUIET_MS = 2 * 60_000;
/** After a reading that failed, the matter waits this long. */
export const RETRY_MS = 10 * 60_000;
/** Matters read at once. */
const AT_ONCE = 3;
const CALL_TIMEOUT_MS = 5 * 60_000;
const SYSTEM = "你从工作会话里提取待决定事项，只输出 JSON。";

/** Characters one call is shown, in whole turns; more is read in several. */
const CHUNK = 18_000;
/** A session never read before: only its latest turns, this many and this long. */
const FIRST_TURNS = 10;
const FIRST_CHARS = 30_000;
const CLIP: Record<BoardMessage["who"], number> = { me: 1500, relayed: 700, session: 4000 };

/** Asks the model; tests pass a fake. */
export type AskModel = (prompt: string) => Promise<{ text: string; costUsd: number }>;
export const askModel: AskModel = (prompt) => oneShot({ model: BOARD_MODEL, system: SYSTEM, prompt, timeoutMs: CALL_TIMEOUT_MS });

// ---- what the model is shown ------------------------------------------------------------------------------

interface Said { session: BoardSessionRow; who: BoardMessage["who"]; turn: string | null; text: string }

/** A long message keeps its start and, more of it, its end: what a session asks comes last. */
export function clipMiddle(text: string, n: number): string {
  const s = text.trim();
  return s.length <= n ? s : `${s.slice(0, Math.floor((n * 2) / 5))}\n…（中间略）…\n${s.slice(-Math.floor((n * 3) / 5))}`;
}

/** What was said in a session after the turn read last, up to the turn it stopped at; `first` when none was read (or it is too far back). */
export function newlySaid(session: BoardSessionRow, messages: BoardMessage[]): { said: Said[]; first: boolean } {
  // A turn that began since the session was listed is left for the next reading.
  const end = messages.findLastIndex((m) => m.turn === session.turn);
  const all = (end < 0 ? messages : messages.slice(0, end + 1)).map((m): Said => ({ session, who: m.who, turn: m.turn, text: clipMiddle(m.text, CLIP[m.who]) }));
  const read = session.read_turn === null ? -1 : all.findLastIndex((x) => x.turn === session.read_turn);
  if (read >= 0) return { said: all.slice(read + 1), first: false };
  let from = all.length;
  let turns = 0;
  let chars = 0;
  while (from > 0) {
    const x = all[from - 1]!;
    if ((x.who === "session" && turns === FIRST_TURNS) || chars + x.text.length > FIRST_CHARS) break;
    turns += Number(x.who === "session");
    chars += x.text.length;
    from -= 1;
  }
  return { said: all.slice(from), first: true };
}

/** Cut into what one call is shown, never inside a turn, so each call leaves a turn everything up to which was read. */
export function chunks(said: Said[], max = CHUNK): Said[][] {
  const turns: Said[][] = [];
  for (const x of said) {
    const last = turns.at(-1);
    if (last && last[0]!.session.id === x.session.id && last[0]!.turn === x.turn) last.push(x);
    else turns.push([x]);
  }
  const size = (xs: Said[]) => xs.reduce((n, x) => n + x.text.length, 0);
  const out: Said[][] = [];
  for (const turn of turns) {
    const last = out.at(-1);
    if (last && size(last) + size(turn) <= max) last.push(...turn);
    else out.push([...turn]);
  }
  return out;
}

const WHO = { me: "我", relayed: "转来的消息", session: "会话" } as const;
/** What a session holds must not end its own turn or pass for another's. */
const inert = (s: string) => s.replace(/<(?=\/?turn\b)/gi, "‹");

/** The sessions in one call by the short names it is shown (s1, s2, …): two may say the same sentence, and an answer must reach the one that asked. */
const sessionNames = (chunk: Said[]) => new Map([...new Set(chunk.map((x) => x.session.id))].map((id, i) => [id, `s${i + 1}`]));

function turnText(x: Said, name: string | null): string {
  return `<turn who="${WHO[x.who]}"${name ? ` session="${name}" title="${x.session.title.replace(/["<>\n]/g, " ").slice(0, 24)}"` : ""}>\n${inert(x.text)}\n</turn>`;
}

const pad2 = (n: number) => String(n).padStart(2, "0");
const nowText = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())} 周${"日一二三四五六"[d.getDay()]}`;
};

const none = "（没有）";
const oneLine = (s: string) => inert(s.replace(/\s+/g, " "));

function buildPrompt(m: Matter, chunk: Said[], known: BoardQuestionRow[], dropped: BoardQuestionRow[], now: number): string {
  const names = sessionNames(chunk);
  return fill(promptTemplate, {
    NOW: nowText(now),
    TITLE: oneLine(m.title),
    OPEN: known.map((q, i) => `- q${i + 1}｜${oneLine(q.question)}（原话：${oneLine(q.quote).slice(0, 160)}）`).join("\n") || none,
    WAITING: waitingOf(lastRead(m)).map((w) => `- ${oneLine(w.who)}：${oneLine(w.what)}`).join("\n") || none,
    DROPPED: dropped.length ? `\n## 我说过不用管的（会话再提也不要写进 new）\n${dropped.map((q) => `- ${oneLine(q.question)}`).join("\n")}\n` : "",
    TURNS: chunk.map((x) => turnText(x, m.sessions.length > 1 ? names.get(x.session.id)! : null)).join("\n"),
  });
}

// ---- checking what it says --------------------------------------------------------------------------------

/** Text with spaces, markup and punctuation left out: a quote is compared by its words. */
export const norm = (s: string) => s.replace(/[\s*`>_#[\]（）()「」“”"':：,，。.；;、？?！!-]+/g, "");
const HEAD = 50;
/**
 * The quote as far as its words are in the text; null when they are not. A model copying a long sentence
 * may stray near its end: from HEAD characters on what is there counts, and the rest is cut off, as the
 * quote goes to the session, and shows on the card, as its own words.
 */
export function quoted(quote: string, text: string): string | null {
  const all = norm(quote);
  const there = norm(text);
  if (!all || !there.includes(all.slice(0, HEAD))) return null;
  if (there.includes(all)) return quote;
  let [good, bad] = [0, quote.length];
  while (bad - good > 1) {
    const mid = (good + bad) >> 1;
    if (there.includes(norm(quote.slice(0, mid)))) good = mid;
    else bad = mid;
  }
  return quote.slice(0, good).trimEnd();
}

/** Sentences that say outright the session waits for me. Each should have its question. */
const CUE = /要你定|等你定|你来定|由你定|要你拍板|还?等你(一句|说|点头|回|处理|确认)|你(说|回|点头|同意|确认)[^。\n]{0,16}我(就|再|才)|(你说|回)「[^」]{1,8}」/;

/** Those sentences, each with the text its question may quote: its line, or the lines under it when it only heads a list. */
export function cues(text: string): Array<{ sentence: string; around: string }> {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  return lines.flatMap((line, i) => line.startsWith(">") ? [] : line.split(/(?<=[。！？?])/).filter((s) => CUE.test(s)).map((s) => {
    const heads = norm(s).length < 14 || /[：:]$/.test(s.replace(/[* ]+$/, ""));
    return { sentence: s.trim(), around: norm(heads ? [line, ...lines.slice(i + 1, i + 7)].join(" ") : line) };
  }));
}

interface NewQuestion { question: string; options: string[]; kind: string; stalled: boolean; quote: string; session: string | null; due: string | null }
interface Update {
  closed: Array<{ id: string; why: string; evidence: string }>;
  changed: Array<{ id: string; question: string | null; options: string[] | null; stalled: boolean | null; quote: string; session: string | null; due: string | null }>;
  new: NewQuestion[];
  summary: string | null;
  waiting: Array<{ who: string; what: string }>;
  next: string | null;
}

const KINDS = ["decide", "approve", "do"];

/** Sessions write a date in many ways (2027-01-04, 01-04, 1 月 4 日): one that is a date and nothing more reads 1/4, the rest stays as written. */
export const shortDate = (s: string) => s.replace(/^(?:\d{4}\s*[-/.年]\s*)?0?(\d{1,2})\s*[-/.月]\s*0?(\d{1,2})\s*日?$/, "$1/$2");

/** The model's JSON as data: anything of the wrong shape is left out, everything has a length. */
export function parseUpdate(text: string): Update {
  const o = extractJson<Record<string, unknown>>(text, "object");
  const str = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? clip(v.replace(/\s+/g, " ").trim(), max) : null); // one line: it goes into a message and onto a card as such
  const due = (v: unknown) => { const d = str(v, 40); return d && shortDate(d); };
  const items = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => x !== null && typeof x === "object").slice(0, 30) : []);
  const options = (v: unknown) => (Array.isArray(v) ? v.flatMap((x) => str(x, 40) ?? []).slice(0, 3) : []);
  return {
    closed: items(o.closed).flatMap((x) => {
      const id = str(x.id, 10), evidence = str(x.evidence, 1000);
      return id && evidence ? [{ id, evidence, why: str(x.why, 60) ?? "" }] : [];
    }),
    changed: items(o.changed).flatMap((x) => {
      const id = str(x.id, 10), quote = str(x.quote, 1000);
      return id && quote ? [{ id, quote, session: str(x.session, 10), question: str(x.question, 200), options: options(x.options).length ? options(x.options) : null, stalled: typeof x.stalled === "boolean" ? x.stalled : null, due: due(x.due) }] : [];
    }),
    new: items(o.new).flatMap((x) => {
      const question = str(x.question, 200), quote = str(x.quote, 1000);
      // Left out, `stalled` is taken as true: better a question too many than one I never see.
      return question && quote ? [{ question, quote, session: str(x.session, 10), options: options(x.options), kind: KINDS.find((k) => String(x.kind).startsWith(k)) ?? "decide", stalled: x.stalled !== false, due: due(x.due) }] : [];
    }),
    summary: str(o.summary, 80),
    waiting: items(o.waiting).flatMap((x) => {
      const who = str(x.who, 60), what = str(x.what, 80);
      return who || what ? [{ who: who ?? "", what: what ?? "" }] : [];
    }).slice(0, 8),
    next: str(o.next, 120),
  };
}

/** Cue sentences no question covers: not one just found, nor one known before. */
function uncovered(sentences: ReturnType<typeof cues>, quotes: string[]): string[] {
  const heads = quotes.map((q) => norm(q).slice(0, HEAD)).filter(Boolean);
  return sentences.filter((c) => !heads.some((q) => c.around.includes(q) || q.includes(norm(c.sentence).slice(0, HEAD)) || c.around.includes(q.slice(0, 20)))).map((c) => c.sentence);
}

export interface Tally { calls: number; costUsd: number }

/**
 * Ask, then hold the answer against the cue sentences: when some have no question, ask once more with
 * those named, and add what that finds. An answer that cannot be read is asked for once more too.
 */
export async function askChecked(ask: AskModel, prompt: string, sentences: ReturnType<typeof cues>, known: string[], tally: Tally): Promise<Update> {
  const call = async (p: string) => {
    tally.calls += 1;
    try {
      const r = await ask(p);
      tally.costUsd += r.costUsd;
      return parseUpdate(r.text);
    } catch (e) {
      if (e instanceof OneShotError) tally.costUsd += e.costUsd;
      throw e;
    }
  };
  let u: Update;
  try {
    u = await call(prompt);
  } catch {
    return call(prompt);
  }
  const found = [...u.new, ...u.changed];
  const missed = uncovered(sentences, [...found.map((q) => q.quote), ...known]);
  if (!missed.length) return u;
  const again = `${prompt}\n\n## 再核对一次\n最后一段里这几句像是在等我，上一遍没有对应的问题。逐句看：确实在等我的，写进 new；已经有答案的、其实在等别人的，不写。上一遍已经列过的不要重复：${u.new.map((q) => q.question).join("；") || none}。\n${missed.map((s) => `- ${inert(s)}`).join("\n")}`;
  try {
    const more = await call(again);
    const same = (a: string, b: string) => norm(b).includes(norm(a).slice(0, 24));
    u.new.push(...more.new.filter((q) => !found.some((f) => (!f.session || !q.session || f.session === q.session) && (same(q.quote, f.quote) || same(f.quote, q.quote)))));
  } catch (e) {
    log(`board: checking again failed: ${String((e as Error).message ?? e).slice(0, 200)}`); // the first answer stands
  }
  return u;
}

// ---- keeping it -------------------------------------------------------------------------------------------

/** Put one reading on the ledger: only what its quotes bear out. */
export function applyUpdate(db: Database, chunk: Said[], known: BoardQuestionRow[], u: Update, o: { first: Set<string>; now: number }): { added: number; closed: number; refused: number } {
  const n = { added: 0, closed: 0, refused: 0 };
  const byId = new Map(known.map((q, i) => [`q${i + 1}`, q]));
  const names = sessionNames(chunk);
  const proves = (evidence: string) => chunk.some((x) => quoted(evidence, inert(x.text)) !== null);
  /**
   * Where a session asked this, latest first: in its own words, as neither mine nor what was passed on to
   * it is its question. When several said the same, the one the model names, and none if it names none:
   * the answer must not go to another session.
   */
  const asked = (quote: string, name: string | null) => {
    const at = chunk.flatMap((x) => { const q = x.who === "session" ? quoted(quote, inert(x.text)) : null; return q === null ? [] : [{ x, quote: q }]; });
    const named = at.filter((a) => names.get(a.x.session.id) === name);
    return named.at(-1) ?? (new Set(at.map((a) => a.x.session.id)).size === 1 ? at.at(-1)! : null);
  };
  /** When a question was asked: exactly if in the session's latest turn, else now, when it is first seen; unknown on a first reading. */
  const askedAt = (x: Said) => (x.turn === x.session.turn ? x.session.updated_at : o.first.has(x.session.id) ? null : o.now);
  db.transaction(() => {
    for (const c of u.closed) {
      const q = byId.get(c.id);
      if (!q) continue;
      if (!proves(c.evidence)) { n.refused += 1; continue; }
      // One I answered on the board meanwhile keeps my answer, which still goes out.
      n.closed += db.prepare("UPDATE board_questions SET status = 'closed', closed_why = ?, evidence = ?, updated_at = ? WHERE id = ? AND status IN ('open', 'failed')")
        .run(c.why, c.evidence, o.now, q.id).changes;
      byId.delete(c.id);
    }
    for (const c of u.changed) {
      const q = byId.get(c.id);
      if (!q) continue;
      const from = asked(c.quote, c.session ?? names.get(q.session) ?? null);
      if (!from) { n.refused += 1; continue; }
      const nowStalls = c.stalled === true && q.stalled === 0; // new to me: ask as if it were
      // What I put off (board.ts putOff) is the question as it stood: one that asks something else now is on the
      // board again, as if never put off. Better a question twice than one I do not see. Read from the row as it
      // is now, not from `q`: I may have put it off while the model was reading.
      const other = c.question !== null && c.question !== q.question;
      db.prepare(`UPDATE board_questions SET question = ?, options = ?, stalled = ?, quote = ?, due = ?, session = ?, asked_at = ?,
                    later_until = CASE WHEN ? THEN NULL ELSE later_until END, updated_at = ?
                  WHERE id = ? AND status = 'open'`)
        .run(c.question ?? q.question, c.options ? JSON.stringify(c.options) : q.options, Number(c.stalled ?? q.stalled === 1), from.quote, c.due ?? q.due, from.x.session.id,
          nowStalls ? askedAt(from.x) : q.asked_at, Number(other), o.now, q.id);
    }
    for (const q of u.new) {
      const from = asked(q.quote, q.session);
      if (!from) { n.refused += 1; continue; }
      addQuestion(db, { ...q, quote: from.quote, session: from.x.session.id, asked_at: askedAt(from.x) }, o.now);
      n.added += 1;
    }
    // Every session shown now stands where this reading says (board.ts lastRead); read up to its last turn here.
    const keep = db.prepare("UPDATE board_sessions SET read_turn = ?, read_at = ?, summary = COALESCE(?, summary), waiting = ?, next = ? WHERE id = ?");
    const upTo = new Map(chunk.map((x) => [x.session.id, x.turn]));
    for (const [id, turn] of upTo) keep.run(turn, o.now, u.summary, JSON.stringify(u.waiting), u.next, id);
  })();
  return n;
}

// ---- which, and when --------------------------------------------------------------------------------------

export interface DueMatter { matter: Matter; due: BoardSessionRow[] }

/** Matters with something new said in a session that has stopped (or failed) and been quiet for QUIET_MS. */
export function dueMatters(db: Database, miscGroups: string[], now = Date.now()): DueMatter[] {
  const last = db.prepare("SELECT at, error FROM board_reads WHERE card = ? ORDER BY id DESC LIMIT 1");
  return openMatters(db, miscGroups).flatMap((matter) => {
    const due = matter.sessions.filter((s) => (s.state === "stopped" || s.state === "failed") && s.turn !== s.read_turn && now - (s.updated_at ?? 0) >= QUIET_MS);
    if (!due.length) return [];
    const r = last.get(matter.key) as { at: number; error: string | null } | null;
    return r?.error && now - r.at < RETRY_MS ? [] : [{ matter, due }];
  });
}

/**
 * Read one matter's new conversation. False when its source could not be asked: nothing is recorded, the
 * next pass tries. Messages the source got and could not make out are a reading that failed, like a model
 * that gave no answer: the turns stay unread and it is tried again after RETRY_MS.
 */
export async function readMatter(db: Database, source: BoardSource, d: DueMatter, ask: AskModel, clock: () => number = Date.now): Promise<boolean> {
  const started = clock();
  const first = new Set<string>();
  const seen = db.prepare("UPDATE board_sessions SET read_turn = ? WHERE id = ?");
  const tally: Tally = { calls: 0, costUsd: 0 };
  let error: string | null = null;
  try {
    const said: Said[] = [];
    for (const s of d.due) {
      const messages = await source.messages(s.id);
      if (!messages) return false;
      const r = newlySaid(s, messages);
      if (r.first) first.add(s.id);
      said.push(...r.said);
      if (!r.said.length) seen.run(s.turn, s.id); // a turn that said nothing
    }
    if (!said.length) return true;
    for (const chunk of chunks(said)) {
      // Each call sees what the one before it left.
      const m: Matter = { ...d.matter, sessions: d.matter.sessions.map((s) => db.prepare("SELECT * FROM board_sessions WHERE id = ?").get(s.id) as BoardSessionRow) };
      const known = questionsOf(db, m, ["open", "failed", "answered", "sending"]);
      const lastWords = [...new Map(chunk.filter((x) => x.who === "session").map((x) => [x.session.id, x.text])).values()];
      const u = await askChecked(ask, buildPrompt(m, chunk, known, questionsOf(db, m, ["dropped"]).slice(-10), clock()), lastWords.flatMap(cues), known.map((q) => q.quote), tally);
      const n = applyUpdate(db, chunk, known, u, { first, now: clock() });
      if (n.refused) log(`board: ${n.refused} item(s) for ${d.matter.key} left out: their quotes are not what a session said, or it is not clear which`);
    }
    // A turn that failed before it said a word has none in what was read, so the last one read is not the last there is.
    for (const s of d.due) seen.run(s.turn, s.id);
  } catch (e) {
    error = String((e as Error).message ?? e).slice(0, 300);
    log(`board: reading ${d.matter.key} failed: ${error}`);
  }
  db.prepare("INSERT INTO board_reads (at, ms, card, calls, cost_usd, error) VALUES (?, ?, ?, ?, ?, ?)")
    .run(clock(), clock() - started, d.matter.key, tally.calls, tally.costUsd, error);
  return true;
}

/** Read every matter that is due, a few at a time. Returns how many. */
export async function readDue(db: Database, source: BoardSource, miscGroups: string[], ask: AskModel = askModel, clock: () => number = Date.now): Promise<number> {
  const due = dueMatters(db, miscGroups, clock());
  const line = [...due];
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, line.length) }, async () => {
    for (let d = line.shift(); d; d = line.shift()) await readMatter(db, source, d, ask, clock);
  }));
  return due.length;
}
