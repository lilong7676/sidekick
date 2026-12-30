// The board (handler t3, src/board.ts): every matter as one card, in the column that says who it waits for.
// Side by side in the window, one at a time in the popover. What sessions and the model wrote is shown as text only.

import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { api, type Approval, type BoardItem, type BoardPage, type CardQuestion, type MatterCard, type State } from "./api.ts";
import { t } from "../src/i18n.ts";
import { Banners, Composer, GettingStarted, HandoffCard, TaskCard } from "./inbox.tsx";
import { ago, Icon, openLink, useNames } from "./ui.tsx";

export type Column = "me" | "doing" | "waiting" | "done";

const DAY = 86_400_000;
/** From this many days on, the wait stands out. */
const LONG_WAIT = 3;

/** The columns fit side by side from this width on (the app's window; the popover is 440). */
function useWide(): boolean {
  const query = "(min-width: 760px)";
  const [wide, setWide] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const m = matchMedia(query);
    const on = () => setWide(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return wide;
}

const act = (id: string, what: "answer" | "undo" | "retry" | "drop" | "later" | "back", body: Record<string, unknown> = {}) =>
  api(`/api/board/questions/${id}/${what}`, { method: "POST", body });

function Question({ q, open, reload }: { q: CardQuestion; open: boolean; reload: () => void }) {
  const [saying, setSaying] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { if (saying) input.current?.focus(); }, [saying]);

  const run = async (what: Parameters<typeof act>[1], body?: Record<string, unknown>) => {
    setBusy(true);
    setErr("");
    try {
      await act(q.id, what, body);
      setSaying(false);
    } catch (e) {
      setErr(String((e as Error).message));
    } finally {
      setBusy(false);
      reload();
    }
  };

  return (
    <div class="k-ask">
      <p class="k-q selectable">{q.question}</p>
      {open && <p class="k-said selectable">{t(`会话原话：「${q.quote}」`, `In its words: "${q.quote}"`)}</p>}
      {q.state === "leaving" ? (
        <>
          <div class="sent"><span><b>{q.answer}</b>{t("，马上发给会话", ", going to the session")}</span><button disabled={busy} onClick={() => run("undo")}>{t("撤销", "Undo")}</button></div>
          <div class="cd"><i style={{ animationDelay: `${Math.min(0, q.sendAt! - Date.now() - 5000)}ms` }} /></div>
        </>
      ) : q.state === "failed" ? (
        <>
          <div class="error">{q.mayHaveArrived
            ? t(`不确定「${q.answer}」发到没有（${q.error}）。点重试会先核对，到了就不再发；重新选之前，先打开会话看一眼。`, `"${q.answer}" may or may not have arrived (${q.error}). Trying again checks first and sends nothing if it did; look at the session before choosing again.`)
            : t(`「${q.answer}」没发出去：${q.error}`, `"${q.answer}" did not go out: ${q.error}`)}</div>
          <div class="acts">
            <button class="btn sm pri" disabled={busy} onClick={() => run("retry")}>{t("重试", "Try again")}</button>
            <button class="btn sm" disabled={busy} onClick={() => run("undo")}>{t("重新选", "Choose again")}</button>
          </div>
        </>
      ) : (
        <>
          {q.unread && <p class="k-said">{t("会话又有新动静，看板还没读到。在会话里答过就不用再点。", "The session has gone on since. If you answered there, leave this.")}</p>}
          <div class="acts">
            {q.options.map((o, i) => <button key={o} class={`btn sm ${i ? "" : "pri"}`} disabled={busy} onClick={() => run("answer", { answer: o })}>{o}</button>)}
            <button class="btn sm ghost" disabled={busy} aria-expanded={saying} onClick={() => setSaying(!saying)}>{t("说别的", "Say something else")}</button>
            <button class="btn sm ghost" disabled={busy} title={t("今天不再提，明天还没答就回到这里；不告诉会话", "Off the board for today, back tomorrow if still unanswered; the session is not told")} onClick={() => run("later")}>{t("晚点再说", "Later")}</button>
            {open && <button class="btn sm ghost" disabled={busy} title={t("从看板去掉，不告诉会话", "Take it off the board; the session is not told")} onClick={() => run("drop")}>{t("不用管了", "Drop it")}</button>}
          </div>
          {saying && (
            <input ref={input} type="text" class="k-in" aria-label={q.question} placeholder={t("直接写怎么处理，回车发出", "Write what to do, Enter to send")} maxLength={4000} value={text}
              onInput={(e) => setText((e.target as HTMLInputElement).value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.isComposing && text.trim()) run("answer", { answer: text.trim() });
                if (e.key === "Escape") setSaying(false);
              }} />
          )}
        </>
      )}
      {err && <div class="error">{err}</div>}
    </div>
  );
}

/** How long the oldest question has waited, or when the matter is due. */
function when(c: MatterCard): { text: string; hot: boolean } | null {
  const due = c.questions.find((q) => q.due)?.due;
  if (due) return { text: t(`期限 ${due}`, `Due ${due}`), hot: false };
  const asked = c.questions.map((q) => q.askedAt).filter((x): x is number => x !== null);
  const days = asked.length ? Math.floor((Date.now() - Math.min(...asked)) / DAY) : 0;
  if (days >= 1) return { text: t(`已等 ${days} 天`, `${days} ${days === 1 ? "day" : "days"}`), hot: days >= LONG_WAIT };
  return c.questions.length && c.questions.every((q) => q.kind === "do") ? { text: t("只能你做", "Only you can"), hot: false } : null;
}

const waitText = (c: MatterCard) => c.waiting.map((w) => (w.who && w.what ? t(`${w.who}：${w.what}`, `${w.who}: ${w.what}`) : w.who || w.what)).join(t("；", "; "));

function OpenSessions({ c }: { c: MatterCard }) {
  const [all, setAll] = useState(false);
  const there = c.sessions.filter((s) => s.link);
  if (!there.length) return null;
  if (there.length === 1) return <div class="acts"><button class="btn sm" onClick={() => openLink(there[0].link!)}><Icon name="out" size="s" />{t("打开会话", "Open the session")}</button></div>;
  return (
    <div class="acts">
      <button class="btn sm" aria-expanded={all} onClick={() => setAll(!all)}><Icon name="out" size="s" />{t(`打开会话（${there.length} 个）`, `Open a session (${there.length})`)}</button>
      {all && there.map((s) => <button key={s.id} class="btn sm k-sess" onClick={() => openLink(s.link!)}><span class="ellipsis">{s.title}</span></button>)}
    </div>
  );
}

/** What is behind a card: where it stands, what comes next, what was asked in passing, and the way in. */
function Background({ c, inRow }: { c: MatterCard; inRow?: boolean }) {
  return (
    <div class="k-bg">
      {!inRow && c.summary && <div class="selectable">{c.summary}</div>}
      {c.next && <div class="selectable">{t(`下一步：${c.next}`, `Next: ${c.next}`)}</div>}
      {c.asides.length > 0 && <div>{t("顺带问过：", "Asked in passing: ")}<ul>{c.asides.map((a) => <li key={a} class="selectable">{a}</li>)}</ul></div>}
      <div>{t(`最近动静 ${ago(c.at)}`, `Last active ${ago(c.at)}`)}</div>
      <OpenSessions c={c} />
    </div>
  );
}

function Head({ title, open, toggle, children }: { title: string; open: boolean; toggle: () => void; children?: ComponentChildren }) {
  return <button class="k-top" aria-expanded={open} onClick={toggle}><b>{title}</b>{children}</button>;
}

/** Waiting for me: each question with its answers right there. */
function AskCard({ c, open, toggle, reload }: { c: MatterCard; open: boolean; toggle: () => void; reload: () => void }) {
  const pill = when(c);
  const holding = c.sessions.filter((s) => s.state === "waiting");
  return (
    <div class="card">
      <Head title={c.title} open={open} toggle={toggle}>{pill && <span class={`pill ${pill.hot ? "p-amber" : "p-gray"}`}>{pill.text}</span>}</Head>
      {c.questions.map((q) => <Question key={q.id} q={q} open={open} reload={reload} />)}
      {holding.map((s) => (
        <div key={s.id} class="k-ask">
          <p class="k-q">{t("会话在等你回答", "The session is waiting for your answer")}{holding.length > 1 ? `：${s.title}` : ""}</p>
          {s.link && <div class="acts"><button class="btn sm pri" onClick={() => openLink(s.link!)}><Icon name="out" size="s" />{t("打开会话", "Open the session")}</button></div>}
        </div>
      ))}
      <Answers c={c} reload={reload} />
      {c.waiting.length > 0 && <div class="k-also">{t("另外在等 ", "Also waiting for ")}{waitText(c)}</div>}
      {open ? <PutOff c={c} open reload={reload} /> : c.later.length > 0 && <div class="k-also">{putOffText(c)}</div>}
      {open && <Background c={c} />}
    </div>
  );
}

const putOffText = (c: MatterCard) => t(`${c.later.length} 个问题明天再提`, `${c.later.length} question${c.later.length === 1 ? "" : "s"} put off until tomorrow`);

/** The questions I put off until tomorrow: how many, and on an opened card each with the way to have it back today. */
function PutOff({ c, open, reload }: { c: MatterCard; open: boolean; reload: () => void }) {
  const [err, setErr] = useState("");
  if (!c.later.length) return null;
  if (!open) return <p>{putOffText(c)}</p>;
  return (
    <>
      {c.later.map((q) => (
        <div key={q.id} class="k-later">
          <span class="selectable">{t("明天再提：", "Put off until tomorrow: ")}{q.question}</span>
          <button onClick={() => act(q.id, "back").catch((e) => setErr(String((e as Error).message))).then(reload)}>{t("拿回来", "Bring back")}</button>
        </div>
      ))}
      {err && <div class="error">{err}</div>}
    </>
  );
}

const holdText = (hold: string | null) =>
  hold === "down" ? t("先留着，T3 Code 能收了再发", "kept until T3 Code can take it")
    : hold === "waiting" ? t("会话在等另一个回答，之后再发", "goes out after the session's other question")
      : hold === "running" ? t("在核对上次发到没有", "checking whether the last try arrived")
        : t("正在发", "being sent");

function Answers({ c, reload }: { c: MatterCard; reload: () => void }) {
  const [err, setErr] = useState("");
  return (
    <>
      {c.answers.map((a) => (
        <div key={a.id} class="sent" title={a.question}>
          <span>{t("你定了：", "You decided: ")}<b>{a.answer}</b>{!a.sent && ` · ${holdText(a.hold)}`}</span>
          {a.undoable && a.hold && <button onClick={() => act(a.id, "undo").catch((e) => setErr(String((e as Error).message))).then(reload)}>{t("撤销", "Undo")}</button>}
        </div>
      ))}
      {err && <div class="error">{err}</div>}
    </>
  );
}

/** Nothing for me to do: a row. */
function MatterRow({ c, column, open, toggle, reload }: { c: MatterCard; column: Column; open: boolean; toggle: () => void; reload: () => void }) {
  const running = c.sessions.some((s) => s.state === "running");
  const failed = c.sessions.some((s) => s.state === "failed");
  return (
    <div class="k-row">
      <Head title={c.title} open={open} toggle={toggle}>
        {column !== "done" && running && <span class="pill p-violet"><i class="pulse" />{t("在跑", "Running")}</span>}
        {column !== "done" && !running && failed && <span class="pill p-coral">{t("出错停下", "Stopped on an error")}</span>}
      </Head>
      {column === "waiting" ? <p class="selectable">{t("等 ", "Waiting for ")}{waitText(c)}</p> : c.summary && <p class="selectable">{c.summary}</p>}
      {column === "doing" && c.waiting.length > 0 && <p>{t("在等 ", "Waiting for ")}{waitText(c)}</p>}
      {c.unanswered > 0 && <p class="w">{t(`收起时还有 ${c.unanswered} 个问题没答`, `Finished with ${c.unanswered} question${c.unanswered === 1 ? "" : "s"} unanswered`)}</p>}
      <Answers c={c} reload={reload} />
      <PutOff c={c} open={open} reload={reload} />
      {open && <Background c={c} inRow={column !== "waiting"} />}
    </div>
  );
}

function TaskRow({ x, onOpen }: { x: Extract<BoardItem, { type: "task" }>; onOpen: (id: string) => void }) {
  return (
    <div class="k-row">
      <button class="k-top" onClick={() => onOpen(x.task.id)}><b>{x.task.title}</b>{x.task.status === "running" && <span class="pill p-violet"><i class="pulse" />{t("在跑", "Running")}</span>}</button>
      <p>{x.task.summary?.split("\n")[0].slice(0, 160) || (x.task.status === "queued" ? t("排队中", "Queued") : t("你派的活", "Your task"))}</p>
    </div>
  );
}

const EMPTY: BoardPage = { me: [], doing: [], waiting: [], done: [], t3: "ok", reading: false };

export function Board({ state, tick, column, setColumn, adding, onOpen, onPersona, onLinear, onDoctor, onAbout }: {
  state: State | null; tick: number; column: Column; setColumn: (c: Column) => void;
  /** The box for handing it a task is open (the + in the header). */
  adding: boolean; onOpen: (task: string) => void;
  onPersona: () => void; onLinear: () => void; onDoctor: () => void; onAbout: () => void;
}) {
  const [page, setPage] = useState<BoardPage | null>(null);
  const [err, setErr] = useState("");
  const [again, setAgain] = useState(0);
  const [opened, setOpened] = useState<Set<string>>(new Set());
  const [showDone, setShowDone] = useState(false);
  const wide = useWide();
  const names = useNames();
  const reload = () => setAgain((n) => n + 1);

  // The stream says when the ledger's side changed; sessions move on their own, so ask now and then too.
  useEffect(() => {
    const load = () => api<BoardPage>("/api/board").then((p) => { setPage(p); setErr(""); }).catch((e) => setErr(String(e.message)));
    load();
    const timer = setInterval(load, 15_000);
    return () => clearInterval(timer);
  }, [tick, again]);

  const p = page ?? EMPTY;
  const toggle = (key: string) => setOpened((o) => { const n = new Set(o); if (!n.delete(key)) n.add(key); return n; });
  const taskCard = (x: Extract<BoardItem, { type: "task" }>) => (
    <TaskCard key={x.key} task={x.task} approvals={x.approvals as Approval[]} names={names} onOpen={() => onOpen(x.task.id)} onDone={reload} />
  );

  const mine = p.me.map((x) => (x.type === "matter" ? <AskCard key={x.key} c={x} open={opened.has(x.key)} toggle={() => toggle(x.key)} reload={reload} />
    : x.type === "task" ? taskCard(x) : <HandoffCard key={x.key} h={x.handoff} names={names} onOpen={onOpen} />));
  const rows = (items: BoardItem[], where: Column) => {
    const inList = items.filter((x) => x.type !== "handoff");
    return (
      <>
        {inList.length > 0 && <div class="card flush">{inList.map((x) => (x.type === "matter"
          ? <MatterRow key={x.key} c={x} column={where} open={opened.has(x.key)} toggle={() => toggle(x.key)} reload={reload} />
          : x.type === "task" ? <TaskRow key={x.key} x={x} onOpen={onOpen} /> : null))}</div>}
        {items.map((x) => x.type === "handoff" && <HandoffCard key={x.key} h={x.handoff} names={names} onOpen={onOpen} />)}
      </>
    );
  };
  const empty = (text: string, more?: string) => <div class="empty"><b>{text}</b>{more && <span>{more}</span>}</div>;
  const columns: Record<Column, ComponentChildren> = {
    me: mine.length ? mine : empty(t("没有等你定的事", "Nothing waits for you"), p.reading ? t("还在读会话，读到就会出现在这里。", "Sessions are still being read; what they ask shows up here.") : undefined),
    doing: p.doing.length ? rows(p.doing, "doing") : empty(t("没有在推进的事", "Nothing under way")),
    waiting: p.waiting.length ? rows(p.waiting, "waiting") : empty(t("没有在等别人的事", "Not waiting for anyone")),
    done: p.done.length ? rows(p.done, "done") : empty(t("最近没有办完的事", "Nothing finished lately")),
  };

  const head = (label: string, n: number, hot = false) => <h2 class="colh">{label}<span class={`cnt ${hot && n ? "hot" : ""}`}>{n}</span></h2>;
  const seg = (id: Column, label: string, n?: number, soft?: boolean) => (
    <button class={column === id ? "on" : ""} onClick={() => setColumn(id)}>{label}{n ? <span class={`cnt ${soft ? "soft" : ""}`}>{n}</span> : null}</button>
  );

  return (
    <>
      <Banners state={state} onDoctor={onDoctor} onAbout={onAbout} />
      {p.t3 === "down" && <div class="banner warn"><Icon name="info" size="s" /><span>{t("T3 Code 没开：看板停在上次的样子，你的答案先留着，打开后再发。", "T3 Code is closed: the board stands as it was, and your answers go out once it is open.")}</span></div>}
      {p.t3 === "unrecognized" && <div class="banner warn"><Icon name="info" size="s" /><span>{t("T3 Code 的输出看板认不出了，多半是它升级后变了：会话新问的事不会出现在这里，在这里答的也可能发不过去。先到 T3 Code 里看、在那边答。设置 → 诊断 的「看板」一项写了怎么办。", "The board can no longer make out what T3 Code prints, most likely since an upgrade of it: what sessions newly ask does not show here, and an answer given here may not get through. Look in T3 Code and answer there. Board under Settings → Diagnostics says what to do.")}</span></div>}
      <GettingStarted doctorAt={state?.doctor?.at} linearOn={Boolean(state?.linear)} onPersona={onPersona} onLinear={onLinear} />
      {adding && <Composer onSent={onOpen} focus />}
      {err && <div class="error">{err}</div>}
      {!page ? !err && <div class="muted pad">{t("加载中…", "Loading…")}</div> : wide ? (
        <div class="cols">
          <section>{head(t("等我定", "For me"), p.me.length, true)}{columns.me}</section>
          <section>
            {head(t("在推进", "Under way"), p.doing.length)}{columns.doing}
            <button class="k-done" aria-expanded={showDone} onClick={() => setShowDone(!showDone)}><Icon name="down" size="s" />{t(`最近办完 ${p.done.length}`, `Finished lately: ${p.done.length}`)}</button>
            {showDone && columns.done}
          </section>
          <section>{head(t("等别人", "For others"), p.waiting.length)}{columns.waiting}</section>
        </div>
      ) : (
        <>
          <div class="segs k-segs">
            {seg("me", t("等我定", "For me"), p.me.length)}
            {seg("doing", t("在推进", "Under way"), p.doing.length, true)}
            {seg("waiting", t("等别人", "For others"), p.waiting.length, true)}
            {seg("done", t("办完", "Done"))}
          </div>
          {columns[column]}
        </>
      )}
    </>
  );
}
