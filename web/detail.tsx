// A task: what sidekick concluded, the reply waiting for me, and how it got there.

import { useCallback, useEffect, useState } from "preact/hooks";
import { api, native, subscribe, type Approval, type Detail, type LogItem, type Run } from "./api.ts";
import { t } from "../src/i18n.ts";
import { ago, Avatar, clock, ConfirmButton, Icon, money, openLink, Pill, SlackMark, slackText, sourceLabel, useNames } from "./ui.tsx";

/** How a decided card ended, in words (results are written by approvals.ts and queries.ts). */
function decisionLabel(a: Approval): string {
  if (a.result === "sent in Slack") return t("你在 Slack 里发出了", "you sent it in Slack");
  if (a.result === "draft deleted in Slack") return t("你在 Slack 里删了草稿，不回", "you deleted the draft in Slack: no reply");
  if (a.result === "discarded: task cancelled") return t("任务已取消", "task cancelled");
  if (a.result === "superseded") return t("又来了新消息，被新的回复替换", "replaced by a newer reply after new messages");
  if (a.status === "executed") return t("已发出", "sent");
  if (a.status === "approved") return t("已批准", "approved");
  if (a.status === "denied") return t("已拒绝", "denied");
  if (a.status === "failed") {
    const why = a.result ? a.result.replace(/^failed: /, "") : "";
    return t(`失败${why ? `：${why}` : ""}`, `failed${why ? `: ${why}` : ""}`);
  }
  return a.status;
}

/** A decision note is what the person wrote, except the ones sidekick stores itself (approvals.ts AUTO_NOTE, RULE_NOTE, compared as is there). */
const decisionNote = (note: string) =>
  note === "全托管自动发送" ? t("全托管自动发送", "Sent by Full auto")
  : note === "按规则自动发送" ? t("按规则自动发送", "Sent by a rule")
  : note;

/**
 * A reply or an action waiting for me, or decided. `inList`: on an inbox card, where the message and the
 * sender are shown above it.
 */
export function ApprovalCard({ a, onDone, inList }: { a: Approval; onDone: () => void; inList?: boolean }) {
  const original: string = a.kind === "outbound" ? String(a.payload.text ?? "") : "";
  const names = useNames();
  // Candidates (mcp.ts propose options): a decision that is mine; pick one to send, or edit one first.
  const choices: string[] | null = Array.isArray(a.payload.choices) && a.payload.choices.length > 1 ? a.payload.choices.map(String) : null;
  const [text, setText] = useState(original);
  const [editing, setEditing] = useState(!choices && !inList);
  const [note, setNote] = useState("");
  const [denying, setDenying] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const pending = a.status === "pending";

  const act = async (path: string, body: Record<string, unknown>) => {
    setBusy(true);
    setErr("");
    try {
      await api(`/api/approvals/${a.id}/${path}`, { method: "POST", body });
      onDone();
    } catch (e) {
      setErr(String((e as Error).message));
    } finally {
      setBusy(false);
    }
  };

  const edited = a.kind === "outbound" && text !== original;
  const stop = (e: Event) => e.stopPropagation();
  return (
    <div class={inList ? "appr-in" : `card appr ${pending ? "pending" : "decided"}`} onClick={stop}>
      {!inList && (
        <div class="hd2">
          <b>{a.kind === "outbound" ? t("回复草稿", "Reply draft") : t("操作审批", "Action approval")}</b>
          <span class="muted small">{ago(a.created_at)}{!pending && ` · ${decisionLabel(a)}`}</span>
        </div>
      )}
      {a.kind === "outbound" ? (
        <>
          {pending && choices && !editing ? (
            <div class="choices">
              <div class="muted small">{t("要你拍板：挑一条发，或者改一改再发。", "Your call: send one of these, or edit one first.")}</div>
              {choices.map((c, i) => (
                <div key={i} class="draft">
                  <div class="quote-text">{slackText(c, names)}</div>
                  <div class="acts">
                    <button class={`btn sm ${i === 0 ? "pri" : ""}`} disabled={busy} onClick={() => act("approve", c === original ? {} : { text: c })}>{t("发这条", "Send this")}</button>
                    <button class="btn sm" disabled={busy} onClick={() => { setText(c); setEditing(true); }}>{t("改一改", "Edit")}</button>
                  </div>
                </div>
              ))}
            </div>
          ) : pending && editing ? (
            <textarea class="ta" rows={Math.min(10, Math.max(3, text.split("\n").length + 1))} value={text} onInput={(e) => setText((e.target as HTMLTextAreaElement).value)} />
          ) : (
            <div class="draft">{inList && <span class="lbl">{t("回复草稿", "Reply draft")}</span>}<div class="quote-text">{slackText(original, names)}</div></div>
          )}
          {typeof a.payload.sentText === "string" && a.payload.sentText !== original && (
            <div class="tip"><Icon name="check" size="s" /><span>{t("你实际发出的：", "What you actually sent: ")}{slackText(a.payload.sentText, names)}</span></div>
          )}
          {a.payload.reason && a.payload.reason !== "desktop session" && <div class="tip"><Icon name="info" size="s" /><span>{t("理由：", "Reason: ")}{a.payload.reason}</span></div>}
          {pending && a.payload.draftId && !inList && <div class="tip"><SlackMark s={13} /><span>{t("Slack 输入框里也有这份草稿，在那边改了发出或删掉，这张卡会自己结掉。", "This draft is also in the Slack message box. Edit and send it there, or delete it: this card closes on its own either way.")}</span></div>}
          {pending && a.payload.draftError && <div class="tip"><Icon name="info" size="s" /><span>{t("草稿没建成，批准后会直接发送。", "The Slack draft could not be created, so approving sends the reply directly.")}</span></div>}
        </>
      ) : (
        <pre class="code">{`${a.payload.tool_name}\n${typeof a.payload.input?.command === "string" ? a.payload.input.command : JSON.stringify(a.payload.input, null, 2)}`}</pre>
      )}
      {a.decision_note && <div class="tip"><Icon name="msg" size="s" /><span>{t("意见：", "Feedback: ")}{decisionNote(a.decision_note)}</span></div>}
      {pending && (denying ? (
        <div class="deny-row">
          <input placeholder={t("意见（可选，填了会按意见重做）", "Feedback (optional: with it, the agent redoes the work)")} value={note} onInput={(e) => setNote((e.target as HTMLInputElement).value)} />
          <button class="btn sm danger" disabled={busy} onClick={() => act("deny", note.trim() ? { note } : {})}>{t("拒绝", "Deny")}</button>
          <button class="btn sm ghost" disabled={busy} onClick={() => setDenying(false)}>{t("算了", "Never mind")}</button>
        </div>
      ) : (
        <div class="acts">
          {(editing || a.kind !== "outbound" || (inList && !choices)) && (
            <button class="btn pri sm" disabled={busy || (a.kind === "outbound" && !text.trim())} onClick={() => act("approve", edited ? { text } : {})}>
              <Icon name="send" size="s" />{a.kind === "outbound" ? (edited ? t("改后发送", "Send edited") : t("批准发送", "Approve and send")) : t("批准", "Approve")}
            </button>
          )}
          {inList && a.kind === "outbound" && !editing && !choices && <button class="btn sm" disabled={busy} onClick={() => setEditing(true)}><Icon name="pen" size="s" />{t("改一改", "Edit")}</button>}
          {inList && editing && <button class="btn sm ghost" disabled={busy} onClick={() => { setText(original); setEditing(false); }}>{t("取消", "Cancel")}</button>}
          {choices && editing && <button class="btn sm ghost" disabled={busy} onClick={() => setEditing(false)}>{t("回到候选", "Back to the choices")}</button>}
          <button class="btn sm ghost" disabled={busy} onClick={() => setDenying(true)}>{t("拒绝…", "Deny…")}</button>
        </div>
      ))}
      {err && <div class="error">{err}</div>}
    </div>
  );
}

function LogView({ run }: { run: Run }) {
  const [items, setItems] = useState<LogItem[]>([]);
  const live = !run.ended_at;
  useEffect(() => {
    setItems([]);
    if (live) {
      return subscribe(`/api/runs/${run.id}/stream`, (ev, data) => { if (ev === "log") setItems((xs) => [...xs, ...data]); });
    }
    api<LogItem[]>(`/api/runs/${run.id}/log`).then(setItems).catch(() => setItems([]));
  }, [run.id, live]);

  return (
    <div class="log">
      {items.length === 0 && <div class="muted small">{live ? t("等待输出…", "Waiting for output…") : t("没有日志", "No log")}</div>}
      {items.map((it, i) => {
        switch (it.kind) {
          case "init": return <div key={i} class="muted small">{t("开始", "Started")} · {it.model}</div>;
          case "text": return <div key={i} class="log-text selectable">{it.text}</div>;
          case "tool": return <details key={i} class="log-tool"><summary>⚙︎ {it.name} <span class="muted">{it.input.split("\n")[0].slice(0, 80)}</span></summary><pre class="code">{it.input}</pre></details>;
          case "tool_result": return <details key={i} class={`log-result ${it.error ? "bad" : ""}`}><summary>{it.error ? t("✗ 出错", "✗ Error") : t("↳ 结果", "↳ Result")} <span class="muted">{it.text.split("\n")[0].slice(0, 80)}</span></summary><pre class="code">{it.text}</pre></details>;
          case "result": return (
            <div key={i} class={`log-end ${it.error ? "bad" : ""}`}>
              {t(`结束 · ${it.turns ?? "?"} 轮`, `Finished · ${it.turns ?? "?"} turns`)} · {money(it.cost)}{it.denials ? t(` · 被拒 ${it.denials} 次`, ` · denied ${it.denials} times`) : ""}
            </div>
          );
          case "stderr": return <pre key={i} class="code bad">{it.text}</pre>;
        }
      })}
      {live && <div class="muted small live-dot">{t("运行中", "Running")}</div>}
    </div>
  );
}

/** The sender, from a task title written "<name>：<message>" (intake.ts). */
export const senderOf = (title: string) => /^(.{1,40}?)[：:]/.exec(title)?.[1]?.replace(/（.*$|\(.*$/, "").trim() ?? null;

export function TaskDetail({ id, tick, back: backTo, onBack }: { id: string; tick: number; /** The name of the page it goes back to. */ back: string; onBack: () => void }) {
  const [d, setD] = useState<Detail | null>(null);
  const [err, setErr] = useState("");
  const [openRun, setOpenRun] = useState<string | null>(null);
  const [handbackMsg, setHandbackMsg] = useState("");
  const [cmd, setCmd] = useState<string | null>(null);
  const [info, setInfo] = useState("");
  const [menu, setMenu] = useState(false);
  const names = useNames();

  const load = useCallback(() => api<Detail>(`/api/tasks/${id}`).then((x) => { setD(x); setErr(""); }).catch((e) => setErr(String(e.message))), [id]);
  useEffect(() => { load(); }, [load, tick]);
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(false);
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, [menu]);

  const back = <button class="back" onClick={onBack}><Icon name="left" size="s" />{backTo}</button>;
  if (!d) return <div>{back}{err && <div class="error">{err}</div>}</div>;
  const task = d.task;
  const pending = d.approvals.filter((a) => a.status === "pending");
  const decided = d.approvals.filter((a) => a.status !== "pending");
  const open = ["queued", "running", "needs_approval", "needs_me", "paused", "failed"].includes(task.status);
  const who = senderOf(task.title);

  const remove = async () => {
    try {
      await api(`/api/tasks/${id}`, { method: "DELETE" });
      onBack();
    } catch (e) {
      setErr(String((e as Error).message));
    }
  };

  const act = async (path: string, body?: unknown) => {
    setMenu(false);
    try {
      setInfo("");
      const r = await api<{ cwd?: string; command?: string; args?: string[]; where?: "terminal" | "desktop"; session?: string; name?: string }>(`/api/tasks/${id}/${path}`, { method: "POST", body: body ?? {} });
      if (path === "takeover" && r.command) {
        if (!native({ type: "takeover", cwd: r.cwd!, args: r.args ?? [] })) setCmd(`cd '${r.cwd}' && ${r.command}`);
      }
      if (path === "continue" && r.where === "desktop") {
        setInfo(t("已在 Claude 桌面 app 里打开这个会话。之后它归你：这个任务再跑时，sidekick 会另开一个会话。", "Opened this session in the Claude desktop app. It is yours from now on: when this task runs again, sidekick starts a new session."));
      } else if (path === "continue") {
        if (native({ type: "continue", cwd: r.cwd!, session: r.session!, name: r.name! })) setInfo(t("已在终端打开：从这个会话分叉出来的新会话，sidekick 这边不受影响。", "Opened in Terminal: a new session forked from this one. sidekick's side is not affected."));
        else setCmd(`cd '${r.cwd}' && ${r.command}`);
      }
      load();
    } catch (e) {
      setErr(String((e as Error).message));
    }
  };

  const canTakeOver = task.session_id && task.status !== "running" && task.status !== "paused" && open;
  const menuItems = [
    canTakeOver && <button key="take" onClick={() => act("takeover")} title={t("暂停任务，在终端里接着它的会话做（仍受 sidekick 的限制），做完点「交还」让 sidekick 收尾", "Pause the task and carry on its session in Terminal (sidekick's limits still apply). When you are done, click Hand back.")}><Icon name="hand" size="s" />{t("接管（暂停任务）", "Take over (pause)")}</button>,
    task.thread && !task.muted_at && <button key="mute" onClick={() => act("mute")} title={t("这个 thread 之后的新消息只记在这里，不再处理，直到你恢复", "New messages in this thread are kept here and not worked on until you unmute")}><Icon name="mute" size="s" />{t("忽略这个 thread", "Mute thread")}</button>,
    open && task.status !== "running" && <button key="cancel" class="danger" onClick={() => act("cancel")}><Icon name="x" size="s" />{t("取消任务", "Cancel task")}</button>,
  ].filter(Boolean);

  return (
    <div class="detail">
      <div class="row-flex">
        {back}
        <span class="right row-flex">
          <Pill status={task.status} />
          <span class="menu-wrap">
            <button class="ibtn" title={t("更多", "More")} onClick={(e) => { e.stopPropagation(); setMenu(!menu); }}><Icon name="more" /></button>
            {menu && (
              <div class="menu" onClick={(e) => e.stopPropagation()}>
                {menuItems}
                {menuItems.length > 0 && <div class="sep" />}
                <ConfirmButton cls="danger" label={<><Icon name="trash" size="s" />{t("删除记录", "Delete record")}</>} confirmLabel={t("再点一下确认删除", "Click again to delete")} onConfirm={remove} />
              </div>
            )}
          </span>
        </span>
      </div>
      <h2 class="title selectable">{slackText(task.title.replace(/^.{1,40}?[：:]\s*/, "") || task.title, names)}</h2>
      <div class="chips">
        {who && <span class="chip"><Avatar name={who} small />{who}</span>}
        <span class="chip">{task.source === "slack" && <SlackMark />}{sourceLabel(task.kind)}</span>
        <span class="chip"><Icon name="clock" size="s" />{ago(task.created_at)}</span>
        {task.link && <button class="chip link" onClick={() => openLink(task.link!)}><Icon name="out" size="s" />{t("在 Slack 打开", "Open in Slack")}</button>}
      </div>
      {task.summary && (
        <div class="card verdict">
          <div class="lbl"><Icon name="spark" size="s" />{t("sidekick 的判断", "sidekick's take")}{task.outcome ? <span class="muted">（{task.outcome}）</span> : null}</div>
          <div class="selectable pre">{task.summary}</div>
        </div>
      )}
      {task.status === "queued" && task.not_before && task.not_before > Date.now() && (
        <div class="banner info">
          <Icon name="clock" size="s" />
          <span>{d.runs.at(-1)?.error === "api unavailable"
            ? t(`上次连不上 Claude（断网或电脑睡眠），${clock(task.not_before)} 再试。`, `Could not reach Claude last time (offline or asleep); trying again at ${clock(task.not_before)}.`)
            : task.not_before - Date.now() <= 2 * 60_000
            ? t("等对话停一分钟再处理，连着发的几条一起看。", "Waits a minute for the conversation to go quiet, so a burst is handled at once.")
            : t(`下班时间进来的，${clock(task.not_before)} 开始处理。`, `Arrived outside working hours: starts at ${clock(task.not_before)}.`)}</span>
          <button class="btn sm" onClick={() => act("process")}>{t("现在处理", "Process now")}</button>
        </div>
      )}
      {task.status === "closed" && task.outcome === "skipped" && (
        <div class="banner info"><Icon name="filter" size="s" /><span>{t("按规则跳过了。", "Skipped by a rule.")}</span><button class="btn sm" onClick={() => act("process")}>{t("仍然处理", "Process anyway")}</button></div>
      )}
      {task.muted_at && (
        <div class="banner info"><Icon name="mute" size="s" /><span>{t("已忽略这个 thread：新消息只记下，不再处理。", "Thread muted: new messages are kept here, not worked on.")}</span><button class="btn sm" onClick={() => act("unmute")}>{t("恢复处理", "Unmute")}</button></div>
      )}
      {err && <div class="error">{err}</div>}

      {pending.map((a) => <ApprovalCard key={a.id} a={a} onDone={load} />)}

      <div class="acts">
        {task.session_id && task.status !== "running" && (
          <button class="btn" onClick={() => act("continue")} title={t("带着 sidekick 这个会话的全部上下文，在你自己的 Claude 里接着做（终端或桌面 app，设置里选）", "Pick up in your own Claude, in Terminal or the desktop app (see Settings), with all the context of sidekick's session")}>
            <Icon name="terminal" size="s" />{t("在 Claude 里继续", "Continue in Claude")}
          </button>
        )}
        {task.status === "paused" && (
          <>
            <input class="inline-input" placeholder={t("交还时带一句话（可选）", "A note to hand back with (optional)")} value={handbackMsg} onInput={(e) => setHandbackMsg((e.target as HTMLInputElement).value)} />
            <button class="btn pri" onClick={() => act("handback", handbackMsg.trim() ? { message: handbackMsg } : {})}>{t("交还", "Hand back")}</button>
            {task.session_id && <button class="btn" onClick={() => act("takeover")}>{t("再开一次终端", "Open Terminal again")}</button>}
          </>
        )}
        {task.status === "running" && <ConfirmButton cls="btn danger" label={<><Icon name="stop" size="s" />{t("终止", "Stop")}</>} confirmLabel={t("确认终止", "Confirm stop")} onConfirm={() => act("cancel")} />}
      </div>
      {info && <div class="muted small pad-t">{info}</div>}
      {cmd && <pre class="code selectable">{cmd}</pre>}

      {(d.events.length > 0 || d.runs.length > 0) && <div class="sec">{t("经过", "What happened")}</div>}
      <div class="tl">
        {[
          ...d.events.map((e) => ({ at: e.received_at, key: `e${e.id}`, node: (
            <div class="tl-i">
              {/* A Slack link given with a task by hand (queries.ts addManualTask) has no sender. */}
              <div class="t">{clock(e.received_at)} · {e.user_name ?? (e.user_id ? "?" : t("你给的链接", "Your link"))}{e.channel_name && e.kind !== "dm" ? ` · #${e.channel_name}` : ""}</div>
              <div class="quote selectable">{slackText(e.text ?? "", names)}</div>
            </div>
          ) })),
          ...d.runs.map((r) => ({ at: r.started_at, key: `r${r.id}`, node: (
            <div class="tl-i ac">
              <button class="tl-run" onClick={() => setOpenRun(openRun === r.id ? null : r.id)}>
                <span class="t">
                  {clock(r.started_at)} · {r.ended_at
                    ? t(`处理了 ${Math.round((r.ended_at - r.started_at) / 1000)} 秒 · ${r.turns ?? "?"} 轮 · ${money(r.cost_usd)}`, `ran ${Math.round((r.ended_at - r.started_at) / 1000)} s · ${r.turns ?? "?"} turns · ${money(r.cost_usd)}`)
                    : t("正在处理", "running")}
                  {r.error ? ` · ${r.error}` : ""}
                </span>
                <span class="logbtn"><Icon name={openRun === r.id ? "down" : "right"} size="s" />{t("看过程", "Show log")}</span>
              </button>
              {openRun === r.id && <LogView run={r} />}
            </div>
          ) })),
        ].sort((a, b) => a.at - b.at).map((x) => <div key={x.key}>{x.node}</div>)}
      </div>

      {decided.length > 0 && <div class="sec">{t("审批记录", "Approvals")}</div>}
      {decided.map((a) => <ApprovalCard key={a.id} a={a} onDone={load} />)}
    </div>
  );
}
