import type { GroupBotConfig, NapcatGroupMember } from "../types.js";
import { beijingClock, beijingDateKey } from "../utils/beijing-calendar.js";
import { normalizeDailyReportTopUserCount } from "../utils/daily-report-config.js";
import type { DailyReportMessageRecord } from "./daily-report-store.js";
import type { V3ChatRankingDayCount, V3ChatRankingDays } from "./v3-state-repository.js";
import { chatRankingRange, MAX_CHAT_RANKING_DAYS, type ChatRankingPeriod, type ChatRankingTotalScope } from "../utils/chat-ranking-request.js";

export interface ChatRankingEntry {
  rank: number;
  userId: string;
  userName: string;
  messageCount: number;
}
export interface ChatRankingSnapshot {
  groupId: string;
  dayKey: string;
  asOf: string;
  topCount: number;
  totalMessages: number;
  participantCount: number;
  entries: ChatRankingEntry[];
  self: { rank?: number; messageCount: number };
  sampleSize: number;
  topics: Array<{ name: string; count: number }>;
  periodLabel?: string;
  rangeStart?: string;
  rangeEnd?: string;
  hourlyActivity?: Array<{ label: string; count: number }>;
}

// Distinct rule matches determine one primary topic. This fixed order breaks
// ties; broad workplace vocabulary must not override a specific AI/game topic.
const TOPIC_RULES: Array<{ name: string; rules: RegExp[] }> = [
  { name: "AI 与模型", rules: [/\b(?:ai|gpt\w*|chatgpt|claude|gemini|deepseek|codex|token|llm|agent)\b/iu, /人工智能|大模型|豆包|通义|千问|模型额度|提示词|生图/u] },
  { name: "技术编程", rules: [/代码|编程|前端|后端|全栈|架构|数据库|服务器|开源|程序员/u, /\b(?:javascript|typescript|python|java|rust|linux|sql|github|docker|api)\b/iu] },
  { name: "游戏", rules: [/游戏|打野|段位|副本|王者|原神|崩铁|星铁|鸣潮|英雄联盟|抽卡|排位|开黑/u, /\b(?:steam|lol|dota|cs2)\b/iu] },
  { name: "影视动漫", rules: [/电影|电视剧|动漫|动画|番剧|追剧|演员|导演|漫画/u] },
  { name: "赛事运动", rules: [/比赛|决赛|晋级|比分|足球|篮球|羽毛球|乒乓球|跑步|健身/u] },
  { name: "投资理财", rules: [/股票|基金|理财|投资|股市|涨停|跌停|比特币|加密货币/u] },
  { name: "学习考试", rules: [/学习|考试|作业|考研|证书|上课|复习|论文|高考/u] },
  { name: "工作", rules: [/工作|上班|加班|辞职|离职|跳槽|裁员|降薪|岗位|面试|工资|开会|摸鱼/u] },
  { name: "饮食", rules: [/吃饭|午饭|晚饭|早饭|早餐|外卖|火锅|奶茶|咖啡|午餐|晚餐/u] },
  { name: "天气", rules: [/天气|下雨|台风|降温|升温|气温|暴雨|下雪/u] },
  { name: "日常闲聊", rules: [/哈哈|笑死|早安|晚安|你好|晚上好|下午好|中午好|早上好|周末|放假/u] },
];

export function classifyChatTopic(text: string): string {
  const clean = text.replace(/\[CQ:[^\]]*\]|https?:\/\/\S+|[@＠][^\s，,。！？!；;、:：]+/gu, " ").trim();
  if (/^\[图片消息\]$/u.test(clean)) return "图片／表情";
  let best = "其他", score = 0;
  for (const topic of TOPIC_RULES) {
    const next = topic.rules.filter(rule => rule.test(clean)).length;
    if (next > score) { best = topic.name; score = next; }
  }
  return best;
}

export function buildChatRankingSnapshot(args: {
  group: GroupBotConfig;
  messages: DailyReportMessageRecord[];
  userId: string;
  now: Date;
  members?: readonly NapcatGroupMember[];
  period?: ChatRankingPeriod;
}): ChatRankingSnapshot {
  const { start, end, label } = chatRankingRange(args.period ?? "today", args.now);
  const messages = args.messages.filter(m => m.groupId === args.group.groupId && m.text.trim() &&
    Date.parse(m.timestamp) >= start && Date.parse(m.timestamp) < end)
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const names = new Map<string, string>();
  // Keep the scheduled report's explicit identity and nickname resolution.
  for (const member of args.members ?? []) if (member.nickname?.trim()) names.set(String(member.user_id), member.nickname.trim());
  for (const identity of args.group.manualIdentities ?? []) {
    const name = identity.names[0]?.trim();
    if (name) for (const id of identity.userIds) names.set(id, name);
  }
  const counts = new Map<string, { userId: string; userName: string; messageCount: number; latestTimestamp: string }>();
  for (const message of messages) {
    const entry = counts.get(message.userId);
    if (!entry) counts.set(message.userId, { userId: message.userId, userName: message.userName, messageCount: 1, latestTimestamp: message.timestamp });
    else {
      entry.messageCount++;
      const incoming = message.userName.trim(), current = entry.userName.trim();
      if (incoming && (current === message.userId || incoming !== message.userId && incoming.length >= current.length)) entry.userName = incoming;
      entry.latestTimestamp = message.timestamp;
    }
  }
  const all = [...counts.values()].sort((a, b) => b.messageCount - a.messageCount || b.latestTimestamp.localeCompare(a.latestTimestamp))
    .map((entry, index) => ({ rank: index + 1, userId: entry.userId, userName: names.get(entry.userId) ?? entry.userName, messageCount: entry.messageCount }));
  const topCount = normalizeDailyReportTopUserCount(args.group.dailyReportTopUserCount);
  const self = all.find(entry => entry.userId === args.userId);
  const sampleSize = Math.min(messages.length, 60);
  const topicCounts = new Map<string, number>();
  for (let index = 0; index < sampleSize; index++) {
    const message = messages[Math.round(index * (messages.length - 1) / Math.max(1, sampleSize - 1))]!;
    const topic = classifyChatTopic(message.text);
    topicCounts.set(topic, (topicCounts.get(topic) ?? 0) + 1);
  }
  const rankedTopics = [...topicCounts].filter(([name]) => name !== "其他").sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "zh-Hans-CN"));
  const topics = rankedTopics.slice(0, 6).map(([name, count]) => ({ name, count }));
  const others = (topicCounts.get("其他") ?? 0) + rankedTopics.slice(6).reduce((sum, [, count]) => sum + count, 0);
  if (others) topics.push({ name: "其他", count: others });
  const firstHour = Math.floor(start / 3600000) * 3600000;
  const hourlyActivity = Array.from({ length: Math.min(24, Math.floor((end - 1 - firstHour) / 3600000) + 1) }, (_, i) => ({ label: beijingClock(new Date(firstHour + i * 3600000)), count: 0 }));
  for (const message of messages) hourlyActivity[Math.floor((Date.parse(message.timestamp) - firstHour) / 3600000)]!.count++;
  return { groupId: args.group.groupId, dayKey: beijingDateKey(new Date(start)), asOf: args.now.toISOString(), topCount,
    periodLabel: label, rangeStart: new Date(start).toISOString(), rangeEnd: new Date(end - 1).toISOString(), hourlyActivity,
    totalMessages: messages.length, participantCount: all.length, entries: all.slice(0, topCount),
    self: self ? { rank: self.rank, messageCount: self.messageCount } : { messageCount: 0 }, sampleSize, topics };
}

export function chatRankingText(snapshot: ChatRankingSnapshot): string {
  const label = snapshot.periodLabel ?? "今日";
  return [`【本群${label}发言榜】${snapshot.dayKey}`, `${label === "今日" ? "截至" : "查询于 " + beijingDateKey(new Date(snapshot.asOf))} ${beijingClock(new Date(snapshot.asOf))}（北京时间）`,
    ...(snapshot.rangeStart && snapshot.rangeEnd ? [`统计范围：${beijingDateKey(new Date(snapshot.rangeStart))} ${beijingClock(new Date(snapshot.rangeStart))}—${beijingDateKey(new Date(snapshot.rangeEnd))} ${beijingClock(new Date(snapshot.rangeEnd))}`] : []),
    `${label}消息 ${snapshot.totalMessages} 条`, `活跃人数 ${snapshot.participantCount} 人`, `发言 TOP${snapshot.topCount}`,
    ...(snapshot.entries.length ? snapshot.entries.map(entry => {
      const name = entry.userName.trim(), label = name && name !== entry.userId ? `${name}（${entry.userId}）` : entry.userId;
      return `${entry.rank}. ${label} ${entry.messageCount} 条`;
    }) : ["该时段暂无可统计的聊天记录"]),
    snapshot.self.rank ? `你${label}发言 ${snapshot.self.messageCount} 条，排名第 ${snapshot.self.rank}。` : "你在该时段暂无已收录发言（本次查询不计入）。",
  ].join("\n");
}

function compareMessageCounts(a: V3ChatRankingDayCount, b: V3ChatRankingDayCount): number {
  return b.message_count - a.message_count || b.latest_at - a.latest_at || a.user_id.localeCompare(b.user_id, "en");
}

export function chatRankingDaysText(args: {
  group: GroupBotConfig;
  userId: string;
  days: number;
  range: V3ChatRankingDays;
  scope?: ChatRankingTotalScope;
  members?: readonly NapcatGroupMember[];
}): string {
  const { group, userId, days, range, scope, members } = args;
  const title = scope === "all" ? "可查" : `近${days}天`;
  const lines = [
    `【本群${title}发言总榜】`,
  ];
  if (scope === "capped") lines.push(`你请求的范围超过 ${MAX_CHAT_RANKING_DAYS} 个完整日，已按留存上限查询。`);
  if (scope) {
    if (range.coveredStart) lines.push(`实际统计 ${range.coveredStart} 至 ${range.endDay}（北京时间，统计到昨天）`);
  } else {
    lines.push(`请求范围 ${range.requestedStart} 至 ${range.endDay}（北京时间）`);
    if (range.coveredStart && range.coveredStart !== range.requestedStart) {
      lines.push(`实际统计 ${range.coveredStart} 至 ${range.endDay}（更早的完整日记录不足）`);
    }
  }
  if (!range.coveredStart) return [...lines, "这段时间暂无可统计的完整日记录。"].join("\n");

  const names = new Map<string, string>();
  for (const member of members ?? []) {
    const name = member.nickname?.trim() || member.card?.trim();
    if (name) names.set(String(member.user_id), name);
  }
  for (const identity of group.manualIdentities ?? []) {
    const name = identity.names[0]?.trim();
    if (name) for (const id of identity.userIds) names.set(id, name);
  }
  const daily = new Map<string, V3ChatRankingDayCount[]>();
  const totals = new Map<string, V3ChatRankingDayCount>();
  let messageCount = 0;
  for (const row of range.counts) {
    const day = daily.get(row.day_key) ?? [];
    day.push(row);
    daily.set(row.day_key, day);
    const total = totals.get(row.user_id);
    if (total) {
      total.message_count += row.message_count;
      total.latest_at = Math.max(total.latest_at, row.latest_at);
    } else {
      totals.set(row.user_id, { ...row });
    }
    messageCount += row.message_count;
  }
  const podium = [0, 0, 0];
  for (const day of daily.values()) {
    day.sort(compareMessageCounts).slice(0, 3).forEach((row, index) => {
      if (row.user_id === userId) podium[index] = podium[index]! + 1;
    });
  }
  const ranked = [...totals.values()].sort(compareMessageCounts);
  const topCount = normalizeDailyReportTopUserCount(group.dailyReportTopUserCount);
  lines.push(`本群发言 ${messageCount} 条，${ranked.length} 人参与`);
  if (ranked.length) {
    lines.push(`发言 TOP${topCount}`);
    ranked.slice(0, topCount).forEach((row, index) => {
      const name = names.get(row.user_id)?.replace(/[\r\n]+/gu, " ");
      const label = name && name !== row.user_id ? `${name}（${row.user_id}）` : row.user_id;
      lines.push(`${index + 1}. ${label} ${row.message_count} 条`);
    });
  }
  const selfIndex = ranked.findIndex(row => row.user_id === userId);
  lines.push(selfIndex >= 0 ? `你共发言 ${ranked[selfIndex]!.message_count} 条，总排名第 ${selfIndex + 1}。` : "你在统计范围内发言 0 条，暂无名次。");
  lines.push(`你的每日前三　第一 ${podium[0]} 次，第二 ${podium[1]} 次，第三 ${podium[2]} 次。`);
  return lines.join("\n");
}
