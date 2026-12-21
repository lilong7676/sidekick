// Settings: a directory of a few groups, each row showing its current value, and a page per group.
// Slack's own settings (who handles it, realtime, polling) live on the Connections page.

import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { api, isNative, native, pickFolder, type State } from "./api.ts";
import { t, type LangSetting } from "../src/i18n.ts";
import { clock, ConfirmButton, Group, hhmm, Icon, type IconName, minutes, openLink, Row, Segmented, SubHead, Switch, tilde, useNote } from "./ui.tsx";
import { DoctorPage } from "./doctor.tsx";

export interface SettingsView {
  mode: "semi" | "full"; model: string | null; effort: string | null; root: string; runningRoot: string;
  realtime: boolean; pollMinutes: number | null; threadMergeHours: number | null; dmMergeHours: number | null;
  continueIn: "terminal" | "desktop";
  handler: "sidekick" | "desktop" | "t3";
  notifyMacos: boolean; notifySlackDm: boolean;
  skipUsers: string[]; skipChannels: string[]; workHours: { start: number; end: number; weekends: boolean } | null;
  autoFull: { windows: Array<{ start: number; end: number }>; weekends: boolean } | null;
  signReplies: boolean; signApproved: string | null; signAuto: string | null;
  pickupReaction: string | null;
  language: LangSetting;
  defaults: { model: string; effort: string | null; pollMinutes: number; pickupReaction: string | null; signApproved: string; signAuto: string }; models: string[]; efforts: string[]; restartNeeded?: boolean;
}

/** settings.json through the daemon; a change's feedback is kept by group. */
export function useSettings() {
  const [s, setS] = useState<SettingsView | null>(null);
  const [loadErr, setLoadErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [, setNote, noteFor] = useNote();
  useEffect(() => { api<SettingsView>("/api/settings").then(setS).catch((e) => setLoadErr(String(e.message))); }, []);
  const save = async (group: string, patch: Record<string, unknown>, text: string): Promise<boolean> => {
    setBusy(true);
    try {
      const x = await api<SettingsView>("/api/settings", { method: "PUT", body: patch });
      setS(x);
      setNote({ group, tone: "ok", text: x.restartNeeded ? t("已保存，重启 daemon 后生效。", "Saved. It takes effect after a daemon restart.") : text });
      return true;
    } catch (e) {
      setNote({ group, tone: "bad", text: String((e as Error).message) });
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { s, loadErr, busy, save, setNote, noteFor };
}

export type SettingsPage = "home" | "replies" | "filter" | "notify" | "model" | "continue" | "workspace" | "language" | "doctor" | "about";

const langName = (v: LangSetting) => (v === "zh" ? "中文" : v === "en" ? "English" : t("跟随系统", "Follow system"));

function Item({ icon, color, label, sub, value, onClick }: { icon: IconName; color: string; label: ComponentChildren; sub?: string; value?: ComponentChildren; onClick: () => void }) {
  return (
    <button class="gi" onClick={onClick}>
      <span class="sq" style={{ background: color }}><Icon name={icon} size="s" /></span>
      <span class="lab"><b>{label}</b>{sub && <span>{sub}</span>}</span>
      {value !== undefined && <span class="val">{value}</span>}
      <Icon name="right" size="s" />
    </button>
  );
}

const windowsText = (s: SettingsView) => s.autoFull?.windows.map((w) => `${hhmm(w.start)}–${hhmm(w.end % 1440)}`).join("、") ?? "";

function Home({ state, s, go }: { state: State | null; s: SettingsView; go: (p: SettingsPage) => void }) {
  const [note, setNote] = useNote();
  const d = state?.doctor;
  const restart = async () => {
    try {
      await api("/api/daemon/restart", { method: "POST" });
      setNote({ group: "daemon", tone: "ok", text: t("daemon 正在重启，几秒后自动重连。", "The daemon is restarting: the panel reconnects in a few seconds.") });
    } catch (e) {
      setNote({ group: "daemon", tone: "bad", text: String((e as Error).message) });
    }
  };
  return (
    <>
      <h2 class="title">{t("设置", "Settings")}</h2>
      <div class="glist">
        <Item icon="msg" color="linear-gradient(135deg,#7c5cff,#a78bfa)" label={t("回复方式", "Replies")} sub={t("托管、署名、接手表情", "Mode, signature, reaction")}
          value={(s.mode === "full" ? t("全托管", "Full auto") : t("半托管", "Approve first")) + (s.mode === "semi" && s.autoFull ? t(" · 定时全托管", " · scheduled") : "")} onClick={() => go("replies")} />
        <Item icon="filter" color="linear-gradient(135deg,#f59f00,#ffc94d)" label={t("处理哪些消息", "Which messages")} sub={t("上班时间、跳过的人和频道、合并", "Hours, skipped people and channels, merging")}
          value={s.workHours ? `${s.workHours.start}–${s.workHours.end}${t(" 点", "h")}` : t("随时", "Any time")} onClick={() => go("filter")} />
        <Item icon="bell" color="linear-gradient(135deg,#ff6b6b,#ff9a8b)" label={t("通知", "Notifications")}
          value={[s.notifyMacos && "macOS", s.notifySlackDm && t("Slack 私信", "Slack DM")].filter(Boolean).join(" · ") || t("关", "Off")} onClick={() => go("notify")} />
      </div>
      <div class="glist">
        <Item icon="cpu" color="linear-gradient(135deg,#3b82f6,#60a5fa)" label={t("模型", "Model")} sub={t("派活和 Slack 任务共用", "For assigned and Slack tasks")}
          value={`${s.model ?? s.defaults.model}${s.effort ? ` · ${s.effort}` : ""}`} onClick={() => go("model")} />
        <Item icon="terminal" color="linear-gradient(135deg,#12b886,#63e6be)" label={t("在 Claude 里继续", "Continue in Claude")}
          value={s.continueIn === "terminal" ? t("终端", "Terminal") : t("桌面 app", "Desktop app")} onClick={() => go("continue")} />
        <Item icon="folder" color="linear-gradient(135deg,#868e96,#adb5bd)" label={t("工作区", "Workspace")} value={tilde(s.root)} onClick={() => go("workspace")} />
      </div>
      <div class="glist">
        <Item icon="globe" color="linear-gradient(135deg,#15aabf,#66d9e8)" label="语言 · Language" value={langName(s.language)} onClick={() => go("language")} />
        <Item icon="pulse" color="linear-gradient(135deg,#12b886,#38d9a9)" label={t("诊断", "Diagnostics")}
          value={!d ? undefined : d.fail ? <span class="bad">{t(`${d.fail} 项异常`, `${d.fail} failing`)}</span> : d.warn ? <span class="warnc">{t(`${d.warn} 项要看`, `${d.warn} to check`)}</span> : <span class="ok">{t("正常", "All good")}</span>}
          onClick={() => go("doctor")} />
        <Item icon="info" color="linear-gradient(135deg,#495057,#868e96)" label={<>{t("关于", "About")}{state?.update && <span class="new">{t("有新版", "Update")}</span>}</>} value={state?.version} onClick={() => go("about")} />
      </div>
      <div class="row-flex small muted list-foot">
        sidekick {state?.version ?? ""}
        <ConfirmButton cls="btn sm ghost right" label={<><Icon name="refresh" size="s" />{t("重启 daemon", "Restart daemon")}</>} confirmLabel={t("确认重启（在跑的任务会重新排队）", "Confirm (running tasks are re-queued)")} onConfirm={restart} />
      </div>
      {note && <div class={`gnote ${note.tone}`}>{note.text}</div>}
    </>
  );
}

/** An emoji name, saved when the field is left or Enter pressed; back to the saved one if that fails. */
function EmojiField({ value, busy, onSave }: { value: string; busy: boolean; onSave: (emoji: string) => Promise<boolean> }) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  const commit = async () => {
    const emoji = v.trim().replace(/^:|:$/g, "");
    if (!emoji || emoji === value) return setV(value);
    if (!(await onSave(emoji))) setV(value);
  };
  return (
    <span class="emoji-field"><span class="muted">:</span><input class="emoji" value={v} disabled={busy} spellcheck={false} onInput={(e) => setV((e.target as HTMLInputElement).value)} onChange={commit} /><span class="muted">:</span></span>
  );
}

/** A signature line, saved when the field is left or Enter pressed; blank (or the default typed out) is the default. */
function SignField({ value, fallback, busy, onSave }: { value: string | null; fallback: string; busy: boolean; onSave: (v: string | null) => Promise<boolean> }) {
  const [v, setV] = useState(value ?? "");
  useEffect(() => setV(value ?? ""), [value]);
  const commit = async () => {
    const typed = v.trim();
    const next = !typed || typed === fallback ? null : typed;
    if (next === value) return setV(value ?? "");
    if (!(await onSave(next))) setV(value ?? "");
  };
  return <input class="sign-in" value={v} placeholder={fallback} maxLength={80} disabled={busy} spellcheck={false} onInput={(e) => setV((e.target as HTMLInputElement).value)} onChange={commit} />;
}

type Ctx = ReturnType<typeof useSettings> & { s: SettingsView };

function Replies({ s, busy, save, noteFor, state }: Ctx & { state: State | null }) {
  const setWindow = (i: number, w: { start: number; end: number }) =>
    s.autoFull && save("auto", { autoFull: { ...s.autoFull, windows: s.autoFull.windows.map((x, k) => (k === i ? w : x)) } }, t("时段已保存。", "Time window saved."));
  return (
    <>
      <Group note={noteFor("mode")}>
        <div class="optcards">
          <button class={`opt ${s.mode === "semi" ? "on" : ""}`} disabled={busy} onClick={() => s.mode !== "semi" && save("mode", { mode: "semi" }, t("已切到半托管：回复都要你批。", "Approve first: every reply waits for you."))}>
            <b><Icon name="shield" size="s" />{t("半托管", "Approve first")}</b><span>{t("每条回复都等你批了再发", "Every reply waits for your approval")}</span>
          </button>
          <button class={`opt hot ${s.mode === "full" ? "on" : ""}`} disabled={busy} onClick={() => s.mode !== "full" && save("mode", { mode: "full" }, t("已切到全托管：回复直接发出，每条私信你一份。", "Full auto: replies go out directly; you get a DM copy of each."))}>
            <b><Icon name="zap" size="s" />{t("全托管", "Full auto")}</b><span>{t("直接以你的名义发，每条私信你一份", "Sent in your name; a DM copy of each")}</span>
          </button>
        </div>
        <div class="seg-hint">{s.mode === "semi"
          ? t("agent 起草的 Slack 回复，都要你批了才发。", "Every Slack reply the agent drafts waits for your approval.")
          : t("适合请假值班。拿不准的仍交给你；切换前已在等你的回复，仍然等你批。", "For when you are away. Anything unsure still comes to you; replies already waiting still wait.")}</div>
      </Group>
      <Group note={noteFor("auto")}>
        <Row label={t("定时全托管", "Scheduled full auto")} hint={s.mode === "full"
          ? t("上面选了全托管，时段不起作用。", "Full auto is on above, so the windows do nothing.")
          : state?.mode === "full" && state.modeUntil
            ? <span class="warnc">{t(`现在就在全托管时段里，到 ${clock(state.modeUntil)}。`, `In a full auto window now, until ${clock(state.modeUntil)}.`)}</span>
            : t("时段内直接发，其余时间等你批，切换时提醒你", "Direct inside the window, approval outside it; you are told when it switches")}>
          <Switch on={s.autoFull !== null} disabled={busy} onChange={(on) => save("auto", { autoFull: on ? { windows: [{ start: 12 * 60, end: 13 * 60 + 30 }], weekends: false } : null }, on ? t("已打开定时全托管。", "Scheduled full auto is on.") : t("已关闭定时全托管。", "Scheduled full auto is off."))} />
        </Row>
        {s.autoFull && (
          <>
            <div class="tchips">
              {s.autoFull.windows.map((w, i) => (
                <span key={i} class="tchip time">
                  <Icon name="clock" size="s" />
                  <input type="time" value={hhmm(w.start)} disabled={busy} onChange={(e) => setWindow(i, { ...w, start: minutes((e.target as HTMLInputElement).value) })} />
                  –
                  <input type="time" value={hhmm(w.end % 1440)} disabled={busy} onChange={(e) => setWindow(i, { ...w, end: minutes((e.target as HTMLInputElement).value) || 1440 })} />
                  {s.autoFull!.windows.length > 1 && <button class="x" title={t("删掉这个时段", "Delete")} disabled={busy} onClick={() => save("auto", { autoFull: { ...s.autoFull!, windows: s.autoFull!.windows.filter((_, k) => k !== i) } }, t("已删掉这个时段。", "Time window deleted."))}><Icon name="x" size="s" /></button>}
                </span>
              ))}
              {s.autoFull.windows.length < 6 && (
                <button class="tchip add" disabled={busy} onClick={() => save("auto", { autoFull: { ...s.autoFull!, windows: [...s.autoFull!.windows, { start: 18 * 60, end: 19 * 60 }] } }, t("已加一个时段。", "Time window added."))}><Icon name="plus" size="s" />{t("加时段", "Add")}</button>
              )}
            </div>
            <Row label={t("周末也按时段", "Weekends too")} hint={t("关着时，周六、周日不自动切换", "When off, no switching on weekends")}>
              <Switch on={s.autoFull.weekends} disabled={busy} onChange={(on) => save("auto", { autoFull: { ...s.autoFull!, weekends: on } }, on ? t("周末也按时段切换。", "Switches on weekends too.") : t("周末不自动切换。", "No switching on weekends."))} />
            </Row>
          </>
        )}
      </Group>
      <Group note={noteFor("sign")}>
        <Row label={t("回复带署名行", "Signature line")} hint={t("让对方知道这是 sidekick 起草的", "Tells people sidekick drafted it")} more={t("你批准的和全托管自动发出的各用一行，下面可以改，留空就用默认的。写 :robot_face: 这类表情代码，Slack 里会显示成表情。你在 Slack 里自己把草稿发出去的不带。", "One line for replies you approved and one for full auto ones; edit them below, or leave blank for the default. Emoji codes like :robot_face: show as emoji in Slack. Drafts you send yourself in Slack get none.")}>
          <Switch on={s.signReplies} disabled={busy} onChange={(on) => save("sign", { signReplies: on }, on ? t("之后的回复会带署名行。", "Replies now carry the signature line.") : t("之后的回复不带署名行。", "Replies now have no signature line."))} />
        </Row>
        {s.signReplies && (
          <>
            <Row label={t("你批准的", "Approved by you")}>
              <SignField value={s.signApproved} fallback={s.defaults.signApproved} busy={busy} onSave={(v) => save("sign", { signApproved: v }, v ? t("署名已保存。", "Signature saved.") : t("已改回默认署名。", "Back to the default signature."))} />
            </Row>
            <Row label={t("全托管自动发的", "Sent in full auto")}>
              <SignField value={s.signAuto} fallback={s.defaults.signAuto} busy={busy} onSave={(v) => save("sign", { signAuto: v }, v ? t("署名已保存。", "Signature saved.") : t("已改回默认署名。", "Back to the default signature."))} />
            </Row>
            <div class="slackmsg"><div class="sig">{s.signApproved ?? s.defaults.signApproved}</div>{t("好的，我看一下。", "Sure, let me take a look.")}</div>
          </>
        )}
        <Row label={t("确认要回时点表情", "Reaction when answering")} hint={t("以你的名义点，「谢谢」「好的」这类不点", "From you; none on a “thanks” or an “ok”")} more={t("会话确认要回一条消息时（桌面 app 或 T3 Code 的会话跑 sidekick ack），或 sidekick 开始处理私信你、@你的消息时点，让对方知道在处理了。判断不用回的不点；一个对话只点一个。", "When a session decides to answer (a desktop app or T3 Code session runs sidekick ack), or sidekick starts on a DM or @-mention, so the sender knows. Nothing on what needs no answer; one per conversation.")}>
          {s.pickupReaction !== null && <EmojiField value={s.pickupReaction} busy={busy} onSave={(emoji) => save("sign", { pickupReaction: emoji }, t(`之后要回的消息会点 :${emoji}:。`, `Messages to be answered get :${emoji}:.`))} />}
          <Switch on={s.pickupReaction !== null} disabled={busy} onChange={(on) => {
            const emoji = s.defaults.pickupReaction ?? "eyes";
            save("sign", { pickupReaction: on ? emoji : false }, on ? t(`之后要回的消息会点 :${emoji}:。`, `Messages to be answered get :${emoji}:.`) : t("之后不点表情。", "No emoji from now on."));
          }} />
        </Row>
      </Group>
    </>
  );
}

interface Known { id: string; name: string; messages: number }

/** Skipped people or channels as removable chips, plus the recent ones to add. */
function SkipList({ ids, known, busy, prefix, onChange }: { ids: string[]; known: Known[]; busy: boolean; prefix: string; onChange: (ids: string[]) => void }) {
  const name = (id: string) => known.find((k) => k.id === id)?.name ?? id;
  const addable = known.filter((k) => !ids.includes(k.id));
  return (
    <div class="tchips">
      {ids.map((id) => (
        <span key={id} class="tchip">{prefix}{name(id)}<button class="x" disabled={busy} title={t("不再跳过", "Stop skipping")} onClick={() => onChange(ids.filter((x) => x !== id))}><Icon name="x" size="s" /></button></span>
      ))}
      {addable.length > 0 && (
        <select class="tchip add" value="" disabled={busy} onChange={(e) => { const v = (e.target as HTMLSelectElement).value; if (v) onChange([...ids, v]); }}>
          <option value="">{t("＋ 添加", "+ Add")}</option>
          {addable.map((k) => <option key={k.id} value={k.id}>{prefix}{k.name}{t(`（${k.messages} 条）`, ` (${k.messages})`)}</option>)}
        </select>
      )}
      {ids.length === 0 && addable.length === 0 && <span class="muted small">{t("账本里还没有最近的消息。", "No recent messages recorded yet.")}</span>}
    </div>
  );
}

/** How long a conversation keeps its task (settings.ts threadMergeHours / dmMergeHours); null: no limit. */
const mergeChoices = (): Array<{ hours: number | null; label: string }> => [
  { hours: null, label: t("不限时间", "No limit") },
  { hours: 24, label: t("1 天内", "Within 1 day") },
  { hours: 8, label: t("8 小时内", "Within 8 hours") },
  { hours: 2, label: t("2 小时内", "Within 2 hours") },
  { hours: 0.5, label: t("30 分钟内", "Within 30 min") },
  { hours: 0, label: t("不并", "Never") },
];

function MergeSelect({ value, busy, onPick }: { value: number | null; busy: boolean; onPick: (hours: number | null) => void }) {
  const choices = mergeChoices();
  const known = choices.some((c) => c.hours === value);
  return (
    <select value={value === null ? "none" : String(value)} disabled={busy} onChange={(e) => { const v = (e.target as HTMLSelectElement).value; onPick(v === "none" ? null : Number(v)); }}>
      {!known && <option value={String(value)}>{t(`${value} 小时内`, `Within ${value} hours`)}</option>}
      {choices.map((c) => <option key={String(c.hours)} value={c.hours === null ? "none" : String(c.hours)}>{c.label}</option>)}
    </select>
  );
}

const HOURS = Array.from({ length: 25 }, (_, h) => h);

function Filter({ s, busy, save, noteFor }: Ctx) {
  const [known, setKnown] = useState<{ people: Known[]; channels: Known[] }>({ people: [], channels: [] });
  useEffect(() => { api<{ people: Known[]; channels: Known[] }>("/api/slack/people").then(setKnown).catch(() => {}); }, []);
  const saved = t("已保存，下一条新消息生效。", "Saved: it applies from the next message.");
  return (
    <>
      <Group title={t("上班时间", "Working hours")} note={noteFor("hours")}>
        <Row label={t("下班时间只收不处理", "Hold messages after hours")} hint={t("照样记下，到上班时间再处理", "Still recorded, handled once working hours start")}>
          <Switch on={s.workHours !== null} disabled={busy} onChange={(on) => save("hours", { workHours: on ? { start: 9, end: 20, weekends: false } : null }, on ? t("已打开：下班时间的消息上班再处理。", "On: after-hours messages wait.") : t("已关闭：随时处理。", "Off: handled any time."))} />
        </Row>
        {s.workHours && (
          <>
            <Row label={t("时间", "Hours")} hint={t("按这台电脑的时间", "By this Mac's clock")}>
              <select value={s.workHours.start} disabled={busy} onChange={(e) => save("hours", { workHours: { ...s.workHours!, start: Number((e.target as HTMLSelectElement).value) } }, t("已保存。", "Saved."))}>
                {HOURS.slice(0, 24).map((h) => <option key={h} value={h}>{h}:00</option>)}
              </select>
              <span class="muted">–</span>
              <select value={s.workHours.end} disabled={busy} onChange={(e) => save("hours", { workHours: { ...s.workHours!, end: Number((e.target as HTMLSelectElement).value) } }, t("已保存。", "Saved."))}>
                {HOURS.slice(1).map((h) => <option key={h} value={h}>{h}:00</option>)}
              </select>
            </Row>
            <Row label={t("周末也处理", "Weekends too")} hint={t("关着时，周末的消息等到周一", "When off, weekend messages wait until Monday")}>
              <Switch on={s.workHours.weekends} disabled={busy} onChange={(on) => save("hours", { workHours: { ...s.workHours!, weekends: on } }, on ? t("周末也处理。", "Weekends handled too.") : t("周末只收不处理。", "Weekend messages are held."))} />
            </Row>
          </>
        )}
      </Group>
      <Group title={t("跳过", "Skip")} note={noteFor("skip")} foot={t("跳过的照样记下，在「已结束」里点开可以「仍然处理」。这些规则在启动 agent 前判断，不花钱。", "Skipped messages are still recorded: open one under Finished and click Process anyway. Checked before the agent starts, so they cost nothing.")}>
        <Row label={t("这些人的消息", "Messages from")} hint={t("比如通知机器人", "Say, notification bots")} />
        <SkipList ids={s.skipUsers} known={known.people} busy={busy} prefix="" onChange={(ids) => save("skip", { skipUsers: ids }, saved)} />
        <Row label={t("这些频道里的 @", "@-mentions in")} hint={t("比如 @ 全员的公告频道", "Say, announcement channels")} />
        <SkipList ids={s.skipChannels} known={known.channels} busy={busy} prefix="#" onChange={(ids) => save("skip", { skipChannels: ids }, saved)} />
      </Group>
      <Group title={t("同一对话的新消息并进原任务", "Follow-ups join the task")} note={noteFor("merge")} foot={t("并进去就接着原来的会话处理：记得前面查过、起草过什么，一个对话只留一张审批卡。", "A follow-up carries on in the same session: it remembers what it looked up and drafted, and a conversation keeps a single approval card.")}>
        <Row label={t("同一个 thread", "Same thread")}><MergeSelect value={s.threadMergeHours} busy={busy} onPick={(h) => save("merge", { threadMergeHours: h }, saved)} /></Row>
        <Row label={t("同一个私信", "Same DM")}><MergeSelect value={s.dmMergeHours} busy={busy} onPick={(h) => save("merge", { dmMergeHours: h }, saved)} /></Row>
      </Group>
    </>
  );
}

function Notify({ s, busy, save, noteFor }: Ctx) {
  return (
    <Group note={noteFor("notify")}>
      <Row label={t("macOS 通知", "macOS notifications")} hint={t("有回复等你批、有事要你看、任务失败时", "When a reply waits, something needs you, or a task fails")} more={t("关掉后，诊断和实时连接出问题仍会提醒。", "When off, you are still told about diagnostics and realtime problems.")}>
        <Switch on={s.notifyMacos} disabled={busy} onChange={(on) => save("notify", { notifyMacos: on }, on ? t("macOS 通知已打开。", "macOS notifications on.") : t("macOS 通知已关闭。", "macOS notifications off."))} />
      </Row>
      <Row label={t("Slack 私信提醒", "Slack DM to yourself")} hint={t("同样的事私信你自己，手机上也能看到", "The same events as a DM to yourself, for your phone")}>
        <Switch on={s.notifySlackDm} disabled={busy} onChange={(on) => save("notify", { notifySlackDm: on }, on ? t("Slack 私信提醒已打开。", "Slack DM on.") : t("Slack 私信提醒已关闭。", "Slack DM off."))} />
      </Row>
    </Group>
  );
}

function Model({ s, busy, save, noteFor }: Ctx) {
  return (
    <Group note={noteFor("model")} foot={t("「默认」取工作区 profile.yaml 里的；下一个任务生效。", "Default comes from the workspace's profile.yaml; applies from the next task.")}>
      <Row label={t("模型", "Model")}>
        <select value={s.model ?? ""} disabled={busy} onChange={(e) => save("model", { model: (e.target as HTMLSelectElement).value || null }, t("模型已保存。", "Model saved."))}>
          <option value="">{t(`默认（${s.defaults.model}）`, `Default (${s.defaults.model})`)}</option>
          {s.models.map((m) => <option key={m} value={m}>{m}</option>)}
        </select>
      </Row>
      <Row label={t("思考强度", "Effort")} hint={t("越高越仔细，也越慢、越贵", "Higher is more careful, slower and costlier")}>
        <select value={s.effort ?? ""} disabled={busy} onChange={(e) => save("model", { effort: (e.target as HTMLSelectElement).value || null }, t("思考强度已保存。", "Effort saved."))}>
          <option value="">{t(`默认（${s.defaults.effort ?? "由模型决定"}）`, `Default (${s.defaults.effort ?? "the model's"})`)}</option>
          {s.efforts.map((x) => <option key={x} value={x}>{x}</option>)}
        </select>
      </Row>
    </Group>
  );
}

function Continue({ s, busy, save, noteFor }: Ctx) {
  return (
    <Group note={noteFor("continue")}>
      <Row label={t("打开方式", "Open in")}>
        <Segmented value={s.continueIn} disabled={busy} options={[["terminal", t("终端", "Terminal")], ["desktop", t("桌面 app", "Desktop app")]]} onPick={(v) => save("continue", { continueIn: v }, t("已保存。", "Saved."))} />
      </Row>
      <div class="seg-hint">{s.continueIn === "terminal"
        ? t("在终端里从 sidekick 的会话分叉出一个新会话：上下文都在，sidekick 这边不受影响。", "Forks a new session from sidekick's in Terminal: all the context comes along, sidekick's side is untouched.")
        : t("在 Claude 桌面 app 里打开 sidekick 的原会话（桌面 app 不能分叉）。之后它归你，这个任务再跑时另开一个会话。", "Opens sidekick's own session in the Claude desktop app (it cannot fork). It is yours from then on; the task starts a new session next time.")}</div>
    </Group>
  );
}

function Workspace({ s, busy, save, noteFor }: Ctx) {
  const [root, setRoot] = useState(s.root);
  const [editing, setEditing] = useState(false);
  const choose = async () => { const p = await pickFolder(); if (p) setRoot(p); };
  return (
    <Group note={noteFor("root")} foot={<>{t("agent 在这个目录里干活，读它的 CLAUDE.md、skill 和 ", "The agent works in this folder and reads its CLAUDE.md, skills and ")}<code>sidekick/profile.yaml</code>{t("。改了要重启 daemon。", ". A change needs a daemon restart.")}</>}>
      <Row label={t("工作区目录", "Workspace folder")} hint={<code class="selectable">{tilde(s.root)}</code>}>
        {!editing && <button class="btn sm" onClick={() => { setRoot(s.root); setEditing(true); }}>{t("更改…", "Change…")}</button>}
      </Row>
      {editing && (
        <div class="srow edit">
          <input class="grow" value={root} onInput={(e) => setRoot((e.target as HTMLInputElement).value)} />
          {isNative() && <button class="btn sm" disabled={busy} onClick={choose}><Icon name="folder" size="s" /></button>}
          <button class="btn sm pri" disabled={busy || !root.trim() || root === s.root} onClick={async () => { if (await save("root", { root }, t("已保存。", "Saved."))) setEditing(false); }}>{t("保存", "Save")}</button>
          <button class="btn sm ghost" onClick={() => setEditing(false)}>{t("取消", "Cancel")}</button>
        </div>
      )}
      {s.root !== s.runningRoot && <div class="seg-hint warnc">{t(`当前仍在用 ${tilde(s.runningRoot)}，重启 daemon 后换成新目录。`, `Still using ${tilde(s.runningRoot)} until the daemon restarts.`)}</div>}
    </Group>
  );
}

function Language({ s, busy, save, noteFor, setNote, onLangChanged }: Ctx & { onLangChanged: () => Promise<void> }) {
  // The whole panel switches at once: /api/state carries the language the daemon resolved (auto follows
  // the Mac's), and the note is set again so it reads in the new language.
  const pick = async (language: LangSetting) => {
    if (!(await save("language", { language }, t("已保存。", "Saved.")))) return;
    await onLangChanged();
    setNote({ group: "language", tone: "ok", text: t("已保存。", "Saved.") });
  };
  return (
    <Group note={noteFor("language")}>
      {/* The language names are always written in their own language. */}
      <Row label="语言 · Language">
        <Segmented value={s.language} disabled={busy} options={[["auto", t("跟随系统", "Follow system")], ["zh", "中文"], ["en", "English"]]} onPick={pick} />
      </Row>
    </Group>
  );
}

function About({ state }: { state: State | null }) {
  const [cmd, setCmd] = useState("");
  const [note, setNote] = useNote();
  const restart = async () => {
    try {
      await api("/api/daemon/restart", { method: "POST" });
      setNote({ group: "daemon", tone: "ok", text: t("daemon 正在重启，几秒后自动重连。", "The daemon is restarting: the panel reconnects in a few seconds.") });
    } catch (e) {
      setNote({ group: "daemon", tone: "bad", text: String((e as Error).message) });
    }
  };
  return (
    <>
      {state?.update && (
        <Group foot={cmd ? <>{t("在终端里运行：", "Run this in Terminal:")}<pre class="code selectable">{cmd}</pre></> : undefined}>
          <Row label={<span class="ok">{t(`有新版本 ${state.update.version}`, `New version ${state.update.version}`)}</span>} hint={t("升级会退出菜单栏 app、换成新版再打开；在跑的任务会重新排队。", "Upgrading quits the menu bar app, swaps in the new version and reopens; running tasks are re-queued.")}>
            {state.update.url && <button class="btn sm ghost" onClick={() => openLink(state.update!.url)}>{t("更新了什么", "What's new")}</button>}
            <button class="btn sm pri" onClick={() => { if (!native({ type: "upgrade" })) setCmd(state.installCommand ?? ""); }}>{t("升级", "Upgrade")}</button>
          </Row>
        </Group>
      )}
      <Group note={note}>
        <Row label="sidekick" hint={state?.version ? t(`版本 ${state.version}`, `Version ${state.version}`) : undefined}>
          <ConfirmButton cls="btn sm" label={t("重启 daemon", "Restart daemon")} confirmLabel={t("确认重启", "Confirm")} onConfirm={restart} />
        </Row>
        <Row label={t("设置指南", "Setup guide")} hint={t("安装、配置、Linear 和排错，也写给你的 agent 看", "Install, configuration, Linear and troubleshooting; written for your agent too")}>
          <button class="btn sm ghost" onClick={() => openLink("https://github.com/lilong7676/sidekick/blob/main/docs/setup.md")}><Icon name="out" size="s" />{t("打开", "Open")}</button>
        </Row>
      </Group>
    </>
  );
}

const TITLES = (): Record<Exclude<SettingsPage, "home" | "doctor">, string> => ({
  replies: t("回复方式", "Replies"), filter: t("处理哪些消息", "Which messages"), notify: t("通知", "Notifications"), model: t("模型", "Model"),
  continue: t("在 Claude 里继续", "Continue in Claude"), workspace: t("工作区", "Workspace"), language: "语言 · Language", about: t("关于", "About"),
});

export function Settings({ state, page, go, onLangChanged }: { state: State | null; page: SettingsPage; go: (p: SettingsPage) => void; onLangChanged: () => Promise<void> }) {
  const ctx = useSettings();
  if (page === "doctor") return <DoctorPage at={state?.doctor?.at} onBack={() => go("home")} />;
  if (!ctx.s) return <>{ctx.loadErr ? <div class="error">{ctx.loadErr}</div> : <div class="muted pad">{t("加载中…", "Loading…")}</div>}</>;
  const c = ctx as Ctx;
  if (page === "home") return <Home state={state} s={c.s} go={go} />;
  return (
    <>
      <SubHead back={t("设置", "Settings")} onBack={() => go("home")} title={TITLES()[page]} />
      {page === "replies" && <Replies {...c} state={state} />}
      {page === "filter" && <Filter {...c} />}
      {page === "notify" && <Notify {...c} />}
      {page === "model" && <Model {...c} />}
      {page === "continue" && <Continue {...c} />}
      {page === "workspace" && <Workspace {...c} />}
      {page === "language" && <Language {...c} onLangChanged={onLangChanged} />}
      {page === "about" && <About state={state} />}
    </>
  );
}
