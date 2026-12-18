// sidekick relay: the public door Linear's webhooks need, so the daemon on a laptop that sleeps never
// misses an agent session event (plan §4 "Linear", adr/0005).
//
//   POST /linear/webhook   Linear → verify → keep the ids in the Inbox → 200
//   GET  /connect          the daemon's WebSocket (Bearer relay token): backlog on "sync", then live
//   anything else          404
//
// The relay holds no Linear credential: only the webhook signing secret, the relay token and the
// workspace id, all set with `wrangler secret put`. Request bodies are never logged.

import { DurableObject } from "cloudflare:workers";
import { bearerMatches, doorbell, fresh, verifySignature, type Doorbell } from "./linear.ts";

export interface Env {
  INBOX: DurableObjectNamespace<Inbox>;
  LINEAR_WEBHOOK_SECRET: string;
  LINEAR_ORGANIZATION_ID: string;
  RELAY_TOKEN: string;
}

/** Agent session payloads carry the issue and recent comments; far below this. */
const MAX_BODY = 512 * 1024;
/** Kept until the daemon acks, at most this long and this many. */
const KEEP_MS = 7 * 24 * 3600_000;
const MAX_PENDING = 1000;
/** Messages from the daemon are tiny ("sync", an ack); anything bigger is ignored. */
const MAX_MESSAGE = 1024;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/linear/webhook" && request.method === "POST") return webhook(request, env);
    if (pathname === "/connect" && request.method === "GET") return connect(request, env);
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

function inbox(env: Env): DurableObjectStub<Inbox> {
  return env.INBOX.get(env.INBOX.idFromName("inbox"));
}

const unauthorized = () => new Response("Unauthorized", { status: 401 });
const ok = () => new Response("OK");

async function webhook(request: Request, env: Env): Promise<Response> {
  // Not configured yet: refuse, so Linear retries once the secrets are in.
  if (!env.LINEAR_WEBHOOK_SECRET || !env.LINEAR_ORGANIZATION_ID || !env.RELAY_TOKEN) return new Response("Not configured", { status: 503 });
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY) return new Response("Too large", { status: 413 });
  const raw = new Uint8Array(await request.arrayBuffer());
  if (raw.byteLength > MAX_BODY) return new Response("Too large", { status: 413 });
  if (!(await verifySignature(env.LINEAR_WEBHOOK_SECRET, raw, request.headers.get("linear-signature")))) return unauthorized();
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return new Response("Bad request", { status: 400 });
  }
  const now = Date.now();
  if (!fresh((body as { webhookTimestamp?: unknown } | null)?.webhookTimestamp, now)) return unauthorized();
  const bell = doorbell(body, request.headers.get("linear-delivery") ?? crypto.randomUUID(), env.LINEAR_ORGANIZATION_ID, now);
  // Another workspace or an event type sidekick does not handle: answer 200 so Linear does not retry it.
  if (bell) await inbox(env).enqueue(bell);
  return ok();
}

async function connect(request: Request, env: Env): Promise<Response> {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("Expected WebSocket", { status: 426 });
  if (!(await bearerMatches(request.headers.get("authorization"), env.RELAY_TOKEN))) return unauthorized();
  return inbox(env).fetch(request);
}

/**
 * The one inbox of this deployment. Events wait here until the daemon acks them; the daemon's
 * WebSocket is accepted with the hibernation API, and "ping" is answered without waking the object.
 *
 * Wire: daemon → {"type":"sync"} after connecting, {"type":"ack","id"} per event it has stored, "ping".
 *       relay  → {"type":"event","event":Doorbell} for the backlog on sync and for each new event, "pong".
 */
export class Inbox extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS pending (
      id TEXT PRIMARY KEY,
      seq INTEGER NOT NULL,
      received_at INTEGER NOT NULL,
      bell TEXT NOT NULL
    )`);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async enqueue(bell: Doorbell): Promise<void> {
    const sql = this.ctx.storage.sql;
    const seq = Number(sql.exec("SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM pending").one().n);
    const written = sql.exec("INSERT OR IGNORE INTO pending (id, seq, received_at, bell) VALUES (?, ?, ?, ?)", bell.id, seq, bell.receivedAt, JSON.stringify(bell)).rowsWritten;
    sql.exec("DELETE FROM pending WHERE seq <= ?", seq - MAX_PENDING);
    if (written > 0) for (const ws of this.ctx.getWebSockets()) send(ws, bell);
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + 24 * 3600_000);
  }

  async fetch(): Promise<Response> {
    const [client, server] = Object.values(new WebSocketPair());
    // One daemon at a time: a new connection replaces the old one.
    for (const old of this.ctx.getWebSockets()) old.close(4000, "replaced");
    this.ctx.acceptWebSocket(server!);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string" || message.length > MAX_MESSAGE) return;
    let msg: { type?: unknown; id?: unknown };
    try {
      msg = JSON.parse(message);
    } catch {
      return;
    }
    const sql = this.ctx.storage.sql;
    if (msg.type === "sync") {
      for (const row of sql.exec("SELECT bell FROM pending ORDER BY seq")) send(ws, JSON.parse(String(row.bell)));
    } else if (msg.type === "ack" && typeof msg.id === "string") {
      sql.exec("DELETE FROM pending WHERE id = ?", msg.id);
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code, reason);
    } catch {
      // already closed
    }
  }

  async alarm(): Promise<void> {
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM pending WHERE received_at < ?", Date.now() - KEEP_MS);
    if (Number(sql.exec("SELECT COUNT(*) AS n FROM pending").one().n) > 0) await this.ctx.storage.setAlarm(Date.now() + 24 * 3600_000);
  }
}

function send(ws: WebSocket, event: Doorbell): void {
  try {
    ws.send(JSON.stringify({ type: "event", event }));
  } catch {
    // the daemon is gone; the event stays pending for its next sync
  }
}
