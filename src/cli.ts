#!/usr/bin/env bun
// sidekick command line. The daemon does the work; these commands look at the ledger and decide.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decide, replyNotes } from "./approvals.ts";
import { loadProfiles, pickProfile, type Profile } from "./config.ts";
import { getTask, OPEN_STATUSES, openDb, type ApprovalRow, type EventRow, type RunRow, type TaskRow } from "./db.ts";
import { runDaemon, runSetup } from "./daemon.ts";
import { DAEMON_LOG_DIR, runDoctor } from "./doctor.ts";
import { runGuard } from "./guard.ts";
import { serveMcp } from "./mcp.ts";
import { addManualTask, cancel, deleteTask, handback, takeover } from "./queries.ts";
import { shellQuote } from "./runner.ts";
import { cachedMe, collectSlack, draftById, parsePermalink } from "./slack.ts";
import { inboxSkip, intakeSlack, isClosing } from "./intake.ts";
import { claim, CLAIM_LOOKBACK_SEC, deskGuide, deskReply, type DeskTarget, dmTarget, eventLine, INBOX, INBOX_MAX_CONVERSATIONS, poll, type Poll, release, REPLY_WAIT_MS, threadKey, threadTarget, WAIT_POLL_MS } from "./desk.ts";
import { claimForT3, feedback, route, TRIAGE_TIMEOUT_MS } from "./t3.ts";
import { type ActivityContent, isCredential, LINEAR_FILE, linearApi, linearGuide, loadLinearStore, sessionOfThread, setCredential, setLinearAccess, showSession, stoppedSession } from "./linear.ts";
import { acknowledge } from "./pickup.ts";
import { recordProposal, REPLY_KINDS, replyKind } from "./proposals.ts";
import { startTaskRun } from "./handle.ts";
import { useWorkspace } from "./setup.ts";
import { clip, log, setLogDir, VERSION } from "./util.ts";
import { setLang, t } from "./i18n.ts";
import { effectiveMode, loadSettings, pickupEmoji, uiLang } from "./settings.ts";

const argv = process.argv.slice(2);
const cmd = argv[0];
setLang(uiLang());

function flag(name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}
/** Every value of a flag given more than once (`--thread a --thread b`). */
const flags = (name: string) => argv.flatMap((a, k) => (a === `--${name}` && argv[k + 1] !== undefined ? [argv[k + 1]!] : []));
const has = (name: string) => argv.includes(`--${name}`);
const positional = (i: number) => argv.filter((a, k) => k > 0 && !a.startsWith("--") && !argv[k - 1]?.startsWith("--"))[i];

function ctx(): { profile: Profile; db: ReturnType<typeof openDb> } {
  const profile = pickProfile(loadProfiles(), flag("profile"));
  setLogDir(join(profile.stateDir, "logs"));
  process.env.SIDEKICK_LOG_STDERR = "1";
  return { profile, db: openDb(profile.stateDir) };
}

const time = (ms: number | null) => (ms ? new Date(ms).toLocaleString("zh-CN", { hour12: false }) : "—");

function printTasks(rows: TaskRow[]): void {
  if (rows.length === 0) return console.log(t("（没有）", "(none)"));
  for (const r of rows) console.log(`${r.id}  ${r.status.padEnd(14)} ${time(r.updated_at)}  ${r.title}`);
}

/** The install and configuration guide an agent can follow (docs/setup.md). */
const SETUP_DOC = "https://github.com/lilong7676/sidekick/blob/main/docs/setup.md";

const help = () => t(`sidekick — 本机的 agent 调度器

  sidekick daemon [--no-slack]         常驻：采集 → 建任务 → 处理 → 审批执行 → 通知，并提供本机 API 和网页（--no-slack 完全不碰 Slack，测试用）
  sidekick tick                        只跑一次采集，把新消息建成任务
  sidekick add "<要做的事>"             手动派活
  sidekick run <task>                  前台跑一次这个任务（调试用）
  sidekick tasks [--all]               未结束的任务（--all 含最近结束的）
  sidekick task <task>                 任务详情：事件、每轮运行、审批
  sidekick approvals                   待审批
  sidekick approve <id> [--note 文字] [--text-file 文件]   批准（可改写回复正文）
  sidekick deny <id> [--note 意见]     拒绝；带意见会让 agent 按意见重做
  sidekick takeover <task>             暂停任务，打印在终端接管会话的命令
  sidekick handback <task> [--message 文字]   交还给 daemon 继续
  sidekick cancel <task>               取消；正在跑的会立刻停掉
  sidekick delete <task>               删除任务记录（运行、日志、审批卡、Slack 里的草稿）
  sidekick wait --inbox               Claude 桌面 app 的会话在后台跑它：等到没人认领的私信 / @你（设置 → 谁来处理 Slack 选桌面 app 时），每条一行 JSON
  sidekick wait --thread <链接> [--thread <链接> …] [--all-replies]   认领这些 thread 并等它们的私信、@你和回你的话（你最近连发的几条里 @ 过或回复过的人接着回；你发起的 thread 谁回都算）；一个会话盯几个 thread 就写几个 --thread，只占一个进程；--all-replies：所有回复；被停掉就放开
  sidekick claim --thread <链接> [--thread <链接> …] [--all-replies]   T3 Code 的会话认领这些 thread（设置 → 谁来处理 Slack 选 T3 Code 时）：之后它们的私信、@你和回你的话，由 sidekick 作为新的一轮发到这个会话
  sidekick release --thread <链接>     放开 thread：之后的消息回到 inbox 或 sidekick
  sidekick reply --permalink <链接> --text-file <文件> [--commits <替你承诺了什么>] [--todo <要你本人做的事>] [--alt-file <没发的候选> …]   桌面会话交回复，回到那条消息的 thread（私信主界面用 --recipient-id <私信 id>）：全托管时由 daemon 发出（带署名，私信你一份，附上承诺、待办和没发的候选），退出 0；半托管不发，退出 2，照常起草等你确认
  sidekick reply --approved --draft-id <草稿 id>   你在桌面会话里批准了草稿：由 daemon 发出，带「approved by me」署名（关了署名就原样发草稿），不看托管模式
  sidekick ack --permalink <链接>      桌面或 T3 的会话确认要回这条消息：daemon 以你的名义给它点表情（设置 → 回复方式 → 确认要回时点表情），让对方知道在处理了；不回的不点
  sidekick desk-guide [--triage]       Claude 桌面 app 的会话怎么用上面这几条命令（工作区的 skill slack-desk 让会话先跑它）；在 T3 Code 的会话里跑，打印 T3 的用法；--triage 打印 T3 分诊会话的用法
  sidekick route --conversation <key> (--to <会话 id> --reason <证据> | --new --reason <理由> | --skip --reason <理由>)   T3 的 Slack 分诊会话交结论：转给已有会话、新开会话，或不用回
  sidekick feedback --permalink <链接> --note <哪里不对> [--expected <会话 id>|new|skip]   记下你对一个 Slack 对话去向的纠正（T3），用来调分诊；--expected 是开着的会话时，顺手把这个对话改交给它
  sidekick linear guide                Linear 派活开的 T3 会话怎么处理（派活的第一条消息让会话先跑它）
  sidekick linear show [--session <id>]   打印本会话的 Linear issue、评论和 session 历史（从 T3CODE_THREAD_ID 认出 session）
  sidekick linear say --type thought|elicitation|response|error --body-file <文件>   在本会话的 Linear session 里发一条 activity；--type action 时用 --action <在做什么> --parameter <对象> [--result-file <文件>]
  sidekick linear set clientId|clientSecret|relayUrl|relayToken   从 stdin 读值，存进 ~/.config/sidekick/linear.json（0600）
  sidekick linear allow [<邮箱或用户 id>…]   谁派的活接（整份替换；不带参数打印现在的名单）；面板 连接 → Linear 里也能改
  sidekick linear team <KEY> [<目录>]   这个 team 的 issue 在哪个 T3 项目里开会话；不带目录就删掉，用回工作区
  sidekick linear whoami [--org-id]    用存着的 client id / secret 换 token，打印 app 和 workspace（--org-id 只打印 workspace id，给 relay 的 secret 用）
  sidekick setup <文件夹>              用这个文件夹当工作区：没有 sidekick/profile.yaml 的按模板建好，之后重启 daemon
  sidekick doctor                      体检：每一项不通过都给出修法（菜单栏面板 → 设置 → 诊断 是同一套）
  sidekick --version                   版本号
  全局：--profile <名字>

  安装和配置的完整说明（写给 agent，也给人看）：${SETUP_DOC}`, `sidekick — a local agent dispatcher

  sidekick daemon [--no-slack]         Run in the background: collect → create tasks → process → carry out approvals → notify, and serve the local API and panel (--no-slack never touches Slack, for testing)
  sidekick tick                        Collect once and turn new messages into tasks
  sidekick add "<what to do>"          Assign a task by hand
  sidekick run <task>                  Run this task once in the foreground (for debugging)
  sidekick tasks [--all]               Unfinished tasks (--all adds recently finished ones)
  sidekick task <task>                 Task details: events, each run, approvals
  sidekick approvals                   Waiting for approval
  sidekick approve <id> [--note text] [--text-file file]   Approve (optionally rewriting the reply)
  sidekick deny <id> [--note feedback]   Deny; with feedback the agent redoes it accordingly
  sidekick takeover <task>             Pause the task and print the command to take over its session in a terminal
  sidekick handback <task> [--message text]   Hand back to the daemon to continue
  sidekick cancel <task>               Cancel; a running run is stopped at once
  sidekick delete <task>               Delete the task record (runs, logs, approval cards, the draft in Slack)
  sidekick wait --inbox               Run in the background by a Claude desktop app session: waits for DMs / @-mentions nobody claimed (when Settings → Who handles Slack is the desktop app), one JSON line each
  sidekick wait --thread <link> [--thread <link> …] [--all-replies]   Claim these threads and wait for their DMs, @-mentions and replies to you (from people your latest messages in a row @-ed or answered; anyone, in a thread you started); a session watching several threads repeats --thread and runs one process; --all-replies: every reply; stopped, it lets go
  sidekick claim --thread <link> [--thread <link> …] [--all-replies]   A T3 Code thread claims these threads (when Settings → Who handles Slack is T3 Code): from then on sidekick sends their DMs, @-mentions and replies to you to that thread as a new turn
  sidekick release --thread <link>     Let go of a thread: its messages go back to the inbox or sidekick
  sidekick reply --permalink <link> --text-file <file> [--commits <what it promises for you>] [--todo <what is on you>] [--alt-file <a candidate not sent> …]   A desktop session hands over a reply, in that message's thread (a DM's main view: --recipient-id <DM id>): in Full auto the daemon sends it (signed, with a copy DMed to you that names the promise, your to-do and the candidates not sent), exit 0; in Approve first nothing is sent, exit 2, and the session drafts it for you as before
  sidekick reply --approved --draft-id <draft id>   You approved the draft in the desktop session: the daemon sends it, signed "approved by me" (the draft as is when signing is off), whatever the mode
  sidekick ack --permalink <link>      A desktop or T3 session will answer this message: the daemon reacts to it as you (Settings → Replies → Reaction when it will answer), so the writer knows it is being handled; nothing is put on what goes unanswered
  sidekick desk-guide [--triage]       How a Claude desktop app session uses the commands above (the workspace's skill slack-desk has the session run it first); run in a T3 Code thread, the T3 how-to; --triage, the T3 triage thread's
  sidekick route --conversation <key> (--to <thread id> --reason <evidence> | --new --reason <why> | --skip --reason <why>)   The Slack triage thread in T3 decides: hand to an open thread, start a new one, or no answer needed
  sidekick feedback --permalink <link> --note <what went wrong> [--expected <thread id>|new|skip]   Keep your correction of where a Slack conversation went (T3), for tuning triage; expecting an open thread also moves the conversation to it
  sidekick linear guide                How a T3 thread opened for Linear works (the first message of a delegation has it run this first)
  sidekick linear show [--session <id>]   Print this thread's Linear issue, comments and session history (the session comes from T3CODE_THREAD_ID)
  sidekick linear say --type thought|elicitation|response|error --body-file <file>   Post an activity in this thread's Linear session; with --type action, --action <doing what> --parameter <on what> [--result-file <file>]
  sidekick linear set clientId|clientSecret|relayUrl|relayToken   Read the value from stdin into ~/.config/sidekick/linear.json (0600)
  sidekick linear allow [<email or user id>…]   Whose work is taken (replaces the list; with none, prints it); also in the panel under Connections → Linear
  sidekick linear team <KEY> [<folder>]   The T3 project a team's issues start threads in; with no folder, removed (back to the workspace)
  sidekick linear whoami [--org-id]    Get a token with the saved client id / secret and print the app and the workspace (--org-id: only the workspace id, for the relay's secret)
  sidekick setup <folder>              Use this folder as the workspace: one without sidekick/profile.yaml gets one from the templates; restart the daemon afterwards
  sidekick doctor                      Diagnostics: every failing check says how to fix it (same as menu bar panel → Settings → Diagnostics)
  sidekick --version                   Version
  Global: --profile <name>

  How to install and configure everything (written for agents, readable by people): ${SETUP_DOC}`);

async function main(): Promise<void> {
  switch (cmd) {
    case "--version":
    case "-v":
      return console.log(VERSION);

    case "mcp":
      return serveMcp();

    case "guard":
      return runGuard(flag("policy") ?? "");

    case "daemon":
      // Until a profile is loaded (and if it never is), log where `sidekick doctor` points.
      setLogDir(DAEMON_LOG_DIR);
      let profiles: Profile[];
      try {
        profiles = loadProfiles();
      } catch (e) {
        // First run (no workspace yet) or a broken profile: wait in the panel instead of crash-looping.
        return void (await runSetup(String((e as Error).message ?? e)));
      }
      return void (await runDaemon(profiles, { noSlack: has("no-slack") }));

    case "tick": {
      const { db } = ctx();
      const added = await collectSlack(db);
      const created = intakeSlack(db);
      console.log(t(`采集：新增 ${added} 条`, `Collect: ${added} new`));
      console.log(t(`建任务：${created} 个，daemon 下一轮开始处理`, `Tasks created: ${created}; the daemon starts on them next round`));
      return;
    }

    case "add": {
      const { db } = ctx();
      const text = positional(0);
      if (!text) throw new Error(t('用法：sidekick add "<要做的事>"', 'Usage: sidekick add "<what to do>"'));
      const id = addManualTask(db, text);
      console.log(t(`已派活 ${id}，daemon 会在下一轮开始处理。`, `Assigned ${id}; the daemon starts on it next round.`));
      return;
    }

    case "run": {
      const { profile, db } = ctx();
      const task = getTask(db, positional(0) ?? "");
      if (!task) throw new Error(t("没有这个任务", "No such task"));
      if (task.status === "running") throw new Error(t("任务正在跑", "The task is running"));
      await new Promise<void>((resolve) => {
        startTaskRun(profile, db, task, () => resolve()).then((h) => { if (!h) resolve(); });
      });
      const after = getTask(db, task.id)!;
      console.log(`${after.id} → ${after.status}${after.summary ? `\n${after.summary}` : ""}`);
      return;
    }

    case "tasks": {
      const { db } = ctx();
      const rows = has("all")
        ? (db.prepare("SELECT * FROM tasks ORDER BY updated_at DESC LIMIT 50").all() as TaskRow[])
        : (db.prepare(`SELECT * FROM tasks WHERE status IN (${OPEN_STATUSES.map(() => "?").join(",")}) ORDER BY updated_at DESC`).all(...OPEN_STATUSES) as TaskRow[]);
      return printTasks(rows);
    }

    case "task": {
      const { db } = ctx();
      const k = getTask(db, positional(0) ?? "");
      if (!k) throw new Error(t("没有这个任务", "No such task"));
      console.log(`${k.id}  ${k.status}  ${k.title}\n${t(
        `来源 ${k.source}/${k.kind}  会话 ${k.session_id ?? "—"}  创建 ${time(k.created_at)}`,
        `Source ${k.source}/${k.kind}  Session ${k.session_id ?? "—"}  Created ${time(k.created_at)}`,
      )}`);
      if (k.summary) console.log(`\n${t(`结论（${k.outcome ?? "—"}）：`, `Conclusion (${k.outcome ?? "—"}): `)}${k.summary}`);
      if (k.next_prompt) console.log(`\n${t("下一轮会带上：", "Next run brings: ")}${k.next_prompt}`);
      const evs = db.prepare("SELECT * FROM events WHERE task_id = ? ORDER BY id").all(k.id) as EventRow[];
      for (const e of evs) console.log(`\n${t("事件", "Event")} ${e.id} [${e.kind}] ${e.user_name ?? "?"} @ ${e.channel_name ?? e.channel}${t("：", ": ")}${clip(e.text, 300)}`);
      const runs = db.prepare("SELECT * FROM runs WHERE task_id = ? ORDER BY started_at").all(k.id) as RunRow[];
      for (const r of runs) {
        const err = r.error ? ` ${t("错误", "error")}=${r.error}` : "";
        console.log(`\n${t("运行", "Run")} ${r.id} ${time(r.started_at)} → ${time(r.ended_at)} exit=${r.exit_code ?? "—"} $${r.cost_usd?.toFixed(3) ?? "—"} ${t("轮数", "turns")}=${r.turns ?? "—"}${err}\n  ${t("日志", "Log")} ${r.log_path}`);
      }
      const aps = db.prepare("SELECT * FROM approvals WHERE task_id = ? ORDER BY created_at").all(k.id) as ApprovalRow[];
      for (const a of aps) console.log(`\n${t("审批", "Approval")} ${a.id} [${a.kind}] ${a.status}${a.result ? ` (${a.result})` : ""}\n  ${clip(a.payload, 400)}`);
      return;
    }

    case "approvals": {
      const { db } = ctx();
      const rows = db.prepare("SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at").all() as ApprovalRow[];
      if (rows.length === 0) return console.log(t("没有待审批的。", "Nothing to approve."));
      for (const a of rows) {
        const task = getTask(db, a.task_id);
        const p = JSON.parse(a.payload);
        console.log(`\n${a.id}  [${a.kind}]  ${time(a.created_at)}  ${t(`任务 ${a.task_id}：`, `Task ${a.task_id}: `)}${task?.title ?? ""}`);
        if (a.kind === "outbound") {
          const head = p.threadTs ? t("回复（thread 里）：", "Reply (in thread):") : t("回复（直接）：", "Reply (direct):");
          const body = String(p.text).split("\n").map((l: string) => `    ${l}`).join("\n");
          const reason = p.reason ? `\n  ${t("理由：", "Reason: ")}${p.reason}` : "";
          const draft = p.draftId ? `\n  ${t("Slack 输入框里已有草稿，也可以在 Slack 里自己改了发。", "The draft is already in the Slack message box; you can also edit and send it in Slack yourself.")}` : "";
          console.log(`  ${head}\n${body}${reason}${draft}`);
        } else console.log(`  ${t("要执行：", "To run: ")}${p.tool_name} ${clip(JSON.stringify(p.input), 300)}`);
      }
      return;
    }

    case "approve":
    case "deny": {
      const { db } = ctx();
      const id = positional(0);
      if (!id) throw new Error(t(`用法：sidekick ${cmd} <审批 id>`, `Usage: sidekick ${cmd} <approval id>`));
      const file = flag("text-file");
      const a = decide(db, id, cmd === "approve" ? "approved" : "denied", flag("note"), file ? readFileSync(file, "utf8") : undefined);
      console.log(t(`${a.id} → ${a.status}。daemon 下一轮执行。`, `${a.id} → ${a.status}. The daemon carries it out next round.`));
      return;
    }

    case "takeover": {
      const { profile, db } = ctx();
      const id = positional(0) ?? "";
      const { cwd, command } = takeover(profile, db, id);
      const line = `cd ${shellQuote(cwd)} && ${command}`;
      console.log(t(
        `任务 ${id} 已暂停。在终端里运行：\n\n${line}\n\n聊完退出后，运行 sidekick handback ${id} 交还。`,
        `Task ${id} is paused. Run this in a terminal:\n\n${line}\n\nWhen you are done and have quit, run sidekick handback ${id} to hand it back.`,
      ));
      return;
    }

    case "handback": {
      const { db } = ctx();
      const id = positional(0) ?? "";
      handback(db, id, flag("message"));
      console.log(t(`${id} 已交还，daemon 下一轮继续。`, `${id} handed back; the daemon continues next round.`));
      return;
    }

    case "cancel": {
      const { db } = ctx();
      const id = positional(0) ?? "";
      const { stopped, closed } = await cancel(db, id);
      console.log(t(
        `${id} 已取消${stopped ? `，停掉了 ${stopped} 个正在跑的进程` : ""}${closed ? `，关掉了 ${closed} 张待审批的卡` : ""}。`,
        `${id} cancelled${stopped ? `; stopped ${stopped} running process${stopped === 1 ? "" : "es"}` : ""}${closed ? `; closed ${closed} pending approval card${closed === 1 ? "" : "s"}` : ""}.`,
      ));
      return;
    }

    case "delete": {
      const { db } = ctx();
      const id = positional(0) ?? "";
      await deleteTask(db, id);
      console.log(t(`${id} 的记录已删除。`, `Record of ${id} deleted.`));
      return;
    }

    case "wait":
      return waitForSlack();

    case "release": {
      const { db } = ctx();
      const link = parsePermalink(flag("thread") ?? "");
      if (!link) throw new Error(t("用法：sidekick release --thread <Slack 链接>", "Usage: sidekick release --thread <Slack link>"));
      const released = release(db, threadKey(link.channel, link.threadTs ?? link.ts));
      console.log(released
        ? t("已放开这个 thread：之后的私信 / @你 回到 inbox 或 sidekick。", "Thread released: its DMs / @-mentions go back to the inbox or sidekick.")
        : t("这个 thread 没有被认领。", "Nobody had claimed this thread."));
      return;
    }

    case "claim": {
      const { db } = ctx();
      const threadId = process.env.T3CODE_THREAD_ID;
      const links = flags("thread").map((link) => ({ link, p: parsePermalink(link) }));
      if (!links.length || links.some((l) => !l.p)) {
        throw new Error(t("用法：sidekick claim --thread <Slack 链接> [--thread <Slack 链接> …] [--all-replies]", "Usage: sidekick claim --thread <Slack link> [--thread <Slack link> …] [--all-replies]"));
      }
      if (loadSettings().handler !== "t3" || !threadId) {
        throw new Error(t(
          "sidekick claim 只给 T3 Code 的会话用（设置 → 谁来处理 Slack 选 T3 Code 时）。Claude 桌面 app 的会话用 sidekick wait --thread 认领。",
          "sidekick claim is for T3 Code threads (when Settings → Who handles Slack is T3 Code). A Claude desktop app session claims with sidekick wait --thread.",
        ));
      }
      claimForT3(db, links.map(({ p }) => ({ channel: p!.channel, root: p!.threadTs ?? p!.ts })), threadId, { allReplies: has("all-replies") });
      console.log(t(
        `已认领 ${links.length} 个 thread：之后的私信、@你和回你的话会作为新的一轮发到这个会话。`,
        `Claimed ${links.length} thread(s): their DMs, @-mentions and replies to you now come to this thread as new turns.`,
      ));
      return;
    }

    case "reply":
      return replyFromDesk();

    case "route": {
      const conversation = flag("conversation");
      const to = flag("to");
      const reason = flag("reason")?.trim() || undefined;
      const picked = [to !== undefined, has("new"), has("skip")].filter(Boolean).length;
      const decision = to !== undefined ? "to" : has("new") ? "new" : "skip";
      if (!conversation || picked !== 1 || !reason || (to !== undefined && !/^\w[\w:.-]*$/.test(to))) {
        throw new Error(t(
          "用法：sidekick route --conversation <key> (--to <会话 id> --reason <证据> | --new --reason <比对过哪些会话、为什么都不是> | --skip --reason <为什么不用回>)",
          "Usage: sidekick route --conversation <key> (--to <thread id> --reason <evidence> | --new --reason <threads compared, and why none> | --skip --reason <why no answer>)",
        ));
      }
      const caller = process.env.T3CODE_THREAD_ID;
      if (loadSettings().handler !== "t3" || !caller) {
        throw new Error(t("sidekick route 只给 T3 Code 里的 Slack 分诊会话用。", "sidekick route is for the Slack triage thread in T3 Code."));
      }
      if (to === caller) throw new Error(t("不能转给分诊会话自己：要处理就 --new。", "Not to the triage thread itself: use --new for a thread that handles it."));
      const r = route(ctx().db, conversation, caller, { decision, target: to, reason });
      const said = {
        noted: decision === "to"
          ? t(`已记下：Sidekick 15 秒内把这个对话转给 ${to}，之后的新消息也发过去。`, `Noted: within 15 s sidekick hands this conversation to ${to}, and its new messages after it.`)
          : decision === "new"
            ? t("已记下：Sidekick 15 秒内给这个对话开一个新会话。", "Noted: within 15 s sidekick starts a new thread for this conversation.")
            : t("已记下：这个对话不用回，不开会话。它再来新消息，还会交给分诊。", "Noted: no answer needed, no thread. A new message in it comes back to triage."),
        decided: t("这个对话已经有结论了，不用再跑。", "This conversation is already decided; no need to run it again."),
        timeout: t(`这个对话等分诊超过 ${TRIAGE_TIMEOUT_MS / 60_000} 分钟，Sidekick 已经给它开了新会话，不用再跑。`, `This conversation waited for triage over ${TRIAGE_TIMEOUT_MS / 60_000} minutes, so sidekick already started a thread for it; no need to run it again.`),
        "not-yours": t("这个对话不是交给本会话分诊的（可能交给了更新的分诊会话），没记。", "This conversation was not handed to this thread for triage (maybe to a newer one); nothing noted."),
        unknown: t("Sidekick 没把这个对话交给分诊过：看看 key 是不是抄错了（照消息里「## 对话」后面的原样写）。", "sidekick never handed this conversation to triage: check the key (copy it as it follows \"## 对话\" in the message)."),
      }[r];
      if (r === "noted" || r === "decided" || r === "timeout") console.log(said);
      else {
        console.error(said);
        process.exitCode = 1;
      }
      return;
    }

    case "feedback": {
      const link = parsePermalink(flag("permalink") ?? "");
      const note = flag("note")?.trim();
      const expected = flag("expected")?.trim() || null;
      if (!link || !note || (expected !== null && expected !== "new" && expected !== "skip" && !/^\w[\w:.-]*$/.test(expected))) {
        throw new Error(t(
          "用法：sidekick feedback --permalink <Slack 消息链接> --note <哪里不对，一句话> [--expected <会话 id> | new | skip]",
          "Usage: sidekick feedback --permalink <Slack message link> --note <what went wrong, one line> [--expected <thread id> | new | skip]",
        ));
      }
      if (loadSettings().handler !== "t3") throw new Error(t("sidekick feedback 只在「谁来处理 Slack」选了 T3 Code 时用。", "sidekick feedback is for when T3 Code handles Slack."));
      const { db } = ctx();
      const r = await feedback(db, { link, note, expected, by: process.env.T3CODE_THREAD_ID || null, me: cachedMe(db) });
      if ("down" in r) {
        console.error(t("T3 Code 没在运行，没记也没改交：打开 T3 Code 后再跑一次。", "T3 Code is not running; nothing kept or moved. Run it again once T3 Code is open."));
        process.exitCode = 1;
        return;
      }
      const { row, move } = r;
      console.log([
        t(`已记下对 ${row.conversation} 的纠正（#${row.id}）${row.went_to ? `，它当时交给了 ${row.went_to}` : ""}。`, `Kept your correction of ${row.conversation} (#${row.id})${row.went_to ? `; it had gone to ${row.went_to}` : ""}.`),
        move === "moved" ? t(`已把这个对话改交给 ${expected}，之后的新消息也发过去。`, `Moved the conversation to ${expected}; its new messages go there too.`)
          : move === "already" ? t(`这个对话已经交给 ${expected}，没再改。`, `The conversation already goes to ${expected}; left as is.`)
            : move === "closed" ? t(`会话 ${expected} 已归档或不存在，没改交。`, `Thread ${expected} is archived or gone; not moved.`)
              : "",
      ].filter(Boolean).join("\n"));
      return;
    }

    case "ack": {
      const link = parsePermalink(flag("permalink") ?? "");
      if (!link) throw new Error(t("用法：sidekick ack --permalink <要回的那条消息的链接>", "Usage: sidekick ack --permalink <link to the message you will answer>"));
      const { profile, db } = ctx();
      const r = acknowledge(db, link.channel, link.ts);
      const emoji = pickupEmoji(loadSettings(), profile.slack.pickupReaction);
      if (r === "unknown") {
        console.error(t(
          "Sidekick 的账本里没有这条消息（它只记私信使用者、@使用者和认领的 thread 里的回复），没点表情。照常处理，不用重试。",
          "Sidekick's ledger does not have this message (it keeps DMs to the user, @-mentions of the user and replies in claimed threads); no emoji. Carry on; no need to retry.",
        ));
        process.exitCode = 1;
      } else if (!emoji) console.log(t("面板里关了表情，不点。照常处理。", "The reaction is turned off in the panel; no emoji. Carry on."));
      else if (r === "already") console.log(t("这条已经确认过要回，不用再跑。", "This message was already acknowledged; no need to run it again."));
      else console.log(t(`已记下：Sidekick 马上以使用者的名义给这条消息点 :${emoji}:。`, `Noted: sidekick puts :${emoji}: on this message as the user in a moment.`));
      return;
    }

    case "desk-guide":
      return void process.stdout.write(deskGuide(process.env, { triage: has("triage") }));

    case "linear":
      return linearCommand();

    case "setup": {
      const folder = positional(0);
      if (!folder) throw new Error(t("用法：sidekick setup <工作区文件夹>", "Usage: sidekick setup <workspace folder>"));
      const r = useWorkspace(folder);
      console.log(t(`工作区：${r.root}`, `Workspace: ${r.root}`));
      console.log(r.created.length
        ? t(`按模板建好了：${r.created.join("、")}`, `Created from the templates: ${r.created.join(", ")}`)
        : t("文件夹里已经有 sidekick/profile.yaml，没动它。", "The folder already has sidekick/profile.yaml; left as is."));
      console.log(t(
        `重启 daemon 生效：launchctl kickstart -k gui/${process.getuid?.() ?? "$(id -u)"}/local.sidekick.daemon`,
        `Restart the daemon for it to take effect: launchctl kickstart -k gui/${process.getuid?.() ?? "$(id -u)"}/local.sidekick.daemon`,
      ));
      return;
    }

    case "doctor": {
      let profile: Profile | null = null;
      let profileError: string | undefined;
      let db: ReturnType<typeof openDb> | null = null;
      try {
        profile = pickProfile(loadProfiles(), flag("profile"));
        db = openDb(profile.stateDir);
      } catch (e) {
        profileError = String((e as Error).message ?? e);
      }
      const report = await runDoctor({ profile, profileError, db });
      const icon = { ok: "✓", warn: "!", fail: "✗" } as const;
      for (const c of report.checks) {
        console.log(`${icon[c.status]} ${c.name}${t("：", ": ")}${c.detail}`);
        if (c.status !== "ok" && c.fix) console.log(`    → ${c.fix}`);
        if (c.status !== "ok" && c.command) console.log(`    $ ${c.command}`);
      }
      if (report.checks.some((c) => c.status === "fail")) process.exitCode = 1;
      return;
    }

    default:
      console.log(help());
  }
}

/** Files `sidekick linear say` never posts, whatever a thread was talked into (Linear content is anyone's). */
const SECRET_FILE = /(^|\/)(\.env(\.[^/]*)?|[^/]*\.(pem|key|p12|pfx)|id_(rsa|ed25519|ecdsa)[^/]*|credentials[^/]*|secrets\.[^/]*|linear\.json|runtime\.json)$/i;

function readBody(file: string): string {
  if (SECRET_FILE.test(file) && !/\.env\.(example|sample|template)$/i.test(file)) {
    throw new Error(t(`不发 ${file}：看起来是密钥或凭证文件。`, `Not posting ${file}: it looks like a key or credentials file.`));
  }
  const text = readFileSync(file, "utf8").trim();
  if (!text) throw new Error(t(`${file} 是空的`, `${file} is empty`));
  if (text.length > 20_000) throw new Error(t(`${file} 超过 2 万字，拆短一点`, `${file} is over 20,000 characters; make it shorter`));
  return text;
}

/** `sidekick linear …`: a T3 thread working a Linear session reads it and answers it (linear.ts, templates/linear.md). */
async function linearCommand(): Promise<void> {
  const sub = argv[1];
  if (sub === "guide") return void process.stdout.write(linearGuide());
  if (sub === "set") {
    const key = argv[2];
    if (!isCredential(key)) {
      throw new Error(t("用法：sidekick linear set clientId|clientSecret|relayUrl|relayToken < 存着值的文件", "Usage: sidekick linear set clientId|clientSecret|relayUrl|relayToken < file holding the value"));
    }
    setCredential(key, await Bun.stdin.text());
    console.log(t(`${key} 已存进 ${LINEAR_FILE}`, `${key} saved in ${LINEAR_FILE}`));
    return;
  }
  if (sub === "allow") {
    const who = argv.slice(2).filter((a) => !a.startsWith("--"));
    if (who.length) setLinearAccess({ allow: who });
    const allow = loadLinearStore().allow ?? [];
    console.log(allow.length ? allow.join("\n") : t("允许名单是空的：谁派的活都会被婉拒", "The allow list is empty: everyone's work is turned down"));
    return;
  }
  if (sub === "team") {
    const key = argv[2];
    const dir = argv[3];
    if (!key) throw new Error(t("用法：sidekick linear team <KEY> [<目录>]", "Usage: sidekick linear team <KEY> [<folder>]"));
    const teams = { ...(loadLinearStore().teams ?? {}) };
    if (dir) teams[key] = dir;
    else delete teams[key];
    setLinearAccess({ teams });
    console.log(dir ? t(`${key} 的 issue 在 ${dir} 开会话`, `${key} issues start threads in ${dir}`) : t(`${key} 用回工作区`, `${key} is back to the workspace`));
    return;
  }
  if (sub === "whoami") {
    const me = await linearApi().viewer();
    if (has("org-id")) return void process.stdout.write(me.organization.id);
    console.log(t(
      `app「${me.name}」（${me.id}${me.app ? "" : "，不是 app"}），workspace ${me.organization.name}（${me.organization.urlKey}，id ${me.organization.id}）`,
      `App "${me.name}" (${me.id}${me.app ? "" : ", not an app"}), workspace ${me.organization.name} (${me.organization.urlKey}, id ${me.organization.id})`,
    ));
    return;
  }
  if (sub !== "show" && sub !== "say") {
    throw new Error(t("用法：sidekick linear guide | show | say | set | whoami（sidekick --help 看参数）", "Usage: sidekick linear guide | show | say | set | whoami (sidekick --help for options)"));
  }
  const { db } = ctx();
  const thread = process.env.T3CODE_THREAD_ID;
  const sessionId = flag("session") ?? (thread ? sessionOfThread(db, thread) : null);
  if (!sessionId || !/^[A-Za-z0-9-]{1,64}$/.test(sessionId)) {
    throw new Error(t(
      "本会话不是 Sidekick 为 Linear 派活开的，认不出是哪个 session（调试时用 --session <id>）。",
      "This thread was not opened by sidekick for Linear, so there is no session to name (for debugging, --session <id>).",
    ));
  }
  const api = linearApi();
  if (sub === "show") {
    const view = await api.session(sessionId);
    if (!view) throw new Error(t(`Linear 里没有 session ${sessionId}`, `Linear has no session ${sessionId}`));
    return void process.stdout.write(showSession(view));
  }
  const type = flag("type");
  let content: ActivityContent;
  if (type === "action") {
    const action = flag("action")?.trim();
    const parameter = flag("parameter")?.trim();
    if (!action || !parameter) throw new Error(t("用法：sidekick linear say --type action --action <在做什么> --parameter <对象> [--result-file <文件>]", "Usage: sidekick linear say --type action --action <doing what> --parameter <on what> [--result-file <file>]"));
    const resultFile = flag("result-file");
    content = { type, action: action.slice(0, 200), parameter: parameter.slice(0, 2000), ...(resultFile ? { result: readBody(resultFile) } : {}) };
  } else if (type === "thought" || type === "elicitation" || type === "response" || type === "error") {
    const file = flag("body-file");
    if (!file) throw new Error(t(`用法：sidekick linear say --type ${type} --body-file <文件>`, `Usage: sidekick linear say --type ${type} --body-file <file>`));
    content = { type, body: readBody(file) };
  } else {
    throw new Error(t("--type 只能是 thought、action、elicitation、response、error", "--type is one of thought, action, elicitation, response, error"));
  }
  if (stoppedSession(db, sessionId)) {
    console.error(t(
      "使用者已经在 Linear 里停止了这个任务，没发。停下手上的事，等他在 Linear 里追问。",
      "The user stopped this task in Linear; nothing posted. Stop what you are doing and wait for them to ask again in Linear.",
    ));
    process.exitCode = 1;
    return;
  }
  await api.say(sessionId, content);
  console.log(t(`已在 Linear 发出 ${type}。`, `Posted the ${type} in Linear.`));
}

/** Why `sidekick wait --inbox` gets nothing: Slack is not handed to the Claude desktop app. */
const notDesktop = (handler: string) => handler === "t3"
  ? t(
    "现在由 T3 Code 处理 Slack，inbox 收不到消息。要交给 Claude 桌面 app，在面板 设置 → 谁来处理 Slack 选「Claude 桌面 app」。",
    "T3 Code handles Slack now, so the inbox gets nothing. To hand Slack to the Claude desktop app, choose it under Settings → Who handles Slack in the panel.",
  )
  : t(
    "现在由 sidekick 自己处理 Slack，inbox 收不到消息。要交给 Claude 桌面 app，在面板 设置 → 谁来处理 Slack 选「Claude 桌面 app」。",
    "sidekick handles Slack itself now, so the inbox gets nothing. To hand Slack to the Claude desktop app, choose it under Settings → Who handles Slack in the panel.",
  );

/**
 * `sidekick wait`: what a Claude desktop session runs in the background (desk.ts). Returns with one JSON
 * line per message once there is something for it: exit 0. Exit 2: --timeout passed; exit 3: another
 * session took one of its threads over (named on stderr; the rest stay claimed for the session to wait
 * on again). Killed, it gives its claims up.
 */
async function waitForSlack(): Promise<void> {
  const { db } = ctx();
  const pid = process.pid;
  const links = flags("thread");
  const minutes = flag("timeout") === undefined ? null : Number(flag("timeout"));
  if (minutes !== null && !(minutes > 0)) throw new Error(t("--timeout 要是正数（分钟）", "--timeout must be a positive number of minutes"));
  if (links.length && has("inbox")) {
    throw new Error(t(
      "--inbox 和 --thread 分开等：inbox 会话只收 inbox，thread 由处理它的会话认领",
      "Wait for --inbox and --thread separately: the inbox session takes only the inbox, and a thread is claimed by the session handling it",
    ));
  }
  /** What the wait holds: key → how to name it to the session. */
  const held = new Map<string, string>();
  let skip: (ev: EventRow) => boolean;
  let max: number | undefined;
  if (links.length) {
    const threads = links.map((link) => {
      const p = parsePermalink(link);
      if (!p) throw new Error(t(`--thread 要给 Slack 消息链接：${link}`, `--thread needs a Slack message link: ${link}`));
      return { link, channel: p.channel, root: p.threadTs ?? p.ts };
    });
    const sinceTs = String(Date.now() / 1000 - CLAIM_LOOKBACK_SEC);
    for (const { link, channel, root } of threads) {
      const key = threadKey(channel, root);
      if (held.has(key)) continue;
      held.set(key, link);
      claim(db, { key, channel, threadTs: root, allReplies: has("all-replies"), pid, sinceTs });
    }
    skip = (ev) => isClosing(ev.text);
  } else if (has("inbox")) {
    const handler = loadSettings().handler;
    if (handler !== "desktop") throw new Error(notDesktop(handler));
    held.set(INBOX, "inbox");
    claim(db, { key: INBOX, pid });
    skip = inboxSkip();
    max = Number(flag("max") ?? INBOX_MAX_CONVERSATIONS);
  } else {
    throw new Error(t(
      "用法：sidekick wait --inbox [--max 3] [--timeout 分钟] | sidekick wait --thread <Slack 链接> [--thread <Slack 链接> …] [--all-replies] [--timeout 分钟]",
      "Usage: sidekick wait --inbox [--max 3] [--timeout minutes] | sidekick wait --thread <Slack link> [--thread <Slack link> …] [--all-replies] [--timeout minutes]",
    ));
  }
  const keys = [...held.keys()];
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.on(sig, () => {
      for (const key of keys) release(db, key, pid);
      process.exit(143);
    });
  }
  const me = cachedMe(db);
  const until = minutes === null ? Infinity : Date.now() + minutes * 60_000;
  for (;;) {
    let r: Poll;
    try {
      r = poll(db, keys, pid, { skip, maxConversations: max });
    } catch (e) {
      // The daemon and the other waits share the ledger: a busy moment is no reason to stop waiting.
      if (!/database is locked|SQLITE_BUSY/i.test(String((e as Error).message ?? e))) throw e;
      await Bun.sleep(WAIT_POLL_MS);
      continue;
    }
    if (r.lost.length) {
      // handler t3 lets go of the inbox (t3.ts dispatchT3): say why, so the session stops instead of handing over.
      const handler = loadSettings().handler;
      if (r.lost.includes(INBOX) && handler !== "desktop") {
        console.error(notDesktop(handler));
        process.exit(1);
      }
      for (const key of r.lost) {
        console.error(t(`另一个会话接手了 ${held.get(key)}，这里不再等它。`, `Another session took ${held.get(key)} over; this wait lets it go.`));
      }
      process.exit(3);
    }
    const events = r.events;
    if (events.length) {
      for (const ev of events) console.log(eventLine(me, ev));
      process.exit(0);
    }
    if (Date.now() >= until) {
      console.error(t(`${minutes} 分钟内没有新消息。`, `No new message in ${minutes} min.`));
      process.exit(2);
    }
    await Bun.sleep(WAIT_POLL_MS);
  }
}

main().catch((e) => {
  if (cmd === "daemon") log(`daemon: failed to start: ${String((e as Error).stack ?? e).slice(0, 1000)}`);
  console.error(String((e as Error).message ?? e));
  process.exit(1);
});

/**
 * `sidekick reply`: a Claude desktop session hands over its reply to a Slack message (desk.ts deskReply),
 * aimed like its draft: `--permalink` in that message's thread, `--recipient-id` in a DM's main view.
 * Full mode: the daemon sends it on its next pass and this waits to say how it went (exit 0 sent, 1 not);
 * `--commits`, `--todo` and `--alt-file` (the candidates it was picked over) go in the copy to me.
 * Approve first: nothing is sent (exit 2); the session drafts the reply and waits for me.
 * Both modes record what was handed over, with `--kind`, so its outcome can be told later (proposals.ts).
 * `--approved --draft-id`: I approved that draft in the session; it goes as Slack holds it now, in any mode.
 */
async function replyFromDesk(): Promise<void> {
  const approved = has("approved");
  const draftId = flag("draft-id");
  let target: DeskTarget | null;
  let text: string;
  let blocks: unknown[] = [];
  if (approved) {
    if (!draftId) throw new Error(t("用法：sidekick reply --approved --draft-id <草稿 id>", "Usage: sidekick reply --approved --draft-id <draft id>"));
    const draft = await draftById(draftId);
    if (!draft) {
      console.error(t(
        "草稿已经不在 Slack 里：可能已经在 Slack 里发出或删掉了。回读一次 thread：发出了就不用再发；没发出就重新起草。",
        "The draft is no longer in Slack: it may have been sent or deleted there. Read the thread again: if it went out, nothing more to send; if not, draft it again.",
      ));
      process.exitCode = 1;
      return;
    }
    target = { channel: draft.channel, threadTs: draft.threadTs, about: null };
    text = draft.text.trim();
    blocks = draft.blocks; // what goes out: text is only a preview, without link URLs (slack.ts draftById)
  } else {
    const link = parsePermalink(flag("permalink") ?? "");
    const dm = flag("recipient-id");
    target = link ? threadTarget(link) : dm ? dmTarget(dm) : null;
    const file = flag("text-file");
    if (!target || !file) {
      throw new Error(t(
        "用法：sidekick reply (--permalink <Slack 链接> | --recipient-id <私信 id，D 开头>) --text-file <文件>，或 sidekick reply --approved --draft-id <草稿 id>",
        "Usage: sidekick reply (--permalink <Slack link> | --recipient-id <DM id, starting with D>) --text-file <file>, or sidekick reply --approved --draft-id <draft id>",
      ));
    }
    text = readFileSync(file, "utf8").trim();
  }
  if (!text) throw new Error(t("回复是空的", "The reply is empty"));
  const notes = approved ? {} : replyNotes({ commits: flag("commits"), todo: flag("todo"), alternatives: flags("alt-file").map((f) => readFileSync(f, "utf8")) });
  const { kind, unknown } = replyKind(flag("kind"), notes.commits);
  if (unknown) console.error(t(`不认识 --kind ${unknown}，记成未分类。可选：${REPLY_KINDS.join(" / ")}`, `Unknown --kind ${unknown}, recorded without a kind. One of: ${REPLY_KINDS.join(" / ")}`));
  /** What the session handed over, for its outcome (proposals.ts). Never in the way of the reply itself. */
  const record = (db: ReturnType<typeof openDb>, mode: "semi" | "full") => {
    try {
      recordProposal(db, { channel: target.channel, threadTs: target.threadTs, about: target.about, kind, text, alternatives: notes.alternatives ?? [], commits: notes.commits ?? null, mode });
    } catch (e) {
      log(`reply: recording the draft failed: ${String((e as Error).message ?? e).slice(0, 200)}`);
    }
  };
  if (!approved && effectiveMode(loadSettings()).mode !== "full") {
    try {
      record(ctx().db, "semi");
    } catch (e) {
      log(`reply: recording the draft failed: ${String((e as Error).message ?? e).slice(0, 200)}`);
    }
    console.log(t("半托管：没有发。照常起草，等使用者确认后再发。", "Approve first: not sent. Draft the reply and send it once the user agrees."));
    process.exitCode = 2;
    return;
  }
  const { db } = ctx();
  const id = deskReply(db, target, text, Date.now(), approved ? { approved, draftId, blocks } : { notes });
  const state = () => db.prepare("SELECT status, result FROM approvals WHERE id = ?").get(id) as Pick<ApprovalRow, "status" | "result">;
  /** Wait up to `ms` for the daemon to send or fail; true once it did and this has said so. */
  const settled = async (ms: number): Promise<boolean> => {
    for (const until = Date.now() + ms; Date.now() < until; await Bun.sleep(1_000)) {
      const a = state();
      if (a.status === "executed") {
        if (!approved) record(db, "full");
        console.log(approved ? t("已发出。", "Sent.") : t("全托管：已发出。", "Full auto: sent."));
        return true;
      }
      if (a.status === "failed") {
        console.error(t(`没发出去：${a.result}`, `Not sent: ${a.result}`));
        process.exitCode = 1;
        return true;
      }
    }
    return false;
  };
  if (await settled(REPLY_WAIT_MS)) return;
  // The daemon did not get to it (not running?): take it back, so it does not go out later, out of the blue.
  const taken = db.prepare("UPDATE approvals SET status = 'denied', result = 'withdrawn: not sent in time' WHERE id = ? AND status = 'approved' AND result IS NULL").run(id).changes;
  if (taken) {
    db.prepare("UPDATE tasks SET status = 'closed', outcome = 'reply_withdrawn', updated_at = ? WHERE id = (SELECT task_id FROM approvals WHERE id = ?)").run(Date.now(), id);
    console.error(t("daemon 一分钟内没有发出，已撤回，没有发。跑 sidekick doctor 看 daemon 在不在。", "The daemon did not send it within a minute; withdrawn, nothing was sent. Run sidekick doctor to see whether the daemon is running."));
    if (approved) console.error(t("草稿还在 Slack 的输入框里，可以在 Slack 里自己发。", "The draft is still in the Slack composer; it can be sent from Slack by hand."));
    process.exitCode = 1;
    return;
  }
  // It was being sent as time ran out.
  if (await settled(30_000)) return;
  console.error(t("不确定发没发出去：daemon 还在发。去 thread 里看一眼。", "Not sure it went out: the daemon is still sending it. Look in the thread."));
  process.exitCode = 1;
}
