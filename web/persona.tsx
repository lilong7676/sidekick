// The persona (分身): who I am and how I reply, read before every message; with a dry run to try it.

import { useEffect, useState } from "preact/hooks";
import { api, ApiError, copyText } from "./api.ts";
import { t } from "../src/i18n.ts";
import { ago, clock, Icon, money } from "./ui.tsx";

interface PersonaFile { path: string; exists: boolean; content: string; mtime: number | null }
interface Sample { id: number; kind: string; channel_name: string | null; user_name: string | null; text: string; received_at: number }
interface Trial {
  id: string; eventId: number; status: "running" | "done" | "failed"; startedAt: number; endedAt: number | null; costUsd: number | null;
  result: { action: "reply" | "no_reply" | "needs_me"; judgement: string; draft: string | null } | null; error: string | null;
}

const actions = (): Record<string, { label: string; tone: string }> => ({
  reply: { label: t("会回复", "Would reply"), tone: "green" },
  no_reply: { label: t("不用回", "No reply needed"), tone: "gray" },
  needs_me: { label: t("交给你看", "Would pass it to you"), tone: "amber" },
});

function TrialPanel({ dirty }: { dirty: boolean }) {
  const [samples, setSamples] = useState<Sample[] | null>(null);
  const [pick, setPick] = useState<number | null>(null);
  const [trial, setTrial] = useState<Trial | null>(null);
  const [err, setErr] = useState("");
  const [, setNow] = useState(0);

  useEffect(() => {
    api<Sample[]>("/api/persona/samples").then((s) => { setSamples(s); if (s[0]) setPick(s[0].id); }).catch((e) => setErr(String(e.message)));
  }, []);
  // Follow a running trial.
  useEffect(() => {
    if (trial?.status !== "running") return;
    const timer = setInterval(async () => {
      setNow(Date.now());
      try {
        setTrial(await api<Trial>(`/api/persona/trials/${trial.id}`));
      } catch (e) {
        setErr(String((e as Error).message));
      }
    }, 2000);
    return () => clearInterval(timer);
  }, [trial?.id, trial?.status]);

  const start = async () => {
    if (pick === null) return;
    setErr("");
    try {
      setTrial(await api<Trial>("/api/persona/trials", { method: "POST", body: { eventId: pick } }));
    } catch (e) {
      setErr(String((e as Error).message));
    }
  };

  const running = trial?.status === "running";
  const r = trial?.result;
  return (
    <>
      <div class="sec"><Icon name="play" size="s" />{t("试跑", "Dry run")}</div>
      <div class="card">
        <div class="small muted">{t("挑一条最近的消息，按已保存的分身走一遍：只看它会怎么判断、怎么回，不建草稿、不发出。花费和处理一条真消息差不多。", "Run a recent message through the saved persona: see how it would judge and reply, with no draft made and nothing sent. Costs about as much as a real message.")}</div>
        {!samples ? (
          <div class="muted small pad-t">{t("加载最近的消息…", "Loading recent messages…")}</div>
        ) : samples.length === 0 ? (
          <div class="muted small pad-t">{t("账本里还没有 Slack 消息，收到第一条后就能试跑。", "No Slack messages yet. Once one comes in, you can try.")}</div>
        ) : (
          <div class="row-flex pad-t">
            <select class="grow" value={pick ?? ""} disabled={running} onChange={(e) => setPick(Number((e.target as HTMLSelectElement).value))}>
              {samples.map((s) => (
                <option key={s.id} value={s.id}>{ago(s.received_at)} · {s.user_name ?? "?"}{s.channel_name ? ` @ ${s.channel_name}` : ""}{t("：", ": ")}{s.text.replace(/\s+/g, " ").slice(0, 60)}</option>
              ))}
            </select>
            <button class="btn pri sm" disabled={running || pick === null} onClick={start}><Icon name="play" size="s" />{running ? t("试跑中…", "Running…") : t("试跑", "Dry run")}</button>
          </div>
        )}
        {dirty && <div class="tip warnc"><Icon name="info" size="s" /><span>{t("有没保存的修改：试跑用的是已保存的版本。", "Unsaved changes: the dry run uses the saved version.")}</span></div>}
        {trial && (
          <div class="trial-res">
            {running && <div class="row-flex small"><i class="pulse accent" />{t(`正在处理，已 ${Math.round((Date.now() - trial.startedAt) / 1000)} 秒（一般 30–90 秒）`, `Working, ${Math.round((Date.now() - trial.startedAt) / 1000)} s so far (usually 30–90 s)`)}</div>}
            {trial.status === "failed" && <div class="error">{t("试跑失败：", "Dry run failed: ")}{trial.error}</div>}
            {r && (
              <>
                <div class="row-flex">
                  <span class={`pill p-${actions()[r.action].tone}`}>{actions()[r.action].label}</span>
                  <span class="cost right">{trial.endedAt ? t(`${Math.round((trial.endedAt - trial.startedAt) / 1000)} 秒`, `${Math.round((trial.endedAt - trial.startedAt) / 1000)} s`) : ""}{trial.costUsd ? ` · ${money(trial.costUsd)}` : ""}</span>
                </div>
                <div class="pad-t selectable">{r.judgement}</div>
                {r.draft && <div class="draft"><span class="lbl">{t("会这样回", "Would reply")}</span><div class="quote-text selectable">{r.draft}</div></div>}
              </>
            )}
          </div>
        )}
        {err && <div class="error">{err}</div>}
      </div>
    </>
  );
}

/** Few people write the persona by hand: hand the job to their own agent, with their corrections as evidence. */
function RefinePrompt({ stamp, canReload, onReload }: { stamp: string; canReload: boolean; onReload: () => void }) {
  const [p, setP] = useState<{ prompt: string; corrections: number } | null>(null);
  const [note, setNote] = useState("");
  const [show, setShow] = useState(false);
  // Fetched ahead: only the click itself may write to the clipboard, not a fetch that finishes later.
  useEffect(() => { api<{ prompt: string; corrections: number }>("/api/persona/prompt").then(setP).catch(() => setP(null)); }, [stamp]);
  const copy = async () => {
    if (!p) return;
    if (await copyText(p.prompt)) {
      setNote(p.corrections ? t(`已复制，带了你最近改过、拒绝过的 ${p.corrections} 条回复。`, `Copied, with the ${p.corrections} replies you recently edited or denied.`) : t("已复制。", "Copied."));
    } else {
      setShow(true);
      setNote(t("复制失败，在下面全选手动复制。", "Could not copy. Select all below and copy it by hand."));
    }
  };
  return (
    <div class="card agentbox">
      <b>{t("让你自己的 agent 来写", "Let your own agent write it")}</b>
      <div class="small muted">{t("复制这段 prompt 给本机的 Claude Code。它先读现有内容和你最近改过、拒绝过的回复，查不到的一次问你一个问题，改完给你看过再保存。", "Copy this prompt into Claude Code on this Mac. It reads what is there and the replies you recently edited or denied, asks you about the rest one question at a time, and shows you the result before saving.")}</div>
      <div class="acts">
        <button class="btn pri sm" disabled={!p} onClick={copy}><Icon name="copy" size="s" />{t("复制 prompt", "Copy prompt")}</button>
        {canReload && <button class="btn sm ghost" onClick={onReload}><Icon name="refresh" size="s" />{t("agent 改完了，重新加载", "The agent is done: reload")}</button>}
      </div>
      {note && <div class="tip"><Icon name="check" size="s" /><span>{note}</span></div>}
      {show && p && <textarea class="editor" readOnly rows={10} value={p.prompt} />}
    </div>
  );
}

export function Persona() {
  const [files, setFiles] = useState<PersonaFile[] | null>(null);
  const [template, setTemplate] = useState("");
  const [active, setActive] = useState(0);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [saved, setSaved] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [conflict, setConflict] = useState(false);

  const load = async () => {
    try {
      const x = await api<{ files: PersonaFile[]; template: string }>("/api/persona");
      setFiles(x.files);
      setTemplate(x.template);
      setDrafts(Object.fromEntries(x.files.map((f) => [f.path, f.content])));
      setConflict(false);
      setErr("");
    } catch (e) {
      setErr(String((e as Error).message));
    }
  };
  useEffect(() => { load(); }, []);

  const head = (
    <>
      <h2 class="title">{t("分身", "Persona")}</h2>
      <p class="lead">{t("处理每条消息前都会先读：你是谁、管什么、怎么说话、哪些事不能替你答应。保存后下一个任务就用上。", "Read before every message: who you are, what you own, how you talk, and what it must not agree to for you. The next task uses what you save.")}</p>
    </>
  );
  if (!files) return <>{head}{err && <div class="error">{err}</div>}</>;
  const f = files[active];
  const text = drafts[f.path] ?? "";
  const dirtyPaths = files.filter((x) => (drafts[x.path] ?? "") !== x.content).map((x) => x.path);
  const dirty = dirtyPaths.includes(f.path);

  const save = async () => {
    setBusy(true);
    setErr("");
    try {
      const next = await api<PersonaFile>("/api/persona", { method: "PUT", body: { path: f.path, content: text, baseMtime: f.mtime } });
      setFiles(files.map((x) => (x.path === next.path ? next : x)));
      setSaved({ ...saved, [f.path]: Date.now() });
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) setConflict(true);
      setErr(String((e as Error).message));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {head}
      <RefinePrompt stamp={files.map((x) => x.mtime ?? 0).join(",")} canReload={dirtyPaths.length === 0} onReload={load} />
      <div class="ftabs">
        {files.map((x, i) => (
          <button key={x.path} class={i === active ? "on" : ""} title={x.path} onClick={() => setActive(i)}>{x.path.split("/").pop()}{dirtyPaths.includes(x.path) ? " •" : ""}</button>
        ))}
        <span class="right small muted">
          {dirty
            ? (f.exists ? t("有修改未保存", "Unsaved changes") : t("未保存，保存后新建这个文件", "Not saved: saving creates it"))
            : !f.exists ? t("还没有这个文件", "Not created yet")
            : saved[f.path] ? t(`已保存 ${clock(saved[f.path])}`, `Saved ${clock(saved[f.path])}`)
            : t("已是最新", "Up to date")}
        </span>
      </div>
      <textarea
        class="editor"
        value={text}
        placeholder={t("还没写。点下面的「用模板开始」。", "Nothing here yet. Click Start from the template below.")}
        onInput={(e) => setDrafts({ ...drafts, [f.path]: (e.target as HTMLTextAreaElement).value })}
        onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === "s") { e.preventDefault(); if (dirty && !busy) save(); } }}
      />
      <div class="acts">
        <button class="btn pri sm" disabled={busy || !dirty || conflict} onClick={save}>{busy ? t("保存中…", "Saving…") : t("保存", "Save")}</button>
        <button class="btn sm ghost" disabled={busy || !dirty} onClick={() => setDrafts({ ...drafts, [f.path]: f.content })}>{t("撤销修改", "Revert")}</button>
        {!text.trim() && <button class="btn sm" disabled={busy} onClick={() => setDrafts({ ...drafts, [f.path]: template })}>{t("用模板开始", "Start from the template")}</button>}
        <span class="small muted">{t("⌘S 保存", "⌘S to save")}</span>
      </div>
      {conflict && (
        <div class="banner warn"><Icon name="info" size="s" /><span>{t("文件在别处改过了（编辑器或 git）。先复制你的修改，再重新加载。", "The file was changed elsewhere (an editor or git). Copy your changes first, then reload.")}</span><button class="btn sm" onClick={load}>{t("重新加载", "Reload")}</button></div>
      )}
      {err && !conflict && <div class="error">{err}</div>}
      <TrialPanel dirty={dirtyPaths.length > 0} />
    </>
  );
}
