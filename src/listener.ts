// Real-time Slack: keep `slackcli listen` running and hand the daemon what it hears.
//
// A message line carries the message itself (channel, ts, thread, author, text), so the daemon keeps a
// DM to me or an @me straight from it (slack.ts keepSocketMessage), read in Slack or not, and reads a
// claimed thread the moment it gets a reply (desk.ts). After a drop, the daemon catches up with a
// search (slack.ts collectSlack). Whether to run the socket at all is realtime.ts's call.

import { cleanEnv, log, SLACKCLI } from "./util.ts";

/** One line of `slackcli listen` output (its --help lists them all); only what sidekick reads. */
export interface ListenLine {
  type: string;
  channel_id?: string;
  ts?: string;
  thread_ts?: string;
  user?: string;
  bot_id?: string;
  subtype?: string;
  text?: string;
  is_dm?: boolean;
  mentions_me?: boolean;
  changed?: boolean;
  error?: string;
  user_id?: string;
}

/**
 * What a socket line means for the daemon: someone else's new message ("message": slack.ts picks the
 * DMs to me and @me, desk.ts the replies in claimed threads), my own new message ("mine": maybe a reply
 * sidekick drafted, sent from Slack, approvals.ts reconcileDrafts), or a fresh connection after a drop
 * ("reconnected": catch up on what was missed). Edits, reactions and read markers mean nothing.
 */
export function heard(line: ListenLine, me: string, state: { droppedSinceHello: boolean }): "message" | "mine" | "reconnected" | null {
  if (line.type === "disconnected") {
    state.droppedSinceHello = true;
    return null;
  }
  if (line.type === "hello") {
    const catchUp = state.droppedSinceHello;
    state.droppedSinceHello = false;
    return catchUp ? "reconnected" : null;
  }
  if (line.type !== "message" || line.changed || !line.channel_id || !line.ts || !line.user) return null;
  if (line.user === me) return me ? "mine" : null;
  // A bot_id with a user may be a person sending through an assistant app: slack.ts decides (isBotMessage).
  return "message";
}

/** What the connection did, for realtime.ts to judge its health. */
export type ListenerStatus =
  | { type: "hello" }
  | { type: "disconnected"; error: string }
  /** `slackcli listen` itself ended; code 2 means Slack refused the login. */
  | { type: "exit"; code: number | null; error: string };

export interface Listener { stop: () => void }

export interface ListenerOptions {
  me: () => string;
  /** Someone else's new message. */
  onMessage: (line: ListenLine) => void;
  /** Connected again after a drop. */
  onReconnect: () => void;
  /** Each message I post, with its channel. */
  onMine?: (channel: string) => void;
  onStatus: (status: ListenerStatus) => void;
}

/** Spawn `slackcli listen` and keep it running until stopped (listen reconnects by itself). */
export function startListener(opts: ListenerOptions): Listener {
  let stopped = false;
  let proc: ReturnType<typeof Bun.spawn> | null = null;
  const state = { droppedSinceHello: false };

  const run = async () => {
    while (!stopped) {
      const started = Date.now();
      proc = Bun.spawn([SLACKCLI, "listen"], {
        stdout: "pipe",
        stderr: "pipe",
        stdin: "ignore",
        env: cleanEnv({ SLACKCLI_NO_UPDATE_NOTIFIER: "1", SLACKCLI_LOG_LEVEL: "warning" }),
      });
      log(`listener: slackcli listen started (pid ${proc.pid})`);
      let buf = "";
      const dec = new TextDecoder();
      for await (const chunk of proc.stdout as unknown as AsyncIterable<Uint8Array>) {
        buf += dec.decode(chunk, { stream: true });
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          const raw = buf.slice(0, i);
          buf = buf.slice(i + 1);
          let line: ListenLine;
          try {
            line = JSON.parse(raw);
          } catch {
            continue;
          }
          if (line.type === "hello") {
            log("listener: connected");
            opts.onStatus({ type: "hello" });
          }
          if (line.type === "disconnected") {
            log(`listener: disconnected: ${String(line.error ?? "").slice(0, 200)}`);
            opts.onStatus({ type: "disconnected", error: String(line.error ?? "") });
          }
          const what = heard(line, opts.me(), state);
          if (what === "message") opts.onMessage(line);
          if (what === "mine") opts.onMine?.(line.channel_id!);
          if (what === "reconnected") opts.onReconnect();
        }
      }
      const code = await proc.exited;
      if (stopped) break;
      const err = (await new Response(proc.stderr as ReadableStream).text()).trim().slice(-300);
      log(`listener: slackcli listen exited ${code}${err ? `: ${err}` : ""}`);
      opts.onStatus({ type: "exit", code, error: err });
      if (stopped) break; // realtime.ts gave up on the socket
      await Bun.sleep(Date.now() - started < 60_000 ? 30_000 : 5_000);
    }
  };
  run().catch((e) => log(`listener: crashed: ${String(e).slice(0, 300)}`));

  return {
    stop: () => {
      stopped = true;
      proc?.kill("SIGTERM");
    },
  };
}
