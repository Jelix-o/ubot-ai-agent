import assert from "node:assert/strict";
import test from "node:test";
import { selectQuotes } from "./history-quotes.js";
import { quoteCount, historyIntent, historyPeriodOnly, historyWindow } from "./chat-history-request.js";
import { validateRequestUnderstanding } from "./request-understanding.js";

test("quote selection: periods, count and scope", () => {
  const now = Date.now();
  for (const period of ["近几天", "最近几天", "这几天", "近一周"]) {
    const question = "根据" + period + "的聊天记录，最搞笑的三句话是谁说的";
    assert.equal(historyIntent(question), "question");
    assert.equal(quoteCount(question), 3);
    assert.equal(historyWindow(question, now).start, now - 7 * 86400000 + 1);
    assert.equal(historyPeriodOnly(period), "近七天");
  }
  assert.match(historyWindow("近十天的聊天记录", now).label, /仅有近七天/);
  assert.equal(historyIntent("这几天群里最离谱的一句话是谁说的"), "question");
  assert.equal(historyIntent("今天最搞笑的一句话是什么"), undefined);
  assert.equal(historyIntent("总结最近几天的群聊消息"), undefined);
  assert.equal(quoteCount("群里最近有什么消息"), 0);
  assert.equal(quoteCount("群里最经典的20条语录"), 10);
});

test("quote selection: invalid and off-batch IDs never supply attribution", async () => {
  const args = {
    lines: Array.from({ length: 601 }, (_, i) => ({ time: "12:00", speaker: "甲", text: "内容" + i })),
    question: "群里最搞笑的一句话", scope: "今天", count: 1,
    signal: new AbortController().signal, valid: async () => true,
  };
  const partial = await selectQuotes({ ...args, ask: async () => '{"ids":[301]}' });
  assert.deepEqual(partial.selected, [300]);
  assert.match(partial.answer, /仅从已读部分.*内容300/s);
  const failed = await selectQuotes({ ...args, ask: async () => '{"ids":[999]}' });
  assert.deepEqual(failed.selected, []);
  assert.match(failed.answer, /没能分析完/);
  const empty = await selectQuotes({ ...args, ask: async () => '{"ids":[]}' });
  assert.match(empty.answer, /没找到/);
});

test("explicit history: only a deliberate request for transcript evidence opts in", () => {
  for (const q of ["结合聊天记录算一下什么时候上线", "翻一下聊天记录，谁答应请客？",
    "根据今天的群聊记录分析一下他们为什么吵架", "从群聊记录来看，这件事最后怎么决定的？",
    "结合聊天记录，今天谁说了什么？", "参考最近三天的聊天记录判断成员甲是否参加"]) {
    assert.equal(historyIntent(q), "question", q);
  }
  for (const q of ["你结合聊天记录再算一下", "结合上面的聊天记录重新回答", "结合聊天记录来回答上一问", "根据聊天记录重新回答我一次"]) {
    assert.equal(historyIntent(q), "reconsider", q);
  }
  for (const q of ["今天", "他几点能上线？", "群里谁答应请客？", "结合聊天记录，今天大家都聊了什么？",
    "结合聊天记录帮我做个图", "根据聊天记录总结一下", "总结一下：结合聊天记录判断谁迟到了",
    "结合今天聊天记录总结一下群聊内容", "群聊总结", "你会结合聊天记录吗", "不要根据聊天记录回答", "聊天记录怎么导出？"]) {
    assert.equal(historyIntent(q), undefined, q);
  }
  assert.throws(() => validateRequestUnderstanding({
    action: "chat_history_qa", relation: "new", sourceRowIds: [1], missingFields: [],
  }, { sourceRowId: 1, sanitizedText: "今天", candidates: [], facts: {
    hasTrustedBotMention: true, hasTrustedReply: false, replyIsGeneratedImage: false, attachmentCount: 0,
  } }), /invalid_response/);
});

test("explicit history: Beijing dates, rolling windows, narrow supplements and future event times", () => {
  const now = Date.parse("2026-01-02T00:15:00+08:00");
  const start = Date.parse("2026-01-02T00:00:00+08:00");
  assert.equal(historyWindow("结合今天的聊天记录分析", now).start, start);
  assert.equal(historyWindow("结合聊天记录分析", now, "昨天").end, start - 1);
  assert.equal(historyWindow("根据最近一小时的聊天记录分析", now).start, now - 3600000);
  assert.equal(historyWindow("结合最近三天的聊天记录分析", now).start, now - 3 * 86400000);
  assert.equal(historyWindow("结合聊天记录他今晚几点上线", now).start, now - 7 * 86400000 + 1);
  assert.equal(historyPeriodOnly("只看下午吧"), "下午");
  assert.equal(historyPeriodOnly("今天还有什么事"), undefined);
});
