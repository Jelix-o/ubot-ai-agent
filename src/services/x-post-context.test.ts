import assert from "node:assert/strict";
import test from "node:test";
import { SharedDb } from "../shared/sqlite.js";
import type { GroupBotConfig } from "../types.js";
import { FxTwitterPostBackup } from "./x-post-fxtwitter.js";
import { enqueueXPost, processQueuedXPost, readTwitterApisTweet } from "./x-post-relay.js";

const groups = async () => [{ groupId: "test", xPostSubscription: "example", xPostIncludeRepliesAndQuotes: true } as GroupBotConfig];
const source = { id: "100", author: { username: "example", name: "A" }, text: "Answer https://t.co/x",
  is_quote: false, is_reply: false, is_retweet: false };
const quote = { id: "99", author: { username: "other", name: "B www.example.com" }, text: "Question x.com/t",
  quoted_tweet: { text: "do not include" } };
const reply = readTwitterApisTweet({ ...source, is_reply: true, in_reply_to_status_id: "99" }, "example")!;

test("inline quotes translate both parts, omit links and nested context, and deduplicate", async t => {
  const db = new SharedDb(":memory:");
  t.after(() => db.close());
  const post = readTwitterApisTweet({ ...source, is_quote: true, quoted_tweet: quote }, "example")!;
  enqueueXPost(db, await groups(), post, 1);
  assert.ok(enqueueXPost(db, await groups(), post, 2).duplicate);
  let reads = 0;
  await processQueuedXPost(db, groups, async text => text === "Answer" ? "回应 https://t.co/x" : "问题", 3,
    async () => { reads++; return undefined; });
  assert.equal(reads, 0);
  assert.deepEqual(db.db.prepare("SELECT text FROM outbox").all().map(row => row.text),
    ["A 发布了 X 引用帖\n\n💬 B 的原帖\n问题\n\n↪ A 引用\n回应"]);
});

for (const failure of ["Question", "Answer", "both"]) {
  test("replies fetch only the direct parent and retry only failed translation: " + failure, async t => {
    const db = new SharedDb(":memory:");
    t.after(() => db.close());
    const reads: string[] = [];
    const calls: string[] = [];
    const fx = new FxTwitterPostBackup(db, "example", 1, groups, async url => {
      reads.push(String(url));
      return Response.json({ status: { type: "status", id: "99", author: { screen_name: "other", name: "B" },
        text: "Question https://example.com", replying_to: { status: "88" } } });
    });
    enqueueXPost(db, await groups(), reply, 1);
    const translate = async (text: string) => {
      calls.push(text);
      if (failure === "both" || text === failure) throw new Error("offline");
      return text === "Answer" ? "回答" : "问题";
    };
    await processQueuedXPost(db, groups, translate, 1, id => fx.readRelated(id));
    assert.equal(db.db.prepare("SELECT * FROM outbox").get(), undefined);
    await processQueuedXPost(db, groups, translate, 30001, id => fx.readRelated(id));
    assert.deepEqual(reads, ["https://api.fxtwitter.com/2/status/99"]);
    assert.equal(calls.length, failure === "both" ? 4 : 3);
    const question = failure === "Answer" ? "问题" : "Question";
    const answer = failure === "Question" ? "回答" : "Answer";
    assert.equal(db.db.prepare("SELECT text FROM outbox").get()?.text,
      "A 发布了 X 回复\n\n💬 B 的原帖\n" + question + "\n\n↪ A 回复\n" + answer);
  });
}

test("unavailable or mismatched parent never hides or misattributes a reply", async t => {
  const db = new SharedDb(":memory:");
  t.after(() => db.close());
  for (const id of ["101", "102", "103"]) {
    enqueueXPost(db, await groups(), { ...reply, id }, 1);
    const fx = new FxTwitterPostBackup(db, "example", 1, groups, async () => {
      if (id === "101") throw new Error("timeout");
      if (id === "102") return new Response(null, { status: 404 });
      return Response.json({ status: { ...quote, type: "status", id: "98" } });
    });
    await processQueuedXPost(db, groups, async () => "回答", 1, key => fx.readRelated(key));
  }
  assert.deepEqual(db.db.prepare("SELECT text FROM outbox").all().map(row => row.text), Array(3).fill("A 发布了 X 回复\n回答"));
});
