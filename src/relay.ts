// The daemon's end of the relay (plan §4「Linear」, relay/): one WebSocket to the mailbox in my Cloudflare
// Worker, which pushes each Linear agent session event as it arrives and, on every connect, those not
// acked yet. An event is acked only once the daemon kept it in the ledger (linear.ts keepBell), so the
// relay drops nothing the daemon did not keep.
//
//   heartbeat     "ping" every PING_MS, which the relay answers "pong" without waking its Durable Object.
//                 No pong within PONG_MS, or a clock that jumped (the Mac slept), and the socket is replaced.
//   one at a time the relay keeps one connection and closes an older one with 4000 "replaced": another
//                 sidekick (or the Phase 0 probe) took over, so this one waits REPLACED_MS before taking it back.

import type { Doorbell } from "./linear.ts";

export const PING_MS = 30_000;
export const PONG_MS = 10_000;
const CHECK_MS = 5_000;
/** The clock moved this much between two checks: the Mac slept, and the socket is surely dead. */
const SLEPT_MS = 60_000;
const BACKOFF_MAX_MS = 60_000;
const REPLACED_MS = 5 * 60_000;

export interface RelayView {
  state: "connecting" | "connected" | "down";
  /** Since when it has been in this state. */
  since: number;
  /** When the last event came. */
  lastEventAt: number | null;
  /** Why it is down. */
  error: string | null;
}

const ID = /^[A-Za-z0-9-]{1,64}$/;
const SIGNAL = /^[a-z]{1,16}$/;

/** An event as the relay sends it, checked field by field: null when it is not one. */
export function parseBell(text: string): Doorbell | null {
  let msg: unknown;
  try {
    msg = JSON.parse(text);
  } catch {
    return null;
  }
  const e = (msg as { type?: unknown; event?: Record<string, unknown> } | null)?.event;
  if ((msg as { type?: unknown }).type !== "event" || !e || typeof e !== "object") return null;
  const id = (v: unknown) => (typeof v === "string" && ID.test(v) ? v : null);
  if (!id(e.id) || !id(e.sessionId) || (e.action !== "created" && e.action !== "prompted") || typeof e.receivedAt !== "number") return null;
  return {
    id: e.id as string,
    action: e.action,
    sessionId: e.sessionId as string,
    issueId: id(e.issueId),
    creatorId: id(e.creatorId),
    commentId: id(e.commentId),
    sourceCommentId: id(e.sourceCommentId),
    activityId: id(e.activityId),
    activityUserId: id(e.activityUserId),
    signal: typeof e.signal === "string" && SIGNAL.test(e.signal) ? e.signal : null,
    appUserId: id(e.appUserId),
    receivedAt: e.receivedAt,
  };
}

export interface RelayOptions {
  /** The Worker's address, https://…workers.dev. */
  url: string;
  token: string;
  /** Keep the event; resolves once it is safe to ack (also for one kept before). Throws: not acked. */
  onBell: (bell: Doorbell) => void | Promise<void>;
  log: (line: string) => void;
}

export class Relay {
  private ws: WebSocket | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private backoff = 1_000;
  private lastCheck = Date.now();
  private pingAt = 0;
  private waitingPong = false;
  private current: RelayView = { state: "connecting", since: Date.now(), lastEventAt: null, error: null };

  constructor(private readonly o: RelayOptions) {}

  view(): RelayView {
    return { ...this.current };
  }

  start(): void {
    this.stopped = false;
    this.connect();
    this.timer = setInterval(() => this.check(), CHECK_MS);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.retry) clearTimeout(this.retry);
    this.ws?.close(1000, "stopping");
    this.ws = null;
  }

  private set(state: RelayView["state"], error: string | null = null): void {
    if (state !== this.current.state) this.current = { ...this.current, state, since: Date.now() };
    this.current.error = error;
  }

  private connect(): void {
    if (this.stopped) return;
    this.set("connecting", this.current.error);
    const url = `${this.o.url.replace(/^http/, "ws").replace(/\/+$/, "")}/connect`;
    // Bun's WebSocket takes headers (the browser's does not).
    const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${this.o.token}` } } as unknown as string[]);
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.backoff = 1_000;
      this.waitingPong = false;
      this.pingAt = Date.now();
      this.set("connected");
      this.o.log("relay: connected");
      ws.send(JSON.stringify({ type: "sync" }));
    };
    ws.onmessage = (msg) => {
      if (this.ws !== ws) return;
      const text = String(msg.data);
      if (text === "pong") {
        this.waitingPong = false;
        return;
      }
      const bell = parseBell(text);
      if (!bell) return this.o.log("relay: a message that is not an event, left alone");
      this.current.lastEventAt = Date.now();
      Promise.resolve(this.o.onBell(bell))
        .then(() => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "ack", id: bell.id })); })
        .catch((e) => this.o.log(`relay: keeping event ${bell.id} failed, not acked: ${String((e as Error).message ?? e).slice(0, 200)}`));
    };
    ws.onclose = (e) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.stopped) return;
      const replaced = e.code === 4000;
      const why = replaced ? "another connection took over (4000 replaced)" : `closed ${e.code}${e.reason ? ` ${e.reason}` : ""}`;
      this.set("down", why);
      const wait = replaced ? REPLACED_MS : this.backoff;
      this.backoff = Math.min(this.backoff * 2, BACKOFF_MAX_MS);
      this.o.log(`relay: ${why}; again in ${Math.round(wait / 1000)}s`);
      this.retry = setTimeout(() => this.connect(), wait);
    };
    ws.onerror = () => {}; // onclose follows
  }

  /** Every CHECK_MS: a ping when due, and a new socket when the pong is late or the Mac slept. */
  private check(): void {
    const now = Date.now();
    const slept = now - this.lastCheck > SLEPT_MS;
    this.lastCheck = now;
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (slept || (this.waitingPong && now - this.pingAt > PONG_MS)) {
      this.o.log(`relay: ${slept ? "woke from sleep" : "no pong"}; reconnecting`);
      this.ws = null;
      ws.close(4001, "reconnect");
      this.backoff = 1_000;
      this.connect();
      return;
    }
    if (!this.waitingPong && now - this.pingAt >= PING_MS) {
      this.pingAt = now;
      this.waitingPong = true;
      ws.send("ping");
    }
  }
}
