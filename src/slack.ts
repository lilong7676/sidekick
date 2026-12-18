// Slack: the event source (DMs to me and @me, read or not), conversation context, and the few write
// actions the DAEMON may take. The agent never gets any of these: its slackcli write commands are
// denied by policy (plan §7).
//
// Every call is an async child process. A Slack call can take seconds (a thread read, a search page,
// up to the 90 s timeout when Slack is slow); a synchronous call would freeze the whole daemon for
// that long: the API, the panel, the real-time listener and every run's bookkeeping.

import type { Database } from "bun:sqlite";
import { ANYONE, type EventRow, getMeta, setMeta, type WaiterRow } from "./db.ts";
import { cleanEnv, clip, log, runProcess, parseJsonLoose, SLACKCLI } from "./util.ts";

const MAX_TEXT = 2000;
const DEFAULT_TIMEOUT_MS = 90_000;

export class SlackCliError extends Error {
  constructor(message: string, public stdout: string, public stderr: string, public exitCode: number | null) {
    super(message);
  }
}

/** Run slackcli without blocking the event loop. `input` goes to stdin (for `--message-file -`). */
export async function slack(args: string[], input?: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<string> {
  const { code, stdout, stderr } = await runProcess([process.env.SIDEKICK_SLACKCLI || SLACKCLI, ...args], {
    input,
    timeoutMs,
    env: cleanEnv({ SLACKCLI_NO_UPDATE_NOTIFIER: "1", SLACKCLI_LOG_LEVEL: "warning" }),
  });
  if (code !== 0) {
    throw new SlackCliError(`slackcli ${args.slice(0, 2).join(" ")} exited ${code}: ${(stderr || stdout).trim().slice(-300)}`, stdout, stderr, code);
  }
  return stdout;
}

export async function slackJson<T = any>(args: string[], timeoutMs?: number): Promise<T> {
  return parseJsonLoose<T>(await slack([...args, "--json"], undefined, timeoutMs));
}

// ---- identity, names, links -------------------------------------------------------------------------

export interface Me { userId: string; workspace: string }

/** Who I am, cached in the ledger after the first lookup. */
export async function whoami(db: Database): Promise<Me> {
  const cached = cachedMe(db);
  if (cached) return cached;
  const r = await slackJson<{ user_id: string; workspace_name: string }>(["auth", "whoami"]);
  const me = { userId: r.user_id, workspace: r.workspace_name };
  setMeta(db, "slack.whoami", JSON.stringify(me));
  return me;
}

/** The cached identity, without calling Slack (for read paths such as links in a listing). */
export function cachedMe(db: Database): Me | null {
  const cached = getMeta(db, "slack.whoami");
  return cached ? (JSON.parse(cached) as Me) : null;
}

export function permalink(me: Me, channel: string, ts: string, threadTs?: string | null): string {
  const base = `https://${me.workspace}.slack.com/archives/${channel}/p${ts.replace(".", "")}`;
  return threadTs && threadTs !== ts ? `${base}?thread_ts=${threadTs}&cid=${channel}` : base;
}

export interface SlackLink { url: string; channel: string; ts: string; threadTs: string | null }

/**
 * The first Slack message link in some text, the inverse of permalink(): Slack's "Copy link" gives
 * https://<workspace>.slack.com/archives/<channel>/p<ts without its dot>, with ?thread_ts=<root> when
 * the message is a reply inside a thread.
 */
export function parsePermalink(text: string): SlackLink | null {
  const m = /https:\/\/[a-z0-9-]+(?:\.enterprise)?\.slack\.com\/archives\/([CDG][A-Z0-9]+)\/p(\d{10})(\d{6})(\?[^\s<>|)]*)?/.exec(text);
  if (!m) return null;
  const ts = `${m[2]}.${m[3]}`;
  const thread = /[?&]thread_ts=(\d{10}\.\d{6})/.exec(m[4] ?? "")?.[1] ?? null;
  return { url: m[0], channel: m[1], ts, threadTs: thread && thread !== ts ? thread : null };
}

const CHANNEL_CACHE = "slack.channel_cache";
const CHANNEL_NAME_TTL = 7 * 24 * 3600_000;

type ChannelCache = Record<string, { name: string; at: number }>;

/**
 * A channel's name by id. slackcli has no conversations.info, and listing every conversation the
 * workspace exposes takes 60+ pages, so: one message search scoped to the channel (its result
 * carries the channel name), cached per id for a week. Returns null when nothing can be found.
 */
export async function searchChannelName(id: string): Promise<string | null> {
  const r = await slackJson<{ matches?: Array<{ channel?: { id?: string; name?: string } }> }>(
    ["search", "messages", `in:<#${id}>`, "--limit", "1", "--fields", "channel.id,channel.name"],
  );
  const ch = r.matches?.[0]?.channel;
  return ch?.id === id && ch.name ? ch.name : null;
}

export async function channelName(
  db: Database,
  id: string,
  search: (id: string) => string | null | Promise<string | null> = searchChannelName,
  now = Date.now(),
): Promise<string | null> {
  const cache = JSON.parse(getMeta(db, CHANNEL_CACHE) ?? "{}") as ChannelCache;
  const hit = cache[id];
  if (hit && now - hit.at < CHANNEL_NAME_TTL) return hit.name;
  let name: string | null = null;
  try {
    name = await search(id);
  } catch (e) {
    log(`slack: channel name for ${id} failed: ${String(e).slice(0, 200)}`);
  }
  if (!name) return hit?.name ?? null; // keep a stale name rather than none
  const fresh = JSON.parse(getMeta(db, CHANNEL_CACHE) ?? "{}") as ChannelCache; // re-read: another call may have written meanwhile
  fresh[id] = { name, at: now };
  setMeta(db, CHANNEL_CACHE, JSON.stringify(fresh));
  return name;
}

// ---- collect ---------------------------------------------------------------------------------------
//
// What becomes an event never depends on whether I have read it in Slack: with Slack open I read most
// messages within seconds, and a collect that went by the unread state lost them (2026-12-07). Two ways
// in, one rule (pickMessage): the real-time socket's own message lines, kept the moment they arrive
// (keepSocketMessage), and a Slack search for what the socket missed (collectSlack), every poll and
// after every reconnect. Both key an event `slack:<channel>:<ts>`, so whichever comes first keeps it.

export interface SlackMessage { ts: string; thread_ts?: string; user?: string; text?: string; bot_id?: string; subtype?: string }
export interface Picked { kind: "dm" | "mention"; key: string; channel: string; channelName: string | null; message: SlackMessage }

/** Names and bot flags of Slack accounts, as far as the ledger knows them (usersOf). */
export interface Users { bot: (id: string) => boolean | undefined; name: (id: string) => string | null }

const USERS = "slack.users";
const SLACKBOT = "USLACK";

type UserCache = Record<string, { name: string | null; bot: boolean }>;

/**
 * Whether a message comes from a bot. Its bot_id alone does not say: a person who sends through an
 * assistant app (Slack's Claude, an in-house assistant) posts as themselves with the app's bot_id, the
 * same as a bot's own reply looks (2026-11-27), and search results leave bot_id out altogether. So the
 * author's account decides (users info is_bot, usersOf). An author not looked up is a bot when the
 * message carries a bot_id. Slackbot posts as USLACK, which users info does not know.
 */
export function isBotMessage(m: SlackMessage, botUser: (id: string) => boolean | undefined): boolean {
  if (m.subtype === "bot_message" || !m.user || m.user === SLACKBOT) return true;
  return botUser(m.user) ?? Boolean(m.bot_id);
}

/** The authors of messages that carry a bot_id: those a thread read looks up (collectWatched). */
export const botIdAuthors = (messages: SlackMessage[]) => messages.filter((m) => m.bot_id && m.user).map((m) => m.user!);

/** Names and bot flags of these accounts, from the ledger's cache or Slack (once per account). */
export async function usersOf(db: Database, ids: Iterable<string>): Promise<Users> {
  const known = JSON.parse(getMeta(db, USERS) ?? "{}") as UserCache;
  const found: UserCache = {};
  for (const id of new Set(ids)) {
    if (id in known || id === SLACKBOT) continue;
    try {
      const u = await slackJson<{ is_bot?: boolean; real_name?: string; name?: string }>(["users", "info", id]);
      found[id] = { name: u?.real_name || u?.name || null, bot: Boolean(u?.is_bot) };
    } catch (e) {
      log(`slack: could not look up ${id}: ${String((e as Error).message ?? e).slice(0, 200)}`);
    }
  }
  let cache = known;
  if (Object.keys(found).length) {
    // Re-read: a socket message and a collect may look people up at the same time.
    cache = { ...(JSON.parse(getMeta(db, USERS) ?? "{}") as UserCache), ...found };
    setMeta(db, USERS, JSON.stringify(cache));
  }
  return { bot: (id) => cache[id]?.bot, name: (id) => cache[id]?.name ?? null };
}

/**
 * Whether a message is mine to handle, and as what. Only two kinds (decided 2026-11-13):
 *   - a 1:1 DM to me (its threads included)
 *   - a message that @-mentions me personally, in a channel, a group DM or a thread
 * Everything else — other replies in threads I took part in, @here / @channel / group handles,
 * group-DM chatter, my own messages, bots — is not. Pure, so it is unit-tested.
 */
export function pickMessage(channel: string, m: SlackMessage, meId: string, botUser: (id: string) => boolean | undefined): Picked["kind"] | null {
  if (m.user === meId || isBotMessage(m, botUser)) return null;
  if (channel.startsWith("D")) return "dm";
  return (m.text ?? "").includes(`<@${meId}>`) ? "mention" : null;
}

/** A message line from the real-time socket (listener.ts ListenLine), as far as picking it goes. */
export interface SocketMessage {
  channel_id?: string; ts?: string; thread_ts?: string; user?: string; bot_id?: string; subtype?: string; text?: string; changed?: boolean;
}

/** The event a socket message line makes, if it is mine to handle (pickMessage). Pure. */
export function pickFromSocket(line: SocketMessage, meId: string, users: Users, sinceSec: number): Picked | null {
  const { channel_id: channel, ts } = line;
  if (line.changed || !channel || !ts || Number(ts) < sinceSec) return null;
  const m: SlackMessage = { ts, user: line.user, text: line.text, bot_id: line.bot_id, subtype: line.subtype };
  if (line.thread_ts && line.thread_ts !== ts) m.thread_ts = line.thread_ts;
  const kind = pickMessage(channel, m, meId, users.bot);
  if (!kind) return null;
  return { kind, key: `slack:${channel}:${ts}`, channel, channelName: kind === "dm" ? users.name(m.user!) : null, message: m };
}

/** One result of `slackcli search messages --json` (fields as collectSlack asks for them). */
export interface SearchMatch { ts?: string; user?: string; text?: string; permalink?: string; channel?: { id?: string; name?: string } }

/**
 * The events search results make: those pickMessage keeps. A result says which thread a reply is in
 * only through its permalink (?thread_ts=), and carries no bot_id (users.bot decides). Pure.
 */
export function pickFromSearch(matches: SearchMatch[], meId: string, users: Users, sinceSec: number): Picked[] {
  const out = new Map<string, Picked>();
  for (const r of matches) {
    const channel = r.channel?.id;
    if (!channel || !r.ts || Number(r.ts) < sinceSec) continue;
    const key = `slack:${channel}:${r.ts}`;
    if (out.has(key)) continue;
    const m: SlackMessage = { ts: r.ts, user: r.user, text: r.text };
    const threadTs = parsePermalink(r.permalink ?? "")?.threadTs;
    if (threadTs) m.thread_ts = threadTs;
    const kind = pickMessage(channel, m, meId, users.bot);
    if (kind) out.set(key, { kind, key, channel, channelName: kind === "dm" ? users.name(m.user!) : r.channel?.name ?? null, message: m });
  }
  return [...out.values()];
}

/** Channel names already in the cache, without calling Slack. */
function cachedChannelName(db: Database): (id: string) => string | null {
  const cache = JSON.parse(getMeta(db, CHANNEL_CACHE) ?? "{}") as ChannelCache;
  return (id) => cache[id]?.name ?? null;
}

/** Messages from before the first collect are ignored, so installing the daemon never sweeps an old backlog. */
function collectSince(db: Database): number {
  let since = getMeta(db, "slack.since");
  if (!since) {
    since = String(Date.now() / 1000);
    setMeta(db, "slack.since", since);
    log(`slack: first collect, ignoring messages before ${new Date(Number(since) * 1000).toISOString()}`);
  }
  return Number(since);
}

/** Keep picked messages as events (task_id NULL until intake, or until a desktop session takes them). */
function keep(db: Database, picked: Picked[], users: Users): number {
  const insert = db.prepare(`
    INSERT OR IGNORE INTO events
      (source, kind, dedupe_key, channel, channel_name, ts, thread_ts, user_id, user_name, text, received_at)
    VALUES ('slack', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  let added = 0;
  for (const p of picked) {
    const m = p.message;
    added += insert.run(p.kind, p.key, p.channel, p.channelName, m.ts, m.thread_ts ?? null, m.user ?? null,
      m.user ? users.name(m.user) : null, clip(m.text, MAX_TEXT), Date.now()).changes;
  }
  return added;
}

/** Fill in the channel names a mention came without (a socket line carries none). */
async function nameChannels(db: Database, picked: Picked[]): Promise<void> {
  for (const p of picked) {
    if (p.kind === "mention" && !p.channelName) p.channelName = await channelName(db, p.channel);
  }
}

/** A message line from the socket (listener.ts): kept as an event at once when it is mine to handle. */
export async function keepSocketMessage(db: Database, line: SocketMessage): Promise<number> {
  const me = await whoami(db);
  const users = await usersOf(db, line.user && line.user !== me.userId ? [line.user] : []);
  const p = pickFromSocket(line, me.userId, users, collectSince(db));
  if (!p) return 0;
  await nameChannels(db, [p]);
  return keep(db, [p], users);
}

/** Search again this far back from where the last catch-up began: Slack indexes a message for search with a delay. */
const SEARCH_OVERLAP_SEC = 10 * 60;
const SEARCH_PAGE = 100;
/** A catch-up after a long time asleep stops here and says so (1000 results per query). */
const SEARCH_MAX_PAGES = 10;
const SEARCH_CURSOR = "slack.search_cursor";

/** What a Slack search finds after `sinceSec`: newest first, page by page until a page reaches sinceSec. */
async function searchSince(query: string, sinceSec: number): Promise<SearchMatch[]> {
  // after: takes a day in Slack's own time zone and leaves that day out: two days back covers any zone.
  const day = new Date((sinceSec - 2 * 86_400) * 1000).toISOString().slice(0, 10);
  const out: SearchMatch[] = [];
  for (let page = 1; page <= SEARCH_MAX_PAGES; page++) {
    const raw = await slack(["search", "messages", `${query} after:${day}`, "--sort", "timestamp", "--sort-dir", "desc",
      "--limit", String(SEARCH_PAGE), "--page", String(page), "--json", "--fields", "ts,user,text,permalink,channel.id,channel.name"]);
    if (!raw.trim()) return out; // no match prints nothing, even with --json
    const r = parseJsonLoose<{ matches?: SearchMatch[]; pages?: number }>(raw);
    const matches = r.matches ?? [];
    out.push(...matches.filter((m) => Number(m.ts) > sinceSec));
    if (!matches.length || Number(matches.at(-1)!.ts) <= sinceSec || page >= (r.pages ?? 1)) return out;
  }
  log(`slack: search "${query}" stopped after ${SEARCH_MAX_PAGES} pages`);
  return out;
}

/**
 * Catch up on DMs to me and @me from where the last catch-up began: two Slack searches (`to:me`, and
 * my own user mention), read or unread alike. Runs every poll, also while the socket is up (it may
 * miss a frame), and at once after the socket reconnects. The first catch-up looks back only
 * SEARCH_OVERLAP_SEC, so turning it on never sweeps an old backlog into the inbox.
 */
export async function collectSlack(db: Database): Promise<number> {
  const me = await whoami(db);
  const since = collectSince(db);
  const started = Date.now() / 1000;
  const from = Math.max(since, Number(getMeta(db, SEARCH_CURSOR) ?? started) - SEARCH_OVERLAP_SEC);
  const matches = [...await searchSince("to:me", from), ...await searchSince(`<@${me.userId}>`, from)];
  const users = await usersOf(db, matches.flatMap((m) => (m.user && m.user !== me.userId ? [m.user] : [])));
  const picked = pickFromSearch(matches, me.userId, users, since);
  await nameChannels(db, picked);
  const added = keep(db, picked, users);
  setMeta(db, SEARCH_CURSOR, String(started));
  return added;
}

/** One message worth keeping from a claimed thread (pickThreadMessages). */
export interface ThreadMessage {
  /** "mine": my own message, kept to know whose reply is to me. The rest: someone else's. */
  kind: "mine" | "reply" | "mention" | "dm";
  ts: string;
  user: string;
  text: string;
  /**
   * For "mine": who my turn is addressed to (my messages in a row are one turn): the people any of them
   * @s and the author of the message the turn answers, or ANYONE when the turn opens the thread.
   */
  addressed: string[];
  /** Someone else's message from before the thread was claimed: kept as context, wakes nobody. */
  beforeClaim: boolean;
}

/**
 * What to keep from a claimed thread's messages, read from the watermark on (collectWatched): my own
 * messages with whom each addresses, and everyone else's replies. Bots are left out (isBotMessage), and so is the
 * thread's first message (it is no reply), though its author counts as the one my first reply answers.
 * `last`: the latest kept message before this read, so a turn of mine that began before it carries on.
 * Pure, so it is unit-tested.
 */
export function pickThreadMessages(
  messages: SlackMessage[],
  meId: string,
  w: { channel: string; thread_ts: string; since_ts: string | null; created_at: number },
  last: Pick<EventRow, "user_id" | "addressed"> | null,
  botUser: (id: string) => boolean | undefined = () => undefined,
): ThreadMessage[] {
  const out: ThreadMessage[] = [];
  // My turn so far (null while someone else spoke last), and who spoke before it.
  let turn = last?.user_id === meId ? new Set(last.addressed?.split(",").filter(Boolean)) : null;
  let before = last?.user_id !== meId ? last?.user_id ?? null : null;
  for (const m of [...messages].sort((a, b) => Number(a.ts) - Number(b.ts))) {
    if (isBotMessage(m, botUser) || !m.user) continue;
    const fresh = !w.since_ts || Number(m.ts) > Number(w.since_ts);
    if (m.user === meId) {
      turn ??= new Set(m.ts === w.thread_ts ? [ANYONE] : before ? [before] : []);
      for (const u of mentionedUsers(m.text ?? "")) if (u !== meId) turn.add(u);
      if (fresh) out.push({ kind: "mine", ts: m.ts, user: m.user, text: m.text ?? "", addressed: [...turn], beforeClaim: false });
      continue;
    }
    turn = null;
    before = m.user;
    if (fresh && m.ts !== w.thread_ts) {
      const kind = w.channel.startsWith("D") ? "dm" : (m.text ?? "").includes(`<@${meId}>`) ? "mention" : "reply";
      out.push({ kind, ts: m.ts, user: m.user, text: m.text ?? "", addressed: [], beforeClaim: Number(m.ts) * 1000 <= w.created_at });
    }
  }
  return out;
}

/**
 * Read the threads Claude desktop sessions claimed (desk.ts) from their watermark on, and keep what
 * pickThreadMessages picks as events: other people's replies, for the session to be woken by those to
 * me (or all of them, with --all-replies), and my own messages, which say who I am waiting on.
 */
export async function collectWatched(db: Database, threads: WaiterRow[]): Promise<number> {
  const me = await whoami(db);
  const channelNameOf = cachedChannelName(db);
  const insert = db.prepare(`
    INSERT OR IGNORE INTO events
      (source, kind, dedupe_key, channel, channel_name, ts, thread_ts, user_id, user_name, text, received_at, delivered_at, delivered_to, addressed)
    VALUES ('slack', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  // The latest message kept from before this read: the one my first new message may answer, or my turn going on.
  const lastKeptOf = db.prepare(`
    SELECT user_id, addressed FROM events WHERE channel = ? AND (thread_ts = ? OR ts = ?) AND user_id IS NOT NULL AND CAST(ts AS REAL) <= CAST(? AS REAL)
    ORDER BY CAST(ts AS REAL) DESC LIMIT 1`);
  let added = 0;
  for (const w of threads) {
    const { channel, thread_ts: threadTs } = w;
    if (!channel || !threadTs) continue;
    const args = ["conversations", "read", channel, "--thread-ts", threadTs, "--limit", "100"];
    if (w.since_ts) args.push("--oldest", w.since_ts);
    const data = await slackJson<{ messages?: SlackMessage[]; users?: Array<{ id: string; name?: string; real_name?: string }> }>(args);
    const nameOf = new Map((data.users ?? []).map((u) => [u.id, u.real_name || u.name || u.id]));
    const last = lastKeptOf.get(channel, threadTs, threadTs, w.since_ts ?? "0") as Pick<EventRow, "user_id" | "addressed"> | null;
    const users = await usersOf(db, botIdAuthors(data.messages ?? []));
    const picked = pickThreadMessages(data.messages ?? [], me.userId, { channel, thread_ts: threadTs, since_ts: w.since_ts, created_at: w.created_at }, last, users.bot);
    const now = Date.now();
    db.transaction(() => {
      for (const p of picked) {
        // Mine and the replies from before the claim are kept as context only: delivered at once, to nobody.
        const settled = p.kind === "mine" ? "mine" : p.beforeClaim ? "before-claim" : null;
        added += insert.run(p.kind, `slack:${channel}:${p.ts}`, channel, channelNameOf(channel), p.ts, threadTs, p.user,
          nameOf.get(p.user) ?? null, clip(p.text, MAX_TEXT), now, settled ? now : null, settled, p.kind === "mine" ? p.addressed.join(",") : null).changes;
      }
    }).immediate();
    const latest = (data.messages ?? []).reduce<string | null>((max, m) => (!max || Number(m.ts) > Number(max) ? m.ts : max), w.since_ts);
    if (latest && latest !== w.since_ts) db.prepare("UPDATE waiters SET since_ts = ? WHERE key = ?").run(latest, w.key);
  }
  return added;
}

// ---- context ---------------------------------------------------------------------------------------

export interface ContextLine { ts: string; who: string; userId: string | null; mine: boolean; text: string; files: string[] }

/** The conversation around a message: the whole thread, or the hour before it in a channel/DM. */
export async function fetchContext(db: Database, channel: string, ts: string, threadTs: string | null, limit: number): Promise<ContextLine[]> {
  const me = await whoami(db);
  const args = threadTs
    ? ["conversations", "read", channel, "--thread-ts", threadTs, "--limit", String(limit)]
    : ["conversations", "read", channel, "--oldest", String(Number(ts) - 3600), "--limit", String(Math.min(limit, 30))];
  const data = await slackJson<{ messages?: any[]; users?: Array<{ id: string; name?: string; real_name?: string }> }>(args);
  const names = new Map((data.users ?? []).map((u) => [u.id, u.real_name || u.name || u.id]));
  return (data.messages ?? [])
    .map((m) => ({
      ts: String(m.ts),
      userId: m.user ?? null,
      who: m.bot_id ? "bot" : names.get(m.user) ?? m.user ?? "?",
      mine: m.user === me.userId,
      text: String(m.text ?? ""),
      files: (m.files ?? []).map((f: { name?: string; id: string }) => f.name ?? f.id),
    }))
    .sort((a, b) => Number(a.ts) - Number(b.ts));
}

export function mentionedUsers(text: string | null): Set<string> {
  return new Set([...(text ?? "").matchAll(/<@(U[A-Z0-9]+)>/g)].map((m) => m[1]));
}

// ---- did I already answer in Slack? ----------------------------------------------------------------

const DRAFT_LIST_LIMIT = 500;

/** A Slack user group (S…): its handle and member ids, for profile.yaml autoReply rules (mcp.ts) and run facts (facts.ts). */
export async function usergroup(id: string): Promise<{ handle: string | null; members: string[] }> {
  const g = await slackJson<{ handle?: string; member_ids?: string[] }>(["usergroups", "read", id, "--json", "--fields", "handle,member_ids"]);
  return { handle: typeof g?.handle === "string" ? g.handle : null, members: Array.isArray(g?.member_ids) ? g.member_ids : [] };
}

/**
 * Ids of my drafts Slack still holds unsent (list-drafts leaves out sent and deleted ones). Null when
 * the list may be cut off, since then a missing draft could just be unlisted.
 */
export async function liveDraftIds(): Promise<Set<string> | null> {
  const r = await slackJson<{ drafts?: Array<{ draft_id: string }> }>(["messages", "list-drafts", "--limit", String(DRAFT_LIST_LIMIT)]);
  const drafts = r.drafts ?? [];
  return drafts.length >= DRAFT_LIST_LIMIT ? null : new Set(drafts.map((d) => d.draft_id));
}

/**
 * One of my unsent drafts as Slack holds it now (edits I made in the composer included), or null if it is
 * gone. `text` is only a plain preview: a link is its label alone, styles are gone. `blocks` (rich_text)
 * is the draft itself, links included; a reply re-posted from `text` lost its links (2026-12-16).
 */
export async function draftById(id: string): Promise<{ channel: string; threadTs: string | null; text: string; blocks: unknown[] } | null> {
  const r = await slackJson<{ drafts?: Array<{ draft_id: string; channel_id: string; thread_ts?: string; text?: string; blocks?: unknown[] }> }>(["messages", "list-drafts", "--limit", String(DRAFT_LIST_LIMIT)]);
  const d = (r.drafts ?? []).find((x) => x.draft_id === id);
  return d ? { channel: d.channel_id, threadTs: d.thread_ts ?? null, text: d.text ?? "", blocks: Array.isArray(d.blocks) ? d.blocks : [] } : null;
}

/** The first message I posted in this conversation (or thread) after `sinceSec`, or null if none. */
export async function myMessageSince(db: Database, channel: string, threadTs: string | null, sinceSec: number): Promise<string | null> {
  return (await myFirstMessageSince(db, channel, threadTs, sinceSec))?.text ?? null;
}

/** Like myMessageSince, with the message's ts. */
export async function myFirstMessageSince(db: Database, channel: string, threadTs: string | null, sinceSec: number): Promise<{ ts: string; text: string } | null> {
  return (await myMessagesSince(db, channel, threadTs, sinceSec))[0] ?? null;
}

/** Every message I posted in this conversation (or thread) after `sinceSec`, oldest first. */
export async function myMessagesSince(db: Database, channel: string, threadTs: string | null, sinceSec: number): Promise<Array<{ ts: string; text: string }>> {
  const me = await whoami(db);
  const args = ["conversations", "read", channel, "--oldest", String(sinceSec), "--limit", "100"];
  if (threadTs) args.push("--thread-ts", threadTs);
  const data = await slackJson<{ messages?: Array<{ ts: string; user?: string; bot_id?: string; text?: string }> }>(args);
  return (data.messages ?? [])
    .filter((m) => m.user === me.userId && Number(m.ts) > sinceSec) // a thread read always includes its parent
    .sort((a, b) => Number(a.ts) - Number(b.ts))
    .map((m) => ({ ts: String(m.ts), text: m.text ?? "" }));
}

// ---- daemon-only writes ----------------------------------------------------------------------------

/** An unsent draft in the Slack composer: I can still edit and send it from Slack myself. */
export async function createDraft(channel: string, threadTs: string | null, text: string): Promise<string> {
  const args = ["messages", "draft", "--recipient-id", channel, "--message-file", "-", "--json"];
  if (threadTs) args.push("--thread-ts", threadTs);
  return parseJsonLoose<{ draft_id: string }>(await slack(args, text)).draft_id;
}

export async function sendDraft(draftId: string): Promise<void> {
  await slack(["messages", "send-draft", draftId, "--yes", "--json"]);
}

export async function deleteDraft(draftId: string): Promise<void> {
  try {
    // Non-interactive writes need --yes, or slackcli refuses with confirmation_required.
    await slack(["messages", "delete-draft", draftId, "--yes", "--json"]);
  } catch (e) {
    const err = e as SlackCliError;
    const msg = `${err.stdout ?? ""}${err.stderr ?? ""}${err.message}`;
    // Already sent or deleted from Slack by hand is fine; anything else must surface.
    if (!/not_found|draft_delete_invalid|no such draft|already/i.test(msg)) throw new Error(`delete-draft ${draftId} failed: ${msg.slice(0, 300)}`);
  }
}

/** React as me: the pickup reaction (pickup.ts), never on the agent's behalf. Reacting twice is fine. */
export async function react(channel: string, ts: string, emoji: string): Promise<void> {
  try {
    await slack(["messages", "react", "--channel-id", channel, "--timestamp", ts, "--emoji", emoji, "--json"]);
  } catch (e) {
    const err = e as SlackCliError;
    if (!/already_reacted/.test(`${err.stdout ?? ""}${err.stderr ?? ""}${err.message}`)) throw e;
  }
}

/** Post as me. Only called when executing a reply I approved (approvals.ts), never on the agent's behalf. */
export async function sendMessage(channel: string, threadTs: string | null, text: string, blocks?: unknown[]): Promise<void> {
  const args = ["messages", "send", "--recipient-id", channel, "--message-file", "-", "--json"];
  if (threadTs) args.push("--thread-ts", threadTs);
  // With blocks, `text` is only the fallback for notifications and search.
  if (blocks) args.push("--blocks", JSON.stringify(blocks));
  await slack(args, text);
}

/** DM myself. Refuses any other recipient: the only message the daemon posts unasked. */
export async function dmSelf(db: Database, text: string): Promise<void> {
  const me = await whoami(db);
  await slack(["messages", "send", "--recipient-id", me.userId, "--message-file", "-", "--json"], text);
}
