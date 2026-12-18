#!/usr/bin/env bun
// Phase 5.0 probe (plan §11 Phase 5, adr/0005): answers what the Linear docs leave open, before any of
// this goes into the daemon. Not shipped in the app.
//
// Secrets live in ~/.config/sidekick/linear.json (0600) and only ever come in on stdin, never as
// arguments, so they stay out of shell history and transcripts.
//
//   set <clientId|clientSecret|relayUrl|personalApiKey>   value on stdin
//   relay-token                       make a relay token, save it, print it (pipe into `wrangler secret put RELAY_TOKEN`)
//   token [--scope a,b]               client-credentials token for the app (actor=app, 30 days)
//   authorize [--port 8790]           authorization-code install with actor=app (the documented path), if token is not enough
//   whoami                            who the app token is, and the workspace
//   org-id                            just the workspace id (pipe into `wrangler secret put LINEAR_ORGANIZATION_ID`)
//   listen [--delay <seconds>]        connect to the relay, print each event, answer `created` with a thought after the delay
//   session <id>                      an agent session as Linear has it now
//   say <session id> <type> <body>    post an activity (thought, response, error, elicitation)
//   notifications [--first 20]        my inbox with the personal API key: which types an @mention gives

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";

const FILE = join(homedir(), ".config/sidekick/linear.json");
const API = "https://api.linear.app/graphql";
const TOKEN_URL = "https://api.linear.app/oauth/token";
const SCOPES = "read,write,app:assignable,app:mentionable";

interface Store {
  clientId?: string;
  clientSecret?: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  scope?: string;
  relayUrl?: string;
  relayToken?: string;
  personalApiKey?: string;
}

function load(): Store {
  return existsSync(FILE) ? JSON.parse(readFileSync(FILE, "utf8")) : {};
}

function save(store: Store): void {
  mkdirSync(dirname(FILE), { recursive: true });
  writeFileSync(FILE, JSON.stringify(store, null, 2) + "\n", { mode: 0o600 });
  chmodSync(FILE, 0o600);
}

function need<K extends keyof Store>(store: Store, key: K): NonNullable<Store[K]> {
  const value = store[key];
  if (!value) {
    const how = key === "accessToken" ? "token (or authorize)" : key === "relayToken" ? "relay-token" : `set ${key} < file`;
    throw new Error(`${key} is not set: bun scripts/linear-probe.ts ${how}`);
  }
  return value as NonNullable<Store[K]>;
}

function flag(name: string, fallback: string): string {
  const i = process.argv.indexOf(name);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}

async function gql<T>(auth: string, query: string, variables: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch(API, { method: "POST", headers: { Authorization: auth, "Content-Type": "application/json" }, body: JSON.stringify({ query, variables }) });
  const body = (await res.json()) as { data?: T; errors?: Array<{ message: string; extensions?: unknown }> };
  if (body.errors?.length) throw new Error(`Linear: ${body.errors.map((e) => `${e.message} ${JSON.stringify(e.extensions ?? {})}`).join("; ")}`);
  if (!res.ok || !body.data) throw new Error(`Linear: HTTP ${res.status}`);
  return body.data;
}

function app(store: Store): string {
  const token = need(store, "accessToken");
  if (store.expiresAt && store.expiresAt < Date.now()) throw new Error("the app token expired: run token (or authorize) again");
  return `Bearer ${token}`;
}

async function tokenRequest(form: Record<string, string>, basic?: string): Promise<{ access_token: string; refresh_token?: string; expires_in: number; scope?: string | string[] }> {
  const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded" };
  if (basic) headers.Authorization = `Basic ${basic}`;
  const res = await fetch(TOKEN_URL, { method: "POST", headers, body: new URLSearchParams(form) });
  const text = await res.text();
  if (!res.ok) throw new Error(`token endpoint: HTTP ${res.status} ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

function keep(store: Store, got: Awaited<ReturnType<typeof tokenRequest>>): void {
  store.accessToken = got.access_token;
  store.refreshToken = got.refresh_token;
  store.expiresAt = Date.now() + got.expires_in * 1000;
  store.scope = Array.isArray(got.scope) ? got.scope.join(",") : got.scope;
  save(store);
  console.log(`token saved: expires ${new Date(store.expiresAt).toISOString()}, scope ${store.scope ?? "(not returned)"}, refresh token ${got.refresh_token ? "yes" : "no"}`);
}

async function whoami(store: Store): Promise<{ viewer: { id: string; name: string; app: boolean }; organization: { id: string; name: string; urlKey: string } }> {
  return gql(app(store), `{ viewer { id name app } organization { id name urlKey } }`);
}

const SESSION_QUERY = `query($id: String!) { agentSession(id: $id) {
  id status createdAt
  creator { id name }
  appUser { id name }
  issue { id identifier title team { key } state { name type } delegate { id name } }
  comment { id }
  sourceComment { id }
  activities(first: 50) { nodes { id createdAt signal ephemeral content { __typename
    ... on AgentActivityPromptContent { body }
    ... on AgentActivityThoughtContent { body }
    ... on AgentActivityResponseContent { body } } } }
} }`;

interface SessionView {
  agentSession: {
    id: string; status: string; createdAt: string;
    creator: { id: string; name: string } | null;
    appUser: { id: string; name: string };
    issue: { id: string; identifier: string; title: string; team: { key: string }; state: { name: string; type: string }; delegate: { id: string; name: string } | null } | null;
    comment: { id: string } | null;
    sourceComment: { id: string } | null;
    activities: { nodes: Array<{ id: string; createdAt: string; signal: string | null; ephemeral: boolean; content: { __typename: string; body?: string } }> };
  };
}

function printSession(view: SessionView): void {
  const s = view.agentSession;
  console.log(`  session ${s.id} status=${s.status} creator=${s.creator?.name ?? "-"} (${s.creator?.id ?? "-"})`);
  if (s.issue) console.log(`  issue ${s.issue.identifier} [${s.issue.team.key}] state=${s.issue.state.name}/${s.issue.state.type} delegate=${s.issue.delegate?.name ?? "-"}`);
  console.log(`  comment=${s.comment?.id ?? "-"} sourceComment=${s.sourceComment?.id ?? "-"}`);
  for (const a of s.activities.nodes) console.log(`  · ${a.createdAt} ${a.content.__typename}${a.signal ? ` signal=${a.signal}` : ""}${a.ephemeral ? " (ephemeral)" : ""} ${a.content.body ? `${a.content.body.length} chars` : ""}`);
}

async function say(store: Store, sessionId: string, type: string, body: string): Promise<void> {
  const data = await gql<{ agentActivityCreate: { success: boolean; agentActivity: { id: string } | null } }>(app(store),
    `mutation($input: AgentActivityCreateInput!) { agentActivityCreate(input: $input) { success agentActivity { id } } }`,
    { input: { agentSessionId: sessionId, content: { type, body } } });
  console.log(`  ${type} posted: success=${data.agentActivityCreate.success} id=${data.agentActivityCreate.agentActivity?.id ?? "-"}`);
}

async function listen(store: Store): Promise<void> {
  const url = need(store, "relayUrl").replace(/^http/, "ws").replace(/\/$/, "") + "/connect";
  const token = need(store, "relayToken");
  const delay = Number(flag("--delay", "0")) * 1000;
  const seen = new Set<string>();
  let backoff = 1000;
  const connect = () => {
    // Bun's WebSocket takes headers, which the browser one does not.
    const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } } as unknown as string[]);
    let pong = Date.now();
    let ping: ReturnType<typeof setInterval> | undefined;
    ws.onopen = () => {
      backoff = 1000;
      console.log(`${new Date().toISOString()} connected; asking for the backlog`);
      ws.send(JSON.stringify({ type: "sync" }));
      ping = setInterval(() => {
        if (Date.now() - pong > 40_000) {
          console.log("no pong for 40s; reconnecting");
          ws.close();
          return;
        }
        ws.send("ping");
      }, 30_000);
    };
    ws.onmessage = async (msg) => {
      const text = String(msg.data);
      if (text === "pong") {
        pong = Date.now();
        return;
      }
      const { event } = JSON.parse(text) as { event: Record<string, string | number | null> };
      const id = String(event.id);
      const lag = Math.round((Date.now() - Number(event.receivedAt)) / 1000);
      console.log(`${new Date().toISOString()} event ${seen.has(id) ? "(again) " : ""}${JSON.stringify(event)} — ${lag}s after the relay got it`);
      ws.send(JSON.stringify({ type: "ack", id }));
      if (seen.has(id)) return;
      seen.add(id);
      const sessionId = String(event.sessionId);
      try {
        if (event.action === "created") {
          if (delay) await Bun.sleep(delay);
          await say(store, sessionId, "thought", `收到（Phase 0 探针，事件到 relay 后 ${Math.round((Date.now() - Number(event.receivedAt)) / 1000)} 秒回应）`);
        }
        printSession(await gql<SessionView>(app(store), SESSION_QUERY, { id: sessionId }));
      } catch (e) {
        console.log(`  ${(e as Error).message}`);
      }
    };
    ws.onclose = (e) => {
      clearInterval(ping);
      console.log(`${new Date().toISOString()} closed (${e.code} ${e.reason || "-"}); reconnecting in ${backoff / 1000}s`);
      setTimeout(connect, backoff);
      backoff = Math.min(backoff * 2, 30_000);
    };
    ws.onerror = () => {};
  };
  connect();
  await new Promise(() => {});
}

async function authorize(store: Store): Promise<void> {
  const port = Number(flag("--port", "8790"));
  const redirect = `http://localhost:${port}/callback`;
  const state = randomBytes(16).toString("hex");
  const url = new URL("https://linear.app/oauth/authorize");
  for (const [k, v] of Object.entries({ client_id: need(store, "clientId"), redirect_uri: redirect, response_type: "code", scope: flag("--scope", SCOPES), actor: "app", state, prompt: "consent" })) url.searchParams.set(k, v);
  console.log(`callback must be registered in the Linear app: ${redirect}\nopen this to install the app:\n${url}`);
  const code = await new Promise<string>((resolve, reject) => {
    const server = Bun.serve({
      hostname: "localhost",
      port,
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname !== "/callback") return new Response("Not found", { status: 404 });
        setTimeout(() => server.stop(), 100);
        if (u.searchParams.get("state") !== state) {
          reject(new Error("state mismatch"));
          return new Response("state mismatch", { status: 400 });
        }
        const got = u.searchParams.get("code");
        if (!got) {
          reject(new Error(`no code: ${u.searchParams.get("error") ?? "?"}`));
          return new Response("no code", { status: 400 });
        }
        resolve(got);
        return new Response("Installed. You can close this tab.");
      },
    });
  });
  keep(store, await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: redirect, client_id: need(store, "clientId"), client_secret: need(store, "clientSecret") }));
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  const store = load();
  switch (command) {
    case "set": {
      const key = rest[0] as keyof Store;
      if (!["clientId", "clientSecret", "relayUrl", "personalApiKey"].includes(key)) throw new Error("set clientId | clientSecret | relayUrl | personalApiKey, value on stdin");
      const value = (await Bun.stdin.text()).trim();
      if (!value) throw new Error("empty value on stdin");
      (store as Record<string, unknown>)[key] = value;
      save(store);
      console.log(`${key} saved`);
      return;
    }
    case "relay-token": {
      store.relayToken = randomBytes(32).toString("hex");
      save(store);
      process.stdout.write(store.relayToken);
      return;
    }
    case "token": {
      const basic = Buffer.from(`${need(store, "clientId")}:${need(store, "clientSecret")}`).toString("base64");
      keep(store, await tokenRequest({ grant_type: "client_credentials", scope: flag("--scope", SCOPES) }, basic));
      return;
    }
    case "authorize":
      return authorize(store);
    case "whoami": {
      const me = await whoami(store);
      console.log(`app user ${me.viewer.name} (${me.viewer.id}) app=${me.viewer.app}; workspace ${me.organization.name} (${me.organization.urlKey})`);
      return;
    }
    case "org-id":
      process.stdout.write((await whoami(store)).organization.id);
      return;
    case "listen":
      return listen(store);
    case "session":
      printSession(await gql<SessionView>(app(store), SESSION_QUERY, { id: rest[0] }));
      return;
    case "say":
      if (rest.length < 3) throw new Error("say <session id> <type> <body>");
      return say(store, rest[0]!, rest[1]!, rest.slice(2).join(" "));
    case "notifications": {
      const data = await gql<{ notifications: { nodes: Array<{ id: string; type: string; createdAt: string; readAt: string | null; actor: { name: string } | null; issue?: { identifier: string }; comment?: { id: string } | null }> } }>(
        need(store, "personalApiKey"),
        `query($first: Int!) { notifications(first: $first) { nodes { id type createdAt readAt actor { name } ... on IssueNotification { issue { identifier } comment { id } } } } }`,
        { first: Number(flag("--first", "20")) });
      for (const n of data.notifications.nodes) console.log(`${n.createdAt} ${n.type.padEnd(24)} ${n.issue?.identifier ?? "-"} by ${n.actor?.name ?? "-"}${n.comment ? " (comment)" : ""}${n.readAt ? "" : " unread"}`);
      return;
    }
    default:
      console.log(readFileSync(import.meta.path, "utf8").split("\n").filter((l) => l.startsWith("//   ")).map((l) => l.slice(5)).join("\n"));
  }
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
