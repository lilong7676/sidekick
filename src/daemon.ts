// The daemon loop: collect → intake (events → tasks) → act on decisions → start queued tasks → notify.
// Reconciles the ledger with reality first, so a restart never double-dispatches (plan §6).

import type { Database } from "bun:sqlite";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AUTO_NOTE, processDecisions, reconcileDrafts } from "./approvals.ts";
import type { Profile } from "./config.ts";
import { openDb, setTaskStatus, type RunRow, type TaskRow } from "./db.ts";
import { AutoDoctor, runDoctor } from "./doctor.ts";
import { Board } from "./board-run.ts";
import { t3Source } from "./board-t3.ts";
import { notifyAsks, notifyAutoSent, notifyLocal, notifyPending } from "./notify.ts";
import { Realtime, type SlackStatus } from "./realtime.ts";
import { startServer, startSetupServer } from "./server.ts";
import { Trials } from "./trial.ts";
import { SlackLogin } from "./slacklogin.ts";
import { checkForUpdate, type UpdateInfo } from "./update.ts";
import type { RunHandle } from "./runner.ts";
import { setLang, t } from "./i18n.ts";
import { effectiveMode, loadSettings, pickupEmoji, timetableSwitch, uiLang } from "./settings.ts";
import { cachedMe, collectSlack, collectWatched, dmSelf, keepSocketMessage, myFirstMessageSince, myMessagesSince } from "./slack.ts";
import { settleProposals } from "./proposals.ts";
import { claimOf, type DeskStatus, INBOX_STALE_MS, inboxBacklog, inboxHeld, strandedInbox, WATCH_POLL_MS, WATCH_SAFETY_MS, watchedThreads } from "./desk.ts";
import { dispatchT3, KeepAwake, releaseT3Claims, sidekickThreadsRunning } from "./t3.ts";
import { keepBell, linearAccess, linearApi, linearOn, type LinearStatus, loadLinearStore, processLinear, waitingEvents } from "./linear.ts";
import { Relay } from "./relay.ts";
import { inboxSkip, intakeSlack } from "./intake.ts";
import { startTaskRun } from "./handle.ts";
import { reactPickedUp } from "./pickup.ts";
import { log, setLogDir } from "./util.ts";

const TICK_MS = 15_000;

function alive(pid: number | null): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** One daemon per profile state dir. */
function lock(stateDir: string): void {
  const file = join(stateDir, "daemon.pid");
  if (existsSync(file)) {
    const pid = Number(readFileSync(file, "utf8"));
    if (pid !== process.pid && alive(pid)) throw new Error(`sidekick daemon already running (pid ${pid})`);
  }
  writeFileSync(file, String(process.pid));
}

/** Runs the ledger thinks are live but whose process is gone: end them and requeue their tasks. */
export function reconcile(db: Database): number {
  const stale = db.prepare("SELECT * FROM runs WHERE ended_at IS NULL").all() as RunRow[];
  let n = 0;
  for (const r of stale) {
    if (alive(r.pid)) {
      // A claude from a previous daemon still running: its output pipe is gone, stop it.
      try { process.kill(r.pid!, "SIGTERM"); } catch { /* already gone */ }
    }
    db.prepare("UPDATE runs SET ended_at = ?, error = 'daemon restart' WHERE id = ?").run(Date.now(), r.id);
    n += 1;
  }
  const running = db.prepare("SELECT * FROM tasks WHERE status = 'running'").all() as TaskRow[];
  for (const t of running) setTaskStatus(db, t.id, "queued");
  return n + running.length;
}

export interface DaemonOptions {
  /** Do not touch Slack at all: no collecting, no self DM. For local testing. */
  noSlack?: boolean;
}

/** No usable workspace yet: serve only the setup page (and diagnosis) until one is chosen. */
export async function runSetup(reason: string): Promise<never> {
  log(`daemon: waiting to be set up: ${reason.split("\n")[0]}`);
  const doctor = new AutoDoctor(() => runDoctor({ profile: null, profileError: reason, db: null, inDaemon: true }), () => {});
  startSetupServer({ reason, doctor });
  const stop = () => process.exit(0);
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  return new Promise<never>(() => {}); // the server keeps the process alive; setup restarts it
}

export async function runDaemon(profiles: Profile[], opts: DaemonOptions = {}): Promise<never> {
  setLang(uiLang());
  const states = profiles.map((p) => {
    setLogDir(join(p.stateDir, "logs"));
    const db = openDb(p.stateDir);
    lock(p.stateDir);
    const fixed = reconcile(db);
    log(`daemon: started for profile ${p.name} (pid ${process.pid})${fixed ? `, reconciled ${fixed}` : ""}`);
    return {
      profile: p,
      db,
      running: new Map<string, RunHandle>(),
      /** When the last collect started (also a failed one: the next waits a full poll interval). */
      lastAttempt: 0,
      collectingSince: null as number | null,
      lastCollect: null as SlackStatus["lastCollect"],
    };
  });
  const first = states[0];
  const slackOn = (p: Profile) => !opts.noSlack && p.slack.enabled;
  const pollMinutes = (p: Profile) => loadSettings().pollMinutes ?? p.slack.pollMinutes;

  // Sleep between ticks, but let the Slack listener cut it short.
  let wake: (() => void) | null = null;
  const nap = () => new Promise<void>((resolve) => {
    const t = setTimeout(resolve, TICK_MS);
    wake = () => { clearTimeout(t); resolve(); };
  });

  // Real-time Slack (opt-in): a DM or @me on the socket is kept the moment it arrives (keepSocketMessage);
  // a reconnect means "catch up now" (collectSlack) instead of on the next poll.
  let collectRequested = false;
  // I posted where a reply card waits: maybe I sent its draft from Slack. Look a moment later, once
  // Slack has taken the draft off its list.
  let draftsRequested = false;
  // Threads desktop sessions claimed (desk.ts). The socket names the one with a new message and only that
  // one is read; all of them are read every WATCH_SAFETY_MS while it is up, every WATCH_POLL_MS while not,
  // and at once after it reconnects.
  const dueThreads = new Set<string>();
  let watchRequested = false;
  let lastWatch = 0;
  // Inbox messages with no desktop session to take them: told once an hour at most.
  let strandedToldAt = 0;
  // The inbox is gone (the desktop app restarted, which stops every background wait): told once it has
  // been gone INBOX_LOST_MS, so an inbox that only restarts its wait is not reported. null: not held since.
  let inboxLastHeld: number | null = null;
  const INBOX_LOST_MS = 30_000;
  // handler t3: why handing over to T3 Code last stopped (logged once per change), and when I was told.
  let t3Failure: string | null = null;
  let t3ToldAt = 0;
  // handler desktop: whether the inbox is there, for the panel and the menu bar to show until it is back.
  const deskStatus = (): DeskStatus | null => {
    if (!slackOn(first.profile) || loadSettings().handler !== "desktop") return null;
    const held = inboxHeld(first.db) || (inboxLastHeld !== null && Date.now() - inboxLastHeld < INBOX_LOST_MS);
    return { inbox: held ? "held" : "gone", waiting: inboxBacklog(first.db, inboxSkip()) };
  };
  const realtime = new Realtime({
    me: () => cachedMe(first.db)?.userId ?? "",
    onMessage: (line) => {
      // A reply in a thread a desktop session claimed: read that thread now.
      if (line.channel_id && line.thread_ts) {
        const claim = claimOf(first.db, { channel: line.channel_id, ts: line.thread_ts, thread_ts: line.thread_ts });
        if (claim) {
          dueThreads.add(claim.key);
          wake?.();
        }
      }
      if (!line.is_dm && !line.mentions_me) return;
      // A failure here is caught up by the next collect's search.
      keepSocketMessage(first.db, line).then((added) => {
        if (!added) return;
        log(`slack: ${added} new event(s) from the socket`);
        wake?.();
      }).catch((e) => log(`slack: keeping a socket message failed: ${String((e as Error).message ?? e).slice(0, 300)}`));
    },
    onReconnect: () => {
      log("listener: reconnected, catching up");
      collectRequested = true;
      watchRequested = true;
      wake?.();
    },
    onMine: (channel) => {
      const waiting = first.db.prepare("SELECT 1 FROM approvals WHERE status = 'pending' AND kind = 'outbound' AND json_extract(payload, '$.channel') = ? LIMIT 1").get(channel);
      if (!waiting) return;
      setTimeout(() => {
        draftsRequested = true;
        wake?.();
      }, 3_000);
    },
    onFallback: (reason) => notifyLocal(
      t("sidekick：Slack 实时连接已回退到轮询", "sidekick: Slack realtime fell back to polling"),
      t(
        `${reason}。轮询照常，15 分钟后再试实时；面板 → 设置 → 诊断 有详情。`,
        `${reason}. Polling goes on, and realtime is tried again in 15 min. Details in the panel → Settings → Diagnostics.`,
      ),
    ),
  });
  const applyRealtime = () => realtime.update(slackOn(first.profile) && loadSettings().realtime);

  const slackStatus = (): SlackStatus => ({
    enabled: slackOn(first.profile),
    realtime: realtime.view(),
    pollMinutes: pollMinutes(first.profile),
    collectingSince: first.collectingSince,
    lastCollect: first.lastCollect,
    nextCollectAt: slackOn(first.profile) && first.lastAttempt ? first.lastAttempt + pollMinutes(first.profile) * 60_000 : null,
  });

  // Linear (plan §4「Linear」): the relay pushes agent session events. Each is kept in the ledger and acked,
  // then handed over at once (linear.ts); what could not go is tried again each tick. One pass at a time.
  // On once linear.json holds a credential; the relay is connected at start, so a new relay address or
  // token takes a restart. Who may hand work over and the teams' projects are read on every pass.
  const linearStore = loadLinearStore();
  const linearEnabled = linearOn(linearStore);
  const linear = linearApi();
  let linearFailure: string | null = null;
  let linearToldAt = 0;
  let linearRunning: Promise<void> | null = null;
  let linearAgain = false;
  const linearPass = (): Promise<void> => {
    if (!linearEnabled) return Promise.resolve();
    if (linearRunning) {
      linearAgain = true;
      return linearRunning;
    }
    linearRunning = (async () => {
      try {
        do {
          linearAgain = false;
          const r = await processLinear(first.db, { api: linear, root: first.profile.root, ...linearAccess(loadLinearStore()) });
          for (const d of r.done) log(`linear: ${d.action} ${d.session} → ${d.outcome}${d.thread ? ` (${d.thread})` : ""}`);
          const failure = r.failed ? (r.failed.down ? "T3 Code is not running" : r.failed.error) : null;
          if (failure !== linearFailure) log(failure ? `linear: handing over stopped: ${failure}` : "linear: handing over works again");
          linearFailure = failure;
          if (r.failed && Date.now() - r.failed.waitingSince >= INBOX_STALE_MS && Date.now() - linearToldAt > 3600_000) {
            linearToldAt = Date.now();
            notifyLocal(
              t("sidekick：Linear 派活在等 T3 Code", "sidekick: Linear work is waiting for T3 Code"),
              r.failed.down
                ? t("T3 Code 没在运行，Linear 派来的任务先攒着。打开 T3 Code 后会自动交过去。", "T3 Code is not running, so work from Linear is kept for now. It goes out on its own once T3 Code is open.")
                : t(`Linear 派活没交出去：${r.failed.error}。面板 → 设置 → 诊断 看怎么修。`, `Work from Linear did not go out: ${r.failed.error}. See how to fix it in the panel → Settings → Diagnostics.`),
            );
          }
        } while (linearAgain);
      } catch (e) {
        log(`linear: pass failed: ${String((e as Error).stack ?? e).slice(0, 400)}`);
      } finally {
        linearRunning = null;
      }
    })();
    return linearRunning;
  };
  const relay = linearEnabled && linearStore.relayUrl && linearStore.relayToken
    ? new Relay({
        url: linearStore.relayUrl,
        token: linearStore.relayToken,
        log,
        onBell: (bell) => {
          if (!keepBell(first.db, bell)) return;
          log(`linear: ${bell.action}${bell.signal ? ` (${bell.signal})` : ""} for session ${bell.sessionId}`);
          void linearPass();
        },
      })
    : null;
  if (linearEnabled && !relay) log("linear: linear.json names no relay (relayUrl, relayToken), so nothing comes from Linear");
  relay?.start();
  const linearStatus = (): LinearStatus | null => linearEnabled
    ? { relay: relay?.view() ?? null, waiting: waitingEvents(first.db), failure: linearFailure }
    : null;
  // While a thread sidekick handed work to is running, the Mac does not idle-sleep (t3.ts KeepAwake).
  const awake = new KeepAwake();
  let awakeCheckedAt = 0;

  // Diagnosis: shortly after start, every 6 h, soon after a collect fails, and from the panel.
  const doctor = new AutoDoctor(
    () => runDoctor({ profile: first.profile, db: first.db, slack: slackStatus(), linear: linearStatus() }),
    (bad) => notifyLocal(
      t("sidekick 诊断发现问题", "sidekick diagnostics found a problem"),
      t(
        `${bad.map((c) => c.name).join("、")}有问题。面板 → 设置 → 诊断 看怎么修。`,
        `Problem with ${bad.map((c) => c.name).join(", ")}. See how to fix it in the panel → Settings → Diagnostics.`,
      ),
    ),
  );

  // Signing in to Slack from the panel: afterwards the cached account may be someone else's, a fallen-back
  // socket can try again, and the panel's diagnosis should say so at once.
  const slackLogin = new SlackLogin(() => {
    first.db.prepare("DELETE FROM meta WHERE k = 'slack.whoami'").run();
    if (loadSettings().realtime) realtime.retryNow();
    doctor.runNow(true).catch((e) => log(`doctor: after sign-in failed: ${String(e).slice(0, 200)}`));
  });

  // The API serves the first profile; the menu bar app talks to it.
  let lastClient = 0;
  const trials = new Trials(first.profile, first.db);
  // The board (handler t3): what my T3 threads wait for me on.
  const board = new Board(first.db, { source: t3Source(first.db, first.profile.root), miscGroups: () => loadSettings().boardMiscGroups });
  startServer({
    profile: first.profile,
    db: first.db,
    onClientSeen: () => { lastClient = Date.now(); },
    slack: slackStatus,
    desk: deskStatus,
    board,
    update: () => update,
    linear: linearStatus,
    linearAtStart: linearStore,
    doctor,
    onSettingsChanged: () => { setLang(uiLang()); applyRealtime(); wake?.(); },
    realtimeRetry: () => realtime.retryNow(),
    trials,
    slackLogin,
  });
  if (opts.noSlack) log("daemon: --no-slack, Slack is left alone");

  const shutdown = () => {
    realtime.stop();
    trials.stop();
    board.stop();
    relay?.stop();
    awake.set(false);
    for (const s of states) {
      for (const [taskId, h] of s.running) {
        h.cancel();
        setTaskStatus(s.db, taskId, "queued");
      }
      log("daemon: stopping");
    }
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  // Full mode on a timetable: tell me when it starts and ends, so a lunch break never goes unnoticed.
  // A change I made by hand needs no telling.
  let seen = { manual: loadSettings().mode, mode: effectiveMode(loadSettings()).mode };
  const announceMode = async () => {
    const s = loadSettings();
    const r = timetableSwitch(seen, s);
    seen = r.seen;
    const now = r.announce;
    if (!now) return;
    const until = now.until ? new Date(now.until).toTimeString().slice(0, 5) : "";
    const [title, body] = now.mode === "full"
      ? [
          t("sidekick：已切到全托管", "sidekick: switched to Full auto"),
          t(
            `按时间表，到 ${until}。这段时间起草的回复会直接以你的名义发出，每条都私信你一份。`,
            `On schedule, until ${until}. Replies drafted until then go out in your name directly, and you get a copy of each in a Slack DM.`,
          ),
        ]
      : [
          t("sidekick：已切回半托管", "sidekick: back to Approve first"),
          t("全托管时段结束，之后的回复都要你批。", "The Full auto time window has ended; replies need your approval again."),
        ];
    log(`mode: ${now.mode} by timetable`);
    if (s.notifyMacos ?? first.profile.notify.macos) notifyLocal(title, body);
    if (!opts.noSlack && (s.notifySlackDm ?? first.profile.notify.slackSelfDm)) {
      await dmSelf(first.db, `${title}\n${body}`).catch((e) => log(`notify: slack self DM failed: ${String(e).slice(0, 200)}`));
    }
  };

  // A newer release on GitHub: checked at start and every 6 hours, never in the way of the loop.
  let update: UpdateInfo | null = null;
  let updateCheckedAt = 0;

  for (;;) {
    setLang(uiLang()); // a hand-edited settings.json takes effect on the next tick
    await announceMode();
    if (Date.now() - updateCheckedAt > 6 * 3_600_000) {
      updateCheckedAt = Date.now();
      checkForUpdate().then((u) => { update = u; });
    }
    applyRealtime();
    doctor.tick();
    void linearPass();
    const t3Work = (loadSettings().handler === "t3" && slackOn(first.profile)) || linearEnabled;
    if (!t3Work) awake.set(false);
    else if (Date.now() - awakeCheckedAt >= 60_000) {
      awakeCheckedAt = Date.now();
      sidekickThreadsRunning(first.db, [first.profile.root, ...Object.values(linearAccess(loadLinearStore()).teams)])
        .then((on) => { if (awake.set(on)) log(on ? "awake: a thread sidekick handed work to is running; the Mac stays awake" : "awake: no thread of sidekick's is running; the Mac may sleep"); })
        .catch((e) => log(`awake: ${String(e).slice(0, 200)}`));
    }
    for (const s of states) {
      const { profile, db, running } = s;
      try {
        const due = Date.now() - s.lastAttempt >= pollMinutes(profile) * 60_000;
        let collected = false;
        if (slackOn(profile) && (due || (s === first && collectRequested))) {
          if (s === first) collectRequested = false;
          collected = true;
          const at = Date.now();
          s.lastAttempt = at;
          s.collectingSince = at;
          try {
            const added = await collectSlack(db);
            s.lastCollect = { at, ms: Date.now() - at, added };
            if (added) log(`slack: ${added} new event(s)`);
          } catch (e) {
            const error = String((e as Error).message ?? e).slice(0, 300);
            s.lastCollect = { at, ms: Date.now() - at, added: 0, error };
            log(`slack: collect failed: ${error}`);
            if (s === first) doctor.soon();
          } finally {
            s.collectingSince = null;
          }
        }
        if (slackOn(profile) && (collected || (s === first && draftsRequested))) {
          if (s === first) draftsRequested = false;
          try {
            const settled = await reconcileDrafts(db, (id) => running.has(id));
            if (settled) log(`slack: ${settled} reply card(s) settled from Slack`);
          } catch (e) {
            log(`slack: checking drafts failed: ${String((e as Error).message ?? e).slice(0, 300)}`);
          }
        }
        const claimed = slackOn(profile) && s === first ? watchedThreads(db) : [];
        const everyMs = realtime.view().state === "connected" ? WATCH_SAFETY_MS : WATCH_POLL_MS;
        const all = watchRequested || Date.now() - lastWatch >= everyMs;
        const toRead = all ? claimed : claimed.filter((w) => dueThreads.has(w.key));
        if (toRead.length) {
          if (all) {
            watchRequested = false;
            lastWatch = Date.now();
          }
          for (const w of toRead) dueThreads.delete(w.key);
          try {
            const added = await collectWatched(db, toRead);
            if (added) log(`slack: ${added} new message(s) in claimed threads`);
          } catch (e) {
            log(`slack: reading claimed threads failed: ${String((e as Error).message ?? e).slice(0, 300)}`);
          }
        }
        const settings = loadSettings();
        // handler desktop: sessions in the Claude desktop app take Slack through `sidekick wait` (desk.ts).
        if (settings.handler === "desktop" && s === first) {
          if (inboxHeld(db)) inboxLastHeld = Date.now();
          else if (inboxLastHeld !== null && Date.now() - inboxLastHeld >= INBOX_LOST_MS) {
            inboxLastHeld = null;
            log("desk: the inbox stopped waiting");
            notifyLocal(
              t("sidekick：Slack inbox 断了", "sidekick: the Slack inbox stopped"),
              t(
                "Slack inbox 会话不在等了（Claude 桌面 app 重启会停掉所有后台等待）。回到那个会话说一句「继续」。",
                "The Slack inbox session is no longer waiting (restarting the Claude desktop app stops every background wait). Go back to it and say \"continue\".",
              ),
            );
          }
        }
        // handler t3: threads in T3 Code take Slack (t3.ts). Any other handler: the threads T3 held go back.
        if (settings.handler !== "t3") {
          const released = releaseT3Claims(db);
          if (released) log(`t3: let go of ${released} thread(s) handed to T3 Code`);
        }
        if (settings.handler === "sidekick") intakeSlack(db);
        else if (settings.handler === "t3") {
          if (s === first && slackOn(profile)) {
            const r = await dispatchT3(db, {
              root: profile.root, me: cachedMe(db), dmMergeHours: settings.dmMergeHours, skip: inboxSkip(),
              myMessages: (channel, threadTs, sinceSec) => myMessagesSince(db, channel, threadTs, sinceSec),
            });
            if (r.answered) log(`t3: ${r.answered} DM message(s) I answered myself, not handed over`);
            for (const d of r.routed) log(`t3: triage ${d.decision} ${d.conversation}${d.target ? ` → ${d.target}` : ""}${d.reason ? ` (${d.reason})` : ""}`);
            if (r.sent) log(`t3: handed ${r.sent} conversation(s) to T3 Code, ${r.started} in new thread(s)`);
            if (r.triaged) log(`t3: ${r.triaged} new conversation(s) to the triage thread`);
            const failure = r.failed ? (r.failed.down ? "T3 Code is not running" : r.failed.error) : null;
            if (failure !== t3Failure) log(failure ? `t3: handing over stopped: ${failure}` : "t3: handing over works again");
            t3Failure = failure;
            if (r.failed && Date.now() - r.failed.waitingSince >= INBOX_STALE_MS && Date.now() - t3ToldAt > 3600_000) {
              t3ToldAt = Date.now();
              notifyLocal(
                t("sidekick：Slack 消息没交给 T3 Code", "sidekick: Slack messages are waiting for T3 Code"),
                r.failed.down
                  ? t("T3 Code 没在运行，私信 / @你 先攒着。打开 T3 Code 后会自动补派。", "T3 Code is not running, so DMs / @-mentions are kept for now. They go out on their own once T3 Code is open.")
                  : t(`交给 T3 Code 失败：${r.failed.error}。面板 → 设置 → 诊断 看怎么修。`, `Handing over to T3 Code failed: ${r.failed.error}. See how to fix it in the panel → Settings → Diagnostics.`),
              );
            }
          }
        } else if (s === first && Date.now() - strandedToldAt > 3600_000) {
          const stranded = strandedInbox(db, inboxSkip());
          if (stranded) {
            strandedToldAt = Date.now();
            log(`desk: ${stranded} inbox message(s) and no desktop session waiting`);
            notifyLocal(
              t("sidekick：Slack 消息没人接", "sidekick: Slack messages are waiting"),
              t(
                `${stranded} 条私信 / @你 在等 Claude 桌面 app 处理，但 Slack inbox 会话没在等。回到那个会话说一句「继续」，或者新开一个。`,
                `${stranded} DM(s) / @-mention(s) wait for the Claude desktop app, but no Slack inbox session is waiting. Go back to it and say "continue", or start a new one.`,
              ),
            );
          }
        }
        const channels = {
          // The menu bar app shows its own notifications with buttons while it is open.
          macos: (settings.notifyMacos ?? profile.notify.macos) && Date.now() - lastClient > 60_000,
          slack: !opts.noSlack && (settings.notifySlackDm ?? profile.notify.slackSelfDm),
        };
        // Whoever is waiting sees their message will be answered (pickup.ts); it never holds up the rest.
        if (slackOn(profile)) await reactPickedUp(db, pickupEmoji(settings, profile.slack.pickupReaction)).catch((e) => log(`pickup: ${String(e).slice(0, 200)}`));
        // What became of the drafts sessions handed over a day ago (proposals.ts).
        if (slackOn(profile)) {
          await settleProposals(db, (channel, threadTs, sinceSec) => myFirstMessageSince(db, channel, threadTs, sinceSec))
            .then((n) => n && log(`slack: ${n} reply draft(s) got their outcome`))
            .catch((e) => log(`proposals: ${String(e).slice(0, 200)}`));
        }
        await processDecisions(db, (id) => running.has(id), undefined, async (a, text) => {
          // Full mode said something on my behalf: always tell me what, so I can follow up.
          if (a.decision_note === AUTO_NOTE) await notifyAutoSent(db, a, text, { macos: settings.notifyMacos ?? profile.notify.macos, slack: !opts.noSlack });
        }, { sign: settings.signReplies, signApproved: settings.signApproved, signAuto: settings.signAuto });
        const free = profile.agent.concurrency - running.size;
        if (free > 0) {
          // Off-hours Slack work waits for its not_before (intake.ts); everything else runs in turn.
          const queued = db.prepare("SELECT * FROM tasks WHERE status = 'queued' AND (not_before IS NULL OR not_before <= ?) ORDER BY updated_at LIMIT ?").all(Date.now(), free) as TaskRow[];
          for (const t of queued) {
            const h = await startTaskRun(profile, db, t, (id) => running.delete(id));
            if (h) running.set(t.id, h);
          }
        }
        await notifyPending(db, channels);
        if (s === first) {
          await board.tick(settings.handler === "t3");
          const asks = settings.handler === "t3" ? board.asks() : null;
          if (asks) notifyAsks(db, asks, channels.macos);
        }
      } catch (e) {
        log(`daemon: tick failed: ${String((e as Error).stack ?? e).slice(0, 600)}`);
      }
    }
    await nap();
  }
}
