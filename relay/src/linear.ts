// What the relay checks on a Linear webhook and what it keeps of it (plan §4 "Linear", adr/0005).
//
// The relay is a doorbell, not a mailbox for content: it keeps the ids that say which agent session
// changed, never the issue, comments or the prompt text. The daemon reads those back from Linear with
// its own token, so a stolen relay shows ids and nothing else, and an event read hours later is acted
// on as Linear is now. No Cloudflare imports here, so bun can test it.

/** One kept event: ids only. */
export interface Doorbell {
  /** Linear-Delivery header: the key the daemon dedupes on. */
  id: string;
  action: "created" | "prompted";
  sessionId: string;
  issueId: string | null;
  creatorId: string | null;
  commentId: string | null;
  sourceCommentId: string | null;
  activityId: string | null;
  activityUserId: string | null;
  /** stop, continue, auth, select: a word, never text. */
  signal: string | null;
  appUserId: string | null;
  receivedAt: number;
}

/** Linear ids are UUIDs; anything else in an id field is dropped, so no text can ride along in one. */
const ID = /^[A-Za-z0-9-]{1,64}$/;
const SIGNAL = /^[a-z]{1,16}$/;

/** A webhook older or newer than this is a replay or a broken clock (Linear's guidance: 60 seconds). */
export const FRESH_MS = 60_000;

const encoder = new TextEncoder();

/** Linear-Signature is the hex HMAC-SHA256 of the raw body; subtle.verify compares in constant time. */
export async function verifySignature(secret: string, body: Uint8Array<ArrayBuffer>, signature: string | null): Promise<boolean> {
  if (!secret || !signature || !/^[0-9a-fA-F]{64}$/.test(signature)) return false;
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) bytes[i] = parseInt(signature.slice(i * 2, i * 2 + 2), 16);
  return crypto.subtle.verify("HMAC", key, bytes, body);
}

/** webhookTimestamp is in milliseconds. */
export function fresh(webhookTimestamp: unknown, now: number): boolean {
  return typeof webhookTimestamp === "number" && Number.isFinite(webhookTimestamp) && Math.abs(now - webhookTimestamp) <= FRESH_MS;
}

/** The daemon's bearer token against the configured one, in constant time whatever the lengths. */
export async function bearerMatches(header: string | null, token: string): Promise<boolean> {
  if (!token || !header?.startsWith("Bearer ")) return false;
  const [a, b] = await Promise.all([digest(header.slice(7)), digest(token)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

async function digest(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
}

function id(value: unknown): string | null {
  return typeof value === "string" && ID.test(value) ? value : null;
}

/**
 * The ids of an agent session event from this workspace, or null for anything the relay drops
 * (another workspace, another event type, an action it does not know). Called after the signature
 * and the timestamp passed.
 */
export function doorbell(body: unknown, delivery: string, organizationId: string, now: number): Doorbell | null {
  if (!body || typeof body !== "object") return null;
  const event = body as Record<string, unknown>;
  if (event.type !== "AgentSessionEvent" || event.organizationId !== organizationId) return null;
  if (event.action !== "created" && event.action !== "prompted") return null;
  const session = (event.agentSession ?? {}) as Record<string, unknown>;
  const activity = (event.agentActivity ?? {}) as Record<string, unknown>;
  const sessionId = id(session.id);
  const key = id(delivery);
  if (!sessionId || !key) return null;
  return {
    id: key,
    action: event.action,
    sessionId,
    issueId: id(session.issueId),
    creatorId: id(session.creatorId),
    commentId: id(session.commentId),
    sourceCommentId: id(session.sourceCommentId),
    activityId: id(activity.id),
    activityUserId: id(activity.userId),
    signal: typeof activity.signal === "string" && SIGNAL.test(activity.signal) ? activity.signal : null,
    appUserId: id(event.appUserId),
    receivedAt: now,
  };
}
