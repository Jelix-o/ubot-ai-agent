import assert from "node:assert/strict";
import test from "node:test";
import { formatXPostAuthor, formatXPostContent } from "./x-post-relay.js";
import { parseXPostLookup, XPostLookupService } from "./x-post-lookup.js";

test("X post output removes links from translated, original, Markdown, and display-name text", () => {
  assert.equal(
    formatXPostContent("译文 https://x.com/example/status/1 x.com/example t.co/abc 看看x.com/inside 看看t.co/inside plain.example.com:8080/path?x=1#part [保留](https://example.com/path)", "原文"),
    "译文 看看 看看 保留",
  );
  assert.equal(formatXPostContent("", "原文 www.example.com twitter.com/example/status/1"), "原文");
  assert.equal(formatXPostAuthor("Tibo https://example.com", "thsottiaux"), "Tibo");
  assert.equal(formatXPostAuthor(undefined, "thsottiaux"), "@thsottiaux");
});

test("X lookup requires a structured bot mention and matches the Tibo alias and public handles", () => {
  const at = { type: "at", data: { qq: "12345" } };
  const text = (value: string) => ({ type: "text", data: { text: value } });
  const tibo = { kind: "lookup", account: "thsottiaux" };
  assert.deepEqual(parseXPostLookup([at, text(" Tibo最新推文")], "12345"), tibo);
  assert.deepEqual(parseXPostLookup([at, text("能查一下Tibo的最新推文吗？")], "12345"), tibo);
  for (const input of ["查 @OpenAI 最新推文", "能查一下 @OpenAI 的最新推文吗", "查 https://x.com/OpenAI?s=09 的最新推文"]) {
    assert.deepEqual(parseXPostLookup([at, text(input)], "12345"), { kind: "lookup", account: "openai" });
  }
  assert.deepEqual(parseXPostLookup([at, text("请查一下最新推文")], "12345"), { kind: "clarify" });
  assert.deepEqual(parseXPostLookup([at, text("能查一下某个博主的最新推文吗")], "12345"), { kind: "clarify" });
  const reply = { type: "reply", data: { id: "812" } };
  assert.deepEqual(parseXPostLookup([reply, at, text("@thsottiaux")], "12345"), {
    kind: "supplement", account: "thsottiaux", replyId: "812",
  });
  assert.deepEqual(parseXPostLookup([reply, text("https://x.com/OpenAI")], "12345"), {
    kind: "supplement", account: "openai", replyId: "812",
  });
  assert.equal(parseXPostLookup([text("[CQ:at,qq=12345] Tibo最新推文")], "12345"), undefined);
  for (const input of ["@thsottiaux", "你怎么看 Tibo 的最新推文？", "不能查 Tibo 的最新推文", "查 https://x.com/OpenAI/status/123 的最新推文"]) {
    assert.equal(parseXPostLookup([at, text(input)], "12345"), undefined);
  }
});

test("X lookup skips replies, quotes and reposts, checks for a newer result than a pinned post, and reuses results", async () => {
  const original = {
    text: "Translate this https://t.co/source", author: { username: "openai", name: "OpenAI" }, is_reply: false, is_quote: false, is_retweet: false,
  };
  const pin = { ...original, id: "1", created_at: "2020-01-01T00:00:00Z" };
  const recent = { ...original, id: "88", created_at: "2026-12-04T05:30:00Z" };
  let calls = 0;
  let translations = 0;
  const service = new XPostLookupService("test-key", async () => {
    translations += 1;
    return "译文 https://x.com/openai/status/88 [CQ:at,qq=all]";
  }, async input => {
    calls += 1;
    const url = new URL(String(input));
    assert.equal(url.searchParams.get("username"), "openai");
    if (!url.searchParams.has("cursor")) {
      return Response.json({
        tweets: [pin, { ...recent, is_reply: true }, { ...recent, is_retweet: true }, { ...recent, is_quote: true }],
        next_cursor: "second",
      });
    }
    return Response.json({ tweets: [recent], next_cursor: null });
  });
  const [first, second] = await Promise.all([service.lookup("openai"), service.lookup("openai")]);
  assert.equal(first, second);
  assert.equal(await service.lookup("openai"), first);
  assert.equal(first, "OpenAI 最新原创帖\n译文 &#91;CQ:at,qq=all&#93;");
  assert.doesNotMatch(first, /(?:https?:\/\/|www\.|(?:x|twitter)\.com\/|t\.co\/)/iu);
  assert.equal(calls, 2);
  assert.equal(translations, 1);
});

test("X lookup falls back to the link-free source text when translation is unavailable", async () => {
  const post = {
    id: "88", created_at: "2026-12-04T05:30:00Z", text: "Original https://t.co/source",
    author: { username: "thsottiaux", name: "Tibo" }, is_reply: false, is_quote: false, is_retweet: false,
  };
  const service = new XPostLookupService("test-key", async () => "untranslated", async () => Response.json({ tweets: [post] }));
  const result = await service.lookup("thsottiaux");
  assert.equal(result, "Tibo 最新原创帖\nOriginal");
  assert.doesNotMatch(result, /(?:https?:\/\/|www\.|(?:x|twitter)\.com\/|t\.co\/)/iu);
});

test("X lookup sends the link-free source text when the DS translator throws", async () => {
  const post = {
    id: "88", created_at: "2026-12-04T05:30:00Z", text: "Original https://t.co/source",
    author: { username: "thsottiaux", name: "Tibo" }, is_reply: false, is_quote: false, is_retweet: false,
  };
  const service = new XPostLookupService("test-key", async () => { throw new Error("ds_unavailable"); },
    async () => Response.json({ tweets: [post] }));
  const result = await service.lookup("thsottiaux");
  assert.equal(result, "Tibo 最新原创帖\nOriginal");
  assert.doesNotMatch(result, /(?:https?:\/\/|www\.|(?:x|twitter)\.com\/|t\.co\/)/iu);
});

test("X lookup distinguishes provider credit exhaustion", async () => {
  const service = new XPostLookupService("test-key", async () => { throw new Error("unexpected translation"); },
    async () => new Response(null, { status: 402 }));
  assert.match(await service.lookup("thsottiaux"), /额度已用完/);
});
