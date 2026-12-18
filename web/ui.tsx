// Shared bits of the panel: formatting, icons, and the small controls every page uses.

import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { api, native, type RealtimeView, type Status } from "./api.ts";
import { t } from "../src/i18n.ts";

// ---- formatting -----------------------------------------------------------------------------------------

export function ago(ms: number): string {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return t("刚刚", "just now");
  if (s < 3600) return t(`${Math.floor(s / 60)} 分钟前`, `${Math.floor(s / 60)} min ago`);
  if (s < 86400) return t(`${Math.floor(s / 3600)} 小时前`, `${Math.floor(s / 3600)} h ago`);
  const d = new Date(ms);
  return `${d.getMonth() + 1}-${d.getDate()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export const money = (v?: number | null) => (v ? `$${v.toFixed(v < 1 ? 3 : 2)}` : "");
const pad2 = (n: number) => String(n).padStart(2, "0");
export const clock = (ms: number) => { const d = new Date(ms); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };
export const span = (ms: number) => (ms < 60_000
  ? t("不到 1 分钟", "under 1 min")
  : ms < 3600_000
    ? t(`${Math.round(ms / 60_000)} 分钟`, `${Math.round(ms / 60_000)} min`)
    : t(`${(ms / 3600_000).toFixed(1)} 小时`, `${(ms / 3600_000).toFixed(1)} h`));
export const hhmm = (m: number) => `${pad2(Math.floor(m / 60) % 24)}:${pad2(m % 60)}`;
export const minutes = (v: string) => { const [h, m] = v.split(":").map(Number); return (h || 0) * 60 + (m || 0); };
export const tilde = (p: string) => p.replace(/^\/Users\/[^/]+/, "~");

// People seen lately (queries.ts slackPeople), to read <@U…> in Slack text; asked once per page load.
let names: Promise<Map<string, string>> | null = null;
export function useNames(): Map<string, string> {
  const [m, setM] = useState<Map<string, string>>(new Map());
  useEffect(() => {
    names ??= api<{ people: Array<{ id: string; name: string }> }>("/api/slack/people")
      .then((x) => new Map(x.people.map((p) => [p.id, p.name.replace(/\s*[（(].*$/, "")])))
      .catch(() => { names = null; return new Map(); });
    names.then(setM);
  }, []);
  return m;
}

/** Slack's markup as people read it: mentions by name, links by their label. Text only, never HTML. */
export const slackText = (s: string, people: Map<string, string>) => s
  .replace(/<@([A-Z0-9]+)(?:\|([^>]*))?>/g, (_, id: string, label?: string) => `@${people.get(id) ?? label ?? t("某人", "someone")}`)
  .replace(/<#[A-Z0-9]+\|([^>]*)>/g, "#$1")
  .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/g, "@$1")
  .replace(/<(https?:[^|>]+)\|([^>]+)>/g, "$2")
  .replace(/<(https?:[^>]+)>/g, "$1");

export function openLink(url: string) {
  if (!native({ type: "open", url })) window.open(url, "_blank", "noopener");
}

// ---- icons (lucide-style strokes) -----------------------------------------------------------------------

// Constant markup only: Icon takes a key of this table, never text from the daemon or a user.
const PATHS = {
  inbox: '<polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
  user: '<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
  sliders: '<line x1="4" x2="4" y1="21" y2="14"/><line x1="4" x2="4" y1="10" y2="3"/><line x1="12" x2="12" y1="21" y2="12"/><line x1="12" x2="12" y1="8" y2="3"/><line x1="20" x2="20" y1="21" y2="16"/><line x1="20" x2="20" y1="12" y2="3"/><line x1="2" x2="6" y1="14" y2="14"/><line x1="10" x2="14" y1="8" y2="8"/><line x1="18" x2="22" y1="16" y2="16"/>',
  send: '<path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/>',
  right: '<path d="m9 18 6-6-6-6"/>',
  left: '<path d="m15 18-6-6 6-6"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  more: '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
  window: '<rect width="18" height="14" x="3" y="5" rx="2"/><path d="M3 9h18"/>',
  out: '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
  bell: '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>',
  msg: '<path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/>',
  filter: '<path d="M22 3H2l8 9.46V19l4 2v-8.54L22 3z"/>',
  cpu: '<rect width="16" height="16" x="4" y="4" rx="2"/><rect width="6" height="6" x="9" y="9" rx="1"/><path d="M15 2v2M15 20v2M2 15h2M2 9h2M20 15h2M20 9h2M9 2v2M9 20v2"/>',
  pulse: '<path d="M22 12h-4l-3 9L9 3l-3 9H2"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
  globe: '<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/>',
  folder: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  clock: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
  spark: '<path d="M9.94 15.5A2 2 0 0 0 8.5 14.06l-6.14-1.58a.5.5 0 0 1 0-.96L8.5 9.94A2 2 0 0 0 9.94 8.5l1.58-6.14a.5.5 0 0 1 .96 0L14.06 8.5a2 2 0 0 0 1.44 1.44l6.14 1.58a.5.5 0 0 1 0 .96L15.5 14.06a2 2 0 0 0-1.44 1.44l-1.58 6.14a.5.5 0 0 1-.96 0z"/>',
  zap: '<path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"/>',
  shield: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/>',
  refresh: '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
  copy: '<rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
  pen: '<path d="M21.17 6.81a1 1 0 0 0-3.99-3.99L3.84 16.17a2 2 0 0 0-.5.83l-1.32 4.35a.5.5 0 0 0 .62.62l4.35-1.32a2 2 0 0 0 .83-.5z"/>',
  play: '<polygon points="6 3 20 12 6 21 6 3"/>',
  key: '<path d="m15.5 7.5 2.3 2.3a1 1 0 0 0 1.4 0l2.1-2.1a1 1 0 0 0 0-1.4L19 4"/><path d="m21 2-9.6 9.6"/><circle cx="7.5" cy="15.5" r="5.5"/>',
  terminal: '<polyline points="4 17 10 11 4 5"/><line x1="12" x2="20" y1="19" y2="19"/>',
  book: '<path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20"/>',
  hand: '<path d="M18 11V6a2 2 0 0 0-4 0v5"/><path d="M14 10V4a2 2 0 0 0-4 0v2"/><path d="M10 10.5V6a2 2 0 0 0-4 0v8"/><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"/>',
  trash: '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/>',
  mute: '<path d="M11 4.7a.7.7 0 0 0-1.2-.5L6.4 7.6A1.4 1.4 0 0 1 5.4 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.4a1.4 1.4 0 0 1 1 .4l3.4 3.4a.7.7 0 0 0 1.2-.5z"/><line x1="22" x2="16" y1="9" y2="15"/><line x1="16" x2="22" y1="9" y2="15"/>',
  stop: '<rect width="14" height="14" x="5" y="5" rx="2"/>',
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name, size = "" }: { name: IconName; size?: "s" | "l" | "" }) {
  return (
    <svg class={`ic ${size}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" dangerouslySetInnerHTML={{ __html: PATHS[name] }} />
  );
}

export const Logo = () => (
  <svg class="logo" viewBox="0 0 24 24" aria-hidden="true">
    <defs><linearGradient id="sk-lg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#6c5ce7" /><stop offset="1" stop-color="#a78bfa" /></linearGradient></defs>
    <rect width="24" height="24" rx="7.5" fill="url(#sk-lg)" />
    <circle cx="8.8" cy="10.6" r="1.6" fill="#fff" /><circle cx="15.2" cy="10.6" r="1.6" fill="#fff" />
    <path d="M8.3 14.6c2 1.8 5.4 1.8 7.4 0" stroke="#fff" stroke-width="1.8" fill="none" stroke-linecap="round" />
  </svg>
);

export const SlackMark = ({ s = 11 }: { s?: number }) => (
  <svg class="mark" width={s} height={s} viewBox="0 0 24 24" aria-hidden="true">
    <rect x="9.5" y="2" width="5" height="11" rx="2.5" fill="#36c5f0" /><rect x="11" y="9.5" width="11" height="5" rx="2.5" fill="#2eb67d" />
    <rect x="9.5" y="11" width="5" height="11" rx="2.5" fill="#ecb22e" /><rect x="2" y="9.5" width="11" height="5" rx="2.5" fill="#e01e5a" />
  </svg>
);

export const LinearMark = ({ s = 11 }: { s?: number }) => (
  <svg class="mark" width={s} height={s} viewBox="0 0 24 24" aria-hidden="true">
    <circle cx="12" cy="12" r="10" fill="#5e6ad2" />
    <path d="M5.5 13.5l5 5M4.6 10.4l9 9M6 7l11 11M8.6 4.8l10.6 10.6" stroke="#fff" stroke-width="1.6" stroke-linecap="round" opacity=".9" />
  </svg>
);

export const T3Mark = ({ s = 11 }: { s?: number }) => (
  <svg class="mark" width={s} height={s} viewBox="0 0 24 24" aria-hidden="true">
    <rect width="24" height="24" rx="6" fill="#16161d" />
    <text x="12" y="16.5" text-anchor="middle" font-size="11" font-weight="800" fill="#fff" font-family="-apple-system,sans-serif">T3</text>
  </svg>
);

const AVATAR_COLORS = ["#ff8a65", "#26a69a", "#7986cb", "#f06292", "#66bb6a", "#9575cd", "#4fc3f7", "#ffb74d"];

/** A round initial, its colour fixed by the name. */
export function Avatar({ name, small }: { name: string; small?: boolean }) {
  const clean = name.trim() || "?";
  let h = 0;
  for (const ch of clean) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return <span class={`ava ${small ? "sm" : ""}`} style={{ background: AVATAR_COLORS[h % AVATAR_COLORS.length] }}>{[...clean][0]!.toUpperCase()}</span>;
}

// ---- status ---------------------------------------------------------------------------------------------

// Labels are looked up at render time: module constants are built before the language is known.
export const statuses = (): Record<Status, { label: string; tone: string }> => ({
  needs_approval: { label: t("待你批", "To approve"), tone: "amber" },
  needs_me: { label: t("要你看", "Needs you"), tone: "coral" },
  failed: { label: t("失败", "Failed"), tone: "coral" },
  running: { label: t("处理中", "Running"), tone: "blue" },
  queued: { label: t("排队", "Queued"), tone: "gray" },
  paused: { label: t("接管中", "Taken over"), tone: "violet" },
  done: { label: t("完成", "Done"), tone: "green" },
  closed: { label: t("已关闭", "Closed"), tone: "gray" },
  cancelled: { label: t("已取消", "Cancelled"), tone: "gray" },
});

export function Pill({ status }: { status: Status }) {
  const s = statuses()[status] ?? { label: status, tone: "gray" };
  return <span class={`pill p-${s.tone}`}>{status === "running" && <i class="pulse" />}{s.label}</span>;
}

export const sourceLabel = (kind: string): string =>
  ({ dm: t("私信", "DM"), mention: t("@我", "@me"), thread: t("thread", "Thread"), manual: t("你派的", "Yours") } as Record<string, string>)[kind] ?? kind;

/** The Slack connection, as a dot and a short word. */
export function realtimeLook(v: RealtimeView): { word: string; tone: "ok" | "warn" | "off"; title: string } {
  switch (v.state) {
    case "off": return { word: t("轮询", "Polling"), tone: "ok", title: t("实时模式没开，按间隔轮询 Slack", "Realtime mode is off: polling Slack at the interval") };
    case "connecting": return { word: t("连接中", "Connecting"), tone: "warn", title: t(`正在连 Slack 实时${v.error ? `：${v.error}` : ""}；轮询照常`, `Connecting to Slack in realtime${v.error ? `: ${v.error}` : ""}; polling goes on`) };
    case "connected": return { word: t("实时", "Live"), tone: "ok", title: t("Slack 实时连接中，新消息几秒内处理", "Connected to Slack in realtime: new messages are handled within seconds") };
    case "fallback": return { word: t("已回退轮询", "Back to polling"), tone: "warn", title: t(`${v.reason}；${clock(v.retryAt)} 再试实时`, `${v.reason}; trying realtime again at ${clock(v.retryAt)}`) };
  }
}

// ---- controls -------------------------------------------------------------------------------------------

/** Two-step button for things that cannot be undone (no confirm(): WKWebView would need a UI delegate). */
export function ConfirmButton({ label, confirmLabel, onConfirm, cls = "btn" }: { label: ComponentChildren; confirmLabel: string; onConfirm: () => void; cls?: string }) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(timer);
  }, [armed]);
  return (
    <button class={`${cls} ${armed ? "armed" : ""}`} onClick={(e) => { e.stopPropagation(); if (armed) { setArmed(false); onConfirm(); } else setArmed(true); }}>
      {armed ? confirmLabel : label}
    </button>
  );
}

/** An on/off switch that only moves when the parent says so (`on`), so a change can wait for a confirmation. */
export function Switch({ on, disabled, onChange }: { on: boolean; disabled?: boolean; onChange: (on: boolean) => void }) {
  return <button type="button" role="switch" aria-checked={on} class={`sw ${on ? "on" : ""}`} disabled={disabled} onClick={() => onChange(!on)} />;
}

export function Segmented<T extends string>({ value, options, disabled, onPick }: { value: T; options: Array<[T, ComponentChildren]>; disabled?: boolean; onPick: (v: T) => void }) {
  return (
    <div class="segc">
      {options.map(([v, label]) => <button key={v} class={value === v ? "on" : ""} disabled={disabled} onClick={() => value !== v && onPick(v)}>{label}</button>)}
    </div>
  );
}

export type Note = { group: string; text: string; tone: "ok" | "bad" };

/** A titled box of rows, like a system settings pane; a change's feedback shows under it. */
export function Group({ title, note, children, foot }: { title?: ComponentChildren; note?: Note | null; children: ComponentChildren; foot?: ComponentChildren }) {
  return (
    <section class="group">
      {title && <div class="sec">{title}</div>}
      <div class="glist">{children}</div>
      {foot && <div class="gfoot">{foot}</div>}
      {note && <div class={`gnote ${note.tone === "ok" ? "ok" : "bad"}`}>{note.text}</div>}
    </section>
  );
}

/** What a setting is on the left (with a one-line hint, the rest behind ⓘ), its control on the right. */
export function Row({ label, hint, more, children }: { label: ComponentChildren; hint?: ComponentChildren; more?: string; children?: ComponentChildren }) {
  const [open, setOpen] = useState(false);
  return (
    <div class="srow">
      <div class="txt">
        <b>{label}{more && <button class="info" title={more} onClick={() => setOpen(!open)}><Icon name="info" size="s" /></button>}</b>
        {hint && <span>{hint}</span>}
        {open && more && <span class="more">{more}</span>}
      </div>
      {children !== undefined && children !== null && children !== false && <div class="ctl">{children}</div>}
    </div>
  );
}

/** A page title with a way back. */
export function SubHead({ back, onBack, title, right }: { back: string; onBack: () => void; title: ComponentChildren; right?: ComponentChildren }) {
  return (
    <>
      <div class="row-flex"><button class="back" onClick={onBack}><Icon name="left" size="s" />{back}</button>{right && <span class="right">{right}</span>}</div>
      <h2 class="title">{title}</h2>
    </>
  );
}

/** A confirmation fades after a while; an error stays until the next change. */
export function useNote(): [Note | null, (n: Note | null) => void, (group: string) => Note | null] {
  const [note, setNote] = useState<Note | null>(null);
  useEffect(() => {
    if (!note || note.tone === "bad") return;
    const timer = setTimeout(() => setNote(null), 5000);
    return () => clearTimeout(timer);
  }, [note]);
  return [note, setNote, (group: string) => (note?.group === group ? note : null)];
}
