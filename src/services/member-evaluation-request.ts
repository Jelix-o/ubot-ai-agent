import type { MessageSegment } from "../types.js";

export function memberEvaluationLabel(text: string, hasMemberTarget: boolean): string | undefined {
  const clean = text.normalize("NFKC").trim();
  const grouped = /^(?:请问(?:一下)?\s*|想问(?:一下)?\s*)?(?:群里|本群|我们群)(?:的)?\s*(.*)$/u.exec(clean);
  if (!grouped && !hasMemberTarget) return undefined;
  const body = (grouped?.[1] ?? clean).trim();
  const who = /^(.*?)\s*(?:是谁|是哪位)[,，。？?\s]*(?:他|她|这位)?(?:的|有)?(?:什么样的|怎么样的|怎样的|什么)?(?:性格|脾气|人品|为人|作风|特点|印象)[?？。！!\s]*$/u.exec(body);
  const trait = /^(?:请(?:你)?\s*)?(?:说说|聊聊|评价(?:一下)?|介绍(?:一下)?)?\s*(.*?)\s*(?:的)?(?:性格|脾气|为人|作风|特点|聊天风格|人品|印象)(?:是|有)?(?:怎么样|怎样|如何|是什么样|什么样|好不好)?[?？。！!\s]*$/u.exec(body);
  const person = /^(.*?)\s*(?:是个?(?:什么样|怎样)的人|是个?什么人)[?？。！!\s]*$/u.exec(body);
  const label = (who?.[1] ?? trait?.[1] ?? person?.[1])?.trim();
  return label && /[。！？?，,]/u.test(label) ? undefined : label;
}

export function memberEvaluationSupplement(text: string): string | undefined {
  const label = text.normalize("NFKC").trim().replace(/[。！!]+$/u, "");
  if (/^(?:我|自己|取消|算了|不用了|不要了|好的?|是的?|不是|对的?|不对|谢谢|你好)$/u.test(label) || /(?:什么|怎么|如何|吗$|是谁|查一下|搜索|帮我|看图|生成|改图)/u.test(label)) return undefined;
  return /^[\p{L}\p{N}_· -]{1,24}$/u.test(label) ? label : undefined;
}

export function structuredRequestText(segments: MessageSegment[]): string {
  return segments.map(segment => typeof segment === "string" ? segment : segment.type === "text" ? (segment.data?.text ?? "") : "").join("").trim();
}

export function isPendingCancellation(text: string): boolean {
  return /^(?:取消|算了|不用了|不要了)[。！!]?$/u.test(text);
}

export function isIncompleteLivestreamQuestion(text: string): boolean {
  return /^(?:请问(?:一下)?\s*)?[^?!。！？\n]{2,72}(?:直播间|直播平台)(?:到底|究竟)?(?:是|在)\s*[?？。]*$/u.test(text.trim());
}
