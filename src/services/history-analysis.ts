import type { HistoryLine } from "./chat-history-evidence.js";
import { containsSensitiveCredential } from "./explicit-memory-service.js";
import { LlmSemaphore } from "./llm-semaphore.js";
import { logInfo } from "../logger.js";

const gate = new LlmSemaphore(3, 30000);
type Entry = HistoryLine & { id: number };

export async function analyzeHistory(args: {
  question: string; scope: string; now: string; target?: string;
  lines: HistoryLine[]; signal: AbortSignal; ask: (data: string) => Promise<string>;
  valid: (indices: number[]) => Promise<boolean>;
}) {
  const { lines, signal, question, scope, now, target } = args;
  const start = Date.now();
  const groups: Entry[][] = [];
  let size = 0;
  lines.forEach((line, i) => {
    if (containsSensitiveCredential(line.text) || containsSensitiveCredential(line.speaker)) return;
    // Split oversized messages on character boundaries, retaining the original ID.
    const parts = line.text.match(/[\s\S]{1,12000}/gu) ?? [];
    for (const part of parts) {
      const item = { ...line, id: i + 1, text: part };
      const length = JSON.stringify(item).length + 1;
      if (!groups.length || groups.at(-1)!.length >= 300 || size + length > 15900) {
        groups.push([]);
        size = 0;
      }
      groups.at(-1)!.push(item);
      size += length;
    }
  });
  if (!groups.length) return "这段时间没找到可以分析的发言。";
  const common = { question, scope, now, target };
  let failed = 0, cursor = 0;
  const read = new Set<number>();
  const picks: Entry[][] = [];
  const scan = async () => {
    while (cursor < groups.length) {
      const index = cursor++;
      const group = groups[index]!;
      const release = await gate.acquire(signal);
      try {
        signal.throwIfAborted();
        if (!await args.valid(group.map(row => row.id - 1))) throw new Error("evidence_changed");
        const raw = await args.ask(JSON.stringify({ mode: "history_scan", ...common, lines: group }));
        const ids = JSON.parse(raw.trim().replace(/^```(?:json)?\s*|\s*```$/gu, "")).ids;
        if (!Array.isArray(ids) || ids.length > 16 || ids.some(id => !group.some(row => row.id === id))) throw new Error("invalid_ids");
        picks[index] = group.filter(row => ids.includes(row.id));
        for (const row of group) read.add(row.id);
      } catch {
        signal.throwIfAborted();
        failed++;
        picks[index] = [];
      } finally { release(); }
    }
  };
  try {
    if (groups.length > 1) await Promise.all(Array.from({ length: Math.min(3, groups.length) }, scan));
    else picks.push(groups[0]!);
    if (failed === groups.length) throw new Error("history_scan_failed");
    const selected = picks.flat();
    const prefix = failed ? "部分记录没能分析完，只根据已读内容判断。\n" : "";
    if (!selected.length) return prefix + "这段时间没找到足够的相关发言，暂时判断不了。";
    if (!await args.valid(selected.map(row => row.id - 1))) throw new Error("evidence_changed");
    // Bound the synthesis context evenly across batches, preserving the source metadata.
    const budget = Math.floor(96000 / selected.length);
    const compact = selected.map(row => ({ ...row, text: row.text.slice(0, budget) }));
    const answer = await args.ask(JSON.stringify({ mode: "history_final", ...common, lines: compact }));
    if (!answer.trim()) throw new Error("empty_answer");
    if (groups.length === 1) for (const row of selected) read.add(row.id);
    return prefix + answer.trim();
  } finally {
    logInfo("History analysis coverage.", { available: lines.length, read: read.size, batches: groups.length,
      failed, selected: picks.flat().length, durationMs: Date.now() - start });
  }
}
