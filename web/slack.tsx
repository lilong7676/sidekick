// Signing in to Slack from the panel, and how the Slack connection is doing.

import { useEffect, useState } from "preact/hooks";
import { api, type LoginJob, type SlackStatus } from "./api.ts";
import { t } from "../src/i18n.ts";
import { clock, span } from "./ui.tsx";

/** Sign in to Slack from the panel: the daemon opens a browser and waits; poll until it settles. */
export function useSlackLogin() {
  const [job, setJob] = useState<LoginJob | null>(null);
  useEffect(() => { api<LoginJob>("/api/slack/login").then(setJob).catch(() => setJob(null)); }, []);
  useEffect(() => {
    if (job?.state !== "running") return;
    const timer = setInterval(() => { api<LoginJob>("/api/slack/login").then(setJob).catch(() => {}); }, 2000);
    return () => clearInterval(timer);
  }, [job?.state]);
  const start = async () => {
    try {
      setJob(await api<LoginJob>("/api/slack/login", { method: "POST" }));
    } catch (e) {
      setJob({ state: "failed", startedAt: null, message: String((e as Error).message) });
    }
  };
  return { job, start };
}

export function SlackLoginButton({ job, start, primary, label }: ReturnType<typeof useSlackLogin> & { primary?: boolean; label?: string }) {
  return (
    <button class={`btn sm ${primary ? "pri" : ""}`} disabled={job?.state === "running"} onClick={start}>
      {job?.state === "running" ? t("等你在 Chrome 里登录…", "Waiting in Chrome…") : label ?? t("登录 Slack", "Sign in to Slack")}
    </button>
  );
}

export const jobTone = (job: LoginJob | null) => (job?.state === "ok" ? "ok" : job?.state === "failed" ? "bad" : "");

/** Realtime, polling and the last collect, as label / value pairs. */
export function SlackLines({ slack }: { slack: SlackStatus }) {
  const v = slack.realtime;
  const now = Date.now();
  const c = slack.lastCollect;
  return (
    <dl class="kv">
      <dt>{t("实时", "Live")}</dt>
      <dd class={v.state === "connected" ? "" : v.state === "off" ? "muted" : "warnc"}>
        {v.state === "off" && t("没开，按间隔轮询", "Off: polling at the interval")}
        {v.state === "connecting" && t(`连接中（${span(now - v.since)}）${v.error ? `：${v.error}` : ""}`, `Connecting (${span(now - v.since)})${v.error ? `: ${v.error}` : ""}`)}
        {v.state === "connected" && t(`已连 ${span(now - v.since)}`, `Connected for ${span(now - v.since)}`)}
        {v.state === "fallback" && t(`已回退轮询：${v.reason}；${clock(v.retryAt)} 再试`, `Back to polling: ${v.reason}; again at ${clock(v.retryAt)}`)}
      </dd>
      <dt>{t("轮询", "Polling")}</dt>
      <dd>
        {t(`每 ${slack.pollMinutes} 分钟`, `Every ${slack.pollMinutes} min`)}
        {slack.nextCollectAt ? t(` · 下次 ${clock(slack.nextCollectAt)}`, ` · next ${clock(slack.nextCollectAt)}`) : ""}
      </dd>
      <dt>{t("上次采集", "Last collect")}</dt>
      <dd class={c?.error ? "bad" : ""}>
        {!c
          ? t("还没采集", "None yet")
          : c.error
            ? t(`${clock(c.at)} 失败：${c.error}`, `${clock(c.at)} failed: ${c.error}`)
            : t(`${clock(c.at)} · 新增 ${c.added} 条 · ${(c.ms / 1000).toFixed(1)} 秒`, `${clock(c.at)} · ${c.added} new · ${(c.ms / 1000).toFixed(1)} s`)}
        {slack.collectingSince ? t(`（${clock(slack.collectingSince)} 起正在采集）`, ` (collecting since ${clock(slack.collectingSince)})`) : ""}
      </dd>
    </dl>
  );
}
