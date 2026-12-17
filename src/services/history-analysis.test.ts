import assert from "node:assert/strict";
import test from "node:test";
import { analyzeHistory } from "./history-analysis.js";
import { historyIntent, quoteCount } from "./chat-history-request.js";

test("history analysis covers the full transcript, validates IDs and preserves corrections", async () => {
  const lines = Array.from({length: 6000}, (_, i) => ({
    text: i === 0 ? "摸鱼啦" : i === 3000 ? "加班改流程" : i === 5999 ? "其实我很爱工作" : "闲聊",
    time: "12:00", speaker: "甲",
  }));
  for (const question of ["根据近几天的聊天记录，总结一下甲是否很爱工作", "根据近几天的聊天记录，总结一下群里谁是最会摸鱼的那个人，只说一个人"]) {
    assert.equal(historyIntent(question), "question");
    assert.equal(quoteCount(question), 0);
    let active = 0, peak = 0, seen = 0;
    const answer = await analyzeHistory({
      question, lines, now: "今天", scope: "近七天", signal: new AbortController().signal, valid: async () => true,
      ask: async data => {
        const batch = JSON.parse(data);
        if (batch.mode === "history_final") {
          assert.deepEqual(batch.lines.map((row: { id: number }) => row.id), [1,3001,6000]);
          return "甲";
        }
        seen += batch.lines.length;
        peak = Math.max(peak, ++active);
        await new Promise(resolve => setTimeout(resolve, 1));
        active--;
        if (batch.lines.some((r: { id: number }) => r.id === 900)) return '{"ids":[99999]}';
        return JSON.stringify({ ids: batch.lines.filter((r: { text: string }) => r.text !== "闲聊").map((r: { id: number }) => r.id) });
      },
    });
    assert.equal(seen, 6000);
    assert.equal(peak, 3);
    assert.match(answer, /部分记录.*\n甲/);
  }
});
