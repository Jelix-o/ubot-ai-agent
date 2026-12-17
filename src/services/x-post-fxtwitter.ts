import { logWarn } from "../logger.js";
import type { SharedDb } from "../shared/sqlite.js";
import type { GroupBotConfig } from "../types.js";
import { enqueueXPost, groupReceivesXPosts, normalizeXDisplayName, normalizeXHandle, readXPostSource, type XPost } from "./x-post-relay.js";

const API = "https://api.fxtwitter.com/2";
const TIBO_ARCHIVE = "https://www.codexreset-news.com/api/v1/tibo/history?limit=40";
const USER_AGENT = "UBot (+https://github.com/Jelix-o/ubot-ai-agent)";
const MAX_LOOKBACK_MS = 7 * 86_400_000;
const MAX_DETAILS_PER_POLL = 20;

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function postId(value: unknown): string | undefined {
  return typeof value === "string" && /^[1-9]\d{0,19}$/.test(value) ? value : undefined;
}

function ownedStatus(value: unknown, author: string) {
  const status = object(value);
  if (!status || status.type !== "status" || status.reposted_by !== null ||
      normalizeXHandle(object(status.author)?.screen_name) !== author) return undefined;
  const id = postId(status.id);
  const timestamp = typeof status.created_timestamp === "number" ? status.created_timestamp * 1000 : NaN;
  if (!id || !Number.isSafeInteger(timestamp)) return undefined;
  return { status, id, timestamp };
}

function readFxPost(status: Record<string, unknown>, author: string, id: string): XPost | undefined {
  const reply = object(status.replying_to);
  const quote = object(status.quote);
  if (!reply && status.replying_to !== null) return undefined;
  const relatedId = postId(reply ? reply.status : quote?.id);
  return {
    author,
    authorDisplayName: normalizeXDisplayName(object(status.author)?.name),
    id,
    text: typeof status.text === "string" ? status.text.trim().slice(0, 2000) : "",
    type: reply ? "reply" : quote ? "quote" : "original",
    relatedId,
    related: readXPostSource(reply ?? quote, relatedId),
  };
}

export class FxTwitterPostBackup {
  private retryAfter = 0;
  private archiveRetryAfter = 0;

  constructor(
    private readonly db: SharedDb,
    private readonly account: string,
    private readonly enabledAt: number,
    private readonly getGroups: () => Promise<GroupBotConfig[]>,
    private readonly request = fetch,
  ) {}

  async readRelated(id: string) {
    if (!postId(id) || Date.now() < this.retryAfter) return;
    const response = await this.read(API + "/status/" + id, AbortSignal.timeout(5_000));
    const status = object(object(response)?.status);
    if (status?.type !== "status" || status.reposted_by != null) return;
    return readXPostSource(status, id);
  }

  async poll(now = Date.now()): Promise<{ reads: number; queued: number }> {
    if (now < this.retryAfter || !(await this.getGroups()).some(group => groupReceivesXPosts(group, this.account))) {
      return { reads: 0, queued: 0 };
    }
    const signal = AbortSignal.timeout(25_000);
    const earliest = Math.max(this.enabledAt, now - MAX_LOOKBACK_MS);
    const timeline = API + "/profile/" + this.account + "/statuses";
    const responses = await Promise.allSettled([
      this.read(timeline + "?count=40", signal),
      this.read(timeline + "?count=40&with_replies=true", signal),
    ]);
    const candidates = new Map<string, number>();
    const addCandidate = (id: string, timestamp: number) => {
      if (timestamp >= earliest && timestamp <= now) candidates.set(id, timestamp);
    };
    let reads = 0;
    for (const response of responses) {
      if (response.status === "rejected") {
        logWarn("FxTwitter timeline read failed.", { error: String(response.reason) });
        continue;
      }
      const results = object(response.value)?.results;
      if (!Array.isArray(results)) continue;
      reads += 1;
      for (const value of results) {
        const candidate = ownedStatus(value, this.account);
        if (candidate) addCandidate(candidate.id, candidate.timestamp);
      }
    }
    if (reads < responses.length && this.account === "thsottiaux" && Date.now() >= this.archiveRetryAfter) {
      try {
        const archive = object(await this.read(TIBO_ARCHIVE, signal));
        if (archive?.available === true && Array.isArray(archive.items)) {
          reads += 1;
          for (const value of archive.items) {
            const item = object(value);
            const id = postId(item?.id);
            if (id && item?.url === "https://x.com/" + this.account + "/status/" + id && typeof item.published_at === "string") {
              addCandidate(id, Date.parse(item.published_at));
            }
          }
        }
      } catch (error) {
        logWarn("Codex Reset News archive read failed.", { error: String(error) });
      }
    }
    const known = this.db.db.prepare("SELECT 1 FROM x_post_events WHERE tweet_id = ?");
    const pending = [...candidates].filter(([id]) => !known.get(id))
      .sort(([, first], [, second]) => second - first).slice(0, MAX_DETAILS_PER_POLL).reverse();
    let queued = 0;
    for (const [id] of pending) {
      if (signal.aborted || Date.now() < this.retryAfter) break;
      try {
        // The timeline may include parent posts or omit the reply relationship.
        // Use the exact status for the post type and its original author.
        const response = await this.read(API + "/status/" + id, signal);
        const detail = ownedStatus(object(response)?.status, this.account);
        if (!detail || detail.id !== id || detail.timestamp < earliest || detail.timestamp > now) continue;
        const post = readFxPost(detail.status, this.account, id);
        if (post) queued += enqueueXPost(this.db, await this.getGroups(), post).queued;
      } catch (error) {
        logWarn("FxTwitter post read failed.", { id, error: String(error) });
      }
    }
    return { reads, queued };
  }

  private async read(url: string, signal: AbortSignal): Promise<unknown> {
    const response = await this.request(url, {
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    });
    if (response.status === 429) {
      const retryAfter = response.headers.get("Retry-After") ?? "";
      const delay = /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
      const until = Date.now() + Math.max(300_000, delay || 0);
      if (url === TIBO_ARCHIVE) this.archiveRetryAfter = Math.max(this.archiveRetryAfter, until);
      else this.retryAfter = Math.max(this.retryAfter, until);
    }
    if (!response.ok) throw new Error("HTTP " + response.status);
    return response.json();
  }
}
