import { validAskedFields, type AskedFields } from "./task-clarification.js";
import { randomUUID } from "node:crypto";
import type { SharedDb, IngressMessageRow } from "../shared/sqlite.js";
import { isImageCritiqueRequest } from "./member-evaluation-request.js";
import { REQUEST_ACTIONS, REQUEST_MISSING_FIELDS, requestMediaSourceRowIds, type RequestUnderstanding } from "./request-understanding.js";
import { X_POST_ACCOUNT_PROMPT } from "./x-post-lookup.js";

interface RouteRow { source_row_id: number; status: "classifying" | "classified" | "unavailable"; lease_token: string | null; lease_expires_at: number | null; result_json: string | null; error_code: string | null }
const PENDING_REQUEST_TTL_MS = 120_000;

export class RequestIntentRepository {
  constructor(private readonly shared: SharedDb) {}
  get(sourceRowId: number): { status: RouteRow["status"]; result?: RequestUnderstanding; errorCode?: string } | undefined {
    const row = this.shared.db.prepare("SELECT * FROM request_intent_routes WHERE source_row_id=?").get(sourceRowId) as unknown as RouteRow | undefined;
    if (!row) return;
    let result: RequestUnderstanding | undefined;
    try {
      const value = row.result_json ? JSON.parse(row.result_json) : undefined;
      if (value && (value.action !== "chat_history_qa" || value.modelId === "host") && REQUEST_ACTIONS.includes(value.action) && ["new", "follow_up", "supplement"].includes(value.relation) &&
          Array.isArray(value.sourceRowIds) && value.sourceRowIds.length <= 12 && value.sourceRowIds.every(Number.isSafeInteger) &&
          Array.isArray(value.missingFields) && value.missingFields.every((field: unknown) => REQUEST_MISSING_FIELDS.includes(field as never)) &&
          (value.mediaSourceRowId === undefined || Number.isSafeInteger(value.mediaSourceRowId)) &&
          (value.mediaSourceRowIds === undefined || (Array.isArray(value.mediaSourceRowIds) && value.mediaSourceRowIds.length <= 2 && value.mediaSourceRowIds.every(Number.isSafeInteger))) &&
          (value.opinionAnchorRowId === undefined || Number.isSafeInteger(value.opinionAnchorRowId)) &&
          (value.memberEvaluationTargetUserId === undefined || (value.action === "member_evaluation" && value.modelId === "host" &&
            typeof value.memberEvaluationTargetUserId === "string" && /^\d+$/u.test(value.memberEvaluationTargetUserId))) &&
          typeof value.modelId === "string" && typeof value.model === "string") {
        const mediaSourceRowIds = requestMediaSourceRowIds(value);
        const { asked, ...route } = value;
        const normalized = route as RequestUnderstanding;
        if (mediaSourceRowIds.length) {
          normalized.mediaSourceRowIds = mediaSourceRowIds;
          normalized.mediaSourceRowId = mediaSourceRowIds[0];
        } else {
          delete normalized.mediaSourceRowIds;
          delete normalized.mediaSourceRowId;
        }
        result = normalized;
      }
    } catch { /* A corrupt decision cannot authorize execution. */ }
    return { status: row.status, result, ...(row.error_code ? { errorCode: row.error_code } : {}) };
  }
  claim(sourceRowId: number, now = Date.now()): { state: "claimed"; token: string } | { state: "busy" | "resolved" } {
    const token = randomUUID();
    const inserted = this.shared.db.prepare("INSERT OR IGNORE INTO request_intent_routes(source_row_id,status,lease_token,lease_expires_at,created_at,updated_at) VALUES(?,'classifying',?,?,?,?)").run(sourceRowId, token, now + 30000, now, now);
    if (Number(inserted.changes)) return { state: "claimed", token };
    this.shared.db.prepare("UPDATE request_intent_routes SET status='unavailable',error_code='result_unknown',lease_token=NULL,lease_expires_at=NULL,updated_at=? WHERE source_row_id=? AND status='classifying' AND lease_expires_at<=?").run(now, sourceRowId, now);
    return { state: this.get(sourceRowId)?.status === "classifying" ? "busy" : "resolved" };
  }
  complete(sourceRowId: number, token: string, result: RequestUnderstanding, now?: number): boolean {
    // Acquire the writer before reading evidence: a deferred read snapshot cannot
    // be upgraded after ingress or another worker commits to the WAL.
    this.shared.db.exec("BEGIN IMMEDIATE");
    try {
      // busy_timeout may have waited for another writer. Never use the time from
      // before that wait to authorize a lease that has since expired.
      const completedAt = now ?? Date.now();
      const source = this.shared.db.prepare("SELECT text FROM messages WHERE id=?").get(sourceRowId) as { text: string } | undefined;
      // A live image wait owns the earlier evidence even if another supplement already used it.
      const imageContinuation = result.continuesPending && ["edit", "avatar_edit", "generate"].includes(result.action) &&
        this.shared.db.prepare(`SELECT 1 FROM request_intent_pending p JOIN messages m
          ON m.group_id=p.group_id AND m.user_id=p.user_id
          WHERE m.id=? AND p.source_row_id<m.id AND p.expires_at>?`).get(sourceRowId, completedAt);
      if (!imageContinuation && result.action !== "member_evaluation" && result.action !== "chat_history_qa" && !source?.text.trim() && result.sourceRowIds.some(id => id !== sourceRowId && this.shared.db.prepare("SELECT 1 FROM request_intent_evidence WHERE evidence_row_id=? AND source_row_id<>?").get(id, sourceRowId))) {
        result = { action: "chat", relation: "new", sourceRowIds: [sourceRowId], missingFields: [], modelId: "host", model: "host" };
      }
      const changed = Number(this.shared.db.prepare("UPDATE request_intent_routes SET status='classified',result_json=?,lease_token=NULL,lease_expires_at=NULL,updated_at=? WHERE source_row_id=? AND status='classifying' AND lease_token=? AND lease_expires_at>?")
        .run(JSON.stringify(result), completedAt, sourceRowId, token, completedAt).changes) === 1;
      if (changed && !imageContinuation && !result.missingFields.length && result.action !== "clarify" && result.action !== "member_evaluation" && result.action !== "chat_history_qa") this.consume(sourceRowId, result.sourceRowIds);
      this.shared.db.exec("COMMIT");
      return changed;
    } catch (error) { this.shared.db.exec("ROLLBACK"); throw error; }
  }
  fail(sourceRowId: number, token: string, now = Date.now()): void {
    this.shared.db.prepare("UPDATE request_intent_routes SET status='unavailable',error_code='unavailable',lease_token=NULL,lease_expires_at=NULL,updated_at=? WHERE source_row_id=? AND status='classifying' AND lease_token=? AND lease_expires_at>?").run(now, sourceRowId, token, now);
  }
  /** A non-idempotent adapter may be entered once. A crash after dispatch is not permission to repeat it. */
  beginExecution(sourceRowId: number): "started" | "settled" | "unknown" {
    if (Number(this.shared.db.prepare("UPDATE request_intent_routes SET execution_status='running',updated_at=? WHERE source_row_id=? AND execution_status='pending'").run(Date.now(), sourceRowId).changes)) return "started";
    const changed = this.shared.db.prepare("UPDATE request_intent_routes SET execution_status='unknown',updated_at=? WHERE source_row_id=? AND execution_status='running'").run(Date.now(), sourceRowId);
    return Number(changed.changes) ? "unknown" : "settled";
  }
  finishExecution(sourceRowId: number, failed = false): void {
    this.shared.db.prepare("UPDATE request_intent_routes SET execution_status=?,updated_at=? WHERE source_row_id=? AND execution_status='running'").run(failed ? "failed" : "completed", Date.now(), sourceRowId);
  }
  private listCandidates(message: IngressMessageRow, readOnly: boolean): IngressMessageRow[] {
    const unansweredFilter = readOnly ? "" : `AND NOT EXISTS (SELECT 1 FROM conversation_message_routes r JOIN outbox o ON o.branch_id=r.branch_id AND o.source_turn_id=r.turn_id WHERE r.source_row_id=m.id AND o.status IN ('sent','sending'))
      AND NOT EXISTS (SELECT 1 FROM request_intent_evidence e WHERE e.evidence_row_id=m.id)`;
    const rows = this.shared.db.prepare(`SELECT m.* FROM messages m WHERE m.group_id=? AND m.user_id=? AND m.id<? AND m.created_at>=? AND m.created_at<=? AND m.is_bot_msg=0
      AND (m.processable=1 OR m.drop_reason='rate_limited')
      ${unansweredFilter}
      ORDER BY m.id DESC`).iterate(message.group_id, message.user_id, message.id, message.created_at - 120000, message.created_at);
    const selected: IngressMessageRow[] = [];
    for (const value of rows) {
      const row = value as unknown as IngressMessageRow;
      if (this.shared.isRetracted(row.group_id, row.msg_id)) continue;
      // Empty mentions never revive a decided task; explicit follow-ups may read it without executing it.
      if (!readOnly && (this.get(row.id) || this.shared.db.prepare("SELECT 1 FROM image_requests WHERE source_row_id=?").get(row.id))) continue;
      selected.push(row);
      if (selected.length === 12) break;
    }
    return selected.reverse();
  }
  /** Acknowledged replies consume only the selected evidence, including passive image/text rows. */
  candidates(message: IngressMessageRow): IngressMessageRow[] {
    return this.listCandidates(message, false);
  }
  /** Explicit self-follow-ups may reread answered evidence, never re-execute its old action. */
  followUpCandidates(message: IngressMessageRow): IngressMessageRow[] {
    return this.listCandidates(message, true);
  }
  /** Completed searches remain readable; they never authorize replaying a task. */
  lookupHistory(message: IngressMessageRow): Array<{ row: IngressMessageRow; assistantReply: string }> {
    const rows = this.shared.db.prepare(`SELECT m.* FROM messages m JOIN request_intent_routes q ON q.source_row_id=m.id
      WHERE m.group_id=? AND m.user_id=? AND m.id<? AND m.created_at BETWEEN ? AND ?
      AND m.is_bot_msg=0 AND (m.processable=1 OR m.drop_reason='rate_limited') AND q.status='classified'
      AND (q.execution_status='completed' OR EXISTS (SELECT 1 FROM conversation_message_routes r JOIN outbox o
        ON o.branch_id=r.branch_id AND o.source_turn_id=r.turn_id WHERE r.source_row_id=m.id AND o.status='sent' AND o.kind='text' AND o.sent_at<=?))
      ORDER BY m.id DESC`).iterate(message.group_id, message.user_id, message.id, message.created_at - 600000, message.created_at, message.created_at);
    const result: Array<{ row: IngressMessageRow; assistantReply: string }> = [];
    for (const value of rows) {
      const row = value as unknown as IngressMessageRow;
      if (this.shared.isRetracted(row.group_id, row.msg_id) || this.get(row.id)?.result?.action !== "web_lookup") continue;
      const replies = this.shared.db.prepare(`SELECT o.text,o.platform_message_id FROM outbox o JOIN conversation_message_routes r
        ON r.branch_id=o.branch_id AND r.turn_id=o.source_turn_id WHERE r.source_row_id=? AND o.status='sent'
        AND o.sent_at<=? AND o.kind='text' ORDER BY o.id`).all(row.id, message.created_at) as Array<{ text: string; platform_message_id?: string }>;
      result.push({ row, assistantReply: replies.filter(item => !item.platform_message_id || !this.shared.isRetracted(row.group_id, item.platform_message_id)).map(item => item.text).join("\n").slice(0, 1200) });
      if (result.length === 6) break;
    }
    return result.reverse();
  }
  asked(sourceRowId: number): AskedFields {
    const row = this.shared.db.prepare("SELECT json_extract(result_json,'$.asked') AS asked FROM request_intent_routes WHERE source_row_id=? AND json_valid(result_json)").get(sourceRowId);
    const value = typeof row?.asked === "string" && row.asked.startsWith("{") ? JSON.parse(row.asked) : undefined;
    return validAskedFields(value) ? value : {};
  }

  recordAsked(sourceRowId: number, asked: AskedFields): void {
    this.shared.db.prepare("UPDATE request_intent_routes SET result_json=json_patch(result_json,?) WHERE source_row_id=? AND status='classified'")
      .run(JSON.stringify({ asked }), sourceRowId);
  }

  reconcileImageFields(sourceRowId: number, missingFields: RequestUnderstanding["missingFields"]): void {
    this.shared.db.prepare("UPDATE request_intent_routes SET result_json=json_patch(result_json,?) WHERE source_row_id=? AND status='classified'")
      .run(JSON.stringify({ missingFields }), sourceRowId);
  }

  recordHistoryOutcome(sourceRowId: number, waiting: boolean): void {
    this.shared.db.prepare(`UPDATE request_intent_routes SET result_json=json_patch(result_json, ?)
      WHERE source_row_id=? AND execution_status='running' AND json_extract(result_json,'$.action')='chat_history_qa'`)
      .run(JSON.stringify({ missingFields: waiting ? ["target"] : [] }), sourceRowId);
  }

  recordMemberEvaluationOutcome(sourceRowId: number, outcome?: "waiting" | { targetUserId: string }): void {
    this.shared.db.prepare(`UPDATE request_intent_routes SET result_json=json_patch(result_json, ?)
      WHERE source_row_id=? AND execution_status='running' AND json_extract(result_json,'$.action')='member_evaluation'`)
      .run(JSON.stringify({
        missingFields: outcome === "waiting" ? ["target"] : [],
        memberEvaluationTargetUserId: typeof outcome === "object" ? outcome.targetUserId : null,
      }), sourceRowId);
  }

  latestAddressedMessage(message: IngressMessageRow): IngressMessageRow | undefined {
    const row = this.shared.db.prepare(`SELECT m.* FROM messages m
      LEFT JOIN request_intent_routes q ON q.source_row_id=m.id
      WHERE m.group_id=? AND m.user_id=? AND m.id<? AND m.created_at BETWEEN ? AND ?
        AND m.processable=1 AND m.is_bot_msg=0 AND (q.source_row_id IS NOT NULL OR m.has_at_bot=1 OR EXISTS (
          SELECT 1 FROM bot_messages b WHERE b.group_id=m.group_id AND b.msg_id=m.reply_to
        ))
      ORDER BY m.id DESC LIMIT 1`).get(message.group_id, message.user_id, message.id,
      message.created_at - PENDING_REQUEST_TTL_MS, message.created_at) as unknown as IngressMessageRow | undefined;
    if (row && !this.shared.isRetracted(row.group_id, row.msg_id)) return row;
  }

  latestMemberEvaluation(message: IngressMessageRow): { row: IngressMessageRow; result: RequestUnderstanding } | undefined {
    const row = this.latestAddressedMessage(message);
    const result = row && this.get(row.id)?.result;
    if (row && result?.action === "member_evaluation" && result.modelId === "host" && !isImageCritiqueRequest(row.text)) {
      return { row, result };
    }
  }

  private quotedRequestSource(
    message: Pick<IngressMessageRow, "id" | "group_id" | "created_at">,
    replyId: string,
    replyText: string | null = null,
  ): IngressMessageRow | undefined {
    if (this.shared.isRetracted(message.group_id, replyId)) return undefined;
    const row = this.shared.db.prepare(`SELECT m.* FROM outbox o JOIN messages m ON m.id=o.request_source_row_id
      WHERE o.group_id=? AND o.platform_message_id=? AND o.kind='text' AND o.status='sent'
        AND o.sent_at BETWEEN ? AND ? AND m.group_id=o.group_id AND m.id<?
        AND (? IS NULL OR o.text=?)
      ORDER BY o.id DESC LIMIT 1`).get(message.group_id, replyId, message.created_at - PENDING_REQUEST_TTL_MS,
        message.created_at, message.id, replyText, replyText) as unknown as IngressMessageRow | undefined;
    return row && !this.shared.isRetracted(row.group_id, row.msg_id) ? row : undefined;
  }

  isReplyToRequest(message: IngressMessageRow, sourceRowId: number): boolean {
    if (!message.reply_to) return true;
    const source = this.quotedRequestSource(message, message.reply_to);
    return source?.id === sourceRowId && source.user_id === message.user_id;
  }

  quotedXPostClarification(message: Pick<IngressMessageRow, "id" | "group_id" | "created_at" | "user_id">, replyId: string): IngressMessageRow | undefined {
    const row = this.quotedRequestSource(message, replyId, X_POST_ACCOUNT_PROMPT);
    if (row?.user_id === message.user_id && row.processable === 1 && row.is_bot_msg === 0) return row;
  }

  quotedMemberEvaluation(message: IngressMessageRow, replyId: string): { row: IngressMessageRow; result: RequestUnderstanding } | undefined {
    const row = this.quotedRequestSource(message, replyId);
    const result = row && this.get(row.id)?.result;
    if (row && result?.action === "member_evaluation" && result.modelId === "host" &&
        !isImageCritiqueRequest(row.text)) return { row, result };
    return undefined;
  }

  consume(sourceRowId: number, evidenceIds: number[]): void {
    for (const evidenceId of evidenceIds) if (evidenceId !== sourceRowId) this.shared.db.prepare("INSERT OR IGNORE INTO request_intent_evidence(source_row_id,evidence_row_id) VALUES(?,?)").run(sourceRowId, evidenceId);
  }
  pending(groupId: string, userId: string, now: number): { sourceRowId: number; result: RequestUnderstanding } | undefined {
    const row = this.shared.db.prepare(`SELECT p.source_row_id,m.msg_id FROM request_intent_pending p
      JOIN messages m ON m.id=p.source_row_id AND m.group_id=p.group_id AND m.user_id=p.user_id
      WHERE p.group_id=? AND p.user_id=? AND p.expires_at>? AND m.created_at<=?`).get(groupId, userId, now, now) as { source_row_id: number; msg_id: string } | undefined;
    const result = row && this.get(row.source_row_id)?.result;
    return row && result && !this.shared.isRetracted(groupId, row.msg_id) ? { sourceRowId: row.source_row_id, result } : undefined;
  }
  settle(
    groupId: string, userId: string, sourceRowId: number, waiting: boolean, createdAt: number,
    imageWaitAt?: number,
    continuedSourceId?: number,
  ): boolean {
    if (!waiting) {
      this.shared.db.prepare("DELETE FROM request_intent_pending WHERE group_id=? AND user_id=? AND source_row_id<=?")
        .run(groupId, userId, sourceRowId);
      return true;
    }
    if (imageWaitAt !== undefined) {
      // The clarification handler can finish after another worker consumed
      // its image wait. Publish the request wait only while its image row is
      // still the latest waiting turn, using the same deadline.
      const result = this.shared.db.prepare(`INSERT INTO request_intent_pending(group_id,user_id,source_row_id,expires_at)
        SELECT ?,?,latest_source_row_id,expires_at FROM image_pending_requests
        WHERE latest_source_row_id=? AND status='waiting' AND expires_at>?
        ON CONFLICT(group_id,user_id) DO UPDATE SET source_row_id=excluded.source_row_id,expires_at=excluded.expires_at
        WHERE request_intent_pending.source_row_id<=excluded.source_row_id`).run(groupId, userId, sourceRowId, imageWaitAt);
      return Number(result.changes) === 1;
    }
    const result = this.shared.db.prepare(`INSERT INTO request_intent_pending(group_id,user_id,source_row_id,expires_at)
      VALUES(?,?,?,?) ON CONFLICT(group_id,user_id) DO UPDATE SET source_row_id=excluded.source_row_id,
      expires_at=CASE WHEN request_intent_pending.source_row_id=? THEN request_intent_pending.expires_at ELSE excluded.expires_at END
      WHERE request_intent_pending.source_row_id<=excluded.source_row_id`).run(groupId, userId, sourceRowId, createdAt + PENDING_REQUEST_TTL_MS, continuedSourceId ?? null);
    return Number(result.changes) === 1;
  }

  /**
   * Removes a live wait only when it still belongs to the exact source that
   * supplied a deterministic image continuation.  A broad group/user delete
   * could otherwise erase a newer request which arrived while this message was
   * being classified.
   */
  clearPendingIfSource(groupId: string, userId: string, expectedSourceRowId: number, now = Date.now()): boolean {
    const result = this.shared.db.prepare(`DELETE FROM request_intent_pending
      WHERE group_id=? AND user_id=? AND source_row_id=? AND expires_at>?`).run(
      groupId,
      userId,
      expectedSourceRowId,
      now,
    );
    return Number(result.changes) === 1;
  }

  /**
   * Moves a still-live pending request to a host-resolved successor.  This is
   * used when a deterministic avatar-target reply solved one missing field but
   * left another one (for example, the edit instruction).  The caller runs it
   * inside the image-route transaction, so the image wait and request wait
   * cannot diverge after a crash or a competing message.
   */
  advancePendingIfSource(input: {
    groupId: string;
    userId: string;
    expectedSourceRowId: number;
    successorSourceRowId: number;
    result: RequestUnderstanding;
    now: number;
    expiresAt: number;
  }): boolean {
    const existing = this.shared.db.prepare("SELECT 1 FROM request_intent_routes WHERE source_row_id=?")
      .get(input.successorSourceRowId);
    if (existing) return false;
    const moved = this.shared.db.prepare(`UPDATE request_intent_pending
      SET source_row_id=?, expires_at=?
      WHERE group_id=? AND user_id=? AND source_row_id=? AND expires_at>?`).run(
      input.successorSourceRowId,
      input.expiresAt,
      input.groupId,
      input.userId,
      input.expectedSourceRowId,
      input.now,
    );
    if (Number(moved.changes) !== 1) return false;
    this.shared.db.prepare(`INSERT INTO request_intent_routes
      (source_row_id,status,lease_token,lease_expires_at,result_json,error_code,execution_status,created_at,updated_at)
      VALUES(?,'classified',NULL,NULL,?,NULL,'pending',?,?)`).run(
      input.successorSourceRowId,
      JSON.stringify(input.result),
      input.now,
      input.now,
    );
    return true;
  }
}
