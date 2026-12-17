import type { HistoryLine } from "./chat-history-evidence.js";
import { containsSensitiveCredential } from "./explicit-memory-service.js";
import { LlmSemaphore } from "./llm-semaphore.js";

const gate = new LlmSemaphore(3, 30000);
type Candidate = { id: number; text: string; replyTo?: number };

function batches(items: Candidate[]) {
  const groups: Candidate[][] = [];
  let group: Candidate[] = [], length = 0;
  for (const item of items) {
    const size = JSON.stringify(item).length + 1;
    if (group.length && (group.length >= 300 || length + size > 15900)) {
      groups.push(group);
      group = [];
      length = 0;
    }
    group.push(item);
    length += size;
  }
  if (group.length) groups.push(group);
  return groups;
}

export async function selectQuotes(args: {
  question: string; scope: string; count: number; lines: HistoryLine[];
  ask: (data: string) => Promise<string>; signal: AbortSignal;
  valid: (indices: number[]) => Promise<boolean>;
}) {
  const { question, lines, count, scope, signal } = args;
  let partial = false;
  let pool: Candidate[] = [];
  lines.forEach(({ text, speaker, replyTo }, index) => {
    if (/(\[CQ:|@\d{5,}|@全体成员)/iu.test(text + speaker) || containsSensitiveCredential(text + speaker)) return;
    pool.push({ id: index + 1, text, replyTo });
  });
  let comment = "";
  let compact = false;
  while (pool.length) {
    // Long individual messages can prevent whole batches from shrinking.
    // Keep original text for attribution and shorten only the tie-break input.
    const groups = batches(compact ? pool.map(row => ({ ...row, text: row.text.slice(0, 500) })) : pool);
    const final = groups.length === 1;
    const limit = final ? count : 3;
    const picks: Candidate[][] = [];
    let cursor = 0;
    const run = async () => {
      while (cursor < groups.length) {
        const pos = cursor++;
        const group = groups[pos]!;
        const release = await gate.acquire(signal);
        try {
          signal.throwIfAborted();
          if (!await args.valid(group.map(row => row.id - 1))) throw new Error("evidence_changed");
          const data = JSON.stringify({ mode: "quote_selection", question, scope, final, limit, lines: group });
          const raw = await args.ask(data);
          const result = JSON.parse(raw.trim().replace(/^```(?:json)?\s*|\s*```$/gu, ""));
          if (!Array.isArray(result.ids) || result.ids.length > limit) throw new Error("invalid_selection");
          const byId = new Map(group.map(item => [item.id, item]));
          picks[pos] = [...new Set<number>(result.ids)].map(id => {
            const row = byId.get(id);
            if (!row) throw new Error("invalid_id");
            return row;
          });
          if (final && typeof result.comment === "string" && /^[^\r\n@「」“”\[\]\d]{1,48}$/u.test(result.comment) &&
              !containsSensitiveCredential(result.comment)) comment = result.comment;
        } catch {
          signal.throwIfAborted();
          partial = true;
          picks[pos] = [];
        } finally { release(); }
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, groups.length) }, run));
    const next = picks.flat();
    if (!final && next.length >= pool.length) compact = true;
    pool = next;
    if (final) break;
  }
  const selected = pool.map(item => item.id - 1);
  if (!selected.length) return { selected, answer: partial ? "有些记录没能分析完，暂时没法选出合适的原话。" : "这段时间没找到特别符合要求的原话。" };
  const header = (partial ? "有些记录没能分析完，仅从已读部分看，" : "") +
    "我觉得" + scope + "里最符合的" + (selected.length === 1 ? "是这句" : "有这几句") + "：";
  const quotes = selected.map(i => {
    const row = lines[i]!;
    return "「" + row.text + "」\n——" + row.speaker + "，" + row.time + "（北京时间）";
  });
  return { selected, answer: [header, ...quotes, comment].filter(Boolean).join("\n\n") };
}
