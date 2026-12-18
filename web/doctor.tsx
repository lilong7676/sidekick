// Diagnostics: the daemon's checks plus the menu bar app's own, each with how to fix it.

import { useEffect, useState } from "preact/hooks";
import { api, appChecks, copyText, type Check, type DoctorReport } from "./api.ts";
import { t } from "../src/i18n.ts";
import { clock, Icon, SubHead } from "./ui.tsx";
import { jobTone, SlackLoginButton, useSlackLogin } from "./slack.tsx";

/** The last report (and the app's checks), loaded again whenever the daemon runs one on its own. */
export function useChecks(at?: number) {
  const [report, setReport] = useState<DoctorReport | null>(null);
  const [app, setApp] = useState<Check[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  useEffect(() => {
    api<DoctorReport | null>("/api/doctor").then(setReport).catch((e) => setErr(String(e.message)));
    appChecks().then(setApp);
  }, [at]);
  const run = async () => {
    setBusy(true);
    setErr("");
    try {
      setReport(await api<DoctorReport>("/api/doctor", { method: "POST" }));
      setApp(await appChecks());
    } catch (e) {
      setErr(String((e as Error).message));
    } finally {
      setBusy(false);
    }
  };
  return { report, checks: [...(report?.checks ?? []), ...app], busy, err, run };
}

function SlackLoginFix() {
  const login = useSlackLogin();
  return (
    <div class="fix"><SlackLoginButton {...login} primary />{login.job && login.job.state !== "idle" && <span class={`small ${jobTone(login.job)}`}>{login.job.message}</span>}</div>
  );
}

export function CheckRow({ c }: { c: Check }) {
  const [copied, setCopied] = useState("");
  const copy = async () => {
    setCopied((await copyText(c.command ?? "")) ? t("已复制", "Copied") : t("复制失败，手动选中", "Could not copy: select it"));
    setTimeout(() => setCopied(""), 2000);
  };
  return (
    <div class="chk">
      <span class={`ico ${c.status}`}>{c.status === "ok" ? <Icon name="check" size="s" /> : c.status === "warn" ? "!" : <Icon name="x" size="s" />}</span>
      <div class="txt">
        <b>{c.name}</b>
        <span class="selectable">{c.detail}</span>
        {c.status !== "ok" && c.id === "slack-login" && <SlackLoginFix />}
        {c.status !== "ok" && c.id !== "slack-login" && c.fix && <div class="fix-txt">→ {c.fix}</div>}
        {c.status !== "ok" && c.id !== "slack-login" && c.command && (
          <div class="fix"><code class="selectable">{c.command}</code><button class="btn sm" onClick={copy}><Icon name="copy" size="s" />{copied || t("复制", "Copy")}</button></div>
        )}
      </div>
    </div>
  );
}

/** Problems first, the passing ones folded. */
export function CheckList({ checks }: { checks: Check[] }) {
  const [open, setOpen] = useState(false);
  const bad = checks.filter((c) => c.status !== "ok");
  const good = checks.filter((c) => c.status === "ok");
  return (
    <>
      {bad.length > 0 && <div class="glist">{bad.map((c) => <CheckRow key={c.id} c={c} />)}</div>}
      {good.length > 0 && (
        <>
          {bad.length > 0 && <div class="sec">{t(`其余 ${good.length} 项正常`, `${good.length} others passed`)}</div>}
          <div class="glist">
            {(open || !bad.length) && good.map((c) => <CheckRow key={c.id} c={c} />)}
            {bad.length > 0 && <button class="gi center muted" onClick={() => setOpen(!open)}>{open ? t("收起", "Hide") : t(`看这 ${good.length} 项`, `Show these ${good.length}`)}</button>}
          </div>
        </>
      )}
    </>
  );
}

export function DoctorPage({ at, onBack }: { at?: number; onBack: () => void }) {
  const { report, checks, busy, err, run } = useChecks(at);
  const bad = checks.filter((c) => c.status !== "ok").length;
  return (
    <>
      <SubHead
        back={t("设置", "Settings")}
        onBack={onBack}
        title={t("诊断", "Diagnostics")}
        right={<button class="btn sm" disabled={busy} onClick={run}><Icon name="refresh" size="s" />{busy ? t("检查中…", "Checking…") : t("重新检查", "Check again")}</button>}
      />
      <p class="lead">
        {report
          ? t(`${clock(report.at)} 的结果${bad ? `，${bad} 项要看` : "，全部正常"}。`, `Results from ${clock(report.at)}${bad ? `: ${bad} to look at` : ": all good"}.`)
          : t("还没跑过。", "Not run yet.")}
        {t("启动时、每 6 小时、采集出错后会自己跑，有问题会通知你。", " It runs on start, every 6 hours and after a failed collect, and tells you about problems.")}
      </p>
      {err && <div class="error">{err}</div>}
      <CheckList checks={checks} />
    </>
  );
}
