import { describe, expect, test } from "bun:test";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.ts";
import { handoffs, t3Link, threadStateCache, threadStates, waitingForMe, type ThreadState } from "../src/handoffs.ts";
import { linearAccess, linearOn, linearView, loadLinearStore, saveLinearStore, setCredential, setLinearAccess } from "../src/linear.ts";
import type { Profile } from "../src/config.ts";
import { startServer } from "../src/server.ts";
import type { T3Exec } from "../src/t3.ts";

const NOW = Date.parse("2026-12-18T08:00:00Z");
const tmp = () => mkdtempSync(join(tmpdir(), "sidekick-handoffs-"));
const freshDb = () => openDb(tmp());
type Db = ReturnType<typeof openDb>;

let n = 0;
function event(db: Db, o: { kind?: string; channel?: string; ts?: string; thread?: string | null; who?: string; text?: string; at?: number; to?: string | null; t3?: string | null }) {
  const ts = o.ts ?? `1766000${String(++n).padStart(3, "0")}.000100`;
  db.prepare(`INSERT INTO events (source, kind, dedupe_key, channel, channel_name, ts, thread_ts, user_id, user_name, text, received_at, delivered_to, t3_thread)
      VALUES ('slack', ?, ?, ?, ?, ?, ?, 'U1', ?, ?, ?, ?, ?)`)
    .run(o.kind ?? "mention", `slack:${o.channel ?? "C1"}:${ts}`, o.channel ?? "C1", o.kind === "dm" ? o.who ?? "Ann" : "general", ts, o.thread ?? null, o.who ?? "Ann", o.text ?? "hello", o.at ?? NOW, o.to ?? null, o.t3 ?? null);
  return ts;
}

const thread = (db: Db, conversation: string, id: string, at = NOW) =>
  db.prepare("INSERT INTO t3_threads (conversation, thread_id, created_at, sent_at) VALUES (?, ?, ?, ?)").run(conversation, id, at, at);

const states = (entries: Record<string, Partial<ThreadState>>) =>
  new Map(Object.entries(entries).map(([id, s]) => [id, { status: "idle", waiting: false, settled: false, link: `t3code://threads/env/${id}`, title: null, ...s }]));

describe("t3Link", () => {
  test("T3's web link becomes the desktop app's; anything else is refused", () => {
    expect(t3Link("https://app.t3.codes/threads/9d5e5167-ebcd/f84aa7ef-b22b")).toBe("t3code://threads/9d5e5167-ebcd/f84aa7ef-b22b");
    expect(t3Link("https://app.t3.codes/threads/9d5e5167/mcp%3A305c964d-0e35")).toBe("t3code://threads/9d5e5167/mcp%3A305c964d-0e35");
    expect(t3Link("https://app.t3.codes/threads/9d5e5167/a%2Fb%")).toBeNull();
    expect(t3Link("https://evil.example/threads/a/b")).toBeNull();
    expect(t3Link("https://app.t3.codes/threads/a/b/../c")).toBeNull();
    expect(t3Link(null)).toBeNull();
  });
});

describe("threadStates", () => {
  test("lists each project once, and is null when T3 is not running", async () => {
    const asked: string[] = [];
    const exec: T3Exec = async (args) => {
      asked.push(args[3]!);
      return { code: 0, stdout: JSON.stringify([{ threadId: "t1", status: "running", link: "https://app.t3.codes/threads/env/t1", title: "x" }]), stderr: "" };
    };
    const got = await threadStates(exec, ["/ws", "/ws", "/other"]);
    expect(asked).toEqual(["/ws", "/other"]);
    expect(got?.get("t1")).toEqual({ status: "running", waiting: false, settled: false, link: "t3code://threads/env/t1", title: "x" });
    expect(await threadStates(async () => ({ code: 1, stdout: "", stderr: "No running T3 Code server" }), ["/ws"])).toBeNull();
  });
});

describe("handoffs", () => {
  test("a Slack conversation shows where its thread stands, with its latest message", () => {
    const db = freshDb();
    const root = event(db, { ts: "1766000100.000100", text: "first", t3: "t1", at: NOW - 60_000 });
    event(db, { thread: root, who: "Ben", text: "second  line", t3: "t1", at: NOW });
    const [h] = handoffs(db, states({ t1: { status: "running" } }), NOW);
    expect(h).toMatchObject({ source: "slack", key: `thread:C1:${root}`, thread: "t1", state: "running", who: "Ben", where: "general", text: "second line", messages: 2, at: NOW, link: "t3code://threads/env/t1" });
  });

  test("the replies its thread sent are on the conversation, not cards of their own", () => {
    const db = freshDb();
    const root = event(db, { ts: "1766000200.000100", text: "can you check", t3: "t2", at: NOW - 60_000 });
    event(db, { kind: "dm", channel: "D9", who: "Cy", text: "unrelated", t3: "t9" });
    const about = (db.prepare("SELECT id FROM events WHERE ts = ?").get(root) as { id: number }).id;
    db.prepare("INSERT INTO tasks (id, source, kind, title, status, event_id, created_at, updated_at) VALUES ('t_r1', 'slack', 'mention', 'Ann: can you check', 'done', ?, ?, ?)").run(about, NOW - 30_000, NOW - 20_000);
    const got = handoffs(db, states({ t2: {}, t9: {} }), NOW);
    expect(got.find((h) => h.thread === "t2")?.replies).toEqual([{ task: "t_r1", at: NOW - 20_000 }]);
    expect(got.find((h) => h.thread === "t9")?.replies).toEqual([]);
  });

  test("waiting for my answer, settled, archived, and T3 down", () => {
    const db = freshDb();
    event(db, { kind: "dm", channel: "D1", who: "Ann", t3: "t1" });
    event(db, { kind: "dm", channel: "D2", who: "Ben", t3: "t2" });
    event(db, { kind: "dm", channel: "D3", who: "Eve", t3: "t3" });
    const by = (list: ReturnType<typeof handoffs>) => Object.fromEntries(list.map((h) => [h.who, h.state]));
    expect(by(handoffs(db, states({ t1: { waiting: true }, t2: { settled: true } }), NOW))).toEqual({ Ann: "waiting", Ben: "done", Eve: "done" });
    expect(by(handoffs(db, null, NOW))).toEqual({ Ann: "unknown", Ben: "unknown", Eve: "unknown" });
    expect(handoffs(db, null, NOW)[0]!.where).toBe("dm");
  });

  test("triage not decided yet, and triage that found no answer needed", () => {
    const db = freshDb();
    const open = db.prepare("INSERT INTO t3_triage (conversation, triage_thread, sent_at) VALUES ('dm:D1', 'tri', ?)").run(NOW).lastInsertRowid;
    const skipped = db.prepare("INSERT INTO t3_triage (conversation, triage_thread, sent_at, decision, reason, decided_at, done_at) VALUES ('dm:D2', 'tri', ?, 'skip', 'just thanks', ?, ?)").run(NOW, NOW, NOW).lastInsertRowid;
    event(db, { kind: "dm", channel: "D1", who: "Ann", to: `triage:${open}` });
    event(db, { kind: "dm", channel: "D2", who: "Ben", to: `triage:${skipped}` });
    const list = handoffs(db, null, NOW);
    expect(list.find((h) => h.who === "Ann")).toMatchObject({ state: "triage", thread: null });
    expect(list.find((h) => h.who === "Ben")).toMatchObject({ state: "skipped", reason: "just thanks" });
  });

  test("a Linear session shows its issue and who asked; old ones are left out", () => {
    const db = freshDb();
    thread(db, "linear:s1", "t9");
    thread(db, "linear:s0", "t8", NOW - 4 * 86_400_000);
    db.prepare(`INSERT INTO linear_events (dedupe_key, bell_id, action, session_id, received_at, kept_at, thread_id, issue_key, issue_title, issue_url, user_name)
        VALUES ('s1:a1', 'b1', 'created', 's1', ?, ?, 't9', 'APP-42', 'Settings page is slow', 'https://linear.app/acme/issue/APP-42', 'Mia')`).run(NOW, NOW);
    const list = handoffs(db, states({ t9: { status: "running" } }), NOW);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ source: "linear", key: "linear:s1", state: "running", who: "Mia", where: "APP-42", text: "Settings page is slow", sourceLink: "https://linear.app/acme/issue/APP-42", messages: 1 });
  });
});

describe("threadStateCache", () => {
  const listing = (waiting: boolean): T3Exec => async () => ({ code: 0, stdout: JSON.stringify([{ threadId: "t1", status: "idle", waitingForInput: waiting }]), stderr: "" });

  test("now() answers from the last copy and refreshes behind it; fresh() waits", async () => {
    let clock = 0;
    let runs = 0;
    let waiting = false;
    const cache = threadStateCache({ exec: async (a) => { runs += 1; return listing(waiting)(a); }, roots: () => ["/ws"], worthAsking: () => true, clock: () => clock });
    expect(cache.now()).toBeNull();
    expect(cache.now()).toBeNull();
    expect(runs).toBe(1);
    await Bun.sleep(0);
    expect(cache.now()?.get("t1")?.waiting).toBe(false);
    waiting = true;
    clock = 20_000;
    expect(cache.now()?.get("t1")?.waiting).toBe(false);
    expect(runs).toBe(1);
    expect((await cache.fresh())?.get("t1")?.waiting).toBe(true);
    expect(runs).toBe(2);
    clock = 25_000;
    await cache.fresh();
    expect(runs).toBe(2);
  });

  test("nothing went to T3: nothing asked; a failed run keeps the last copy", async () => {
    let worth = false;
    let fail = false;
    let clock = 0;
    let runs = 0;
    const cache = threadStateCache({ exec: async (a) => { runs += 1; if (fail) throw new Error("spawn failed"); return listing(true)(a); }, roots: () => ["/ws"], worthAsking: () => worth, clock: () => clock });
    expect(await cache.fresh()).toBeNull();
    expect(runs).toBe(0);
    worth = true;
    expect((await cache.fresh())?.get("t1")?.waiting).toBe(true);
    fail = true;
    clock = 60_000;
    expect((await cache.fresh())?.get("t1")?.waiting).toBe(true);
    expect(runs).toBe(2);
  });
});

describe("what needs me counts T3 threads waiting for my answer", () => {
  test("waitingForMe", () => {
    const db = freshDb();
    event(db, { kind: "dm", channel: "D1", who: "Ann", t3: "t1" });
    event(db, { kind: "dm", channel: "D2", who: "Ben", t3: "t2" });
    expect(waitingForMe(handoffs(db, states({ t1: { waiting: true }, t2: { status: "running" } }), NOW))).toBe(1);
    expect(waitingForMe(handoffs(db, null, NOW))).toBe(0);
  });

  test("/api/state: the badge and the inbox count it, as soon as T3 has been asked", async () => {
    const dir = tmp();
    const db = openDb(dir);
    event(db, { kind: "dm", channel: "D1", who: "Ann", t3: "t1", at: Date.now() });
    thread(db, "dm:D1", "t1", Date.now());
    const profile = { name: "test", root: dir, stateDir: dir, agent: { model: "m" }, slack: { pollMinutes: 5 }, notify: { macos: true, slackSelfDm: false }, persona: [] } as unknown as Profile;
    const srv = startServer({
      profile, db, port: 0, runtimeFile: join(dir, "runtime.json"), settingsFile: join(dir, "settings.json"), linearFile: join(dir, "linear.json"),
      t3: async () => ({ code: 0, stdout: JSON.stringify([{ threadId: "t1", status: "idle", waitingForInput: true }]), stderr: "" }),
    });
    try {
      const state = async () => (await (await fetch(`http://127.0.0.1:${srv.port}/api/state`, { headers: { Authorization: `Bearer ${srv.token}` } })).json()) as { attention: number };
      expect((await state()).attention).toBe(0);
      await Bun.sleep(20);
      expect((await state()).attention).toBe(1);
    } finally {
      srv.stop();
    }
  });
});

describe("Linear access in linear.json", () => {
  test("on once any credential is saved; who may hand work over and team folders are validated", () => {
    const file = join(tmp(), "linear.json");
    expect(linearOn(loadLinearStore(file))).toBe(false);
    setCredential("relayUrl", " https://relay.example.workers.dev \n", file);
    expect(linearOn(loadLinearStore(file))).toBe(true);
    expect(() => setCredential("relayUrl", "http://relay.example", file)).toThrow();
    expect(() => setCredential("clientId", "has space", file)).toThrow();

    setLinearAccess({ allow: ["Mia@Example.com", "mia@example.com", "0f6b2c1e-4d3a-4b5c-9e8f-1a2b3c4d5e6f"], teams: { APP: "~/work/app" } }, file);
    expect(loadLinearStore(file).allow).toEqual(["Mia@Example.com", "0f6b2c1e-4d3a-4b5c-9e8f-1a2b3c4d5e6f"]);
    expect(linearAccess(loadLinearStore(file)).teams.APP).toMatch(/^\/.*\/work\/app$/);
    expect(() => setLinearAccess({ allow: ["not an email"] }, file)).toThrow();
    expect(() => setLinearAccess({ teams: { app: "/x" } }, file)).toThrow();
    expect(() => setLinearAccess({ teams: { APP: "relative/dir" } }, file)).toThrow();
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test("the view never carries a secret; a new client id drops the old token", () => {
    const file = join(tmp(), "linear.json");
    saveLinearStore({ clientId: "client-abcd1234", clientSecret: "s3cret", accessToken: "tok", expiresAt: NOW + 1000, relayToken: "rt" }, file);
    const view = linearView(loadLinearStore(file));
    expect(JSON.stringify(view)).not.toMatch(/s3cret|tok"|"rt"|client-abcd/);
    expect(view).toMatchObject({ on: true, clientIdTail: "1234", saved: { clientId: true, clientSecret: true, relayUrl: false, relayToken: true }, tokenExpiresAt: NOW + 1000 });
    setCredential("clientId", "client-new", file);
    const store = loadLinearStore(file);
    expect(store.accessToken).toBeUndefined();
    expect(store.relayToken).toBe("rt");
  });
});
