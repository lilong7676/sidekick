// The panel: a header with the connections and the reply mode, four tabs, and the page of the current tab.

import { render } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { api, ApiError, isNative, native, subscribe, token, type State } from "./api.ts";
import { langFromPreferred, setLang, t } from "../src/i18n.ts";
import { clock, Icon, type IconName, Logo } from "./ui.tsx";
import { Board, type Column } from "./board.tsx";
import { Inbox, type Seg } from "./inbox.tsx";
import { TaskDetail } from "./detail.tsx";
import { Connections, LinearPage } from "./connections.tsx";
import { Persona } from "./persona.tsx";
import { Settings, type SettingsPage } from "./settings.tsx";
import { Setup, TokenGate } from "./setup.tsx";

// Until /api/state says which language the daemon resolved, go by the browser's.
setLang(langFromPreferred(navigator.languages ?? [navigator.language]));

type Tab = "inbox" | "conn" | "persona" | "settings";

/** The header's capsule: a dot for Slack and one for Linear (when it is on). */
function Health({ state, online, onClick }: { state: State | null; online: boolean; onClick: () => void }) {
  if (!online) return <button class="health" onClick={onClick}>{t("连不上 daemon", "Daemon offline")}<i class="d-bad" /></button>;
  const slack = state?.slack;
  const rt = slack?.realtime.state;
  const slackDot = !slack?.enabled ? "d-off" : slack.lastCollect?.error || rt === "fallback" || rt === "connecting" ? "d-warn" : "d-ok";
  const l = state?.linear;
  const linearDot = !l ? null : l.failure || l.relay?.state === "down" ? "d-bad" : l.relay?.state === "connected" ? "d-ok" : "d-warn";
  return (
    <button class="health" title={t("连接状态", "Connections")} onClick={onClick}>
      Slack<i class={slackDot} />
      {linearDot && <><span class="gap">Linear</span><i class={linearDot} /></>}
    </button>
  );
}

function App() {
  const [authed, setAuthed] = useState(Boolean(token()));
  const [state, setState] = useState<State | null>(null);
  const [tab, setTab] = useState<Tab>("inbox");
  const [task, setTask] = useState<string | null>(null);
  const [seg, setSeg] = useState<Seg>("attention");
  const [column, setColumn] = useState<Column>("me");
  const [adding, setAdding] = useState(false);
  const [connPage, setConnPage] = useState<"home" | "linear">("home");
  const [setPage, setSetPage] = useState<SettingsPage>("home");
  const [personaSeen, setPersonaSeen] = useState(false);
  const [tick, setTick] = useState(0);
  const [online, setOnline] = useState(true);
  const [err, setErr] = useState("");
  const stopRef = useRef<(() => void) | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);

  const go = (next: Tab, sub?: () => void) => {
    setTab(next);
    if (next === "persona") setPersonaSeen(true);
    sub?.();
    bodyRef.current?.scrollTo({ top: 0 });
  };
  // Tapping the tab you are on goes back to its first page.
  const tapTab = (next: Tab) => go(next, () => {
    if (next !== tab) return;
    if (next === "inbox") setTask(null);
    if (next === "conn") setConnPage("home");
    if (next === "settings") setSetPage("home");
  });
  const openTask = (id: string) => go("inbox", () => setTask(id));

  // #task=<id> opens a task: the menu bar app sets it when a notification is clicked.
  useEffect(() => {
    const follow = () => {
      const m = /^#task=([a-z]_[a-z0-9]+)$/.exec(location.hash);
      if (m) openTask(m[1]);
    };
    follow();
    window.addEventListener("hashchange", follow);
    return () => window.removeEventListener("hashchange", follow);
  }, []);

  // The interface language comes with the state: the daemon resolves it (auto follows the Mac's).
  const loadState = () => api<State>("/api/state").then((s) => { if (s.lang) setLang(s.lang); setState(s); setOnline(true); setErr(""); }).catch((e) => {
    if (e instanceof ApiError && e.status === 401) { setAuthed(false); return; }
    setErr(String(e.message));
  });

  useEffect(() => {
    if (!authed) return;
    let retry: ReturnType<typeof setTimeout>;
    const connect = () => {
      stopRef.current = subscribe("/api/stream", (ev, data) => {
        if (ev === "changed") {
          setState((s) => ({ ...(s ?? { profile: "" }), ...data }));
          setTick((n) => n + 1);
          setOnline(true);
          native({ type: "refreshBadge" });
        }
      }, () => { setOnline(false); retry = setTimeout(connect, 3000); });
    };
    loadState();
    connect();
    return () => { stopRef.current?.(); clearTimeout(retry); };
  }, [authed]);

  if (!authed) return <TokenGate onDone={() => setAuthed(true)} />;

  const full = state?.mode === "full";
  const hasBoard = state?.handler === "t3";
  const pages = {
    onPersona: () => go("persona"), onLinear: () => go("conn", () => setConnPage("linear")),
    onDoctor: () => go("settings", () => setSetPage("doctor")), onAbout: () => go("settings", () => setSetPage("about")),
  };
  const backToSemi = async () => {
    try {
      await api("/api/settings", { method: "PUT", body: { mode: "semi" } });
      await loadState();
    } catch (e) {
      setErr(String((e as Error).message));
    }
  };
  const home = hasBoard ? t("看板", "Board") : t("收件箱", "Inbox");
  const tabBtn = (id: Tab, icon: IconName, label: string, badge?: number | "dot") => (
    <button class={tab === id ? "on" : ""} onClick={() => tapTab(id)}>
      <Icon name={icon} size="l" />{label}
      {badge === "dot" ? <span class="bdg dot" /> : badge ? <span class="bdg">{badge > 99 ? "99+" : badge}</span> : null}
    </button>
  );
  const d = state?.doctor;
  const connTrouble = Boolean(state?.linear?.failure || state?.linear?.relay?.state === "down" || state?.slack?.lastCollect?.error);

  return (
    <div class={`app ${full ? "is-full" : ""}`}>
      <header class="hd">
        <div class="brand"><Logo /><b>sidekick</b>{state?.profile && <span class="prof">{state.profile}</span>}</div>
        <div class="hd-r">
          {!state?.setup && <Health state={state} online={online} onClick={() => go("conn", () => setConnPage("home"))} />}
          {!state?.setup && state?.mode && (
            <button class="mode" title={t("回复方式", "Replies")} onClick={() => go("settings", () => setSetPage("replies"))}>
              <Icon name={full ? "zap" : "shield"} size="s" />{full ? t("全托管", "Full auto") : t("半托管", "Approve first")}
            </button>
          )}
          {hasBoard && !state?.setup && (
            <button class="ibtn" title={t("派活", "Give it a task")} aria-label={t("派活", "Give it a task")} aria-expanded={adding}
              onClick={() => { setAdding(!(adding && tab === "inbox" && !task)); go("inbox", () => setTask(null)); }}><Icon name="plus" /></button>
          )}
          {isNative() && <button class="ibtn" title={t("在独立窗口打开", "Open in a window")} onClick={() => native({ type: "openWindow" })}><Icon name="window" /></button>}
        </div>
      </header>
      {full && !state?.setup && (
        <div class="fullbar">
          <Icon name="zap" size="s" />
          <span>{state?.modeUntil
            ? t(`到 ${clock(state.modeUntil)} 前，回复会直接以你的名义发出`, `Until ${clock(state.modeUntil)}, replies go out in your name`)
            : t("回复会直接以你的名义发出", "Replies go out in your name")}</span>
          {state?.modeUntil
            ? <button onClick={() => go("settings", () => setSetPage("replies"))}>{t("改时段", "Change")}</button>
            : <button onClick={backToSemi}>{t("改回半托管", "Back to approve first")}</button>}
        </div>
      )}
      <div class="body" ref={bodyRef}>
        <div class={`inner ${hasBoard && tab === "inbox" && !task && !state?.setup ? "wide" : ""}`}>
          {err && <div class="error">{err}</div>}
          {state?.setup ? (
            <Setup setup={state.setup} doctorAt={state.doctor?.at} />
          ) : (
            <>
              {tab === "inbox" && (task
                ? <TaskDetail id={task} tick={tick} back={home} onBack={() => setTask(null)} />
                : hasBoard
                  ? <Board state={state} tick={tick} column={column} setColumn={setColumn} adding={adding} onOpen={(id) => { setAdding(false); openTask(id); }} {...pages} />
                  : <Inbox state={state} tick={tick} seg={seg} setSeg={setSeg} onOpen={openTask} {...pages} />)}
              {tab === "conn" && (connPage === "linear"
                ? <LinearPage state={state} onBack={() => setConnPage("home")} />
                : <Connections state={state} onLinear={() => setConnPage("linear")} onDoctor={() => go("settings", () => setSetPage("doctor"))} />)}
              {/* Kept mounted once opened, so unsaved edits survive a look at another tab. */}
              {personaSeen && <div hidden={tab !== "persona"}><Persona /></div>}
              {tab === "settings" && <Settings state={state} page={setPage} go={(p) => { setSetPage(p); bodyRef.current?.scrollTo({ top: 0 }); }} onLangChanged={loadState} />}
            </>
          )}
          {!isNative() && <footer class="muted small">{t("在浏览器里打开。接管会话需要菜单栏 app，这里只显示命令。", "Opened in a browser. Taking over a session needs the menu bar app; here you only get the command.")}</footer>}
        </div>
      </div>
      {!state?.setup && (
        <nav class="tabbar">
          {tabBtn("inbox", "inbox", home, state?.attention)}
          {tabBtn("conn", "link", t("连接", "Connections"), connTrouble ? "dot" : undefined)}
          {tabBtn("persona", "user", t("分身", "Persona"))}
          {tabBtn("settings", "sliders", t("设置", "Settings"), (d && d.fail + d.warn > 0) || state?.update ? "dot" : undefined)}
        </nav>
      )}
    </div>
  );
}

render(<App />, document.getElementById("app")!);
