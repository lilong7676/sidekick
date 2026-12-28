// The inbox: what needs me first (replies to approve right on the card), what is under way, what ended.
// Conversations handed to T3 Code are listed too, read-only, with a way into their thread.

import { useEffect, useState } from "preact/hooks";
import { api, appChecks, isNative, native, type Approval, type Check, type DoctorReport, type Handoff, type HandoffState, type State, type Task } from "./api.ts";
import { t } from "../src/i18n.ts";
import { ApprovalCard, senderOf } from "./detail.tsx";
import { ago, Avatar, clock, ConfirmButton, Icon, LinearMark, money, openLink, Pill, SlackMark, slackText, sourceLabel, T3Mark, useNames } from "./ui.tsx";
import { SlackLoginButton, useSlackLogin } from "./slack.tsx";

export type Seg = "attention" | "active" | "closed" | "all";

const SEG_OF: Record<HandoffState, Exclude<Seg, "all">> = {
  waiting: "attention", triage: "active", running: "active", idle: "active", unknown: "active", done: "closed", skipped: "closed",
};

const handoffLook = (h: Handoff): { label: string; tone: string; live?: boolean } => ({
  triage: { label: t("分诊中", "Triage"), tone: "violet", live: true },
  running: { label: t("T3 处理中", "In T3"), tone: "violet", live: true },
  waiting: { label: t("T3 在等你", "T3 needs you"), tone: "coral" },
  idle: h.replies.length ? { label: t("已回复", "Replied"), tone: "green" } : { label: t("T3 答完一轮", "T3 answered"), tone: "blue" },
  done: { label: t("已结束", "Ended"), tone: "green" },
  skipped: { label: t("不用回", "No reply"), tone: "gray" },
  unknown: { label: t("T3 没开", "T3 closed"), tone: "gray" },
} as const)[h.state];

/** "Ann Lee (ENG)" → "Ann Lee": the role is in Slack's display name, not needed on a card. */
const bare = (name: string) => name.replace(/\s*[（(].*$/, "") || name;

export function HandoffCard({ h, names, onOpen }: { h: Handoff; names: Map<string, string>; onOpen: (task: string) => void }) {
  const look = handoffLook(h);
  const name = h.source === "linear" ? h.where ?? "Linear" : bare(h.who ?? "?");
  const last = h.replies.at(-1);
  return (
    <div class="card">
      <div class="t-top">
        {h.source === "linear" ? <span class="ava lin"><LinearMark s={18} /></span> : <Avatar name={name} />}
        <div class="who">
          <b>{h.source === "linear" ? <>{name} <span class="muted n">{h.text}</span></> : name}</b>
          <span class="meta">
            {h.source === "linear"
              ? <span class="src"><LinearMark />{h.who ? t(`${h.who} 派的`, `from ${h.who}`) : "Linear"}</span>
              : <span class="src"><SlackMark />{h.where === "dm" ? t("私信", "DM") : `#${h.where ?? "?"}`}</span>}
            · {ago(h.at)}{h.messages > 1 ? t(` · ${h.messages} 条`, ` · ${h.messages} msgs`) : ""}
          </span>
        </div>
        <span class={`pill p-${look.tone} right`}>{look.live && <i class="pulse" />}{look.label}</span>
      </div>
      {h.source === "slack" && h.text && <p class="t-msg selectable">{slackText(h.text, names)}</p>}
      {h.state === "skipped" && h.reason && <div class="judge"><T3Mark s={14} /><span>{h.reason}</span></div>}
      {last && (
        <button class="judge link" onClick={() => onOpen(last.task)}>
          <Icon name="send" size="s" /><span>{h.replies.length > 1 ? t(`已代你回复 ${h.replies.length} 次 · 最近 ${ago(last.at)}`, `Replied ${h.replies.length} times for you · last ${ago(last.at)}`) : t(`已代你回复 · ${ago(last.at)}`, `Replied for you · ${ago(last.at)}`)}</span><Icon name="right" size="s" />
        </button>
      )}
      {(h.link || h.sourceLink) && (
        <div class="acts">
          {h.link && <button class="btn sm" onClick={() => openLink(h.link!)}><T3Mark s={12} />{t("在 T3 Code 打开", "Open in T3 Code")}</button>}
          {h.sourceLink && <button class="btn sm ghost" onClick={() => openLink(h.sourceLink!)}>{h.source === "linear" ? <LinearMark s={12} /> : <SlackMark s={12} />}{h.source === "linear" ? t("在 Linear 打开", "Open in Linear") : t("在 Slack 打开", "Open in Slack")}</button>}
        </div>
      )}
    </div>
  );
}

export function TaskCard({ task, approvals, names, onOpen, onDone }: { task: Task; approvals: Approval[]; names: Map<string, string>; onOpen: () => void; onDone: () => void }) {
  const who = senderOf(task.title);
  const msg = who ? task.title.replace(/^.{1,40}?[：:]\s*/, "") : task.title;
  const pending = approvals.filter((a) => a.status === "pending");
  return (
    <div class="card task" onClick={onOpen}>
      <div class="t-top">
        {who ? <Avatar name={who} /> : <span class="ava you"><Icon name="spark" size="s" /></span>}
        <div class="who">
          <b>{who ?? t("你派的活", "Your task")}</b>
          <span class="meta">
            <span class="src">{task.source === "slack" && <SlackMark />}{sourceLabel(task.kind)}</span>· {ago(task.updated_at)}
            {(task.messages ?? 0) > 1 ? t(` · ${task.messages} 条`, ` · ${task.messages} msgs`) : ""}
            {task.status === "queued" && task.not_before && task.not_before > Date.now() ? t(` · ${clock(task.not_before)} 开始`, ` · starts ${clock(task.not_before)}`) : ""}
          </span>
        </div>
        <span class="right row-flex">{task.muted_at && <span class="pill p-gray">{t("已忽略", "Muted")}</span>}<Pill status={task.status} /></span>
      </div>
      <p class="t-msg">{slackText(msg, names)}</p>
      {task.summary && <div class="judge"><Icon name={task.status === "needs_me" ? "hand" : "spark"} size="s" /><span>{task.summary.split("\n")[0].slice(0, 160)}</span></div>}
      {task.status === "running" && <div class="prog"><i /></div>}
      {pending.map((a) => <ApprovalCard key={a.id} a={a} onDone={onDone} inList />)}
      {task.cost_usd ? <div class="cost-line">{money(task.cost_usd)}</div> : null}
    </div>
  );
}

const STARTED_KEY = "sidekick-started-dismissed";

/**
 * The few things a new install needs, ticked off from the same checks the diagnosis runs, so there is
 * nothing to remember: it goes away once they all pass, or when dismissed.
 */
export function GettingStarted({ doctorAt, linearOn, onPersona, onLinear }: { doctorAt?: number; linearOn: boolean; onPersona: () => void; onLinear: () => void }) {
  const [checks, setChecks] = useState<Check[] | null>(null);
  const [dismissed, setDismissed] = useState(() => { try { return localStorage.getItem(STARTED_KEY) === "1"; } catch { return false; } });
  const login = useSlackLogin();
  useEffect(() => {
    Promise.all([api<DoctorReport | null>("/api/doctor").catch(() => null), appChecks()])
      // No report yet (the daemon just started): nothing to tick off from, so nothing shown.
      .then(([r, app]) => setChecks(r ? [...r.checks, ...app] : null));
  }, [doctorAt, login.job?.state]);
  if (dismissed || !checks) return null;
  const ok = (id: string) => checks.find((c) => c.id === id)?.status === "ok";
  const steps = [
    { id: "slack-login", label: t("登录 Slack", "Sign in to Slack"), hint: t("会开一个单独的 Chrome 窗口，在里面登录一次。", "Opens a separate Chrome window: sign in there once."), action: <SlackLoginButton {...login} primary /> },
    { id: "persona", label: t("写分身", "Write your persona"), hint: t("你是谁、怎么回话。可以交给你自己的 agent 写。", "Who you are, how you reply. Your own agent can write it."), action: <button class="btn sm" onClick={onPersona}>{t("去写", "Write")}</button> },
    ...(isNative() ? [{ id: "app-notify", label: t("允许通知", "Allow notifications"), hint: t("系统设置 → 通知 → Sidekick。", "System Settings → Notifications → Sidekick."), action: null }] : []),
  ];
  if (steps.every((x) => ok(x.id))) return null;
  const done = steps.filter((x) => ok(x.id)).length;
  const dismiss = () => {
    setDismissed(true);
    try { localStorage.setItem(STARTED_KEY, "1"); } catch { /* private mode: it shows again next time */ }
  };
  return (
    <div class="card gs">
      <div class="row-flex"><h3>{t("👋 开始用 sidekick", "👋 Get started")}</h3><span class="right small muted">{done} / {steps.length}</span><button class="btn sm ghost" onClick={dismiss}>{t("收起", "Hide")}</button></div>
      <div class="bar"><i style={{ width: `${Math.round((done / steps.length) * 100)}%` }} /></div>
      <div class="steps">
        {steps.map((x, i) => (
          <div key={x.id} class="step">
            <span class={`stepn ${ok(x.id) ? "done" : ""}`}>{ok(x.id) ? <Icon name="check" size="s" /> : i + 1}</span>
            <div class="txt"><b>{x.label}</b><span>{x.id === "slack-login" && login.job && login.job.state !== "idle" ? login.job.message : x.hint}</span></div>
            {!ok(x.id) && x.action}
          </div>
        ))}
        {!linearOn && <div class="step">
          <span class="stepn opt">+</span>
          <div class="txt"><b>{t("接 Linear", "Connect Linear")} <span class="muted">{t("（可选）", "(optional)")}</span></b><span>{t("在 Linear 把 issue 派给 sidekick。", "Hand issues to sidekick in Linear.")}</span></div>
          <button class="btn sm ghost" onClick={onLinear}>{t("看看", "Look")}</button>
        </div>}
      </div>
    </div>
  );
}

export function Composer({ onSent, focus }: { onSent: (id: string) => void; focus?: boolean }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const send = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    setErr("");
    try {
      const r = await api<{ id: string }>("/api/tasks", { method: "POST", body: { text } });
      setText("");
      onSent(r.id);
    } catch (e) {
      setErr(String((e as Error).message));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <div class="composer">
        <Icon name="spark" size="s" />
        <textarea
          rows={text.includes("\n") ? 3 : 1}
          autoFocus={focus}
          placeholder={t("派活：一句话或一个链接，⌘↩ 发送", "Give it a task: a sentence or a link, ⌘↩ to send")}
          value={text}
          onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
          onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); send(); } }}
        />
        <button class={`send ${text.trim() ? "ready" : ""}`} disabled={!text.trim() || busy} title={t("派活", "Assign")} onClick={send}><Icon name="send" size="s" /></button>
      </div>
      {err && <div class="error">{err}</div>}
    </>
  );
}

export function Banners({ state, onDoctor, onAbout }: { state: State | null; onDoctor: () => void; onAbout: () => void }) {
  const d = state?.doctor;
  return (
    <>
      {state?.update && (
        <div class="banner up"><Icon name="zap" size="s" /><span><b>{t(`新版本 ${state.update.version}`, `New version ${state.update.version}`)}</b></span>
          <button class="btn pri sm" onClick={() => { if (!native({ type: "upgrade" })) onAbout(); }}>{t("升级", "Upgrade")}</button></div>
      )}
      {d && d.fail + d.warn > 0 && (
        <div class={`banner ${d.fail ? "bad" : "warn"}`}><Icon name="pulse" size="s" />
          <span>{d.fail ? t(`诊断：${d.fail} 项异常`, `Diagnostics: ${d.fail} failing`) : t(`诊断：${d.warn} 项需注意`, `Diagnostics: ${d.warn} to check`)}</span>
          <button class="btn sm" onClick={onDoctor}>{t("去看", "Look")}</button></div>
      )}
      {state?.desk?.inbox === "gone" && (
        <div class="banner bad"><Icon name="bell" size="s" />
          <span>{state.desk.waiting
            ? t(`Claude 桌面 app 的 Slack inbox 断了，${state.desk.waiting} 条在等。回到那个会话说「继续」。`, `The Slack inbox in the Claude desktop app stopped; ${state.desk.waiting} waiting. Go back to it and say "continue".`)
            : t("Claude 桌面 app 的 Slack inbox 断了。回到那个会话说「继续」。", "The Slack inbox in the Claude desktop app stopped. Go back to it and say \"continue\".")}</span></div>
      )}
    </>
  );
}

export function Inbox({ state, tick, seg, setSeg, onOpen, onPersona, onLinear, onDoctor, onAbout }: {
  state: State | null; tick: number; seg: Seg; setSeg: (s: Seg) => void; onOpen: (id: string) => void;
  onPersona: () => void; onLinear: () => void; onDoctor: () => void; onAbout: () => void;
}) {
  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [handed, setHanded] = useState<Handoff[]>([]);
  const [err, setErr] = useState("");
  const [again, setAgain] = useState(0);
  const reload = () => setAgain((n) => n + 1);
  const names = useNames();

  useEffect(() => {
    api<Task[]>(`/api/tasks?filter=${seg}`).then((x) => { setTasks(x); setErr(""); }).catch((e) => setErr(String(e.message)));
    api<Approval[]>("/api/approvals").then(setApprovals).catch(() => setApprovals([]));
  }, [seg, tick, again]);
  // T3 threads move on their own, outside the ledger: asked again every so often, not only on a change.
  useEffect(() => {
    const load = () => api<{ items: Handoff[] }>("/api/handoffs").then((x) => setHanded(x.items)).catch(() => setHanded([]));
    load();
    const timer = setInterval(load, 15_000);
    return () => clearInterval(timer);
  }, [tick, again]);

  const c = state?.counts ?? {};
  const handedIn = (s: Seg) => handed.filter((h) => s === "all" || SEG_OF[h.state] === s);
  // The daemon counts the T3 threads waiting for me in too (server.ts summary), as the badges do.
  const attention = state?.attention ?? 0;
  const active = (c.queued ?? 0) + (c.running ?? 0) + (c.paused ?? 0) + handedIn("active").length;
  const segBtn = (id: Seg, label: string, count?: number, soft?: boolean) => (
    <button class={seg === id ? "on" : ""} onClick={() => setSeg(id)}>{label}{count ? <span class={`cnt ${soft ? "soft" : ""}`}>{count}</span> : null}</button>
  );

  // A reply a T3 thread sent is a task of its own in the ledger; it shows on its conversation's card.
  const onCards = new Set(handed.flatMap((h) => h.replies.map((r) => r.task)));
  const shown = (tasks ?? []).filter((task) => !onCards.has(task.id));
  const items = [
    ...shown.map((task) => ({ at: task.updated_at, key: task.id, node: <TaskCard task={task} approvals={approvals.filter((a) => a.task_id === task.id)} names={names} onOpen={() => onOpen(task.id)} onDone={reload} /> })),
    ...handedIn(seg).map((h) => ({ at: h.at, key: h.key, node: <HandoffCard h={h} names={names} onOpen={onOpen} /> })),
  ].sort((a, b) => b.at - a.at);

  const clear = async () => {
    try {
      await api("/api/finished-tasks", { method: "DELETE" });
      reload();
    } catch (e) {
      setErr(String((e as Error).message));
    }
  };

  return (
    <>
      <Banners state={state} onDoctor={onDoctor} onAbout={onAbout} />
      <GettingStarted doctorAt={state?.doctor?.at} linearOn={Boolean(state?.linear)} onPersona={onPersona} onLinear={onLinear} />
      <Composer onSent={onOpen} />
      <div class="segs">
        {segBtn("attention", t("要你处理", "For you"), attention)}
        {segBtn("active", t("进行中", "In progress"), active, true)}
        {segBtn("closed", t("已结束", "Finished"))}
        {segBtn("all", t("全部", "All"))}
      </div>
      {err && <div class="error">{err}</div>}
      {!tasks ? <div class="muted pad">{t("加载中…", "Loading…")}</div> : items.length === 0 ? (
        <div class="empty">
          <svg viewBox="0 0 120 90" aria-hidden="true"><rect x="18" y="22" width="84" height="56" rx="12" fill="var(--soft)" /><rect x="30" y="36" width="44" height="7" rx="3.5" fill="var(--accent)" opacity=".35" /><rect x="30" y="50" width="60" height="7" rx="3.5" fill="var(--accent)" opacity=".2" /><circle cx="96" cy="22" r="12" fill="var(--accent)" /><path d="M91 22l3.5 3.5L101 19" stroke="#fff" stroke-width="2.4" fill="none" stroke-linecap="round" stroke-linejoin="round" /></svg>
          <b>{seg === "attention" ? t("没有要你处理的事", "Nothing needs you") : t("这里是空的", "Nothing here")}</b>
          {seg === "attention" && <span>{t("私信你、@你的 Slack 消息会出现在这里。", "DMs and @-mentions of you show up here.")}</span>}
        </div>
      ) : items.map((x) => <div key={x.key}>{x.node}</div>)}
      {seg === "closed" && items.length > 0 && (
        <div class="row-flex small muted list-foot">
          {t(`${items.length} 个已结束 · 今天花费 ${money(state?.costToday) || "$0"}`, `${items.length} finished · ${money(state?.costToday) || "$0"} today`)}
          <ConfirmButton cls="btn sm ghost right" label={t("清空已结束", "Clear finished")} confirmLabel={t("确认全部删除", "Confirm delete all")} onConfirm={clear} />
        </div>
      )}
    </>
  );
}
