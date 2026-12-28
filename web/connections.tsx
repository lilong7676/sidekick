// Where messages come from and who handles them: Slack, Linear, T3 Code. Linear has a page of its own.

import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { api, copyText, isNative, linearCredential, pickFolder, type Check, type Credential, type LinearSettings, type State } from "./api.ts";
import { t } from "../src/i18n.ts";
import { clock, ConfirmButton, Icon, LinearMark, openLink, Segmented, SlackMark, span, Switch, T3Mark, tilde, useNote } from "./ui.tsx";
import { jobTone, SlackLines, SlackLoginButton, useSlackLogin } from "./slack.tsx";
import { CheckList, useChecks } from "./doctor.tsx";
import { useSettings } from "./settings.tsx";

const SETUP_DOC = "https://github.com/lilong7676/sidekick/blob/main/docs/setup.md";
const POLL_CHOICES = [1, 2, 3, 5, 10, 15, 30, 60];
const LINEAR_CHECKS = ["linear-app", "relay", "linear-projects"];

const handlerHint = (h: string) => ({
  sidekick: t("sidekick 自己起草，回复在收件箱等你批。", "sidekick drafts replies itself; they wait in the inbox for you."),
  desktop: t("Claude 桌面 app 的 Slack inbox 会话接（在那边说「开 Slack inbox」），这里不出审批卡。", "A Slack inbox session in the Claude desktop app takes them (say \"开 Slack inbox\" there); no approval cards here."),
  t3: t("T3 Code 里的分诊会话接，再分给处理的会话；T3 没开时消息先攒着。收件箱会换成看板，会话等你定的事都在那里。", "A triage thread in T3 Code takes them and hands them on; while T3 is closed they are kept. The inbox becomes a board of what your threads wait for you on."),
} as Record<string, string>)[h] ?? "";

function Pillish({ tone, children, live }: { tone: string; children: ComponentChildren; live?: boolean }) {
  return <span class={`pill p-${tone}`}>{live && <i class="pulse" />}{children}</span>;
}

function SlackCard({ state, checks }: { state: State | null; checks: Check[] }) {
  const { s, busy, save, noteFor } = useSettings();
  const [note, setNote, ownNote] = useNote();
  const [confirmRealtime, setConfirmRealtime] = useState(false);
  const login = useSlackLogin();
  const slack = state?.slack;
  const signedIn = checks.find((c) => c.id === "slack-login");
  const rt = slack?.realtime;
  const pill = !slack?.enabled
    ? <Pillish tone="gray">{t("没开", "Off")}</Pillish>
    : rt?.state === "connected"
      ? <Pillish tone="green">{t(`实时 · 已连 ${span(Date.now() - rt.since)}`, `Live · ${span(Date.now() - rt.since)}`)}</Pillish>
      : rt?.state === "off"
        ? <Pillish tone="green">{t("轮询", "Polling")}</Pillish>
        : <Pillish tone="amber">{rt?.state === "connecting" ? t("连接中", "Connecting") : t("已回退轮询", "Back to polling")}</Pillish>;
  const retry = async () => {
    try {
      await api("/api/realtime/retry", { method: "POST" });
      setNote({ group: "slack", tone: "ok", text: t("正在重连实时。", "Reconnecting realtime.") });
    } catch (e) {
      setNote({ group: "slack", tone: "bad", text: String((e as Error).message) });
    }
  };
  const n = noteFor("slack") ?? ownNote("slack");
  return (
    <div class="card flush">
      <div class="conn-hd"><span class="brandsq slack"><SlackMark s={18} /></span><div class="nm"><b>Slack</b><span>{t("私信你和 @你 的消息", "DMs and @-mentions of you")}</span></div>{pill}</div>
      {slack?.enabled && <SlackLines slack={slack} />}
      <div class="srow line">
        <div class="txt">
          <b>{t("登录", "Sign-in")}</b>
          <span class={login.job && login.job.state !== "idle" ? jobTone(login.job) : signedIn && signedIn.status !== "ok" ? "warnc" : ""}>
            {login.job && login.job.state !== "idle" ? login.job.message : signedIn ? (signedIn.status === "ok" ? t("已登录", "Signed in") : signedIn.detail) : t("看诊断里的结果", "See diagnostics")}
          </span>
        </div>
        <div class="ctl"><SlackLoginButton {...login} primary={signedIn ? signedIn.status !== "ok" : false} label={signedIn?.status === "ok" ? t("重新登录", "Sign in again") : undefined} /></div>
      </div>
      {s && (
        <>
          <div class="srow line">
            <div class="txt"><b>{t("谁来处理", "Handled by")}</b></div>
            <div class="ctl">
              <Segmented value={s.handler} disabled={busy} options={[["sidekick", "sidekick"], ["desktop", t("桌面 app", "Desktop app")], ["t3", "T3 Code"]]} onPick={(v) => save("slack", { handler: v }, t("已保存，下一轮采集生效。", "Saved: it takes effect from the next collect."))} />
            </div>
          </div>
          <div class="seg-hint">{handlerHint(s.handler)}</div>
          <div class="srow line">
            <div class="txt">
              <b>{t("实时模式", "Realtime mode")}</b>
              <span>{t("新消息几秒内就处理", "New messages are handled within seconds")}</span>
            </div>
            <div class="ctl">
              {rt?.state === "fallback" && <button class="btn sm ghost" onClick={retry}>{t("现在重试", "Retry now")}</button>}
              <Switch on={s.realtime} disabled={busy} onChange={(on) => {
                if (on) return setConfirmRealtime(true);
                setConfirmRealtime(false);
                save("slack", { realtime: false }, t("实时模式已关，只按间隔轮询。", "Realtime mode is off: polling only."));
              }} />
            </div>
          </div>
          {confirmRealtime && (
            <div class="confirm">
              <div>{t("实时模式连的是 Slack 网页版内部的 websocket，不是官方 API，Slack 一改版就可能失效。", "Realtime mode uses the internal websocket of Slack's web app, not an official API, so it may break whenever Slack changes.")}</div>
              <div class="muted small">{t("掉线、3 分钟连不上或登录失效时自动回退轮询，15 分钟后再试并通知你一次。轮询一直在跑，不漏消息。", "If it drops, cannot connect for 3 minutes or the sign-in expires, it falls back to polling, tries again 15 minutes later and tells you once. Polling always runs, so nothing is missed.")}</div>
              <div class="acts">
                <button class="btn pri sm" disabled={busy} onClick={() => { setConfirmRealtime(false); save("slack", { realtime: true }, t("实时模式已开，几秒内连上。", "Realtime mode is on: it connects in a few seconds.")); }}>{t("知道了，开启", "Got it, turn it on")}</button>
                <button class="btn sm ghost" onClick={() => setConfirmRealtime(false)}>{t("算了", "Never mind")}</button>
              </div>
            </div>
          )}
          <div class="srow line">
            <div class="txt">
              <b>{t("轮询间隔", "Polling interval")}</b>
              <span>{s.realtime ? t("实时开着时只是兜底，可以放长些", "Only a backup while realtime is on") : t("没开实时时，靠它收消息", "How messages come in while realtime is off")}</span>
            </div>
            <div class="ctl">
              <select value={s.pollMinutes ?? ""} disabled={busy} onChange={(e) => { const v = (e.target as HTMLSelectElement).value; save("slack", { pollMinutes: v ? Number(v) : null }, t("轮询间隔已保存，马上生效。", "Polling interval saved.")); }}>
                <option value="">{t(`默认（${s.defaults.pollMinutes} 分钟）`, `Default (${s.defaults.pollMinutes} min)`)}</option>
                {POLL_CHOICES.map((m) => <option key={m} value={m}>{t(`每 ${m} 分钟`, `Every ${m} min`)}</option>)}
              </select>
            </div>
          </div>
        </>
      )}
      {n && <div class={`gnote ${n.tone}`}>{n.text}</div>}
    </div>
  );
}

function linearPill(state: State | null) {
  const r = state?.linear?.relay;
  if (!state?.linear) return <Pillish tone="gray">{t("没接", "Not set up")}</Pillish>;
  if (state.linear.failure) return <Pillish tone="coral">{t("出错了", "Failing")}</Pillish>;
  if (!r) return <Pillish tone="amber">{t("没配中转", "No relay")}</Pillish>;
  if (r.state === "connected") return <Pillish tone="green">{t("已连接", "Connected")}</Pillish>;
  if (r.state === "connecting") return <Pillish tone="amber" live>{t("连接中", "Connecting")}</Pillish>;
  return <Pillish tone="coral">{t("断开", "Down")}</Pillish>;
}

function LinearCard({ state, onOpen }: { state: State | null; onOpen: () => void }) {
  const l = state?.linear;
  const r = l?.relay;
  return (
    <div class="card flush">
      <button class="conn-hd click" onClick={onOpen}>
        <span class="brandsq linear"><LinearMark s={18} /></span>
        <div class="nm"><b>Linear</b><span>{t("派给 sidekick 的 issue 交给 T3 Code 做", "Issues handed to sidekick go to T3 Code")}</span></div>
        {linearPill(state)}<Icon name="right" size="s" />
      </button>
      {l ? (
        <dl class="kv">
          <dt>{t("中转", "Relay")}</dt>
          <dd>{!r ? t("没配", "Not set") : r.state === "connected"
            ? t(`已连 ${span(Date.now() - r.since)}${r.lastEventAt ? ` · 最近事件 ${clock(r.lastEventAt)}` : ""}`, `Connected ${span(Date.now() - r.since)}${r.lastEventAt ? ` · last event ${clock(r.lastEventAt)}` : ""}`)
            : r.error ?? (r.state === "connecting" ? t("连接中", "Connecting") : t("断开", "Down"))}</dd>
          <dt>{t("待处理", "Waiting")}</dt>
          <dd>{l.waiting ? t(`${l.waiting} 条，T3 开了就派`, `${l.waiting}, sent once T3 is open`) : "0"}</dd>
          {l.failure && <><dt>{t("问题", "Problem")}</dt><dd class="bad">{l.failure}</dd></>}
        </dl>
      ) : (
        <div class="seg-hint">{t("在 Linear 把 issue 派给你自己的 app，T3 Code 接手去做，进度写回 Linear。", "Delegate an issue to your own Linear app and a T3 Code thread works on it, reporting back in Linear.")}</div>
      )}
    </div>
  );
}

function T3Card({ state, checks }: { state: State | null; checks: Check[] }) {
  const [h, setH] = useState<{ count: number; waiting: number; t3: "ok" | "down" | "idle" } | null>(null);
  const { s } = useSettings();
  useEffect(() => {
    api<{ items: Array<{ state: string }>; t3: "ok" | "down" | "idle" }>("/api/handoffs")
      .then((x) => setH({ count: x.items.length, waiting: x.items.filter((i) => i.state === "waiting").length, t3: x.t3 }))
      .catch(() => setH(null));
  }, [state?.doctor?.at]);
  const c = checks.find((x) => x.id === "t3");
  const used = s?.handler === "t3" || Boolean(state?.linear);
  const pill = !used ? <Pillish tone="gray">{t("没在用", "Not used")}</Pillish>
    : h?.t3 === "down" || c?.status === "fail" ? <Pillish tone="coral">{t("没开", "Closed")}</Pillish>
    : c && c.status !== "ok" ? <Pillish tone="amber">{t("要看看", "Check it")}</Pillish>
    : <Pillish tone="green">{t("开着", "Open")}</Pillish>;
  return (
    <div class="card flush">
      <div class="conn-hd"><span class="brandsq t3"><T3Mark s={20} /></span><div class="nm"><b>T3 Code</b><span>{t("交出去的 Slack 和 Linear 的活在这里做", "Where handed-off Slack and Linear work runs")}</span></div>{pill}</div>
      <dl class="kv">
        <dt>Slack</dt><dd>{s ? (s.handler === "t3" ? t("交给 T3 Code", "Handled in T3 Code") : t("不经过 T3", "Not through T3")) : "…"}</dd>
        <dt>Linear</dt><dd>{state?.linear ? t("交给 T3 Code", "Handled in T3 Code") : t("没接", "Not set up")}</dd>
        {h && h.count > 0 && <><dt>{t("最近 3 天", "Last 3 days")}</dt><dd>{t(`交出去 ${h.count} 个${h.waiting ? `，${h.waiting} 个在等你` : ""}`, `${h.count} handed off${h.waiting ? `, ${h.waiting} waiting for you` : ""}`)}</dd></>}
        {c && c.status !== "ok" && <><dt>{t("问题", "Problem")}</dt><dd class="warnc">{c.detail}</dd></>}
      </dl>
    </div>
  );
}

export function Connections({ state, onLinear, onDoctor }: { state: State | null; onLinear: () => void; onDoctor: () => void }) {
  const { report, checks } = useChecks(state?.doctor?.at);
  const bad = checks.filter((c) => c.status !== "ok").length;
  return (
    <>
      <h2 class="title">{t("连接", "Connections")}</h2>
      <p class="lead">{t("消息从哪来、交给谁处理。", "Where messages come from, and who handles them.")}</p>
      <SlackCard state={state} checks={checks} />
      <LinearCard state={state} onOpen={onLinear} />
      <T3Card state={state} checks={checks} />
      <div class="row-flex small muted list-foot">
        {report && (bad
          ? <span class="warnc">{t(`${bad} 项检查要看`, `${bad} checks to look at`)}</span>
          : <><span class="ok"><Icon name="check" size="s" /></span>{t(`${checks.length} 项检查正常 · ${clock(report.at)}`, `${checks.length} checks passed · ${clock(report.at)}`)}</>)}
        <button class="btn sm ghost right" onClick={onDoctor}>{t("看诊断", "Diagnostics")}</button>
      </div>
    </>
  );
}

// ---- the Linear page ------------------------------------------------------------------------------------

const credLabel = (k: Credential) => ({ clientId: "Client ID", clientSecret: "Client secret", relayUrl: t("中转地址", "Relay URL"), relayToken: t("中转密钥", "Relay token") })[k];
const CREDS: Credential[] = ["clientId", "clientSecret", "relayUrl", "relayToken"];

function Credentials({ l, onChanged }: { l: LinearSettings; onChanged: () => void }) {
  const [note, setNote] = useNote();
  const [cmd, setCmd] = useState("");
  const change = async (key: Credential) => {
    const r = await linearCredential(key);
    if (!r) return setCmd(`sidekick linear set ${key} < ${t("存着值的文件", "file-holding-the-value")}`);
    if (r.saved) {
      setNote({ group: "cred", tone: "ok", text: t(`${credLabel(key)} 已保存。`, `${credLabel(key)} saved.`) });
      onChanged();
    } else if (r.error) setNote({ group: "cred", tone: "bad", text: r.error });
  };
  const value = (k: Credential) => {
    if (!l.saved[k]) return <span class="muted small">{t("没填", "Not set")}</span>;
    if (k === "clientId" && l.clientIdTail) return <span class="mono">••••{l.clientIdTail}</span>;
    if (k === "relayUrl" && l.relayUrl) return <span class="mono ellipsis">{l.relayUrl.replace(/^https:\/\//, "")}</span>;
    return <span class="ok small">{t("已保存", "Saved")}</span>;
  };
  return (
    <>
      <div class="sec">{t("凭证", "Credentials")} <span class="muted normal">· {t("只存在本机，面板看不到原值", "kept on this Mac; the panel never sees them")}</span></div>
      <div class="card flush pad-y4">
        {CREDS.map((k) => (
          <div key={k} class="cred">
            <span class="k">{credLabel(k)}</span>
            <span class="v">{value(k)}</span>
            <button class="btn sm ghost" onClick={() => change(k)}><Icon name="key" size="s" />{l.saved[k] ? t("更换", "Change") : t("填写", "Set")}</button>
          </div>
        ))}
      </div>
      {cmd && <div class="tip"><Icon name="terminal" size="s" /><span>{t("浏览器里不能弹输入框，在终端运行：", "A browser cannot ask for it; run this in Terminal: ")}<code class="selectable">{cmd}</code></span></div>}
      {note && <div class={`gnote ${note.tone}`}>{note.text}</div>}
    </>
  );
}

function AllowList({ l, save }: { l: LinearSettings; save: (patch: { allow?: string[]; teams?: Record<string, string> }) => Promise<boolean> }) {
  const [v, setV] = useState("");
  const add = async () => {
    const who = v.trim();
    if (who && (await save({ allow: [...l.allow, who] }))) setV("");
  };
  return (
    <>
      <div class="sec">{t("谁能派活给 sidekick", "Who can hand work to sidekick")}</div>
      <div class="card flush">
        <div class="tchips">
          {l.allow.map((id) => (
            <span key={id} class="tchip" title={id}>{l.allowNames[id] ?? id}<button class="x" title={t("移出名单", "Remove")} onClick={() => save({ allow: l.allow.filter((x) => x !== id) })}><Icon name="x" size="s" /></button></span>
          ))}
          {l.allow.length === 0 && <span class="warnc small">{t("名单是空的：谁派的活都不接。先加上你自己。", "The list is empty, so no one's work is taken. Add yourself first.")}</span>}
        </div>
        <div class="addrow">
          <input placeholder={t("Linear 邮箱或用户 id", "Linear email or user id")} value={v} onInput={(e) => setV((e.target as HTMLInputElement).value)} onKeyDown={(e) => { if (e.key === "Enter") add(); }} />
          <button class="btn sm" disabled={!v.trim()} onClick={add}><Icon name="plus" size="s" />{t("添加", "Add")}</button>
        </div>
        <div class="seg-hint">{t("名单外的人派活，会回一句「这个 agent 只接受指定的人派活」。", "Anyone else gets a polite \"this agent only takes work from certain people\".")}</div>
      </div>
    </>
  );
}

function Teams({ l, checks, save }: { l: LinearSettings; checks: Check[]; save: (patch: { teams: Record<string, string> }) => Promise<boolean> }) {
  const [adding, setAdding] = useState(false);
  const [key, setKey] = useState("");
  const [dir, setDir] = useState("");
  const projects = checks.find((c) => c.id === "linear-projects");
  const entries = Object.entries(l.teams);
  const add = async () => {
    if (await save({ teams: { ...l.teams, [key.trim().toUpperCase()]: dir.trim() } })) { setAdding(false); setKey(""); setDir(""); }
  };
  const choose = async () => { const p = await pickFolder(); if (p) setDir(tilde(p)); };
  return (
    <>
      <div class="sec">{t("团队的 issue 在哪个项目里做", "Which project a team's issues run in")}</div>
      <div class="card flush pad-y4">
        {entries.map(([k, d]) => (
          <div key={k} class="teamrow">
            <span class="tkey">{k}</span><code class="grow ellipsis">{d}</code>
            <button class="ibtn" title={t("删掉，用回工作区", "Remove: back to the workspace")} onClick={() => { const next = { ...l.teams }; delete next[k]; save({ teams: next }); }}><Icon name="x" size="s" /></button>
          </div>
        ))}
        {adding ? (
          <div class="teamrow">
            <input class="key-in" placeholder="APP" value={key} maxLength={10} onInput={(e) => setKey((e.target as HTMLInputElement).value)} />
            <input class="grow" placeholder={t("~/项目目录", "~/project-folder")} value={dir} onInput={(e) => setDir((e.target as HTMLInputElement).value)} />
            {isNative() && <button class="btn sm ghost" onClick={choose}><Icon name="folder" size="s" /></button>}
            <button class="btn sm pri" disabled={!key.trim() || !dir.trim()} onClick={add}>{t("保存", "Save")}</button>
            <button class="btn sm ghost" onClick={() => setAdding(false)}>{t("取消", "Cancel")}</button>
          </div>
        ) : (
          <div class="teamrow">
            <button class="btn sm ghost" onClick={() => setAdding(true)}><Icon name="plus" size="s" />{t("加一个团队", "Add a team")}</button>
            <span class="muted small right">{t("没配的用工作区目录", "Others use the workspace")}</span>
          </div>
        )}
      </div>
      {projects && projects.status !== "ok" && <div class="tip warnc"><Icon name="info" size="s" /><span>{projects.detail}</span></div>}
    </>
  );
}

function NotSetUp() {
  const [copied, setCopied] = useState("");
  const ask = t(
    `照这份指南的第 7 步，帮我把 sidekick 接上 Linear：${SETUP_DOC}#7-linear-optional 。要密钥或要我登录的步骤，告诉我做什么，让我自己来。`,
    `Follow step 7 of this guide to connect sidekick to Linear for me: ${SETUP_DOC}#7-linear-optional . For anything that needs a secret or my sign-in, tell me what to do and let me do it.`,
  );
  const copy = async () => {
    setCopied((await copyText(ask)) ? t("已复制，贴给你的 agent", "Copied: paste it to your agent") : t("复制失败", "Could not copy"));
    setTimeout(() => setCopied(""), 3000);
  };
  const step = (n: number, title: string, text: string, action?: ComponentChildren) => (
    <div class="step"><span class="stepn">{n}</span><div class="txt"><b>{title}</b><span>{text}</span></div>{action}</div>
  );
  return (
    <>
      <div class="card agentbox">
        <div class="row-flex"><b>{t("交给你的 agent 来接", "Let your agent set it up")}</b><span class="pill p-violet right">{t("推荐", "Easiest")}</span></div>
        <div class="small muted">{t("把这句话发给你本机的 Claude Code，它会照设置指南一步步带你做完，要密钥时让你自己填。", "Send this to Claude Code on this Mac: it walks you through the setup guide, and asks you to enter any secret yourself.")}</div>
        <div class="acts">
          <button class="btn pri sm" onClick={copy}><Icon name="copy" size="s" />{copied || t("复制给 agent 的话", "Copy the request")}</button>
          <button class="btn sm" onClick={() => openLink(`${SETUP_DOC}#7-linear-optional`)}><Icon name="book" size="s" />{t("看设置指南", "Setup guide")}</button>
        </div>
      </div>
      <div class="sec">{t("自己接，四步", "Or by hand, four steps")}</div>
      <div class="card flush">
        <div class="steps">
          {step(1, t("部署中转", "Deploy the relay"), t("在你自己的 Cloudflare 账号里跑一个 Worker，替 Mac 收 Linear 的事件，睡眠时也不丢。", "A Worker in your own Cloudflare account takes Linear's events for the Mac, so nothing is lost while it sleeps."),
            <button class="btn sm" onClick={() => openLink(`${SETUP_DOC}#71-deploy-the-relay`)}><Icon name="out" size="s" />{t("步骤", "Steps")}</button>)}
          {step(2, t("建 Linear App", "Create the Linear app"), t("在 Linear 设置里新建应用（要管理员），回调地址填中转的地址。", "A new application in Linear's settings (needs an admin), with the relay's address as the callback."),
            <button class="btn sm" onClick={() => openLink(`${SETUP_DOC}#72-create-the-linear-app`)}><Icon name="out" size="s" />{t("步骤", "Steps")}</button>)}
          {step(3, t("填凭证", "Enter the credentials"), t("在下面填 Client ID、Client secret、中转地址和中转密钥，填完重启 daemon。", "Client ID, client secret, relay URL and relay token, below; then restart the daemon."))}
          {step(4, t("选谁能派活", "Choose who can hand work over"), t("接上后在这页加名单，只认名单里的人。", "Once connected, add people on this page; only they are listened to."))}
        </div>
      </div>
    </>
  );
}

export function LinearPage({ state, onBack }: { state: State | null; onBack: () => void }) {
  const [l, setL] = useState<LinearSettings | null>(null);
  const [err, setErr] = useState("");
  const [note, setNote] = useNote();
  const { checks } = useChecks(state?.doctor?.at);
  const load = () => api<LinearSettings>("/api/linear").then((x) => { setL(x); setErr(""); }).catch((e) => setErr(String(e.message)));
  useEffect(() => { load(); }, [state?.linear?.relay?.state, state?.linear?.waiting, state?.doctor?.at]);

  const save = async (patch: { allow?: string[]; teams?: Record<string, string> }) => {
    try {
      setL(await api<LinearSettings>("/api/linear", { method: "PUT", body: patch }));
      setNote({ group: "linear", tone: "ok", text: t("已保存，下一次派活生效。", "Saved: it applies from the next delegation.") });
      return true;
    } catch (e) {
      setNote({ group: "linear", tone: "bad", text: String((e as Error).message) });
      return false;
    }
  };
  const restart = async () => {
    try {
      await api("/api/daemon/restart", { method: "POST" });
      setNote({ group: "linear", tone: "ok", text: t("daemon 正在重启，几秒后自动重连。", "The daemon is restarting: the panel reconnects in a few seconds.") });
    } catch (e) {
      setNote({ group: "linear", tone: "bad", text: String((e as Error).message) });
    }
  };

  const r = l?.status?.relay;
  const days = l?.tokenExpiresAt ? Math.max(0, Math.round((l.tokenExpiresAt - Date.now()) / 86_400_000)) : null;
  const mine = checks.filter((c) => LINEAR_CHECKS.includes(c.id) && c.status !== "ok");
  return (
    <>
      <button class="back" onClick={onBack}><Icon name="left" size="s" />{t("连接", "Connections")}</button>
      <div class="row-flex page-hd">
        <span class="brandsq linear lg"><LinearMark s={20} /></span>
        <div><h2 class="title flat">Linear</h2><div class="lead flat">{t("在 Linear 把 issue 派给 sidekick，T3 Code 接手去做。", "Delegate an issue to sidekick in Linear; T3 Code does the work.")}</div></div>
      </div>
      {err && <div class="error">{err}</div>}
      {l?.restartNeeded && (
        <div class="banner warn"><Icon name="refresh" size="s" /><span>{t("中转的设置改了，重启 daemon 后生效。", "Relay settings changed: restart the daemon to use them.")}</span>
          <ConfirmButton cls="btn sm pri" label={t("重启", "Restart")} confirmLabel={t("确认重启", "Confirm")} onConfirm={restart} /></div>
      )}
      {note && <div class={`gnote ${note.tone}`}>{note.text}</div>}
      {l && !l.on && <NotSetUp />}
      {l?.on && (
        <>
          <div class="statgrid">
            <div class="stat">
              <div class="k"><i class={`dot ${r?.state === "connected" ? "d-ok" : r?.state === "connecting" ? "d-warn" : "d-bad"}`} />{t("中转", "Relay")}</div>
              <div class="v">{!r ? t("没配", "Not set") : r.state === "connected" ? t("已连接", "Connected") : r.state === "connecting" ? t("连接中", "Connecting") : t("断开", "Down")}</div>
              <div class="s">{r?.state === "connected" ? (r.lastEventAt ? t(`${clock(r.lastEventAt)} 有事件`, `event at ${clock(r.lastEventAt)}`) : t(`已连 ${span(Date.now() - r.since)}`, `${span(Date.now() - r.since)}`)) : r?.error ?? ""}</div>
            </div>
            <div class="stat">
              <div class="k"><Icon name="key" size="s" />App token</div>
              <div class="v">{days === null ? t("还没换", "None yet") : t(`还剩 ${days} 天`, `${days} days left`)}</div>
              <div class="s">{days === null ? t("第一次派活时自动换", "Fetched on first use") : t("快到期时自动续", "Renewed on its own")}</div>
            </div>
            <div class="stat">
              <div class="k"><Icon name="inbox" size="s" />{t("待处理", "Waiting")}</div>
              <div class="v">{l.status?.waiting ?? 0}</div>
              <div class="s">{l.status?.failure ?? t("T3 没开时会攒着", "Kept while T3 is closed")}</div>
            </div>
          </div>
          {mine.length > 0 && <><div class="sec">{t("要处理的问题", "To fix")}</div><CheckList checks={mine} /></>}
          <AllowList l={l} save={save} />
          <Teams l={l} checks={checks} save={save} />
        </>
      )}
      {l && <Credentials l={l} onChanged={load} />}
      {l?.on && (
        <div class="row-flex small list-foot">
          <button class="btn sm ghost" onClick={() => openLink(`${SETUP_DOC}#7-linear-optional`)}><Icon name="book" size="s" />{t("设置指南", "Setup guide")}</button>
        </div>
      )}
    </>
  );
}
