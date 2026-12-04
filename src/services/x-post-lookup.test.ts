import assert from "node:assert/strict";
import test from "node:test";
import { parseXPostLookup, XPostLookupService } from "./x-post-lookup.js";

test("X lookup requires a structured bot mention and matches the Tibo alias and public handles", () => {
  const at = { type: "at", data: { qq: "12345" } };
  const text = (value: string) => ({ type: "text", data: { text: value } });
  assert.equal(parseXPostLookup([at, text(" Tibo最新推文")], "12345"), "thsottiaux");
  assert.equal(parseXPostLookup([at, text("查 @OpenAI 最新推文")], "12345"), "openai");
  assert.equal(parseXPostLookup([text("[CQ:at,qq=12345] Tibo最新推文")], "12345"), undefined);
  assert.equal(parseXPostLookup([at, text("查 X 最新推文")], "12345"), undefined);
});

test("X lookup skips replies, quotes and reposts, checks for a newer result than a pinned post, and reuses results", async () => {
  const original = {
    text: "Translate this", author: { username: "openai" }, is_reply: false, is_quote: false, is_retweet: false,
  };
  const pin = { ...original, id: "1", created_at: "2020-01-01T00:00:00Z" };
  const recent = { ...original, id: "88", created_at: "2026-12-04T05:30:00Z" };
  let calls = 0;
  let translations = 0;
  const service = new XPostLookupService("test-key", async () => {
    translations += 1;
    return "译文 [CQ:at,qq=all]";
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
  assert.match(first, /北京时间.*13:30/);
  assert.match(first, /译文 &#91;CQ:at,qq=all&#93;/);
  assert.match(first, /https:\/\/x\.com\/openai\/status\/88$/);
  assert.equal(calls, 2);
  assert.equal(translations, 1);
});

test("X lookup distinguishes provider credit exhaustion", async () => {
  const service = new XPostLookupService("test-key", async () => { throw new Error("unexpected translation"); },
    async () => new Response(null, { status: 402 }));
  assert.match(await service.lookup("thsottiaux"), /额度已用完/);
});
