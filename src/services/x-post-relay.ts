import { createHmac, timingSafeEqual } from "node:crypto";
import type { SharedDb } from "../shared/sqlite.js";
import type { GroupBotConfig } from "../types.js";

export const X_POST_OUTBOX_KIND = "x_original_post";
const SIGNATURE_WINDOW_SECONDS = 300;
// TwitterAPIs can replay deliveries up to seven days after failure.
const DEDUP_RETENTION_MS = 8 * 24 * 60 * 60 * 1000;
const POST_TYPE_FLAGS = ["is_reply", "is_quote", "is_retweet"] as const;

export function normalizeXHandle(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const handle = value.trim().replace(/^@/, "");
  return /^[a-z0-9_]{1,15}$/i.test(handle) ? handle.toLowerCase() : undefined;
}

export function verifyTwitterApisSignature(
  secret: string,
  header: string,
  body: Buffer,
  now = Date.now(),
): boolean {
  const entries = header.split(",").map(item => item.trim());
  const timestamps = entries.filter(item => item.startsWith("t="));
  const signatures = entries.filter(item => item.startsWith("v1="));
  if (timestamps.length !== 1 || signatures.length !== 1) return false;
  const timestamp = timestamps[0].slice(2);
  const signature = signatures[0].slice(3);
  if (!/^\d{1,12}$/.test(timestamp) || !/^[\da-f]{64}$/i.test(signature) ||
    Math.abs(now / 1000 - Number(timestamp)) > SIGNATURE_WINDOW_SECONDS) {
    return false;
  }
  const expected = createHmac("sha256", secret).update(timestamp + ".").update(body).digest();
  return timingSafeEqual(expected, Buffer.from(signature, "hex"));
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export interface XOriginalPost {
  author: string;
  id: string;
  text: string;
}

export function readTwitterApisOriginalPost(event: Record<string, unknown>, account: string): XOriginalPost | undefined {
  if (event.event !== "tweet.created" || normalizeXHandle(event.handle) !== account) return undefined;
  const tweet = asRecord(event.tweet);
  if (!tweet || normalizeXHandle(asRecord(tweet.author)?.username) !== account ||
    typeof tweet.id !== "string" || !/^[1-9]\d{0,19}$/.test(tweet.id) ||
    !POST_TYPE_FLAGS.every(flag => tweet[flag] === false)) {
    return undefined;
  }
  if (tweet.in_reply_to_status_id || tweet.quoted_tweet || tweet.retweeted_tweet) return undefined;
  return {
    author: account,
    id: tweet.id,
    text: typeof tweet.text === "string" ? tweet.text.trim().slice(0, 2000) : "",
  };
}

export function groupReceivesXPosts(group: GroupBotConfig, author: string): boolean {
  return group.enabled !== false && group.botMuted !== true && group.xPostSubscription === author;
}

export function enqueueXPost(
  db: SharedDb,
  groups: GroupBotConfig[],
  post: XOriginalPost,
  now = Date.now(),
): { queued: number; duplicate?: true } {
  const text = [
    "@" + post.author + " 发布了 X 原创帖",
    post.text.replace(/&/g, "&amp;").replace(/\[/g, "&#91;").replace(/\]/g, "&#93;"),
    "https://x.com/" + post.author + "/status/" + post.id,
  ].filter(Boolean).join("\n");
  return db.withImmediateTransaction(() => {
    db.db.prepare("DELETE FROM x_post_events WHERE received_at < ?").run(now - DEDUP_RETENTION_MS);
    const accepted = db.db.prepare(
      "INSERT INTO x_post_events (tweet_id, received_at) VALUES (?, ?) ON CONFLICT(tweet_id) DO NOTHING",
    ).run(post.id, now);
    if (!accepted.changes) return { queued: 0, duplicate: true };
    const bindAuthor = db.db.prepare("INSERT INTO x_post_outbox (outbox_id, author) VALUES (?, ?)");
    const groupIds = new Set(groups.filter(group => groupReceivesXPosts(group, post.author)).map(group => group.groupId));
    for (const groupId of groupIds) {
      bindAuthor.run(db.enqueueOutbox(groupId, null, text, X_POST_OUTBOX_KIND), post.author);
    }
    return { queued: groupIds.size };
  });
}
