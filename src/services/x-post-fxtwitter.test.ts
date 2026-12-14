import assert from "node:assert/strict";
import test from "node:test";
import { SharedDb } from "../shared/sqlite.js";
import type { GroupBotConfig } from "../types.js";
import { FxTwitterPostBackup } from "./x-post-fxtwitter.js";
import { enqueueXPost, processQueuedXPost } from "./x-post-relay.js";

test("FxTwitter checks ownership and detail classification, and shares Webhook deduplication", async t => {
  const db = new SharedDb(":memory:");
  t.after(() => db.close());
  const now = 1_800_000_000_000;
  const author = "example";
  const group = {
    groupId: "test", enabled: true, botMuted: false, xPostSubscription: author, xPostIncludeRepliesAndQuotes: true,
  } as GroupBotConfig;
  const status = (id: string, overrides = {}) => ({
    type: "status", id, author: { screen_name: author, name: "Example Account" }, created_timestamp: now / 1000 - 20,
    text: "Post text https://t.co/source", replying_to: null, reposted_by: null, ...overrides,
  });
  const originals = [
    status("100"), status("101"), status("102", { created_timestamp: now / 1000 - 120 }),
    status("103", { author: { screen_name: "someone_else" } }), status("104", { reposted_by: { screen_name: author } }),
  ];
  const replies = [status("100"), status("105")];
  const detail = new Map([["100", status("100", { quote: { id: "90" } })],
    ["105", status("105", { replying_to: { status: "89" } })]]);
  const fetched: string[] = [];
  const backup = new FxTwitterPostBackup(db, author, now - 60_000, async () => [group], async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/statuses")) {
      return Response.json({results: url.searchParams.has("with_replies") ? replies : originals});
    }
    const id = url.pathname.split("/").at(-1)!;
    fetched.push(id);
    return Response.json({status: detail.get(id)});
  });
  enqueueXPost(db, [group], {id: "101", author, type: "original", text: "Already received"}, now);
  assert.deepEqual(await backup.poll(now), { reads: 2, queued: 2 });
  assert.deepEqual(fetched.sort(), ["100", "105"]);
  assert.deepEqual(await backup.poll(now), { reads: 2, queued: 0 });
  assert.deepEqual(fetched.sort(), ["100", "105"]);
  for (let i = 0; i < 3; i += 1) await processQueuedXPost(db, async () => [group], async () => "译文 https://x.com/example/status/100", now);
  const messages = db.db.prepare("SELECT text FROM outbox ORDER BY id").all().map(row => String(row.text));
  assert.ok(messages.includes("@example 发布了 X 原创帖\n译文"));
  assert.ok(messages.includes("Example Account 发布了 X 引用帖\n译文"));
  assert.ok(messages.includes("Example Account 发布了 X 回复\n译文"));
  assert.ok(messages.every(text => !/(?:https?:\/\/|www\.|(?:x|twitter)\.com\/|t\.co\/)/iu.test(text)));
});

test("Tibo archive supplies canonical candidates during a partial timeline outage", async t => {
  const db = new SharedDb(":memory:");
  t.after(() => db.close());
  const now = Date.now();
  const author = "thsottiaux";
  const group = { groupId: "test", xPostSubscription: author, xPostIncludeRepliesAndQuotes: true } as GroupBotConfig;
  const timestamp = Math.floor(now / 1000) - 20;
  const details: string[] = [];
  const backup = new FxTwitterPostBackup(db, author, now - 60_000, async () => [group], async input => {
    const url = new URL(String(input));
    if (url.hostname === "www.codexreset-news.com") {
      const published_at = new Date(timestamp * 1000).toISOString();
      return Response.json({ available: true, items: [
        { id: "106", url: "https://x.com/thsottiaux/status/106", published_at },
        { id: "107", url: "https://x.com/someone_else/status/107", published_at },
      ] });
    }
    if (url.pathname.endsWith("/statuses")) {
      return url.searchParams.has("with_replies") ? new Response(null, { status: 500 }) : Response.json({results: []});
    }
    const id = url.pathname.split("/").at(-1)!;
    details.push(id);
    return Response.json({status: {
      type: "status", id, author: { screen_name: author }, created_timestamp: timestamp, text: "Reply",
      replying_to: { status: "89" }, reposted_by: null,
    }});
  });
  assert.deepEqual(await backup.poll(now), { reads: 2, queued: 1 });
  assert.deepEqual(details, ["106"]);
});
