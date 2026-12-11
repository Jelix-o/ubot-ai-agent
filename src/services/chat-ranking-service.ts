import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { MessageTransport } from "../bot.js";
import { logWarn } from "../logger.js";
import type { OutboxRow } from "../shared/sqlite.js";
import type { GroupBotConfig, NapcatGroupMember } from "../types.js";
import { beijingDateKey } from "../utils/beijing-calendar.js";
import { chatRankingRange, isChatRankingDayCount, type ChatRankingPeriod, type ChatRankingTotalScope } from "../utils/chat-ranking-request.js";
import { normalizeCommandPermission, permissionAtLeast } from "./command-permissions.js";
import { V3CapabilityPolicyService } from "./capability-policy-service.js";
import type { DailyReportStore } from "./daily-report-store.js";
import { renderChatRanking } from "./chat-ranking-renderer.js";
import { buildChatRankingSnapshot, chatRankingDaysText, chatRankingText, type ChatRankingSnapshot } from "./chat-ranking-statistics.js";
import { QqAdminAuthorizationService } from "./qq-admin-authorization-service.js";
import type { V3StateRepository } from "./v3-state-repository.js";

export const CHAT_RANKING_DOCUMENT = "chat-ranking";
export const CHAT_RANKING_TTL_MS = 10 * 60_000;
const RETENTION_MS = 24 * 60 * 60_000;
const RANKING_FOLLOW_UP_MS = 120_000;
const MAX_BYTES = 10 * 1024 * 1024;
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
type RankingDocument = {
  id: string;
  groupId: string;
  userId: string;
  sourceMessageId: string;
  createdAt: number;
  renderFailed?: boolean;
  textOutboxId?: number;
  imageOutboxId?: number;
} & ({ snapshot: ChatRankingSnapshot; rangeText?: never } | { rangeText: string; snapshot?: never });
export interface ChatRankingInput {
  group: GroupBotConfig;
  userId: string;
  sourceMessageId: string;
  members?: readonly NapcatGroupMember[];
  now?: Date;
  period?: ChatRankingPeriod;
  days?: number;
  scope?: ChatRankingTotalScope;
}

export class ChatRankingService {
  constructor(
    private readonly store: Pick<DailyReportStore, "getSummaryMessages">,
    private readonly root: string,
    private readonly repo?: V3StateRepository,
    private readonly renderer: (snapshot: ChatRankingSnapshot) => Promise<Buffer> = renderChatRanking,
  ) {}

  isRolloutEnabled(groupId: string): boolean {
    const rollout = this.repo?.getDocument<{ allowedGroupIds: string[] } | null>("chat-ranking-rollout", "default", null);
    return !rollout || Array.isArray(rollout.allowedGroupIds) && rollout.allowedGroupIds.includes(groupId);
  }

  hasRecentDeliveredRanking(request: Pick<RankingDocument, "groupId" | "userId" | "sourceMessageId">, replyId?: string): boolean {
    const db = this.repo?.sharedDb.db;
    if (!db) return false;
    return Boolean(db.prepare(
      `SELECT 1
       FROM messages current
       JOIN v3_state_documents d ON d.document_type = 'chat-ranking'
         AND d.updated_at >= current.created_at - ?
         AND json_extract(d.document_json, '$.groupId') = current.group_id
         AND json_extract(d.document_json, '$.userId') = current.user_id
       JOIN messages previous ON previous.group_id = current.group_id
         AND previous.user_id = current.user_id
         AND previous.msg_id = json_extract(d.document_json, '$.sourceMessageId')
         AND previous.id < current.id
       JOIN outbox o ON o.group_id = current.group_id AND o.status = 'sent'
         AND o.sent_at BETWEEN current.created_at - ? AND current.created_at
         AND (o.id = json_extract(d.document_json, '$.textOutboxId')
           OR (? IS NOT NULL AND o.id = json_extract(d.document_json, '$.imageOutboxId')))
       WHERE current.group_id = ? AND current.user_id = ? AND current.msg_id = ?
         AND o.platform_message_id IS NOT NULL AND (? IS NULL OR o.platform_message_id = ?)
         AND NOT EXISTS (SELECT 1 FROM retracted r WHERE r.msg_key IN (
           current.group_id || ':' || current.msg_id, previous.group_id || ':' || previous.msg_id, o.group_id || ':' || o.platform_message_id
         ))
         AND (? IS NOT NULL OR NOT EXISTS (
           SELECT 1 FROM messages newer
           WHERE newer.group_id = current.group_id AND newer.user_id = current.user_id
             AND newer.created_at BETWEEN previous.created_at AND current.created_at
             AND newer.id > previous.id AND newer.id < current.id
             AND (newer.has_at_bot = 1 OR EXISTS (
               SELECT 1 FROM bot_messages b WHERE b.group_id = newer.group_id AND b.msg_id = newer.reply_to
             ))
         ))
       LIMIT 1`,
    ).get(RANKING_FOLLOW_UP_MS, RANKING_FOLLOW_UP_MS, replyId ?? null,
      request.groupId, request.userId, request.sourceMessageId, replyId ?? null, replyId ?? null, replyId ?? null));
  }

  private allowed(doc: Pick<RankingDocument, "groupId" | "userId" | "sourceMessageId">): boolean {
    if (!this.repo) return true;
    const group = this.repo.getGroup(doc.groupId);
    if (!group || group.enabled === false || group.blacklistedUserIds?.includes(doc.userId) || !this.isRolloutEnabled(doc.groupId) ||
        !new V3CapabilityPolicyService(this.repo).isEnabled("daily_reports")) return false;
    const source = this.repo.sharedDb.db.prepare("SELECT sender_role FROM messages WHERE group_id=? AND user_id=? AND msg_id=? AND is_bot_msg=0")
      .get(doc.groupId, doc.userId, doc.sourceMessageId) as { sender_role: string | null } | undefined;
    if (!source || this.repo.sharedDb.isRetracted(doc.groupId, doc.sourceMessageId)) return false;
    const command = this.repo.getSystemSettings()?.commands?.find(c => c.id === "chat_ranking");
    if (command?.enabled === false) return false;
    const principal = new QqAdminAuthorizationService(this.repo.sharedDb).resolve(doc.userId, doc.groupId);
    const role = principal?.role === "super_admin" ? "super_admin" : principal || source.sender_role === "owner" || source.sender_role === "admin" ? "group_admin" : "member";
    return permissionAtLeast(role, normalizeCommandPermission("chat_ranking", command?.permission));
  }

  async send(input: ChatRankingInput, transport: MessageTransport): Promise<void> {
    const now = input.now ?? new Date();
    const id = createHash("sha256").update(JSON.stringify([input.group.groupId, input.sourceMessageId])).digest("hex");
    let doc = this.repo?.getDocument<RankingDocument | null>(CHAT_RANKING_DOCUMENT, id, null);
    if (doc?.textOutboxId) return;
    if (!doc) {
      const delivery = { id, groupId: input.group.groupId, userId: input.userId, sourceMessageId: input.sourceMessageId, createdAt: now.getTime() };
      if (!this.allowed(delivery)) return;
      let initial: RankingDocument;
      if (input.days !== undefined) {
        if (!this.repo || !isChatRankingDayCount(input.days)) throw new Error("chat_ranking_days_unavailable");
        const range = this.repo.getChatRankingDays(input.group.groupId, input.days, now);
        initial = { ...delivery, rangeText: chatRankingDaysText({ ...input, days: input.days, range }) };
      } else {
        const range = chatRankingRange(input.period ?? "today", now);
        const days = [...new Set([beijingDateKey(new Date(range.start)), beijingDateKey(new Date(range.end - 1))])];
        const messages = (await Promise.all(days.map(day => this.store.getSummaryMessages(input.group.groupId, day, input.sourceMessageId)))).flat();
        initial = { ...delivery, snapshot: buildChatRankingSnapshot({ ...input, messages, now }) };
      }
      doc = this.repo ? this.repo.updateDocument<RankingDocument | null>(CHAT_RANKING_DOCUMENT, id, null, current => current ?? initial, now.getTime()) : initial;
    }
    if (!doc || doc.userId !== input.userId || doc.textOutboxId || Date.now() - doc.createdAt > CHAT_RANKING_TTL_MS) return;
    const imagePath = path.join(this.root, `${id}.png`);
    let renderFailed = false;
    if (doc.snapshot) {
      const temporary = `${imagePath}.tmp-${randomUUID()}`;
      try {
        const bytes = await this.renderer(doc.snapshot);
        if (bytes.length > MAX_BYTES || !bytes.subarray(0, 8).equals(PNG)) throw new Error("chat_ranking_invalid_png");
        await mkdir(this.root, { recursive: true });
        await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
        await rename(temporary, imagePath);
      } catch {
        renderFailed = true;
        logWarn("Chat ranking image render failed; preserving text result.");
      } finally {
        await rm(temporary, { force: true }).catch(() => undefined);
      }
    }
    if (!this.allowed(doc) || Date.now() - doc.createdAt > CHAT_RANKING_TTL_MS) return;
    if (!this.repo) {
      await transport.sendGroupMessage(doc.groupId, rankingDocumentText(doc, renderFailed));
      if (doc.snapshot && !renderFailed) await transport.sendGroupImage(doc.groupId, `base64://${(await readFile(imagePath)).toString("base64")}`);
      return;
    }
    const repo = this.repo;
    repo.runAtomically(() => {
      const current = repo.getDocument<RankingDocument | null>(CHAT_RANKING_DOCUMENT, id, null);
      if (!current || current.textOutboxId || !this.allowed(current)) return;
      const timing = { batchId: `chat-ranking:${id}`, delayBeforeMs: 0 };
      const textOutboxId = repo.sharedDb.enqueueOutbox(doc!.groupId, null, id, "chat_ranking_text", undefined, undefined, undefined, undefined, timing);
      const imageOutboxId = current.snapshot && !renderFailed
        ? repo.sharedDb.enqueueOutbox(current.groupId, null, id, "chat_ranking_image", undefined, undefined, undefined, undefined, timing) : undefined;
      repo.saveDocument(CHAT_RANKING_DOCUMENT, id, { ...current, renderFailed, textOutboxId, imageOutboxId });
    });
  }

  validate(row: Pick<OutboxRow, "id" | "text" | "group_id" | "kind">, now = Date.now()): RankingDocument {
    if (!/^[a-f0-9]{64}$/u.test(row.text) || !this.repo) throw new Error("chat_ranking_unavailable");
    const doc = this.repo.getDocument<RankingDocument | null>(CHAT_RANKING_DOCUMENT, row.text, null);
    if (!doc || doc.id !== row.text || doc.groupId !== row.group_id || !this.allowed(doc) ||
        (row.kind === "chat_ranking_text" ? doc.textOutboxId : row.kind === "chat_ranking_image" ? doc.imageOutboxId : undefined) !== row.id) throw new Error("chat_ranking_unavailable");
    if (!Number.isFinite(doc.createdAt) || now < doc.createdAt || now - doc.createdAt > CHAT_RANKING_TTL_MS) throw new Error("chat_ranking_expired");
    if (row.kind === "chat_ranking_image") {
      const text = this.repo.sharedDb.db.prepare("SELECT status,platform_message_id FROM outbox WHERE id=? AND group_id=?").get(doc.textOutboxId!, doc.groupId) as { status: string; platform_message_id: string | null } | undefined;
      if (text?.status !== "sent" || !text.platform_message_id) throw new Error("chat_ranking_text_unconfirmed");
    }
    return doc;
  }

  textFor(row: Pick<OutboxRow, "id" | "text" | "group_id" | "kind">, now = Date.now()): string {
    const doc = this.validate(row, now);
    return rankingDocumentText(doc, doc.renderFailed);
  }

  async imageFor(row: Pick<OutboxRow, "id" | "text" | "group_id" | "kind">, now = Date.now()): Promise<Buffer> {
    const doc = this.validate(row, now);
    const root = await realpath(this.root), file = path.join(root, `${doc.id}.png`);
    const metadata = await lstat(file);
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > MAX_BYTES || metadata.size < 8) throw new Error("chat_ranking_image_unavailable");
    const bytes = await readFile(file);
    if (bytes.length > MAX_BYTES || !bytes.subarray(0, 8).equals(PNG)) throw new Error("chat_ranking_image_unavailable");
    this.validate(row, Date.now());
    return bytes;
  }

  async cleanup(now = Date.now()): Promise<void> {
    const protectedIds = new Set<string>();
    for (const doc of this.repo?.listDocuments<RankingDocument>(CHAT_RANKING_DOCUMENT) ?? []) {
      if (now - doc.value.createdAt <= RETENTION_MS) { protectedIds.add(doc.key); continue; }
      const db = this.repo!.sharedDb.db;
      db.prepare("UPDATE outbox SET status='cancelled',retry_after=NULL,updated_at=? WHERE text=? AND kind IN ('chat_ranking_text','chat_ranking_image') AND status IN ('pending','preparing','failed')").run(now, doc.key);
      if (db.prepare("SELECT 1 FROM outbox WHERE text=? AND kind IN ('chat_ranking_text','chat_ranking_image') AND status='sending'").get(doc.key)) protectedIds.add(doc.key);
      else this.repo!.deleteDocument(CHAT_RANKING_DOCUMENT, doc.key);
    }
    for (const file of await readdir(this.root).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return []; throw error; })) {
      const match = /^([a-f0-9]{64})\.png(?:\.tmp-[a-f0-9-]+)?$/u.exec(file);
      if (!match || protectedIds.has(match[1]!)) continue;
      const filePath = path.join(this.root, file), metadata = await lstat(filePath);
      if (metadata.isFile() && !metadata.isSymbolicLink() && now - metadata.mtimeMs > RETENTION_MS) await rm(filePath);
    }
  }
}

function rankingDocumentText(doc: RankingDocument, renderFailed?: boolean): string {
  if (!doc.snapshot) return doc.rangeText;
  return chatRankingText(doc.snapshot) + (renderFailed ? "\n图片暂时生成失败，已先发文字榜单。" : "");
}
