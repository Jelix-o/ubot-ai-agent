import type { RequestMissingField } from "./request-understanding.js";

export type AskedFields = Partial<Record<RequestMissingField | "ratio", 1 | 2>>;
export type Clarify = (field: keyof AskedFields, first: string, example?: string) => string | undefined;

const examples: Record<keyof AskedFields, string> = {
  reference: "已经记下改图请求了，还需要原图。直接发一张图片就行。",
  instruction: "已经收到请求了，还差具体要求。比如“把背景换成海边”。",
  target: "已经记下问题了，还需要确认对象。直接 @ 那位群友就行。",
  content: "提醒时间记下了，还差要提醒的事，比如“开会”。",
  time: "提醒内容记下了，还差时间，比如“明早九点”。",
  query: "还差查询的关键词，比如“报销流程”。",
  period: "查询要求记下了，还差时间范围。直接回“今天”就行。",
  ratio: "已收到图片要求，还需要有效比例，比如“--比例 1:1”。",
};

/** Counts belong to one live task and travel with its existing durable state. */
export function nextQuestion(asked: AskedFields, field: keyof AskedFields, first: string, example?: string): string | undefined {
  const count = asked[field];
  if (count === 2) return;
  asked[field] = count ? 2 : 1;
  return count ? example ?? examples[field] : first;
}

export function validAskedFields(value: unknown): value is AskedFields {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) &&
    Object.entries(value).every(([k, n]) => Object.hasOwn(examples, k) && (n === 1 || n === 2)));
}
