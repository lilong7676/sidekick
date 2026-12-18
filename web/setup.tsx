// Before the main view: the token in a plain browser, and choosing a workspace on first run.

import { useState } from "preact/hooks";
import { api, isNative, pickFolder, setToken, type State } from "./api.ts";
import { t } from "../src/i18n.ts";
import { Icon, Logo } from "./ui.tsx";
import { CheckList, useChecks } from "./doctor.tsx";

export function TokenGate({ onDone }: { onDone: () => void }) {
  const [v, setV] = useState("");
  return (
    <div class="gate">
      <div class="card">
        <div class="row-flex"><Logo /><b>sidekick</b></div>
        <p>
          {t("在浏览器里打开时，需要 daemon 的 token。它在 ", "Opened in a browser, the panel needs the daemon's token. It is in ")}
          <code>~/.config/sidekick/runtime.json</code>{t(" 的 ", ", in the ")}<code>token</code>{t(" 字段。", " field.")}
        </p>
        <p class="muted small">{t("菜单栏 app 里不用这一步。", "The menu bar app skips this step.")}</p>
        <div class="row-flex">
          <input class="grow" type="password" placeholder={t("粘贴 token", "Paste the token")} value={v} onInput={(e) => setV((e.target as HTMLInputElement).value)} />
          <button class="btn pri" disabled={!v.trim()} onClick={() => { setToken(v); onDone(); }}>{t("继续", "Continue")}</button>
        </div>
      </div>
    </div>
  );
}

export function Setup({ setup, doctorAt }: { setup: NonNullable<State["setup"]>; doctorAt?: number }) {
  const [root, setRoot] = useState(setup.suggestedRoot);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [done, setDone] = useState<{ root: string; created: string[] } | null>(null);
  const { checks } = useChecks(doctorAt);
  const firstRun = /config\.yaml/.test(setup.reason);

  const choose = async () => {
    const p = await pickFolder();
    if (p) setRoot(p);
  };
  const submit = async () => {
    setBusy(true);
    setErr("");
    try {
      setDone(await api<{ root: string; created: string[] }>("/api/setup", { method: "POST", body: { root } }));
    } catch (e) {
      setErr(String((e as Error).message));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div class="card gs">
        <h3>{firstRun ? t("👋 开始用 sidekick", "👋 Get started") : t("工作区要重新设置", "Set up the workspace again")}</h3>
        {firstRun
          ? <p class="small">{t("sidekick 在你的 Mac 上常驻，处理私信你和 @ 你的 Slack 消息：查资料、起草回复，你批了才发。", "sidekick runs on your Mac and handles the Slack messages that DM or @-mention you: it looks things up and drafts replies, and nothing is sent until you approve.")}</p>
          : <div class="error">{t("现在的工作区用不了：", "The current workspace cannot be used: ")}{setup.reason}</div>}
      </div>
      <div class="sec">{t("选一个工作区", "Choose a workspace")}</div>
      <div class="card">
        <div class="small muted">
          {t("agent 在这个文件夹里运行，能读里面的代码。放代码仓库的上一级目录就很好，也可以新建一个。sidekick 会在里面建 ", "The agent runs in this folder and can read the code in it. The folder that holds your repositories works well, or make a new one. sidekick creates a ")}
          <code>sidekick/</code>
          {t(" 子目录放配置、处理 Slack 的流程和你的分身；已有的不会覆盖。", " folder in it for its settings, the Slack workflow and your persona; nothing there is overwritten.")}
        </div>
        <div class="row-flex pad-t">
          <input class="grow" value={root} disabled={busy || Boolean(done)} onInput={(e) => setRoot((e.target as HTMLInputElement).value)} />
          {isNative() && <button class="btn sm" disabled={busy || Boolean(done)} onClick={choose}><Icon name="folder" size="s" />{t("选择…", "Choose…")}</button>}
        </div>
        <div class="acts">
          <button class="btn pri" disabled={busy || Boolean(done) || !root.trim()} onClick={submit}>{busy ? t("设置中…", "Setting up…") : t("用这个文件夹", "Use this folder")}</button>
        </div>
        {err && <div class="error">{err}</div>}
        {done && (
          <div class="tip ok"><Icon name="check" size="s" /><span>{t(
            `工作区：${done.root}${done.created.length ? `，新建了 ${done.created.join("、")}` : "，用它已有的配置"}。daemon 正在重启，几秒后进入主界面，然后先去「分身」写几条。`,
            `Workspace: ${done.root}${done.created.length ? `, created ${done.created.join(", ")}` : ", using its existing settings"}. The daemon is restarting; the main view opens in a few seconds. Then write a few lines in Persona first.`,
          )}</span></div>
        )}
      </div>
      {checks.length > 0 && <><div class="sec">{t("诊断", "Diagnostics")}</div><CheckList checks={checks} /></>}
    </>
  );
}
