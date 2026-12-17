import { beijingDayStart } from "../utils/beijing-calendar.js";
import { normalizeHistoryPeriod, hasInlineSummaryContent, parseChatSummaryRequest } from "../utils/chat-summary-request.js";

const period = /(?:最近|近|过去)(?:半小时|[零一二两三四五六七八九十\d]+(?:个)?(?:小时|分钟|天))|(?:大前天|前天|昨天|昨日|今天|今日)(?:凌晨|早上|上午|中午|下午|晚上)?|今早|昨晚|上午|中午|下午|早上|凌晨|晚上/u;
const record = /(?:聊天记录|群聊记录|群里记录|消息记录|群消息|群聊消息|群里(?:的)?聊天|群聊(?!天)|(?:刚才|前面|上面|以上|之前|最近)(?:的)?(?:聊天(?:记录)?|发言|消息|对话))/u;
const instruction = /(?:结合|根据|依据|基于|参考|通过|按照|利用|对照|回看|回顾|翻|查|看看|从|看下|用)(?:一下|一翻|一查|一看|下|看)?(?:咱们|我们|这个|本群|群里|群|现有|之前|刚才|上面|前面|以上|这些|这段|历史|最近|已有|当前|的|里)*$/u;

function compact(text: string): string {
  return normalizeHistoryPeriod(text.normalize("NFKC").replace(/\s+/gu, "")).replace(/[?!。~，,]+$/u, "");
}

/** A request to use this group's transcript is distinct from a request for an overview. */
export function historyIntent(text: string): "question" | "reconsider" | undefined {
  const clean = compact(text);
  if (!clean || clean.length > 1500 || clean.startsWith("#") || hasInlineSummaryContent(text) ||
      /^(?:他说|她说|有人说|转述|请翻译|翻译|教程|如何使用|(?:你|会仙)?(?:支持|会|可以|能不能|能)(?:结合|根据|查).{0,10}(?:记录|群聊)(?:吗|么|嘛)?$)|(?:不用|别|不要|无需|不必|不想|禁止)(?:再|去|你)?(?:结合|根据|参考|查|翻|看|用)|(?:生成|绘制|画|制作|做个|做一张).{0,14}(?:图|海报|网页)/u.test(clean)) return;
  if (quoteCount(clean) && (record.test(clean) || /群里|本群|群友|群内/u.test(clean))) return "question";
  const simple = clean.replace(period, "");
  const matched = record.exec(simple);
  if (!matched) return;
  const prefix = simple.slice(0, matched.index);
  if (!instruction.test(prefix) && !/(?:根据|结合|参考|依据).{0,15}$/u.test(prefix)) return;
  if (/^(?:退出|导出|导入|恢复|迁移|备份|删除|清空|加密|截图|怎么(?:导出|恢复|删除|备份|打开))/u.test(simple.slice(matched.index + matched[0].length))) return;
  const rest = simple.slice(0, matched.index).replace(instruction, "") + simple.slice(matched.index + matched[0].length);
  if (/^(?:[,、:]|一下|帮我|看看|总结|分析|群里|大家|本群|都|主要)*(?:聊了|说了)(?:些什么|些啥|什么|啥)$|(?:群聊|聊天|每日)?(?:日报|发言榜|排行榜)$/u.test(rest)) return;
  const body = rest.replace(/我需要|我想让|会仙|你|请|帮我|给我|麻烦|能不能|能否|可以|再|重新|一下|下|来|中|里|的|一遍|一次|刚才那个|刚才|上个|上一问|上一个|这个|问题|[,、:]|回答我|回答|分析|判断|推算|计算|算|答|说|想想|试试|看|吧|吗|呢|嘛|呀/gu, "");
  if (!body) return "reconsider";
  if (/^(?:请|你|帮我|给我|麻烦|群里|本群|的|做个|做|一份|一下|下|[,、:]|总结|概括|汇总|分析|回顾|归纳|群聊|聊天|消息|内容|话题|大家|吧|呢|吗)+$/u.test(rest)) return;
  return "question";
}

export function quoteCount(text: string): number {
  const q = compact(text);
  if (!/金句|经典语录|名场面语录|最(?!近|后|新|早|多|少).{1,12}(?:句|发言|语录|说的|言论|消息|笑话)|谁说的?话最|谁的发言最|(?:变态|逆天|离谱|抽象|搞笑|经典)语录/u.test(q)) return 0;
  const n = q.match(/(\d+|[一二两三四五六七八九十])(?:句|条)/u)?.[1];
  if (!n) return /语录|几句|几条|哪些/u.test(q) ? 3 : 1;
  return Math.min(10, /^\d+$/u.test(n) ? Math.max(1, Number(n)) : "一二三四五六七八九十".indexOf(n.replace("两","二")) + 1);
}

export function historyPeriodOnly(text: string): string | undefined {
  const clean = compact(text).replace(/^(?:就|只|仅)?(?:看|查|算|按|用|限|分析)?/u, "").replace(/(?:的)?(?:聊天记录|群聊记录|聊天|消息)?(?:呢|吧|就行)?$/u, "");
  return clean && clean.match(period)?.[0] === clean ? clean : undefined;
}

export function historyPeriod(question: string): string | undefined {
  // A time in the event ("今晚几点上线") is not a filter on when evidence was sent.
  const text = compact(question);
  const source = record.exec(text);
  const after = source ? text.slice(source.index + source[0].length) : "";
  const trailing = after.match(period);
  return (source ? text.slice(0, source.index).match(period)?.[0] : text.match(period)?.[0]) ??
    (trailing && (/^(?:今天|今日|昨天|昨日|大?前天|昨晚|今早|最近|过去|近)/u.test(trailing[0]) ||
      /^(?:[,、:]|只看|只查|就看|限)*$/u.test(after.slice(0, trailing.index))) ? trailing[0] : undefined);
}

export function historyWindow(question: string, nowMs: number, override?: string) {
  const now = new Date(nowMs);
  const earliest = nowMs - 7 * 86400000 + 1;
  const range = override ?? historyPeriod(question);
  const request = range && parseChatSummaryRequest("总结" + range + "聊天", now);
  if (!request) return { start: earliest, end: nowMs, preferToday: true, label: "优先今天，今天不足时参考近七天" };
  const start = request.relativeDurationMinutes
    ? nowMs - request.relativeDurationMinutes * 60000
    : beijingDayStart(now, request.startDayOffset ?? request.dayOffset).getTime() + request.startMinute * 60000;
  const end = request.relativeDurationMinutes ? nowMs :
    beijingDayStart(now, request.endDayOffset ?? request.dayOffset).getTime() + (request.endMinute + 1) * 60000 - 1;
  return { start: Math.max(start, earliest), end: Math.min(end, nowMs), label: request.label + (start < earliest - 1 ? "（仅有近七天）" : "") };
}
