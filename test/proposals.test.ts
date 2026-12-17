import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.ts";
import { judge, normalizeReply, type MineSince, type ProposalRow, recordProposal, replyKind, SETTLE_AFTER_MS, settleProposals } from "../src/proposals.ts";

const freshDb = () => openDb(mkdtempSync(join(tmpdir(), "sidekick-proposals-")));
const DAY = SETTLE_AFTER_MS;
const T0 = 1_800_000_000_000;
const draft = { channel: "C1", threadTs: "100.000001", about: "100.000002", kind: "fact" as const, text: "部署好了，见 [PR](https://github.com/o/r/pull/1)", alternatives: ["还没部署，明天上午好"], commits: null };
const row = (db: ReturnType<typeof freshDb>, id: number) => db.prepare("SELECT * FROM proposals WHERE id = ?").get(id) as ProposalRow;
/** My first message after the draft, `afterSec` seconds after it. */
const replied = (text: string, afterSec = 60): MineSince => async (_c, _t, since) => ({ ts: `${since + afterSec}.000100`, text });

describe("the kind of a reply", () => {
  test("a promise makes it a commit; an unknown kind is left out", () => {
    expect(replyKind("fact", undefined)).toEqual({ kind: "fact", unknown: null });
    expect(replyKind("fact", "周五前给结论")).toEqual({ kind: "commit", unknown: null });
    expect(replyKind(undefined, undefined)).toEqual({ kind: null, unknown: null });
    expect(replyKind("smalltalk", undefined)).toEqual({ kind: null, unknown: "smalltalk" });
  });
});

describe("comparing my message with the draft", () => {
  test("Slack's link markup and a markdown link compare equal", () => {
    expect(normalizeReply("部署好了，见 <https://github.com/o/r/pull/1|PR>")).toBe(normalizeReply(draft.text));
    expect(normalizeReply("- *一*\n- 二 &amp; 三")).toBe(normalizeReply("• 一\n• 二 & 三"));
  });

  test("Slack's text joins a list's lines with spaces", () => {
    expect(normalizeReply("两点都处理了：\n1. 加了一节\n2. 打包进去了")).toBe(normalizeReply("两点都处理了： 1. 加了一节 2. 打包进去了"));
    expect(normalizeReply("附件）\n• 上次问你的\n• Disco 那件")).toBe(normalizeReply("附件） • 上次问你的 • Disco 那件"));
  });

  test("an emoji compares equal to Slack's shortcode for it", () => {
    expect(normalizeReply("找他加一下吧🙏")).toBe(normalizeReply("找他加一下吧:pray:"));
    expect(normalizeReply("好的👍🏻")).toBe(normalizeReply("好的:+1::skin-tone-2:"));
  });

  test("the recommended text, another candidate, an edit, a rewrite", () => {
    expect(judge("部署好了，见 <https://x|PR>", draft.text, draft.alternatives).outcome).toBe("as_is");
    expect(judge("还没部署，明天上午好", draft.text, draft.alternatives)).toEqual({ outcome: "alt", similarity: 1, base: 1 });
    const edited = judge("还没部署，明天下午好", draft.text, draft.alternatives);
    expect(edited.outcome).toBe("edited");
    expect(edited.base).toBe(1);
    expect(judge("我晚点自己看下", draft.text, draft.alternatives).outcome).toBe("rewritten");
  });
});

describe("a draft's outcome", () => {
  test("approve first: none until a day has passed, then my first message decides it", async () => {
    const db = freshDb();
    const id = recordProposal(db, { ...draft, mode: "semi" }, T0);
    const calls: Array<[string, string | null, number]> = [];
    const mine: MineSince = async (c, t, since) => {
      calls.push([c, t, since]);
      return { ts: `${since + 60}.000100`, text: "部署好了，见 <https://github.com/o/r/pull/1|PR>" };
    };
    expect(await settleProposals(db, mine, T0 + DAY - 1)).toBe(0);
    expect(calls).toEqual([]);
    expect(await settleProposals(db, mine, T0 + DAY)).toBe(1);
    expect(calls).toEqual([["C1", "100.000001", T0 / 1000]]);
    expect(row(db, id)).toMatchObject({ outcome: "as_is", base: 0, similarity: 1, kind: "fact", mode: "semi" });
    expect(await settleProposals(db, mine, T0 + 2 * DAY)).toBe(0); // settled once
  });

  test("nothing from me is unsent; an edit keeps how close it came", async () => {
    const db = freshDb();
    const a = recordProposal(db, { ...draft, mode: "semi" }, T0);
    await settleProposals(db, async () => null, T0 + DAY);
    expect(row(db, a).outcome).toBe("unsent");
    const b = recordProposal(db, { ...draft, mode: "semi" }, T0 + DAY);
    await settleProposals(db, replied("还没部署，明天下午好"), T0 + 2 * DAY);
    expect(row(db, b)).toMatchObject({ outcome: "edited", base: 1, final_text: "还没部署，明天下午好" });
    expect(row(db, b).similarity).toBeGreaterThan(0.6);
  });

  test("a newer draft for the same conversation before my message supersedes it", async () => {
    const db = freshDb();
    const old = recordProposal(db, { ...draft, mode: "semi" }, T0);
    recordProposal(db, { ...draft, text: "改一下：部署好了", mode: "semi" }, T0 + 30_000);
    await settleProposals(db, replied("改一下：部署好了", 120), T0 + DAY + 30_000);
    expect(row(db, old).outcome).toBe("superseded");
    expect(row(db, old + 1).outcome).toBe("as_is");
  });

  test("newer is by when it was handed over, not by row order", async () => {
    const db = freshDb();
    const newer = recordProposal(db, { ...draft, text: "改一下：部署好了", mode: "semi" }, T0 + 30_000);
    const older = recordProposal(db, { ...draft, mode: "semi" }, T0);
    await settleProposals(db, replied(draft.text, 10), T0 + DAY + 30_000);
    expect(row(db, older).outcome).toBe("as_is"); // my message came before the newer draft
    expect(row(db, newer).outcome).not.toBe("superseded");
  });

  test("a draft in another thread does not supersede it", async () => {
    const db = freshDb();
    const id = recordProposal(db, { ...draft, mode: "semi" }, T0);
    recordProposal(db, { ...draft, threadTs: "200.000001", mode: "semi" }, T0 + 30_000);
    await settleProposals(db, replied(draft.text, 120), T0 + DAY + 30_000);
    expect(row(db, id).outcome).toBe("as_is");
  });

  test("full mode is recorded as sent on its own, with nothing left to settle", async () => {
    const db = freshDb();
    const id = recordProposal(db, { ...draft, mode: "full" }, T0);
    expect(row(db, id)).toMatchObject({ outcome: "auto", settled_at: T0 });
    expect(await settleProposals(db, async () => { throw new Error("not read"); }, T0 + DAY)).toBe(0);
  });

  test("an unreadable conversation is tried hourly, and given up after three days", async () => {
    const db = freshDb();
    const id = recordProposal(db, { ...draft, mode: "semi" }, T0);
    let reads = 0;
    const failing: MineSince = async () => {
      reads++;
      throw new Error("channel_not_found");
    };
    await settleProposals(db, failing, T0 + DAY);
    await settleProposals(db, failing, T0 + DAY + 60_000);
    expect(reads).toBe(1);
    expect(row(db, id).outcome).toBeNull();
    await settleProposals(db, failing, T0 + DAY + 3_600_000);
    expect(reads).toBe(2);
    await settleProposals(db, failing, T0 + 3 * DAY);
    expect(row(db, id).outcome).toBe("unknown");
  });
});
