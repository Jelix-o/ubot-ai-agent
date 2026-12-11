import type { NapcatGroupMessageEvent } from "../types.js";
import { formatXPostTranslation, normalizeXHandle, readTwitterApisTweet, translateXPost, type XPost } from "./x-post-relay.js";

const CACHE_TTL_MS = 60_000;
const MAX_CACHE_ENTRIES = 256;
const MAX_PAGES = 3;
const PUBLISHED_TIME = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

export const X_POST_ACCOUNT_PROMPT = "请引用这条消息，发一下 X 的 @用户名或主页链接，我来查最新原创帖。";

export type XPostLookupRequest =
  | { kind: "lookup"; account: string }
  | { kind: "clarify" }
  | { kind: "supplement"; account: string; replyId: string };

function readXAccount(text: string): string | undefined {
  if (/^tibo$/i.test(text)) return "thsottiaux";
  const handle = /^(@[a-z0-9_]{1,15})$/i.exec(text)?.[1] ??
    /^(?:https?:\/\/)?(?:www\.)?(?:x\.com|twitter\.com)\/([a-z0-9_]{1,15})\/?(?:\?[^\s]*)?$/i.exec(text)?.[1];
  return normalizeXHandle(handle);
}

export function parseXPostLookup(message: NapcatGroupMessageEvent["message"], botQq: string): XPostLookupRequest | undefined {
  if (!Array.isArray(message) || !message.length) return;
  let mentioned = false;
  let replyId: string | undefined;
  const text: string[] = [];
  for (const segment of message) {
    if (typeof segment === "string") return;
    if (segment.type === "at" && String(segment.data?.qq) === botQq) {
      mentioned = true;
    } else if (segment.type === "reply" && !replyId && segment.data?.id) {
      replyId = String(segment.data.id);
    } else if (segment.type === "text") {
      text.push(segment.data?.text ?? "");
    } else {
      return;
    }
  }
  const input = text.join("").trim();
  if (input.length > 240) return;
  const command = input.replace(/[？?。！!]+$/u, "").trim();
  const suppliedAccount = replyId && readXAccount(command);
  if (replyId && suppliedAccount) return { kind: "supplement", account: suppliedAccount, replyId };
  if (!mentioned) return;

  const question = command.replace(/(?:吗|么|吧)$/u, "").trimEnd();
  const intent = /^(?:(?<verb>(?:请|能不能|可不可以|可以|能)?\s*(?:帮我\s*)?(?:查找|查询|查|看看|看|搜)\s*(?:一下\s*)?))?(?<target>.*?)\s*(?:的\s*)?最新\s*(?:原创\s*)?(?:推文|帖子|帖)(?:\s*(?:是什么|发了什么|说了什么))?$/iu.exec(question);
  if (!intent?.groups) return;
  const target = intent.groups.target?.trim() ?? "";
  const account = readXAccount(target);
  if (account) return { kind: "lookup", account };
  if (intent.groups.verb && (!target || /^[\p{L}\p{N}_ .-]{1,32}$/u.test(target))) return { kind: "clarify" };
}

interface DatedPost extends XPost {
  publishedAt: number;
}

type LookupResult =
  | { text: string; cacheable: boolean }
  | { error: string };

export class XPostLookupService {
  private readonly cache = new Map<string, { text: string; expiresAt: number }>();
  private readonly pending = new Map<string, Promise<string>>();

  constructor(
    private readonly apiKey: string,
    private readonly translate: Parameters<typeof translateXPost>[1],
    private readonly request = fetch,
    private readonly now = Date.now,
  ) {}

  async lookup(account: string): Promise<string> {
    const cached = this.cache.get(account);
    if (cached && cached.expiresAt > this.now()) return cached.text;
    const existing = this.pending.get(account);
    if (existing) return existing;
    const task = this.readLatest(account).then(result => {
      if ("error" in result) return result.error;
      if (result.cacheable) {
        this.cache.delete(account);
        if (this.cache.size >= MAX_CACHE_ENTRIES) this.cache.delete(this.cache.keys().next().value!);
        this.cache.set(account, { text: result.text, expiresAt: this.now() + CACHE_TTL_MS });
      }
      return result.text;
    }).finally(() => { this.pending.delete(account); });
    this.pending.set(account, task);
    return task;
  }

  private async readLatest(account: string): Promise<LookupResult> {
    let latest: DatedPost | undefined;
    let cursor: string | undefined;
    const seenCursors = new Set<string>();
    const signal = AbortSignal.timeout(8_000);
    try {
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const url = new URL("https://api.twitterapis.com/twitter/user/tweets");
        url.searchParams.set("username", account);
        url.searchParams.set("compact", "1");
        if (cursor) url.searchParams.set("cursor", cursor);
        const response = await this.request(url, {
          headers: { Authorization: "Bearer " + this.apiKey },
          redirect: "error",
          signal,
        });
        if (response.status === 403 || response.status === 404) return { error: "无法读取 @" + account + " 的公开推文。" };
        if (response.status === 402) return { error: "X 查帖额度已用完，请联系管理员。" };
        if (response.status === 429) return { error: "X 查询暂时限流，请稍后再试。" };
        if (!response.ok) throw new Error("x_timeline_failed");
        const data = await response.json() as { tweets?: unknown; next_cursor?: unknown };
        if (!Array.isArray(data?.tweets)) throw new Error("invalid_x_timeline");
        let oldest = Number.POSITIVE_INFINITY;
        for (const tweet of data.tweets) {
          const publishedAt = typeof tweet?.created_at === "string" ? Date.parse(tweet.created_at) : NaN;
          if (!Number.isFinite(publishedAt)) continue;
          oldest = Math.min(oldest, publishedAt);
          const post = readTwitterApisTweet(tweet, account);
          if (post?.type !== "original") continue;
          if (!latest || publishedAt > latest.publishedAt ||
              (publishedAt === latest.publishedAt && BigInt(post.id) > BigInt(latest.id))) {
            latest = { ...post, publishedAt };
          }
        }
        // A pinned original older than the entire timeline page must not
        // stop us from looking for more recent originals on the next page.
        cursor = typeof data.next_cursor === "string" ? data.next_cursor : undefined;
        if (!cursor || seenCursors.has(cursor) || !data.tweets.length || (latest && latest.publishedAt > oldest)) break;
        seenCursors.add(cursor);
      }
    } catch {
      return { error: "X 查询暂时不可用，请稍后再试。" };
    }

    if (!latest) return { text: "近期推文里没有找到 @" + account + " 的原创帖。", cacheable: true };
    let translation = "";
    try {
      translation = await translateXPost(latest.text, this.translate);
    } catch {
      // The link remains useful when the translator is unavailable.
    }
    return {
      text: [
        "@" + account + " 最新原创帖",
        "北京时间 " + PUBLISHED_TIME.format(latest.publishedAt),
        formatXPostTranslation(translation, Boolean(latest.text)),
        "https://x.com/" + account + "/status/" + latest.id,
      ].filter(Boolean).join("\n"),
      cacheable: Boolean(translation) || !latest.text,
    };
  }
}
