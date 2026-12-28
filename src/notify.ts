// Telling me something needs me: a macOS notification, and optionally a Slack DM to myself so it
// reaches the phone (plan §8). Only three things are worth it: a pending approval, a task that
// needs me, a task that failed.

import type { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import type { ReplyNotes } from "./approvals.ts";
import type { Ask } from "./board.ts";
import { type ApprovalRow, type EventRow, getMeta, setMeta, type TaskRow } from "./db.ts";
import { t } from "./i18n.ts";
import { cachedMe, dmSelf, permalink } from "./slack.ts";
import { clip, log } from "./util.ts";

/** A local banner only (used when Slack itself is the problem). */
export function notifyLocal(title: string, message: string): void {
  macos(title, message);
}

function macos(title: string, message: string): void {
  try {
    // As arguments, not in the script: what they say comes from messages and sessions.
    execFileSync("osascript", ["-e", "on run argv", "-e", 'display notification (item 2 of argv) with title (item 1 of argv) sound name "Ping"', "-e", "end run", "--", title, message]);
  } catch {
    // No GUI session (e.g. over ssh): not worth failing for.
  }
}

function linkOf(db: Database, task: TaskRow): string {
  if (task.source !== "slack" || !task.event_id) return "";
  const ev = db.prepare("SELECT * FROM events WHERE id = ?").get(task.event_id) as EventRow | null;
  const me = cachedMe(db);
  return me && ev?.channel && ev.ts ? permalink(me, ev.channel, ev.ts, ev.thread_ts) : "";
}

/**
 * Full mode sent a reply on my behalf: always tell me what was said, where, what it promised for me, what
 * of that is mine to do (the banner then leads with it), and the candidates
 * it was picked over, so I can take it back in the thread.
 */
export async function notifyAutoSent(db: Database, a: ApprovalRow, text: string, channels: { macos: boolean; slack: boolean }): Promise<void> {
  const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(a.task_id) as TaskRow | null;
  const title = task?.title ?? a.task_id;
  const n = JSON.parse(a.payload) as ReplyNotes;
  if (channels.macos) {
    if (n.todo) macos(t("sidekick 替你答应了一件事", "sidekick promised something for you"), n.todo);
    else macos(t("sidekick 已自动回复", "sidekick replied for you"), title);
  }
  if (!channels.slack) return;
  try {
    await dmSelf(db, autoSentLine(n, text, title, task ? linkOf(db, task) : ""));
  } catch (e) {
    log(`notify: slack self DM failed: ${String(e).slice(0, 200)}`);
  }
}

/** The copy of a reply full mode sent, as the Slack DM to myself shows it. */
export function autoSentLine(n: ReplyNotes, text: string, title: string, link: string): string {
  const head = n.todo
    ? t(`全托管已代你回复，有件事等你做 · ${title}`, `Full auto replied for you, something is on you · ${title}`)
    : t(`全托管已代你回复 · ${title}`, `Full auto replied for you · ${title}`);
  const quote = (s: string, max: number) => `> ${clip(s, max).replace(/\n/g, "\n> ")}`;
  const lines = [head, quote(text, 600)];
  if (n.commits) lines.push(t(`替你承诺了：${n.commits}`, `Promised for you: ${n.commits}`));
  if (n.todo) lines.push(t(`:warning: 待你做：${n.todo}`, `:warning: On you: ${n.todo}`));
  if (n.alternatives?.length) {
    lines.push(t("没发的候选（要改口就在 thread 里补一句）：", "Candidates not sent (to change course, add a line in the thread):"));
    for (const alt of n.alternatives) lines.push(quote(alt, 300));
  }
  if (link) lines.push(link);
  return lines.join("\n");
}

/**
 * One pending approval, as the Slack DM to myself shows it: it has to be actionable from the phone.
 * A reply's draft already sits in the conversation's composer, so the way to answer is to go there
 * and send it (or delete it): sidekick follows (approvals.ts reconcileDrafts).
 */
export function approvalLine(a: Pick<ApprovalRow, "kind" | "payload">, title: string, link: string): string {
  const p = JSON.parse(a.payload) as Record<string, any>;
  if (a.kind !== "outbound") {
    const head = t(`要你批准一个操作 · ${title}`, `Action to approve · ${title}`);
    const how = t("在菜单栏的 sidekick 里批准或拒绝。", "Approve or deny it in sidekick in the menu bar.");
    return `${head}\n${p.tool_name} ${clip(JSON.stringify(p.input), 60)}\n${how}${link ? `\n${link}` : ""}`;
  }
  const how = p.draftId
    ? t(
        "草稿已经在这个对话的输入框里：点链接过去，改好直接发出；不回就删掉草稿。",
        "The draft is already in this conversation's message box: follow the link, edit it and send it. Not replying? Delete the draft.",
      )
    : t("草稿没建成，到菜单栏的 sidekick 里批准后发出。", "The draft could not be created; approve it in sidekick in the menu bar to send it.");
  const more = Array.isArray(p.choices) && p.choices.length > 1
    ? `\n${t(`另有 ${p.choices.length - 1} 条候选，在菜单栏的 sidekick 里挑一条发。`, `${p.choices.length - 1} more to choose from in sidekick in the menu bar.`)}`
    : "";
  return `${t(`待你回复 · ${title}`, `Reply to approve · ${title}`)}\n> ${clip(p.text, 120).replace(/\n/g, "\n> ")}${more}\n${how}${link ? `\n${link}` : ""}`;
}

/**
 * New questions on the board (board.ts asks), in one banner however many; each is told of once. `show` false
 * only marks them: the menu bar app is open and shows its own (Notifier.swift), or notifications are off.
 */
export function notifyAsks(db: Database, asks: Ask[], show: boolean): void {
  const told = JSON.parse(getMeta(db, ASKS_META) ?? "[]") as string[];
  const fresh = asks.filter((a) => !told.includes(a.id));
  if (!fresh.length) return;
  setMeta(db, ASKS_META, JSON.stringify([...told, ...fresh.map((a) => a.id)].slice(-500)));
  if (!show) return;
  if (fresh.length === 1) macos(t(`等你定：${fresh[0].title}`, `Your call: ${fresh[0].title}`), fresh[0].text);
  else macos(t(`${fresh.length} 件事等你定`, `${fresh.length} things wait for you`), fresh.slice(0, 3).map((a) => a.text).join("\n"));
}
/** meta: ids of the asks I was told of, the latest 500. */
const ASKS_META = "board.told";

export async function notifyPending(db: Database, channels: { macos: boolean; slack: boolean }): Promise<void> {
  const lines: string[] = [];

  const approvals = db.prepare("SELECT * FROM approvals WHERE status = 'pending' AND notified = 0").all() as ApprovalRow[];
  for (const a of approvals) {
    const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(a.task_id) as TaskRow | null;
    lines.push(approvalLine(a, task?.title ?? a.task_id, task ? linkOf(db, task) : ""));
    db.prepare("UPDATE approvals SET notified = 1 WHERE id = ?").run(a.id);
  }

  const tasks = db.prepare("SELECT * FROM tasks WHERE status IN ('needs_me','failed') AND (notified_status IS NULL OR notified_status != status)").all() as TaskRow[];
  for (const task of tasks) {
    const link = linkOf(db, task);
    const head = task.status === "failed" ? t("处理失败", "Failed") : t("要你自己看", "Needs you");
    lines.push(`${head} · ${task.title}${task.summary ? `\n${clip(task.summary, 160)}` : ""}${link ? `\n${link}` : ""}`);
    db.prepare("UPDATE tasks SET notified_status = status WHERE id = ?").run(task.id);
  }

  if (lines.length === 0) return;
  if (channels.macos) macos("sidekick", lines.length === 1 ? lines[0].split("\n")[0] : t(`${lines.length} 件事要你看`, `${lines.length} things need you`));
  if (channels.slack) {
    try {
      await dmSelf(db, `sidekick\n\n${lines.join("\n\n")}`);
    } catch (e) {
      log(`notify: slack self DM failed: ${String(e).slice(0, 200)}`);
    }
  }
}
