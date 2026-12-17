import { nextQuestion, type Clarify } from "./services/task-clarification.js";
import { explicitRepair, hasEditInstruction, multiReference } from "./services/image-edit-instruction.js";
import { RequestFeedbackService } from "./services/request-feedback-service.js";
import { historyIntent, historyPeriodOnly } from "./services/chat-history-request.js";
import { RequestIntentRepository } from "./services/request-intent-repository.js";
import { clearLocalImageAction, imageDetailsFromUnderstanding, isExplicitSelfFollowUp, isNonExecutingRequest, opinionContextCandidates, requestMediaSourceRowIds, retainQuotedSummaryContext, retainRequestContext, validateRequestUnderstanding, type RequestUnderstanding, type RequestUnderstandingRouter, type RequestUnderstandingInput } from "./services/request-understanding.js";
import { isImageCritiqueRequest, isIncompleteLivestreamQuestion, isMemberEvaluationPronoun, isPendingCancellation, memberEvaluationCorrectionLabel, memberEvaluationLabel, memberEvaluationSupplement, parseMemberWorkProfileCorrection, parseMemberWorkProfileQuestion, structuredRequestText } from "./services/member-evaluation-request.js";
import { isSelfAvatarTargetText } from "./services/avatar-edit-request.js";
import { ChatRankingService } from "./services/chat-ranking-service.js";
import { ReminderInteractionService } from "./services/reminder-interaction-service.js";
import { V3StateRepository } from "./services/v3-state-repository.js";
import { imageIntentText, restoreImageIntentTarget } from "./services/image-intent-text.js";
import { ImagePendingRequestRepository, serializeImageIntentMaterialization, type ImageIntentMaterialization, type PendingImageRequest } from "./services/image-pending-request-repository.js";
import type { IngressMessageRow } from "./shared/sqlite.js";
import type { ImageIntentRoute } from "./services/image-intent-router-plugin.js";
import type { NaturalImageIntentDetails } from "./services/natural-image-request.js";
import { GroupInteractionService } from "./services/group-interaction-service.js";
import { ModelTelemetryStore, setModelTelemetryStore, withModelOperation } from "./services/model-telemetry.js";
import { BtSearchService } from "./services/bt-search-service.js";
import { XPostLookupService } from "./services/x-post-lookup.js";
import { X_POST_TRANSLATION_INSTRUCTION, X_POST_TRANSLATION_MODEL_ID } from "./services/x-post-relay.js";
import { loadConfig } from "./config.js";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { logError, logInfo, logWarn } from "./logger.js";
import { openSharedDb, type SharedDb } from "./shared/sqlite.js";
import { Metrics } from "./shared/metrics.js";
import { observeReplyArtifacts } from "./services/reply-artifacts.js";
import { ConsumerRunner } from "./shared/consumer-runner.js";
import { WorkerTransport } from "./worker-transport.js";
import { IngressReadApiClient } from "./ingress-read-api.js";
import { InflightManager } from "./services/inflight-manager.js";
import { LlmSemaphore } from "./services/llm-semaphore.js";
import { CircuitOpenError, degradedMessage } from "./services/gateway-proxy.js";
import { AtmosphereSummarizer } from "./services/atmosphere-summarizer.js";
import { ConversationContextRepository, type ConversationRoute } from "./services/conversation-context-repository.js";
import { ConversationContextRouter } from "./services/conversation-context-router.js";
import type { ParticipationDecision } from "./services/participation-policy.js";
import { BotApplication, type BackgroundLlmGate, type MessageTransport } from "./bot.js";
import { GroupLock } from "./services/group-lock.js";
import { GroupConfigService } from "./services/group-config-service.js";
import { GroupConfigSqliteShadowRepository } from "./services/group-config-sqlite-shadow-repository.js";
import { ConversationStore } from "./services/conversation-store.js";
import { SqliteConversationStore } from "./services/conversation-store-v3.js";
import { AiService } from "./services/ai-service.js";
import { ConfiguredAiService } from "./services/configured-ai-service.js";
import { DailyReportService } from "./services/daily-report-service.js";
import { DailyReportStore } from "./services/daily-report-store.js";
import { HolidayCountdownService } from "./services/holiday-countdown-service.js";
import { HolidayCountdownStore } from "./services/holiday-countdown-store.js";
import { ScheduledModelCallService } from "./services/scheduled-model-call-service.js";
import { SelfMemoryService } from "./services/self-memory-service.js";
import { PersonalReminderService } from "./services/personal-reminder-service.js";
import { AudioGenerationService } from "./services/audio-generation-service.js";
import { ScheduledReminderService } from "./services/scheduled-reminder-service.js";
import { ScheduledReminderStore } from "./services/scheduled-reminder-store.js";
import { AdminOperationLogService } from "./services/admin-operation-log-service.js";
import { LiveChatService } from "./services/live-chat-service.js";
import { GroupMemoryStore } from "./services/group-memory-store.js";
import { KnowledgeBaseStore } from "./services/knowledge-base-store.js";
import { KnowledgeSourceBindingStore } from "./services/knowledge-source-binding-store.js";
import { loadPrivateEnterpriseRanking } from "./services/private-enterprise-ranking.js";
import { GroupTranscriptService } from "./services/group-transcript-service.js";
import { RealtimeLookupService } from "./services/realtime-lookup-service.js";
import { SystemSettingsStore } from "./services/system-settings-store.js";
import { ModelHealthHistoryStore } from "./services/model-health-history-store.js";
import { probeImageIntentModel } from "./services/model-probe-service.js";
import { normalizeImageIntentRouting } from "./services/image-intent-settings.js";
import { SystemSettingsSqliteShadowRepository } from "./services/system-settings-sqlite-shadow-repository.js";
import { ImagePipeline } from "./services/image-pipeline.js";
import { CharacterProfileService } from "./services/character-profile-service.js";
import { V3CapabilityPolicyService } from "./services/capability-policy-service.js";
import { resolveV3RuntimeState } from "./services/v3-runtime-state.js";
import { SkillService } from "./services/skill-service.js";
import { HtmlPreviewService } from "./services/html-preview-service.js";
import { QqAdminAuthorizationService } from "./services/qq-admin-authorization-service.js";
import { RecentGroupEvidenceService } from "./services/recent-group-evidence-service.js";
import { MemeLibraryService } from "./services/meme-library-service.js";
import { ConfiguredImageGenerationService } from "./services/image-generation-service.js";
import { ImagePreviewArchiveService } from "./services/image-preview-archive-service.js";
import { ImageRequestRepository, type ImageRequestStatus } from "./services/image-request-repository.js";
import { QqAvatarReferenceService } from "./services/qq-avatar-reference-service.js";
import {
  ImageIntentRouteRepository,
  type ImageIntentRouteRecord,
} from "./services/image-intent-route-repository.js";
import {
  ImageIntentRouterError,
  ImageIntentRouterPlugin,
  type ImageIntentRouter,
} from "./services/image-intent-router-plugin.js";
import type { NaturalImageRequest } from "./services/natural-image-request.js";
import { parseGroupMessage } from "./utils/message-parser.js";
import { buildDefaultSystemModels } from "./system-model-defaults.js";
import {
  rebuildLegacyGroupMessageSegments,
  restoreCanonicalMessageSegments,
} from "./utils/persisted-message-segments.js";
import type { AiReply, NapcatGroupMessageEvent } from "./types.js";

interface NaturalImageRouteBase {
  event: NapcatGroupMessageEvent;
  hasTrustedBotMention: boolean;
  hasPendingAuthorization?: boolean;
  hasTrustedReply: boolean;
  replyIsGeneratedImage: boolean;
}

type NaturalImageRoute = NaturalImageRouteBase & (
  | { kind: "image"; request: Exclude<NaturalImageRequest, { kind: "clarification" }> }
  | { kind: "clarification"; request: Extract<NaturalImageRequest, { kind: "clarification" }> }
  | { kind: "chat" }
  | { kind: "pending" }
);

/**
 * A deliberately tiny host-only continuation grammar for the one question
 * "which avatar?".  The opaque excerpt is still materialized from the
 * current canonical message; no member identity is persisted here.
 */
interface PendingAvatarTargetSupplement {
  pending: PendingImageRequest;
  previous: ImageIntentRouteRecord;
  excerpt: string;
}

class ImageIntentRoutePendingError extends Error {
  constructor() {
    super("image_intent_route_pending");
    this.name = "ImageIntentRoutePendingError";
  }
}

/**
 * A classifier lease can expire while the background LLM semaphore is busy.
 * It is crucial that an expired owner never dispatches a late tool call: a
 * replay may already have terminalized the route as result_unknown.
 */
class ImageIntentRouteLeaseLostError extends Error {
  constructor() {
    super("image_intent_route_lease_lost");
    this.name = "ImageIntentRouteLeaseLostError";
  }
}

/**
 * Worker process (plan section 1):
 *   - Polls the shared `messages` table per key.
 *   - Assigns (group, user, topic) triples and runs the BotApplication logic
 *     with true cancellation + in-flight merge semantics.
 *   - Enqueues replies into the outbox; the ingress process delivers them.
 */
export class WorkerApp {
  private readonly sharedDb: SharedDb;
  private readonly requestFeedback: RequestFeedbackService;
  private readonly metrics: Metrics;
  private readonly stopArtifactObservation: () => void;
  private readonly inflight: InflightManager;
  private readonly semaphore = new LlmSemaphore(8, 2_000);
  private readonly requestIntentSemaphore = new LlmSemaphore(4, 2000);
  private readonly contextRepository: ConversationContextRepository;
  private readonly contextRouter: ConversationContextRouter;
  private readonly atmosphere: AtmosphereSummarizer;
  private readonly imageRequests: ImageRequestRepository;
  private readonly imageIntentRoutes: ImageIntentRouteRepository;
  private readonly imagePendingRequests: ImagePendingRequestRepository;
  private readonly requestIntents: RequestIntentRepository;
  private readonly runner: ConsumerRunner;
  private maxQueueDepthSeen = 0;
  readonly llmGate: (task: () => Promise<AiReply>, signal?: AbortSignal) => Promise<AiReply>;
  readonly backgroundLlmGate: BackgroundLlmGate;

  constructor(
    private readonly options: {
      dataDir: string;
      sharedDb: SharedDb;
      botApp: BotApplication;
      consumerKey: string;
      isBlacklistedUser: (groupId: string, userId: string) => Promise<boolean>;
      stateEncryptionKey?: string;
      imageIntentRouter?: ImageIntentRouter;
      requestUnderstandingRouter?: RequestUnderstandingRouter;
      /** Internal test/operations override; production uses the repository default. */
      imageIntentRouteLeaseMs?: number;
    },
  ) {
    this.sharedDb = this.options.sharedDb;
    this.metrics = new Metrics(`${this.options.dataDir}/shared/metrics`, {
      processName: "worker",
      flushIntervalMs: 30_000,
    });
    this.stopArtifactObservation = observeReplyArtifacts(metric => this.metrics.inc(metric));
    this.inflight = new InflightManager(this.sharedDb);
    this.contextRepository = new ConversationContextRepository(this.sharedDb);
    this.contextRouter = new ConversationContextRouter(this.contextRepository);
    this.imageRequests = new ImageRequestRepository(this.sharedDb);
    this.imageIntentRoutes = new ImageIntentRouteRepository(this.sharedDb);
    this.imagePendingRequests = new ImagePendingRequestRepository(this.sharedDb);
    this.requestIntents = new RequestIntentRepository(this.sharedDb);
    const v3State = resolveV3RuntimeState(this.sharedDb, this.options.stateEncryptionKey);
    v3State?.retireRoastModeForExistingGroupsOnce();
    const assistanceState=v3State??new V3StateRepository(this.sharedDb);
    this.requestFeedback=new RequestFeedbackService(assistanceState);
    this.options.botApp.setInteractionAssistance?.(new ReminderInteractionService(assistanceState),this.requestFeedback);
    this.atmosphere = new AtmosphereSummarizer(
      this.options.dataDir,
      {},
      v3State,
    );
    this.backgroundLlmGate = async <T>(task: () => Promise<T>, signal?: AbortSignal) => {
      let release: (() => void) | undefined;
      try {
        release = await this.semaphore.acquire(signal);
        this.metrics.inc("llm_semaphore_acquired");
      } catch (error) {
        if (signal?.aborted) throw signal.reason;
        this.metrics.inc("llm_semaphore_timeout");
        throw new Error("llm_semaphore_timeout");
      }
      try {
        signal?.throwIfAborted();
        return await task();
      } finally {
        release();
      }
    };
    this.llmGate = async (task, signal) => {
      try {
        return await this.backgroundLlmGate(task, signal);
      } catch (error) {
        if (error instanceof CircuitOpenError) {
          return degradedReply("circuit_open");
        }
        if (error instanceof Error && error.message === "llm_semaphore_timeout") {
          return degradedReply("llm_semaphore_timeout");
        }
        throw error;
      }
    };

    this.runner = new ConsumerRunner(this.sharedDb, this.options.consumerKey, {
      keyOf: async (message) => {
        if (message.processable === 0) {
          return `${message.group_id}:passive`;
        }
        // A recall can arrive after ingress persisted the message but before
        // queue selection. Do not send recalled content to the intent model
        // (or any other routing decision) just because the handler's later
        // terminal check has not run yet.
        if (this.sharedDb.isRetracted(message.group_id, message.msg_id)) {
          return `${message.group_id}:retracted`;
        }
        // Muted groups still flow through BotApplication once so the daily
        // report store can passively retain the message. They never enter
        // feature-specific queues, classifiers, or participation routing.
        if (await this.options.botApp.isGroupMuted(message.group_id)) {
          return `${message.group_id}:muted`;
        }
        // Blacklisted messages must not create a participation audit or a
        // conversation route. BotApplication still owns command precedence,
        // daily-report recording, and the fixed image response.
        if (await this.isBlacklistedMessage(message)) {
          return `${message.group_id}:blacklisted`;
        }
        if (this.resolveXPostLookup(message)) {
          return `${message.group_id}:x-post-lookup:${message.user_id}`;
        }
        if (await this.options.botApp.isChatRankingMessage?.(this.buildEvent(message))) return `${message.group_id}:ranking:${message.user_id}`;
        if (await this.options.botApp.isChatSummaryMessage?.(this.buildEvent(message))) return `${message.group_id}:summary:${message.user_id}`;
        if (await this.options.botApp.isInteractionAssistanceMessage?.(this.buildEvent(message)))return `${message.group_id}:assistance:${message.user_id}`;
        if (await this.options.botApp.getBtCommand(message.text)) {
          this.requestFeedback.track(message.id, "task");
          await this.getOrRecordParticipationDecision(message);
          // Each request reaches the bounded global search queue immediately.
          return `${message.group_id}:bt-search:${message.id}`;
        }
        this.updateAtmosphere(message.group_id, message.msg_time);
        const previewRequest = await this.options.botApp.getHtmlPreviewRequest(
          message.text,
          Boolean(message.has_at_bot),
        );
        if (previewRequest) {
          this.requestFeedback.track(message.id, "task");
          return `${message.group_id}:html-preview`;
        }
        // A verified target-only answer belongs immediately behind the
        // original member's image task.  Letting it enter the staging intent
        // queue would allow it to complete the image wait while the original
        // image handler is still about to publish its request-intent wait.
        // The host-only grammar is deliberately narrow and has already
        // established the same-group, same-user pending request.
        if (this.pendingAvatarTargetSupplement(message as IngressMessageRow)) {
          return `${message.group_id}:image:${message.user_id}`;
        }
        const understandingLane = await this.canUnderstandRequest(message as IngressMessageRow, true);
        if (understandingLane) {
          if (understandingLane === "ready") this.requestFeedback.track(message.id, "task");
          return `${message.group_id}:request-intent:${message.user_id}`;
        }
        // Queue selection must stay local and bounded. A candidate gets an
        // intent lane first; its remote classifier call happens only once the
        // lane is dispatched, then handoffs to the final execution key.
        const naturalImageRoute = await this.getNaturalImageRoute(message, { classify: false });
        if (naturalImageRoute?.kind === "image") {
          // Natural image requests use a separate group/member queue. This
          // preserves a member's one-at-a-time image work without holding up
          // unrelated group conversation or another member's request.
          await this.trackAssistedRequest(message,"image");
          return `${message.group_id}:image:${message.user_id}`;
        }
        if (naturalImageRoute?.kind === "pending") {
          return `${message.group_id}:image-intent:${message.user_id}`;
        }
        if (naturalImageRoute?.kind === "clarification") {
          return `${message.group_id}:image-intent-clarification:${message.id}`;
        }
        // A bare real @bot has no request to process. Do not create a
        // participation decision, a chat turn, or an image usage hint.
        if (!message.text.trim() && parseImages(message.images_json).length === 0) {
          return `${message.group_id}:passive`;
        }
        if (await this.isImageGenerationCommand(message.text)) {
          // Explicit #生图/#改图 requests share the same per-member image
          // queue as natural requests. This also makes their durable request
          // ledger source row available before an upstream call.
          await this.trackAssistedRequest(message,"image");
          return `${message.group_id}:image:${message.user_id}`;
        }
        // 指令消息（# 开头）不需要 @ 也要路由处理（生产事故：群里 #对话/#clear
        // 等指令全部被当成自由发言跳过，指令不生效）。
        const isCommand = await this.options.botApp.isSystemCommand(message.text);
        if (isCommand) {
          this.requestFeedback.track(message.id, "task");
          const decision = await this.getOrRecordParticipationDecision(message);
          this.metrics.inc(`participation_decision_${decision.action}`);
          // Commands mutate pointers/configuration and must not create a
          // conversation branch merely by being observed by the worker.
          return `${message.group_id}:command`;
        }
        const decision = await this.getOrRecordParticipationDecision(message);
        this.metrics.inc(`participation_decision_${decision.action}`);
        if (decision.action !== "reply") {
          return `${message.group_id}:passive`;
        }
        logInfo("Routed group participation decision.", {
          groupId: message.group_id,
          sourceRowId: message.id,
          action: decision.action,
          reason: decision.reason,
          score: decision.score,
          policyVersion: decision.policyVersion,
        });
        const route = await this.resolveRoute(message);
        await this.trackAssistedRequest(message,"conversation");
        return `${message.group_id}:${route.branchId}`;
      },
      handler: async (message, done, handoff, currentKey) => {
        await this.handleMessage(message, done, handoff, currentKey);
      },
      pollIntervalMs: 300,
      batchSize: 50,
      maxConcurrentKeys: 8,
    });
  }

  private runWithRequestContext<T>(sourceRowId: number, task: () => Promise<T>): Promise<T> {
    return this.options.botApp.runWithRequestContext?.(sourceRowId, task) ?? task();
  }

  private resolveXPostLookup(message: Pick<IngressMessageRow, "id" | "group_id" | "user_id"> &
    Partial<Pick<IngressMessageRow, "created_at" | "has_at_bot" | "reply_to" | "canonical_segments_json">>) {
    if (!message.has_at_bot && !message.reply_to) return;
    const segments = restoreCanonicalMessageSegments(message.canonical_segments_json);
    if (!segments) return;
    const request = this.options.botApp.getXPostLookupRequest?.(message.group_id, segments);
    if (request?.kind !== "supplement") return request;
    if (request.replyId !== message.reply_to || message.created_at === undefined) return;
    const source = this.requestIntents.quotedXPostClarification({ ...message, created_at: message.created_at }, request.replyId);
    const sourceSegments = restoreCanonicalMessageSegments(source?.canonical_segments_json);
    if (sourceSegments && this.options.botApp.getXPostLookupRequest(message.group_id, sourceSegments)?.kind === "clarify") {
      return { kind: "lookup", account: request.account } as const;
    }
  }

  private async trackAssistedRequest(message:Parameters<WorkerApp["buildEvent"]>[0]&{id:number},kind:"conversation"|"image"):Promise<void> {
    if(await this.options.botApp.canTrackAssistedRequest?.(this.buildEvent(message as IngressMessageRow),kind))this.requestFeedback.track(message.id,kind);
  }

  private async handleMessage(
    message: {
      id: number;
      group_id: string;
      user_id: string;
      msg_id: string;
      msg_time: number;
      created_at?: number;
      text: string;
      images_json?: string;
      sender_card?: string | null;
      sender_nickname?: string | null;
      reply_to?: string | null;
      canonical_segments_json?: string | null;
      has_at_bot?: number;
      processable?: number;
      drop_reason?: string | null;
    },
    done: () => Promise<void>,
    handoff: (targetKey: string) => Promise<void>,
    currentKey: string,
  ): Promise<void> {
    if (message.processable === 0) {
      this.metrics.inc("dropped_message_skipped");
      logInfo("Skipped non-processable ingress message.", {
        groupId: message.group_id,
        sourceRowId: message.id,
        msgId: message.msg_id,
        reason: message.drop_reason ?? "unspecified",
      });
      await done();
      return;
    }

    // A retracted message is terminal before any per-message side effect,
    // including the blacklist fast path.
    if (this.sharedDb.isRetracted(message.group_id, message.msg_id)) {
      logInfo("Skipped retracted message.", { groupId: message.group_id, msgId: message.msg_id });
      await done();
      return;
    }

    // Recheck after queueing: a group may have been muted while this message
    // waited behind another key. BotApplication owns the authorized #说话
    // recovery and passive daily-report collection.
    if (await this.options.botApp.isGroupMuted(message.group_id)) {
      await this.runWithRequestContext(message.id, () => this.options.botApp.handleGroupMessage(this.buildEvent(message)));
      await done();
      return;
    }

    if (await this.isBlacklistedMessage(message)) {
      const taskStartedAt = Date.now();
      try {
        await this.options.botApp.handleGroupMessage(this.buildEvent(message));
        this.metrics.inc("tasks_completed");
        this.metrics.observeLatency("end_to_end_reply", Date.now() - taskStartedAt);
        await done();
      } catch (error) {
        logError("Worker blacklisted message handling failed.", {
          groupId: message.group_id,
          msgId: message.msg_id,
          error: error instanceof Error ? error.message : String(error),
        });
        this.metrics.inc("tasks_failed");
        throw error;
      } finally {
        const queueDepth = this.runner.queueDepth;
        this.maxQueueDepthSeen = Math.max(this.maxQueueDepthSeen, queueDepth);
        this.metrics.setGauge("per_key_queue_depth_max", this.maxQueueDepthSeen);
      }
      return;
    }

    if (currentKey === `${message.group_id}:x-post-lookup:${message.user_id}`) {
      const request = this.resolveXPostLookup(message);
      if (request) {
        await this.runWithRequestContext(message.id, () => this.options.botApp.handleXPostLookup(this.buildEvent(message), request));
      }
      await done();
      return;
    }
    if (await this.options.botApp.isChatRankingMessage?.(this.buildEvent(message))) {
      this.requestFeedback.track(message.id, "task"); this.requestFeedback.start(message.id);
      await this.runWithRequestContext(message.id, () => this.options.botApp.handleGroupMessage(this.buildEvent(message), undefined, undefined, { naturalImageRoutingDecided: true }));
      this.requestFeedback.finish(message.id);
      await done(); return;
    }
    if (await this.options.botApp.isChatSummaryMessage?.(this.buildEvent(message))) {
      this.requestFeedback.track(message.id, "task"); this.requestFeedback.start(message.id);
      await this.runWithRequestContext(message.id, () => this.options.botApp.handleGroupMessage(this.buildEvent(message), undefined, undefined, { naturalImageRoutingDecided: true }));
      this.requestFeedback.finish(message.id);
      await done(); return;
    }
    if(await this.options.botApp.isInteractionAssistanceMessage?.(this.buildEvent(message))){
      await this.options.botApp.handleGroupMessage(this.buildEvent(message),undefined,undefined,{naturalImageRoutingDecided:true});
      await done();return;
    }

    // Preflight only chooses a bounded staging lane. This handler claims the
    // route once; later attempts read the durable source-row result instead of
    // rerouting or submitting a second classifier call.
    const previewRequest = await this.options.botApp.getHtmlPreviewRequest(
      message.text,
      Boolean(message.has_at_bot),
    );
    const isPreview = Boolean(previewRequest);
    if (!isPreview && await this.canUnderstandRequest(message as IngressMessageRow)) {
      await this.handleUnderstoodRequest(message as IngressMessageRow, done, handoff, currentKey);
      return;
    }
    if (await this.isImageGenerationCommand(message.text)) {
      this.imageIntentRoutes.runAtomically(() => this.imagePendingRequests.settle({
        sourceRowId: message.id,
        outcome: "completed",
      }));
    }
    const naturalImageRoute = await this.getNaturalImageRoute(message);
    if (naturalImageRoute?.kind === "pending") {
      this.metrics.inc("image_intent_router_pending");
      throw new ImageIntentRoutePendingError();
    }
    const isNaturalImage = naturalImageRoute?.kind === "image";
    const isNaturalClarification = naturalImageRoute?.kind === "clarification";
    const isNaturalRequest = isNaturalImage || isNaturalClarification;
    if (!isNaturalRequest && !message.text.trim() && parseImages(message.images_json).length === 0) {
      await done();
      return;
    }
    const isImageCommand = await this.isImageGenerationCommand(message.text);
    const isImageRequest = isNaturalImage || isImageCommand;
    if(isImageRequest)await this.trackAssistedRequest(message,"image");
    // This is a status-only lookup. It lets metrics distinguish a replay from
    // a first submission without recording a prompt or any member metadata.
    const hadExistingImageRequest = isImageRequest && this.hasImageRequest(
      message.group_id,
      message.msg_id,
    );
    const isBt = Boolean(await this.options.botApp.getBtCommand(message.text));
    const isCommand = await this.options.botApp.isSystemCommand(message.text);
    const participation = isCommand || isPreview || isNaturalRequest || isImageCommand
      ? undefined
      : await this.getOrRecordParticipationDecision(message);
    const isRoutedConversation = participation?.action === "reply";
    // Commands deliberately have no conversation route.
    const route = !isRoutedConversation
      ? undefined
      : this.contextRepository.getRouteBySourceRowId(message.id) ?? await this.resolveRoute(message);
    if(route)await this.trackAssistedRequest(message,"conversation");
    const key = isBt
      ? `${message.group_id}:bt-search:${message.id}`
      : isPreview
      ? `${message.group_id}:html-preview`
      : isNaturalImage
        ? `${message.group_id}:image:${message.user_id}`
      : isNaturalClarification
        ? `${message.group_id}:image-intent-clarification:${message.id}`
      : isImageCommand
        ? `${message.group_id}:image:${message.user_id}`
      : isCommand
        ? `${message.group_id}:command`
      : route
        ? `${message.group_id}:${route.branchId}`
        : `${message.group_id}:passive`;

    // A natural candidate began in the dedicated intent lane so key selection
    // never waits for the routing model. Once its durable action is known,
    // move the same uncompleted source row to the real execution lane.
    if (currentKey !== key) {
      await handoff(key);
      return;
    }

    if (isNaturalRequest) this.metrics.inc("natural_image_request_matched");
    if (participation) {
      this.metrics.inc(`participation_handled_${participation.action}`);
      logInfo("Handled group participation decision.", {
        groupId: message.group_id,
        sourceRowId: message.id,
        action: participation.action,
        reason: participation.reason,
        score: participation.score,
        policyVersion: participation.policyVersion,
      });
    }

    if (route) {
      const discardedDrafts = this.sharedDb.discardPreparingOutboxForSource(
        route.topicId,
        route.branchId,
        route.turnId,
      );
      if (discardedDrafts > 0) {
        logInfo("Discarded unpublished outbox drafts before retry.", {
          groupId: message.group_id,
          sourceRowId: message.id,
          branchId: route.branchId,
          discardedDrafts,
        });
      }
    }

    if (route && this.contextRepository.hasAssistantReplyForTurn(route.branchId, route.turnId)) {
      logInfo("Skipped already-persisted conversation reply after worker recovery.", {
        groupId: message.group_id,
        sourceRowId: message.id,
        branchId: route.branchId,
      });
      await done();
      return;
    }

    if (isPreview || isImageRequest || isNaturalClarification) {
      // ConsumerRunner owns strict serial execution for this key. Do not put
      // image or preview work in InflightManager: its conversation-oriented
      // cancel and merge rules would violate image publication semantics.
      const taskStartedAt = Date.now();
      if (isPreview) this.requestFeedback.start(message.id);
      try {
        await this.runWithRequestContext(message.id, () => this.options.botApp.handleGroupMessage(
          naturalImageRoute?.kind === "image" || naturalImageRoute?.kind === "clarification"
            ? naturalImageRoute.event
            : this.buildEvent(message),
          undefined,
          undefined,
          naturalImageRoute?.kind === "image" || naturalImageRoute?.kind === "clarification"
            ? {
                ...(naturalImageRoute.kind === "image" ? { imageRequestSourceRowId: message.id } : {}),
                hasTrustedBotMention: naturalImageRoute.hasTrustedBotMention,
                hasTrustedReply: naturalImageRoute.hasTrustedReply,
                replyIsGeneratedImage: naturalImageRoute.replyIsGeneratedImage,
                naturalImageRequest: naturalImageRoute.request,
                onMissingImageReference: reason => this.retryImageReference(message.id, reason)?.text,
                naturalImageRoutingDecided: true,
              }
            : isImageCommand
              ? { imageRequestSourceRowId: message.id }
            : undefined,
        ));
        if (isNaturalRequest) this.metrics.inc("natural_image_request_handled");
        this.metrics.inc("tasks_completed");
        this.metrics.observeLatency("end_to_end_reply", Date.now() - taskStartedAt);
        await done();
      } catch (error) {
        logError(
          isNaturalRequest
            ? "Worker natural image handling failed."
            : isImageCommand
              ? "Worker image command handling failed."
              : "Worker HTML preview handling failed.",
          {
            key,
            msgId: message.msg_id,
            error: error instanceof Error ? error.message : String(error),
          },
        );
        this.metrics.inc("tasks_failed");
        throw error;
      } finally {
        if (isPreview) this.requestFeedback.finish(message.id);
        if (isImageRequest) {
          this.requestFeedback.finish(message.id);
          this.recordImageRequestMetrics({
            isNaturalImage,
            hadExistingImageRequest,
            groupId: message.group_id,
            sourceMessageId: message.msg_id,
          });
        }
        const queueDepth = this.runner.queueDepth;
        this.maxQueueDepthSeen = Math.max(this.maxQueueDepthSeen, queueDepth);
        this.metrics.setGauge("per_key_queue_depth_max", this.maxQueueDepthSeen);
      }
      return;
    }

    if (route && !this.contextRepository.orchestration.isTaskCurrent(message.id)) {
      this.metrics.inc("superseded_task_skipped");
      await done();
      return;
    }

    const taskStartedAt = Date.now();
    if (!route) this.requestFeedback.start(message.id);
    const task = this.inflight.begin(key);
    if (route) this.contextRepository.orchestration.setTaskStatus(message.id, "running");
    this.metrics.inc("tasks_started");
    let completed = false;
    try {
      const event = this.buildEvent(message);
      const controller = new AbortController();
      const cancelPoll = setInterval(() => {
        const row = this.sharedDb.getInflight(key);
        if (row?.cancel_requested || (route && !this.contextRepository.orchestration.isTaskCurrent(message.id))) {
          controller.abort();
        }
      }, 100);
      cancelPoll.unref();

      try {
        await this.runWithRequestContext(message.id, () => this.options.botApp.handleGroupMessage(event, controller.signal, route, {
          // The route alone is not authorization: the policy reason proves
          // this was a same-group reply to an acknowledged bot message.
          allowReplyWithoutMention: participation?.reason === "explicit_reply" ||
            participation?.reason === "explicit_memory_request" || participation?.reason === "directed_follow_up",
          // A configured intent router has already chosen ordinary chat for
          // this message. Do not let BotApplication's legacy regex parser
          // reinterpret it as an image request on the way to the chat path.
          ...(naturalImageRoute?.kind === "chat" ? { naturalImageRoutingDecided: true } : {}),
        }));
        if (naturalImageRoute?.kind === "chat" && this.imageIntentRoutes.getBySourceRow(message.id)?.action === "clarification") {
          this.metrics.inc("image_intent_router_clarification_to_chat");
        }
        this.metrics.inc("tasks_completed");
        completed = true;
        if (route) this.contextRepository.orchestration.setTaskStatus(message.id, "awaiting_delivery");
        this.requestFeedback.finish(message.id);
        // 指标 #4：端到端回复延迟 p95（计划 §6）。
        this.metrics.observeLatency("end_to_end_reply", Date.now() - taskStartedAt);
      } finally {
        clearInterval(cancelPoll);
      }
    } catch (error) {
      if (route) this.contextRepository.orchestration.setTaskStatus(message.id, "failed");
      this.requestFeedback.fail(message.id);
      logError("Worker message handling failed.", {
        key,
        msgId: message.msg_id,
        error: error instanceof Error ? error.message : String(error),
      });
      this.metrics.inc("tasks_failed");
      throw error;
    } finally {
      this.inflight.end(key, task.taskId);
      // 指标 #5：per-key 队列深度峰值（计划 §6）。
      const queueDepth = this.runner.queueDepth;
      this.maxQueueDepthSeen = Math.max(this.maxQueueDepthSeen, queueDepth);
      this.metrics.setGauge("per_key_queue_depth_max", this.maxQueueDepthSeen);
      if (completed) {
        await done();
      }
    }
  }

  /**
   * Natural image text is never authorized by the normalized text column or
   * legacy `has_at_bot` flag. A real bot mention must survive as a canonical
   * platform segment. Continuous edits are separately authorized by a live
   * generated-image receipt in the same group.
   */
  private async canUnderstandRequest(message: IngressMessageRow, selectingQueue = false): Promise<false | "ready" | "staged"> {
    if (!this.options.requestUnderstandingRouter || message.text.trimStart().startsWith("#") || await this.options.botApp.isSystemCommand(message.text)) return false;
    // A bare real @ or self word after the avatar-target clarification must
    // bypass the general request-understanding model.  Otherwise a model can
    // carry forward a stale opaque marker (or choose chat) before the image
    // route sees this deterministic, same-member continuation.
    if (this.pendingAvatarTargetSupplement(message)) return false;
    // Old durable decisions remain authoritative across the upgrade.
    const imageRoute = this.imageIntentRoutes.getBySourceRow(message.id);
    if (imageRoute && (!this.requestIntents.get(message.id) ||
      (imageRoute.modelId === "host" && imageRoute.action === "avatar_edit" && imageRoute.materialization?.pendingSourceRowId !== undefined))) return false;
    const segments = restoreCanonicalMessageSegments(message.canonical_segments_json);
    const realAt = segments?.some(segment => typeof segment !== "string" && segment.type === "at" && String(segment.data?.qq) === this.options.botApp.getBotQq());
    const reply = segments?.some(segment => typeof segment !== "string" && segment.type === "reply" && String(segment.data?.id) === message.reply_to);
    const text = segments ? structuredRequestText(segments) : "";
    const parsed = segments ? parseGroupMessage(segments, this.options.botApp.getBotQq()) : undefined;
    const targetOnly = Boolean(parsed?.verifiedMentionUserIds.some(id => /^\d+$/u.test(id)) && !text && !parsed.images.length);
    const pending = this.requestIntents.pending(message.group_id, message.user_id, message.created_at);
    const repliesToBot = Boolean(reply && this.sharedDb.isKnownBotMessage(message.group_id, message.reply_to));
    if (segments && !parsed?.images.length && (realAt || repliesToBot || pending?.result.action === "chat_history_qa") &&
        (this.requestIntents.get(message.id)?.result?.action === "chat_history_qa" ||
          this.historyDecision(message, text, targetOnly, Boolean(realAt || repliesToBot)))) {
      return (await this.options.botApp.requestUnderstandingPolicy(this.buildEvent(message))).allowed ? "ready" : false;
    }
    if (this.options.requestUnderstandingRouter.isEnabled && !await this.options.requestUnderstandingRouter.isEnabled()) return false;
    let stagedOnly = false;
    if (!realAt && !repliesToBot) {
      // Queue a possible bare @ behind the addressed request even when both
      // arrive in one poll. Check the persisted clarification again at dispatch.
      const memberWait = pending?.result.action === "member_evaluation" &&
        this.requestIntents.latestMemberEvaluation(message)?.row.id === pending.sourceRowId;
      if (!pending || (pending.result.action === "member_evaluation" &&
          !(memberWait && (targetOnly || (reply && !text) || isPendingCancellation(text))))) {
        if (!(selectingQueue && targetOnly)) return false;
        stagedOnly = true;
      }
    }
    const hasMemberTarget = Boolean(parsed?.verifiedMentionUserIds.some(id => /^\d+$/u.test(id)) || (reply && !repliesToBot));
    if (!(segments && (memberEvaluationLabel(text, hasMemberTarget) !== undefined || memberEvaluationCorrectionLabel(text))) &&
        await this.options.botApp.isLocallyRoutableRequest?.(this.buildEvent(message))) return false;
    if (/^(?:你好|嗨|在吗|早|晚安|谢谢|好的)[!！?？。\s]*$/u.test(message.text.trim())) return false;
    if (!(await this.options.botApp.requestUnderstandingPolicy(this.buildEvent(message))).allowed) return false;
    return stagedOnly ? "staged" : "ready";
  }

  /** Only the original sender can narrow a question. Keep references, never copies of transcript text. */
  private historyDecision(message: IngressMessageRow, text: string, targetOnly: boolean, directed: boolean): RequestUnderstanding | undefined {
    const intent = directed && historyIntent(text);
    const period = historyPeriodOnly(text);
    if (!intent && !period && !targetOnly) return;
    const host = { modelId: "host", model: "host", missingFields: [], sourceRowIds: [message.id] };
    const fresh = { ...host, action: "chat_history_qa", relation: "new" } as const;
    if (intent === "question") return fresh;
    const previous = this.requestIntents.latestAddressedMessage(message);
    if (previous && this.requestIntents.isReplyToRequest(message, previous.id)) {
      const result = this.requestIntents.get(previous.id)?.result;
      const pending = this.requestIntents.pending(message.group_id, message.user_id, message.created_at);
      const waiting = pending?.sourceRowId === previous.id;
      if (period && waiting && result?.missingFields.includes("period") &&
          (result.action === "chat_summary" || result.action === "chat_ranking")) {
        // Pending requests from older workers may be misclassified as a summary.
        const action = result.action === "chat_summary" && historyIntent(previous.text) === "question" ? "chat_history_qa" : result.action;
        return { ...host, action, relation: "supplement", continuesPending: true,
          input: text, sourceRowIds: [previous.id, message.id] };
      }
      const priorHistory = result?.action === "chat_history_qa";
      const reconsider = intent === "reconsider" && (result?.action === "chat" || result?.action === "member_evaluation") &&
        !isPendingCancellation(previous.text) && !parseImages(previous.images_json).length;
      if ((priorHistory && (directed || waiting) && (!targetOnly || result.missingFields.includes("target"))) || reconsider) {
        const sources = priorHistory ? result.sourceRowIds : [previous.id];
        return { ...fresh, relation: "follow_up", sourceRowIds: [...new Set([sources[0]!, ...sources.slice(-9), message.id])] };
      }
    }
    if (intent === "reconsider") return fresh;
  }

  private async understandRequest(message: IngressMessageRow): Promise<RequestUnderstanding | undefined> {
    const saved = this.requestIntents.get(message.id);
    const claim = saved?.result ? { state: "resolved" as const } : this.requestIntents.claim(message.id);
    if (claim.state === "busy") throw new ImageIntentRoutePendingError();
    const policy = await this.options.botApp.requestUnderstandingPolicy(this.buildEvent(message));
    const pending = this.requestIntents.pending(message.group_id, message.user_id, message.created_at);
    const parsed = parseGroupMessage(this.buildEvent(message).message, this.options.botApp.getBotQq());
    const canonical = restoreCanonicalMessageSegments(message.canonical_segments_json);
    const plainText = canonical ? structuredRequestText(canonical) : message.text.trim();
    const directed = parsed.hasAtBot || Boolean(parsed.replyMessageId && this.sharedDb.isKnownBotMessage(message.group_id, parsed.replyMessageId));
    const history = !saved?.result && canonical && !parsed.images.length &&
      this.historyDecision(message, plainText, !plainText && parsed.verifiedMentionUserIds.length > 0, directed);
    if (history && claim.state === "claimed") {
      if (!await this.persistRequestUnderstanding(message.id, claim.token, history)) throw new ImageIntentRoutePendingError();
      this.metrics.inc(`request_intent_${history.action}`);
      return history;
    }
    const liveEdit = pending?.result.action === "edit" && this.imagePendingRequests.get(message.id)?.latestSourceRowId === pending.sourceRowId;
    const supplementEdit = liveEdit && ((!plainText && parsed.images.length > 0) ||
      (explicitRepair(plainText, true) && !/(?:另|重新|换一)张/u.test(plainText)));
    if (canonical && claim.state === "claimed" &&
        (supplementEdit || (parsed.hasAtBot && explicitRepair(plainText, Boolean(parsed.images.length || parsed.replyMessageId)) &&
          (parsed.images.length || parsed.replyMessageId || /图片|照片|截图/u.test(plainText))))) {
      const sourceRowIds = supplementEdit && pending ? [...pending.result.sourceRowIds.slice(-10), message.id] : [message.id];
      const edit: RequestUnderstanding = {
        action: "edit", relation: supplementEdit ? "supplement" : "new", modelId: "host", model: "host",
        sourceRowIds, missingFields: [], ...(supplementEdit ? { continuesPending: true } : {}),
      };
      if (!await this.persistRequestUnderstanding(message.id, claim.token, edit)) throw new ImageIntentRoutePendingError();
      return edit;
    }
    const imageCritique = canonical && (parsed.hasAtBot || parsed.replyMessageId) && isImageCritiqueRequest(plainText);
    const addressedWorkProfileQuestion = canonical && (parsed.hasAtBot || parsed.replyMessageId) && parseMemberWorkProfileQuestion(plainText);
    const correction = canonical && parsed.hasAtBot && !parsed.images.length && !parsed.verifiedMentionUserIds.length &&
      parseMemberWorkProfileCorrection(plainText);
    const profilePronoun = addressedWorkProfileQuestion && /^(?:那|那么)?[他她]$/u.test(addressedWorkProfileQuestion.subject)
      && !parsed.images.length && !parsed.verifiedMentionUserIds.length;
    const priorWorkProfile = (correction || profilePronoun) && policy.includeRecent && !saved?.result
      ? this.requestIntents.latestAddressedMessage(message) : undefined;
    const workProfileAnchor = priorWorkProfile && this.requestIntents.isReplyToRequest(message, priorWorkProfile.id) &&
      parseMemberWorkProfileQuestion(priorWorkProfile.text) ? priorWorkProfile : undefined;
    const explicitSelfFollowUp = isExplicitSelfFollowUp(message.text);
    const rows = policy.includeRecent
      ? explicitSelfFollowUp ? this.requestIntents.followUpCandidates(message) : this.requestIntents.candidates(message)
      : [];
    if (saved?.result) for (const id of saved.result.sourceRowIds) {
      if (id === message.id || rows.some(row => row.id === id)) continue;
      const row = this.sharedDb.db.prepare("SELECT * FROM messages WHERE id=? AND group_id=? AND id<?").get(id, message.group_id, message.id) as unknown as IngressMessageRow | undefined;
      if (row) rows.push(row);
    }
    if (pending && policy.includeRecent) for (const id of pending.result.sourceRowIds) {
      if (rows.some(row => row.id === id) || id === message.id) continue;
      const row = this.sharedDb.db.prepare("SELECT * FROM messages WHERE id=? AND group_id=? AND user_id=? AND id<?").get(id, message.group_id, message.user_id, message.id) as unknown as IngressMessageRow | undefined;
      if (row && !this.sharedDb.isRetracted(row.group_id, row.msg_id)) rows.push(row);
    }
    if (parsed.replyMessageId && policy.includeRecent) {
      const quoted = this.sharedDb.db.prepare("SELECT * FROM messages WHERE group_id=? AND msg_id=? AND id<?").get(message.group_id, parsed.replyMessageId, message.id) as unknown as IngressMessageRow | undefined;
      if (quoted && !policy.excludedUserIds.includes(quoted.user_id) && !this.sharedDb.isRetracted(quoted.group_id, quoted.msg_id) && !rows.some(row => row.id === quoted.id)) rows.push(quoted);
    }
    const sourceText = (row: IngressMessageRow) => imageIntentText(this.buildEvent(row).message, this.options.botApp.getBotQq(), row.id).text;
    // A fresh visual question can refer to an already discussed picture. Empty @
    // recovery alone is limited to unanswered evidence, so it cannot repeat a task.
    if (!saved?.result && message.text.trim() && policy.includeRecent && !policy.excludedUserIds.includes(message.user_id) && !parsed.replyMessageId && !parseImages(message.images_json).length) {
      const latest = this.contextRepository.orchestration.recentMedia(message.group_id, message.user_id, message.id, message.created_at)[0];
      if (latest && !rows.some(row => row.id === latest.sourceRowId)) {
        const row = this.sharedDb.db.prepare("SELECT * FROM messages WHERE id=?").get(latest.sourceRowId) as unknown as IngressMessageRow;
        rows.push(row);
      }
    }
    const lookupHistory = policy.includeRecent && message.text.trim() && !parsed.replyMessageId && !policy.excludedUserIds.includes(message.user_id)
      ? this.requestIntents.lookupHistory(message) : [];
    for (const { row } of lookupHistory) if (!rows.some(item => item.id === row.id)) rows.push(row);
    rows.sort((a,b) => a.id-b.id);
    const offered = saved?.result ? rows.filter(row => saved.result!.sourceRowIds.includes(row.id)) : rows.slice(-12);
    const classificationPending = pending?.result.action !== "member_evaluation" ? pending?.result : undefined;
    const pendingForValidation = classificationPending ?? (saved?.result?.continuesPending ? pending?.result ?? saved.result : undefined);
    const input: RequestUnderstandingInput = {
      sourceRowId: message.id, sanitizedText: sourceText(message),
      facts: { hasTrustedBotMention: parsed.hasAtBot, hasTrustedReply: Boolean(parsed.replyMessageId), replyIsGeneratedImage: this.isAvailableGeneratedImageReply(message.group_id, parsed.replyMessageId), attachmentCount: parseImages(message.images_json).length },
      candidates: offered.map(row => ({ id: row.id, text: sourceText(row).slice(0, 500), attachmentCount: parseImages(row.images_json).length, ...(lookupHistory.some(item => item.row.id === row.id) ? { readOnly: true, assistantReply: policy.excludedUserIds.length ? undefined : lookupHistory.find(item => item.row.id === row.id)?.assistantReply } : {}), ...(row.msg_id === parsed.replyMessageId ? { quoted: true } : {}) })),
      ...(pendingForValidation ? { pendingRequest: { action: pendingForValidation.action, missingFields: pendingForValidation.missingFields, sourceRowIds: pendingForValidation.sourceRowIds } } : {}),
    };
    if (saved?.result) {
      const { modelId, model, fallbackUsed, unavailable, ...decision } = saved.result;
      try { return retainQuotedSummaryContext({ ...validateRequestUnderstanding(decision, input, modelId === "host"), modelId, model, fallbackUsed, unavailable }, input); }
      catch {
        logWarn("Request intent failed.", { sourceRowId: message.id, stage: "result_validation", errorCode: "request_intent_saved_result_invalid" });
        return { action: "clarify", relation: "new", sourceRowIds: [message.id], missingFields: [], modelId: "host", model: "host", unavailable: true };
      }
    }
    const trustedMemberMentions = canonical ? parsed.verifiedMentionUserIds.filter(id => /^\d+$/u.test(id)) : [];
    const targetOnly = Boolean(trustedMemberMentions.length) && !plainText && !input.facts.attachmentCount;
    const memberReply = Boolean(parsed.replyMessageId && !this.sharedDb.isKnownBotMessage(message.group_id, parsed.replyMessageId));
    const evaluationLabel = !input.facts.attachmentCount && canonical && (parsed.hasAtBot || parsed.replyMessageId)
      ? memberEvaluationLabel(plainText, Boolean(trustedMemberMentions.length) || memberReply) : undefined;
    const pronounFollowUp = evaluationLabel !== undefined && isMemberEvaluationPronoun(evaluationLabel) &&
      !trustedMemberMentions.length;
    const quotedEvaluation = policy.includeRecent && parsed.replyMessageId
      ? this.requestIntents.quotedMemberEvaluation(message, parsed.replyMessageId) : undefined;
    const evaluationCorrection = canonical && (parsed.hasAtBot || parsed.replyMessageId)
      ? memberEvaluationCorrectionLabel(plainText) : undefined;
    const supplement = canonical && !input.facts.attachmentCount && (targetOnly ||
      Boolean(!plainText && memberReply) ||
      Boolean(quotedEvaluation && memberEvaluationSupplement(plainText)));
    const needsPendingEvaluation = supplement && pending?.result.action === "member_evaluation" &&
      (!parsed.replyMessageId || memberReply);
    const latestEvaluation = policy.includeRecent && (needsPendingEvaluation || ((pronounFollowUp || evaluationCorrection) && !parsed.replyMessageId))
      ? this.requestIntents.latestMemberEvaluation(message) : undefined;
    const correctionCandidate = parsed.replyMessageId ? quotedEvaluation : latestEvaluation;
    const correctionAnchor = evaluationCorrection && correctionCandidate?.row.user_id === message.user_id
      ? correctionCandidate : undefined;
    const pendingEvaluation = needsPendingEvaluation && latestEvaluation?.row.id === pending?.sourceRowId
      ? latestEvaluation : undefined;
    const continuation = pronounFollowUp && (parsed.replyMessageId ? quotedEvaluation : latestEvaluation);
    const inheritedEvaluation = continuation && continuation.row.user_id === message.user_id &&
      continuation.result.memberEvaluationTargetUserId ? continuation : undefined;
    const evaluationAnchor = inheritedEvaluation ??
      (supplement && quotedEvaluation && (quotedEvaluation.result.missingFields.length || targetOnly) ? quotedEvaluation : undefined) ??
      pendingEvaluation;
    const evaluationAnchorRow = evaluationAnchor && !policy.excludedUserIds.includes(evaluationAnchor.row.user_id)
      ? evaluationAnchor.row : undefined;
    const quoteTextRow = canonical && parsed.replyMessageId ? offered.find(row => row.msg_id === parsed.replyMessageId && row.text.trim() && !parseImages(row.images_json).length) : undefined;
    const host = { sourceRowIds: [message.id], missingFields: [], modelId: "host", model: "host" } satisfies Pick<RequestUnderstanding, "sourceRowIds" | "missingFields" | "modelId" | "model">;
    let result: RequestUnderstanding;
    if (imageCritique) {
      result = { ...host, action: "vision", relation: parsed.replyMessageId ? "follow_up" : "new" };
    } else if (addressedWorkProfileQuestion || workProfileAnchor) {
      result = { ...host, action: "chat", relation: workProfileAnchor ? "follow_up" : "new",
        sourceRowIds: workProfileAnchor ? [workProfileAnchor.id, message.id] : host.sourceRowIds };
    } else if (evaluationCorrection) {
      const originalRowId = correctionAnchor?.result.sourceRowIds.find(id => id !== correctionAnchor.row.id);
      result = { ...host, action: "member_evaluation", relation: correctionAnchor ? "follow_up" : "new",
        sourceRowIds: correctionAnchor ? [...new Set([correctionAnchor.row.id, ...(originalRowId ? [originalRowId] : []), message.id])] : host.sourceRowIds };
    } else if (evaluationLabel !== undefined || evaluationAnchorRow) {
      result = { ...host, action: "member_evaluation", relation: evaluationAnchorRow ? inheritedEvaluation ? "follow_up" : "supplement" : "new",
        sourceRowIds: evaluationAnchorRow ? [evaluationAnchorRow.id, message.id] : host.sourceRowIds };
    } else if (targetOnly || (canonical && parsed.hasAtBot && isIncompleteLivestreamQuestion(plainText))) {
      result = { ...host, action: "chat", relation: "new" };
    } else if (canonical && parsed.hasAtBot && !plainText && !input.facts.attachmentCount &&
        quoteTextRow) {
      result = { ...host, action: "chat", relation: "follow_up", sourceRowIds: [quoteTextRow.id, message.id] };
    } else if (!message.text.trim() && !input.facts.attachmentCount && !input.candidates.length) {
      result = { action: "chat", relation: "new", sourceRowIds: [message.id], missingFields: [], modelId: "host", model: "host" };
    } else if (isPendingCancellation(message.text.trim()) && pending) {
      result = { action: "chat", relation: "supplement", sourceRowIds: [message.id], missingFields: [], modelId: "host", model: "host", input: message.text.trim(), continuesPending: true };
    } else if (isNonExecutingRequest(message.text)) {
      result = { action: "chat", relation: "new", sourceRowIds: [message.id], missingFields: [], modelId: "host", model: "host" };
    } else if (claim.state === "claimed") {
      let stage = "model_call";
      try {
        const budget = AbortSignal.timeout(8000);
        const release = await this.requestIntentSemaphore.acquire(budget);
        try { result = await this.options.requestUnderstandingRouter!.classify(input, budget); }
        finally { release(); }
        stage = "result_validation";
        const { modelId, model, fallbackUsed, unavailable, ...decision } = result;
        result = { ...validateRequestUnderstanding(decision, input), modelId, model, ...(fallbackUsed ? { fallbackUsed } : {}) };
        if (!modelId || !model) throw new Error("request_intent_invalid_model");
      } catch (error) {
        const invalidResult = error instanceof Error && /^request_intent_invalid_[a-z_]+$/u.test(error.message);
        const errorCode = invalidResult ? error.message : stage === "model_call" ? "request_intent_model_failed" : "request_intent_invalid_result";
        logWarn("Request intent failed.", { sourceRowId: message.id, stage: invalidResult ? "result_validation" : stage, errorCode });
        const nonTask = /怎么|如何|教程|不要|不用|取消|他说|她说|说过|支持|会不会/u.test(message.text);
        const action = clearLocalImageAction(message.text) ?? (!message.text.trim() && rows.some(row => parseImages(row.images_json).length) ? "vision" : !nonTask && /提醒|搜索|查一下|查找|做个|生成|改图|朗读|唱首|总结|排行/u.test(message.text) ? "clarify" : "chat");
        result = { action, relation: message.text.trim() ? "new" : "follow_up", sourceRowIds: message.text.trim() ? [message.id] : [...rows.slice(-11).map(row => row.id), message.id], missingFields: [], modelId: "host", model: "host", unavailable: true };
        this.metrics.inc("request_intent_unavailable");
      }
    } else {
      logWarn("Request intent failed.", { sourceRowId: message.id, stage: "lease", errorCode: saved?.errorCode ?? this.requestIntents.get(message.id)?.errorCode ?? "result_unknown" });
      result = { action: "clarify", relation: "new", sourceRowIds: [message.id], missingFields: [], modelId: "host", model: "host", unavailable: true };
    }
    const explicitOpinions = explicitSelfFollowUp ? opinionContextCandidates(input) : [];
    if (explicitSelfFollowUp && !parsed.replyMessageId && !input.facts.attachmentCount && explicitOpinions.length !== 1 && !result.opinionAnchorRowId) {
      result = { action: "clarify", relation: "follow_up", sourceRowIds: [message.id], missingFields: [], modelId: "host", model: "host" };
    } else if (result.action !== "member_evaluation" && !targetOnly && !imageCritique && !addressedWorkProfileQuestion && !workProfileAnchor) {
      result = retainRequestContext(result, input);
    }
    // A new independent question cannot inherit old text merely because it was offered.
    // Spoken answers retain the existing answer-then-audio chain; reading the request aloud is not an answer.
    if (result.action === "speech" && /(?:用|发|以)语音(?:回答|回复|说)/u.test(message.text)) result.action = "chat";
    if (result.relation === "new" && !result.continuesPending && !result.opinionAnchorRowId && message.text.trim() && !parsed.replyMessageId) {
      result.sourceRowIds = [message.id];
      for (const key of ["input", "time", "content", "avatarTarget"] as const) if (result[key] && !input.sanitizedText.includes(result[key]!)) delete result[key];
      delete result.mediaSourceRowId;
      delete result.mediaSourceRowIds;
    }
    if (["vision", "edit"].includes(result.action) && !result.opinionAnchorRowId && !parsed.replyMessageId && !input.facts.attachmentCount) {
      const latest = [...offered].filter(row => row.user_id === message.user_id && row.created_at >= message.created_at - 120000 && parseImages(row.images_json).length && !this.sharedDb.isRetracted(row.group_id, row.msg_id)).sort((a, b) => b.id - a.id)[0];
      result.sourceRowIds = result.sourceRowIds.filter(id => id === message.id || !offered.find(row => row.id === id && parseImages(row.images_json).length));
      if (latest) {
        result.mediaSourceRowId = latest.id;
        result.mediaSourceRowIds = [latest.id];
        result.sourceRowIds = [...new Set([latest.id, ...result.sourceRowIds])].slice(0, 12);
      } else if (result.action === "edit") result.missingFields = [...new Set([...result.missingFields, "reference" as const])];
    }
    if (claim.state === "claimed") {
      if (!await this.persistRequestUnderstanding(message.id, claim.token, result)) throw new ImageIntentRoutePendingError();
    }
    logInfo("Request understood.", { sourceRowId: message.id, action: result.action, modelId: result.modelId, fallbackUsed: result.fallbackUsed === true, unavailable: result.unavailable === true,
      candidateRowIds: offered.map(row => row.id), selectedRowIds: result.sourceRowIds, opinionAnchorRowId: result.opinionAnchorRowId,
      mediaSourceRowIds: requestMediaSourceRowIds(result), evidenceCount: result.sourceRowIds.length });
    this.metrics.inc(`request_intent_${result.action}`);
    return this.requestIntents.get(message.id)?.result ?? result;
  }

  private async persistRequestUnderstanding(sourceRowId: number, token: string, result: RequestUnderstanding): Promise<boolean> {
    const retryDelays = [50, 150];
    for (let attempt = 1; ; attempt++) {
      try {
        if (!this.requestIntents.complete(sourceRowId, token, result)) {
          this.metrics.inc("request_intent_lease_lost");
          logWarn("Request intent failed.", { sourceRowId, stage: "lease", errorCode: "request_intent_lease_lost", attempt });
          return false;
        }
      } catch (error) {
        const sqliteCode = error && typeof error === "object" && "errcode" in error && typeof error.errcode === "number" ? error.errcode : undefined;
        const locked = sqliteCode !== undefined && [5, 6].includes(sqliteCode & 0xff);
        const retry = locked && attempt <= retryDelays.length;
        this.metrics.inc(retry ? "request_intent_save_retry" : "request_intent_save_failed");
        logWarn("Request intent failed.", { sourceRowId, stage: "database_save", errorCode: locked ? "request_intent_sqlite_busy" : "request_intent_save_failed", sqliteCode, attempt, retry });
        if (!retry) throw error;
        await delay(retryDelays[attempt - 1]);
        continue;
      }
      logInfo("Request intent saved.", { sourceRowId, stage: "database_save", attempt });
      return true;
    }
  }

  private async handleUnderstoodRequest(message: IngressMessageRow, done: () => Promise<void>, handoff: (key: string) => Promise<void>, currentKey: string): Promise<void> {
    const understanding = await this.understandRequest(message);
    if (!understanding) throw new ImageIntentRoutePendingError();
    const imageAction = ["generate", "edit", "avatar_edit"].includes(understanding.action);
    const conversation = ["chat", "vision", "web_lookup"].includes(understanding.action);
    this.requestFeedback.track(message.id, imageAction ? "image" : conversation ? "conversation" : "task");
    const route = conversation ? this.contextRepository.getRouteBySourceRowId(message.id) ?? await this.options.botApp.prepareConversationRoute({
      sourceRowId: message.id, groupId: message.group_id, userId: message.user_id, sourceMessageId: message.msg_id,
      replyToMessageId: message.reply_to ?? undefined, text: message.text, hasImages: parseImages(message.images_json).length > 0, nowMs: message.created_at,
    }, undefined, understanding) : undefined;
    const key = ["member_evaluation", "chat_history_qa"].includes(understanding.action) ? `${message.group_id}:request-intent:${message.user_id}` : conversation && route ? `${message.group_id}:${route.branchId}` : `${message.group_id}:${imageAction ? "image" : `request-${understanding.action}`}:${message.user_id}`;
    if (currentKey !== key) { await handoff(key); return; }
    const evidence = understanding.sourceRowIds.filter(id => id !== message.id).map(id => this.sharedDb.db.prepare("SELECT * FROM messages WHERE id=? AND group_id=? AND id<?").get(id, message.group_id, message.id) as unknown as IngressMessageRow | undefined);
    const policy = await this.options.botApp.requestUnderstandingPolicy(this.buildEvent(message));
    if (evidence.some(row => !row || policy.excludedUserIds.includes(row.user_id) || this.sharedDb.isRetracted(row.group_id, row.msg_id) ||
        (understanding.action === "chat_history_qa" && row.user_id !== message.user_id))) {
      this.requestFeedback.fail(message.id);
      await this.options.botApp.replyToUnderstoodRequest(this.buildEvent(message), understanding.action === "chat_history_qa" ? "上一条问题已不可用，请重新提问。" : understanding.action === "member_evaluation" ? "这条人物问题已经读不到了，重新问一下或 @ 那位群友？" : "刚才那条内容现在读不到了，重新发一下图片或引用对应消息？"); await done(); return;
    }
    const sourceText = [...evidence.filter(row => row?.user_id === message.user_id).map(row => row!.text), message.text].filter(Boolean).join("\n");
    if (route && this.contextRepository.hasAssistantReplyForTurn(route.branchId, route.turnId)) { await done(); return; }
    const conversationUnavailable = conversation ? await this.options.botApp.understoodConversationUnavailable(this.buildEvent(message), understanding.action) : undefined;
    if (conversationUnavailable) {
      if (this.requestIntents.beginExecution(message.id) === "started") {
        await this.runWithRequestContext(message.id, () => this.options.botApp.replyToUnderstoodRequest(this.buildEvent(message), conversationUnavailable));
        this.requestIntents.finishExecution(message.id, true);
      }
      this.requestFeedback.fail(message.id); await done(); return;
    }
    if (!policy.allowed) { await done(); return; }
    const cancellation = understanding.modelId === "host" && isPendingCancellation(message.text.trim()) && this.requestIntents.pending(message.group_id, message.user_id, message.created_at);
    const fenced = !imageAction && !conversation || Boolean(cancellation) || (!message.text.trim() && !sourceText.trim() && understanding.action === "chat");
    if (fenced) {
      const execution = this.requestIntents.beginExecution(message.id);
      if (execution !== "started") {
        if (execution === "unknown") this.requestFeedback.fail(message.id);
        else this.requestFeedback.finish(message.id);
        if (execution === "unknown") await this.options.botApp.replyToUnderstoodRequest(this.buildEvent(message), "上次请求的执行结果尚未确认，为避免重复操作没有再次执行。可以先查看进度。");
        await done(); return;
      }
    }
    if (route && !this.contextRepository.orchestration.isTaskCurrent(message.id)) { await done(); return; }
    const controller = new AbortController();
    const inflight = this.inflight.begin(key);
    const cancelPoll = setInterval(() => {
      if (this.sharedDb.getInflight(key)?.cancel_requested || (route && !this.contextRepository.orchestration.isTaskCurrent(message.id))) controller.abort();
    }, 100);
    cancelPoll.unref();
    const prior = this.requestIntents.pending(message.group_id, message.user_id, message.created_at);
    const continuing = prior && prior.sourceRowId < message.id && prior.result.action === understanding.action &&
      (understanding.continuesPending || understanding.relation !== "new" ||
       (understanding.missingFields.length && message.text === this.sharedDb.db.prepare("SELECT text FROM messages WHERE id=?").get(prior.sourceRowId)?.text));
    const asked = prior && continuing ? this.requestIntents.asked(prior.sourceRowId) : {};
    const clarify: Clarify = (field, first, example) => {
      const prompt = nextQuestion(asked, field, first, example);
      this.requestIntents.recordAsked(message.id, asked);
      if (!prompt) this.metrics.inc("task_clarification_suppressed");
      return prompt;
    };
    let waiting = understanding.missingFields.length > 0 || understanding.action === "clarify" && !understanding.unavailable;
    try {
      await this.runWithRequestContext(message.id, async () => {
      if (cancellation) {
        const previous = cancellation.result;
        if (["generate", "edit", "avatar_edit"].includes(previous.action)) {
          const natural = await this.getNaturalImageRoute(message, { understanding });
          if (natural?.kind === "clarification") await this.options.botApp.handleGroupMessage(natural.event, controller.signal, undefined, { naturalImageRequest: natural.request, naturalImageRoutingDecided: true });
          else await this.options.botApp.replyToUnderstoodRequest(this.buildEvent(message), "已取消待补充的请求。");
        } else if (previous.action === "reminder") await this.options.botApp.handleUnderstoodAction(this.buildEvent(message), { ...understanding, action: "reminder", continuesPending: true }, message.text, controller.signal);
        else await this.options.botApp.replyToUnderstoodRequest(this.buildEvent(message), "已取消待补充的请求。");
        waiting = false;
      } else if (imageAction) {
        const natural = await this.getNaturalImageRoute(message, { understanding });
        if (!natural || natural.kind === "chat") {
          waiting = false;
          await this.options.botApp.replyToUnderstoodRequest(this.buildEvent(message), "图片能力当前不可用或未开启，这次没有生成图片。");
        } else if (natural.kind === "pending") throw new ImageIntentRoutePendingError();
        else {
          waiting = natural.kind === "clarification" && natural.request.reason !== "request_cancelled";
          if (!waiting) await this.trackAssistedRequest(message, "image");
          await this.options.botApp.handleGroupMessage(natural.event, controller.signal, undefined, {
            imageRequestSourceRowId: message.id, naturalImageRequest: natural.request, naturalImageRoutingDecided: true,
            hasTrustedBotMention: natural.hasTrustedBotMention, hasTrustedReply: natural.hasTrustedReply,
            replyIsGeneratedImage: natural.replyIsGeneratedImage,
            onMissingImageReference: reason => {
              const retry = this.retryImageReference(message.id, reason);
              waiting = Boolean(retry);
              return retry?.text;
            },
          });
        }
      } else if (understanding.action === "chat_history_qa") {
        const sources = [...evidence.map(row => row!), message];
        waiting = await this.options.botApp.handleHistoryQuestion(this.buildEvent(message), {
          sourceRowId: message.id, receivedAt: message.created_at,
          clarify, turns: sources.map(row => ({ event: this.buildEvent(row), sourceRowId: row.id })),
        }, controller.signal) === "waiting";
        this.requestIntents.recordHistoryOutcome(message.id, waiting);
      } else if (understanding.action === "member_evaluation") {
        const inheritedTargetUserId = understanding.relation === "follow_up" && evidence[0]
          ? this.requestIntents.get(evidence[0].id)?.result?.memberEvaluationTargetUserId : undefined;
        const previousRequestTexts = evidence.filter(row => row?.user_id === message.user_id)
          .map(row => structuredRequestText(restoreCanonicalMessageSegments(row!.canonical_segments_json) ?? [row!.text]));
        const outcome = await this.options.botApp.handleMemberEvaluation(this.buildEvent(message), {
          sourceRowId: message.id, receivedAt: message.created_at,
          supplement: understanding.relation === "supplement", inheritedTargetUserId, previousRequestTexts, clarify,
        }, controller.signal);
        waiting = outcome === "waiting";
        this.requestIntents.recordMemberEvaluationOutcome(message.id, outcome || undefined);
      } else if (conversation) {
        const segments = restoreCanonicalMessageSegments(message.canonical_segments_json);
        const plain = segments ? structuredRequestText(segments) : message.text.trim();
        const parsed = segments ? parseGroupMessage(segments, this.options.botApp.getBotQq()) : undefined;
        if (understanding.modelId === "host" && understanding.action === "chat" && !plain && parsed?.verifiedMentionUserIds.length && !parsed.images.length) {
          await this.options.botApp.replyToUnderstoodRequest(this.buildEvent(message), "你想了解这位群友什么？");
        } else if (understanding.modelId === "host" && understanding.action === "chat" && isIncompleteLivestreamQuestion(plain)) {
          await this.options.botApp.replyToUnderstoodRequest(this.buildEvent(message), "你说的是哪个直播梗？给我个主播或平台线索，我就能接着聊。");
        } else if (!message.text.trim() && !parseImages(message.images_json).length && !sourceText.trim() && understanding.action !== "vision") {
          await this.options.botApp.replyToUnderstoodRequest(this.buildEvent(message), "在，想让我看看什么？");
        } else {
          await this.trackAssistedRequest(message, "conversation");
          if (route) this.contextRepository.orchestration.setTaskStatus(message.id, "running");
          const event = this.buildEvent(message);
          let effective = !message.text.trim() ? { ...event, message: [...(Array.isArray(event.message) ? event.message : []), { type: "text" as const, data: { text: understanding.action === "chat" && parsed?.replyMessageId ? "回应我引用的内容。" : `请结合我刚发的内容回应：\n${sourceText || "[图片消息]"}` } }] } : event;
          const correction = understanding.modelId === "host" && understanding.action === "chat" &&
            understanding.relation === "follow_up" && parsed?.hasAtBot && !parsed.images.length && !parsed.verifiedMentionUserIds.length
            ? parseMemberWorkProfileCorrection(plain) : undefined;
          const followUp = understanding.modelId === "host" && understanding.action === "chat" &&
            understanding.relation === "follow_up" && !parsed?.images.length && !parsed?.verifiedMentionUserIds.length
            ? parseMemberWorkProfileQuestion(plain) : undefined;
          if (followUp && /^(?:那|那么)?[他她]$/u.test(followUp.subject) && evidence[0]?.user_id === message.user_id) {
            const previous = restoreCanonicalMessageSegments(evidence[0].canonical_segments_json);
            const subject = previous && parseMemberWorkProfileQuestion(structuredRequestText(previous))?.subject;
            const mentions = previous?.filter(segment => typeof segment !== "string" && segment.type === "at" &&
              String(segment.data?.qq) !== this.options.botApp.getBotQq()) ?? [];
            if (subject || mentions.length) {
              effective = { ...event, message: [
                { type: "at", data: { qq: this.options.botApp.getBotQq() } }, ...mentions,
                { type: "text", data: { text: (subject ?? "") + followUp.question } },
              ] };
            }
          }
          const previousWorkQuestion = correction && evidence[0]?.user_id === message.user_id
            ? parseMemberWorkProfileQuestion(evidence[0].text) : undefined;
          await this.options.botApp.handleGroupMessage(effective, controller.signal, route, {
            naturalImageRoutingDecided: true, allowReplyWithoutMention: true, requestUnderstanding: understanding,
            memberWorkProfileCorrection: correction && previousWorkQuestion
              ? { ...correction, question: previousWorkQuestion.question } : undefined,
          });
          if (route) this.contextRepository.orchestration.setTaskStatus(message.id, "awaiting_delivery");
        }
      } else {
        this.requestFeedback.track(message.id, "task");
        this.requestFeedback.start(message.id);
        waiting = await this.options.botApp.handleUnderstoodAction(this.buildEvent(message), understanding, sourceText, controller.signal, clarify) === "waiting";
      }
      });
      const previousPending = this.requestIntents.pending(message.group_id, message.user_id, message.created_at);
      waiting = this.requestIntents.settle(
        message.group_id, message.user_id, message.id, waiting, message.created_at, imageAction ? Date.now() : undefined,
        continuing ? prior?.sourceRowId : undefined,
      ) && waiting;
      if (previousPending && previousPending.sourceRowId < message.id) this.requestFeedback.settleWaiting(previousPending.sourceRowId);
      if (continuing && !waiting && !cancellation) this.metrics.inc("task_supplement_completed");
      if (!waiting) this.requestIntents.consume(message.id, ["chat_history_qa", "member_evaluation"].includes(understanding.action) ? [message.id] : understanding.sourceRowIds);
      this.requestFeedback.finish(message.id);
      if (waiting) this.requestFeedback.wait(message.id);
      if (fenced) this.requestIntents.finishExecution(message.id);
      await done();
    } catch (error) {
      this.requestFeedback.fail(message.id);
      if (fenced) this.requestIntents.finishExecution(message.id, true);
      if (route) this.contextRepository.orchestration.setTaskStatus(message.id, "failed");
      throw error;
    } finally {
      clearInterval(cancelPoll);
      this.inflight.end(key, inflight.taskId);
    }
  }

  private async getNaturalImageRoute(message: {
    id: number;
    group_id: string;
    user_id: string;
    msg_id: string;
    msg_time: number;
    text: string;
    images_json?: string;
    sender_card?: string | null;
    sender_nickname?: string | null;
    sender_role?: string | null;
    reply_to?: string | null;
    verified_mention_user_ids_json?: string;
    canonical_segments_json?: string | null;
    has_at_bot?: number;
  }, options: { classify?: boolean; understanding?: RequestUnderstanding } = {}): Promise<NaturalImageRoute | undefined> {
    const event = this.buildEvent(message);
    const canonicalSegments = restoreCanonicalMessageSegments(message.canonical_segments_json);
    const hostPendingAvatarTarget = this.pendingAvatarTargetSupplement(message);
    // A host-approved bare target supplement is first routed through the
    // intent lane and then handed off to the image lane.  Once the waiting
    // row has been atomically completed, its durable route is the sole
    // authority that keeps this exact inbound message eligible for readback.
    const persisted = this.imageIntentRoutes.getBySourceRow(message.id);
    if (!options.understanding && !hostPendingAvatarTarget && !message.text.trim() && parseImages(message.images_json).length === 0) return undefined;
    // Explicit #生图 / #改图 retain their established command path. They
    // must never spend an intent-classification request or inherit a model
    // choice from this optional natural-language plugin.
    if (await this.isImageGenerationCommand(message.text) || await this.options.botApp.isSystemCommand(message.text) || await this.options.botApp.isLocallyRoutableRequest?.(event)) {
      return undefined;
    }

    const hasTrustedBotMention = Boolean(canonicalSegments?.some((segment) =>
      typeof segment !== "string" &&
      segment.type === "at" &&
      String(segment.data?.qq ?? "").trim() === this.options.botApp.getBotQq(),
    ));
    // A legacy `reply_to` has no ordered segment provenance. Do not let it
    // authorize a continuous natural edit; current ingress rows always carry
    // this matching structured reply segment.
    const hasTrustedReply = Boolean(
      message.reply_to && canonicalSegments?.some((segment) =>
        typeof segment !== "string" &&
        segment.type === "reply" &&
        String(segment.data?.id ?? "").trim() === message.reply_to,
      ),
    );
    const replyIsGeneratedImage = hasTrustedReply && this.isAvailableGeneratedImageReply(
      message.group_id,
      message.reply_to,
    );
    const imageWait = hostPendingAvatarTarget?.pending ?? this.imagePendingRequests.get(message.id);
    const requestWait = options.understanding?.continuesPending
      ? this.requestIntents.pending(message.group_id, message.user_id, Date.now())
      : undefined;
    const hasPendingAuthorization = Boolean(hostPendingAvatarTarget || persisted?.materialization?.pendingSourceRowId !== undefined ||
      (imageWait && requestWait?.sourceRowId === imageWait.latestSourceRowId));
    if (!hasTrustedBotMention && !replyIsGeneratedImage && !hasPendingAuthorization) return undefined;

    const routingEnabled = this.options.botApp.isNaturalImageRoutingEnabled
      ? await this.options.botApp.isNaturalImageRoutingEnabled(message.group_id)
      : true;
    if (!routingEnabled) return undefined;

    const base: NaturalImageRouteBase = {
      event,
      hasTrustedBotMention,
      hasPendingAuthorization,
      hasTrustedReply,
      replyIsGeneratedImage,
    };

    if (this.options.botApp.canRouteNaturalImageRequest && !await this.options.botApp.canRouteNaturalImageRequest(event)) {
      return { ...base, kind: "chat" };
    }
    const router = this.options.imageIntentRouter;
    if (!router && !options.understanding && !hostPendingAvatarTarget && !persisted) {
      // Natural requests only enter through the intent model. The legacy
      // parser remains available for explicit image commands inside BotApp.
      return { ...base, kind: "chat" };
    }

    if (persisted && persisted.status !== "classifying") {
      this.metrics.inc("image_intent_router_duplicate_reused");
      return this.routeFromPersistedImageIntent(persisted, base);
    }

    // A missing or disabled router is a terminal, per-message ordinary-chat
    // decision. Persisting it stops key selection and retries from repeatedly
    // probing settings or falling back to the legacy keyword parser.
    if (!persisted && !options.understanding && !hostPendingAvatarTarget && !await router!.isConfigured()) {
      const unavailable = this.imageIntentRoutes.recordUnavailable({
        sourceRowId: message.id,
        errorCode: "model_not_configured",
      });
      if (unavailable.created) this.metrics.inc("image_intent_router_unavailable");
      return this.routeFromPersistedImageIntent(unavailable.route, base);
    }

    // `keyOf` calls this preflight mode. It establishes only that the inbound
    // event is eligible for the plugin; starting a lease or awaiting a remote
    // tool call here would serially stall the entire ConsumerRunner poll batch.
    if (options.classify === false) {
      return { ...base, kind: "pending" };
    }

    const claim = this.imageIntentRoutes.claim({
      sourceRowId: message.id,
      ...(this.options.imageIntentRouteLeaseMs === undefined
        ? {}
        : { leaseMs: this.options.imageIntentRouteLeaseMs }),
    });
    if (claim.state === "resolved") {
      if (claim.route.errorCode === "result_unknown") {
        this.metrics.inc("image_intent_router_result_unknown");
      }
      this.metrics.inc("image_intent_router_duplicate_reused");
      return this.routeFromPersistedImageIntent(claim.route, base);
    }
    if (claim.state === "busy") {
      return { ...base, kind: "pending" };
    }

    const pending = hasTrustedBotMention || hasPendingAuthorization ? imageWait : undefined;
    const previous = hostPendingAvatarTarget?.previous ?? (pending ? this.imageIntentRoutes.getBySourceRow(pending.latestSourceRowId) : undefined);
    const previousSources = previous?.materialization?.sourceRowIds ?? (pending ? [pending.latestSourceRowId] : []);
    const pendingEvents = previousSources.map(id => this.imageSourceEvent(id, base)).filter(event => event !== undefined);
    const cancelled = Boolean(pending && /^(?:取消|算了|不用了|不要了|停止|取消生图|取消改图|取消图片请求)[。！!]?$/u.test(
      parseGroupMessage(event.message, this.options.botApp.getBotQq()).text.trim()));
    try {
      const classified: ImageIntentRoute = cancelled ? { action: "chat", modelId: "host", model: "host" } : hostPendingAvatarTarget ? {
        action: "avatar_edit",
        avatarTarget: hostPendingAvatarTarget.excerpt,
        missingFields: previous?.materialization?.missingFields.filter(field => field !== "target") ?? [],
        continuesPending: true,
        modelId: "host",
        model: "host",
      } : options.understanding ? {
        action: options.understanding.action as ImageIntentRoute["action"], ...imageDetailsFromUnderstanding(options.understanding),
        modelId: options.understanding.modelId, model: options.understanding.model,
      } : await this.backgroundLlmGate(async () => {
        // Claim ownership once more after the semaphore wait.  This closes the
        // crash/replay window where another worker can terminalize an expired
        // route before this worker actually reaches the upstream model.
        const ownsLease = this.imageIntentRoutes.renewLease({
          sourceRowId: message.id,
          leaseToken: claim.leaseToken,
          ...(this.options.imageIntentRouteLeaseMs === undefined
            ? {}
            : { leaseMs: this.options.imageIntentRouteLeaseMs }),
        });
        if (!ownsLease) throw new ImageIntentRouteLeaseLostError();
        return router!.classify({
          sanitizedText: imageIntentText(canonicalSegments, this.options.botApp.getBotQq(), message.id).text,
          ...(pending && previous?.action && pendingEvents.length === previousSources.length ? { pending: {
            action: previous.action,
            missingFields: previous.materialization?.missingFields ?? [],
            messages: pendingEvents.map((event, index) => imageIntentText(event.message, this.options.botApp.getBotQq(), previousSources[index]).text),
          } } : {}),
          facts: {
            hasTrustedBotMention,
            hasTrustedReply,
            replyIsGeneratedImage,
            attachmentCount: parseImages(message.images_json).length,
          },
        });
      });
      const isImage = classified.action !== "chat" && classified.action !== "clarification";
      const continuation = classified.continuesPending === true && pending && pendingEvents.length === previousSources.length ? pending : undefined;
      // A continuation without a live request must not turn a short fragment into a new image request.
      const staleContinuation = classified.continuesPending === true && !continuation;
      const materialization: ImageIntentMaterialization = {
        sourceRowIds: continuation ? [...previousSources.slice(0, 1), ...previousSources.slice(1).slice(-6), message.id] :
          options.understanding ? [...new Set([...options.understanding.sourceRowIds.filter(id => id !== message.id && this.imageSourceEvent(id, base)), message.id])].sort((a, b) => a - b).slice(-8) : [message.id],
        missingFields: classified.missingFields ?? [],
        ...(continuation ? { pendingSourceRowId: continuation.sourceRowId, target: previous?.materialization?.target } : {}),
      };
      if (classified.avatarTarget) {
        materialization.target = this.findAvatarTargetSpan(
          materialization.sourceRowIds,
          classified.avatarTarget,
          base,
          continuation && previous?.materialization?.missingFields.includes("target")
            ? message.id
            : undefined,
        );
        if (!materialization.target) materialization.missingFields = [...new Set([...materialization.missingFields, "target" as const])];
      }
      if (classified.action === "avatar_edit" && !materialization.target) {
        const display = imageIntentText(canonicalSegments, this.options.botApp.getBotQq(), message.id);
        const mentions = [...display.targets.keys()].filter(token => token.startsWith("[MEMBER_MENTION_"));
        // The current message can fill the missing field only when it
        // explicitly attaches exactly one structured member @ to "头像".
        if (mentions.length === 1) {
          materialization.target = this.findAvatarTargetSpan([message.id], mentions[0]!, base);
          if (materialization.target) materialization.missingFields = materialization.missingFields.filter(field => field !== "target");
        }
      }
      let action = staleContinuation ? "chat" as const : classified.action;
      const assembled = this.assembleImageIntent(materialization, base, action);
      if (assembled && isImage) {
        const actual = parseGroupMessage(assembled.base.event.message, this.options.botApp.getBotQq());
        const hasRef = actual.images.length > 0 || assembled.base.hasTrustedReply;
        const knownInstruction = hasEditInstruction(actual.text) ||
          (continuation && previous?.materialization?.missingFields.includes("reference") &&
           !previous.materialization.missingFields.includes("instruction"));
        materialization.missingFields = materialization.missingFields.filter(field =>
          !(field === "reference" && hasRef) && !(field === "target" && materialization.target) &&
          !(field === "instruction" && action === "edit" && knownInstruction));
        if (action === "edit" && !hasRef && !materialization.missingFields.includes("reference")) {
          materialization.missingFields.push("reference");
        }
        if (action === "edit" && !knownInstruction && continuation &&
            previous?.materialization?.missingFields.includes("instruction") &&
            !structuredRequestText(canonicalSegments ?? []).trim() && !materialization.missingFields.includes("instruction")) {
          materialization.missingFields.push("instruction");
        }
        if (classified.missingFields?.some(field => !materialization.missingFields.includes(field))) {
          this.metrics.inc("task_missing_field_corrected");
        }
        assembled.details.missingFields = materialization.missingFields;
      }
      const request = isImage && !staleContinuation && assembled
        ? await this.options.botApp.getNaturalImageRequestForIntent(assembled.base.event, assembled.base, action, assembled.details)
        : undefined;
      const saved = this.imageIntentRoutes.runAtomically(() => {
        // Validate lease ownership before changing the pending state.
        const now = Date.now();
        const owned = this.imageIntentRoutes.getBySourceRow(message.id);
        if (owned?.status !== "classifying" || owned.leaseToken !== claim.leaseToken || (owned.leaseExpiresAt ?? 0) <= now) throw new ImageIntentRouteLeaseLostError();
        if (cancelled) {
          if (!this.imagePendingRequests.settle({ sourceRowId: message.id, outcome: "cancelled", continuation: pending, now })) {
            action = "chat";
          }
        } else if (isImage && !staleContinuation && request) {
          if (request.kind === "clarification") {
            if (request.reason === "missing_reference") materialization.missingFields = [...new Set([...materialization.missingFields, "reference" as const])];
            if (request.reason === "missing_avatar_target" || request.reason === "avatar_syntax") materialization.missingFields = [...new Set([...materialization.missingFields, "target" as const])];
            if (request.reason === "missing_prompt" || request.reason === "missing_edit_instruction") materialization.missingFields = [...new Set([...materialization.missingFields, "instruction" as const])];
          }
          if (request.kind === "clarification") {
            const field = imageQuestionField(request.reason);
            const asked = { ...(continuation ? previous?.materialization?.asked : undefined) };
            if (!nextQuestion(asked, field, "first")) {
              materialization.silent = true;
              this.metrics.inc("task_clarification_suppressed");
            }
            materialization.asked = asked;
          } else {
            materialization.missingFields = [];
          }
          if (options.understanding) this.requestIntents.reconcileImageFields(message.id, materialization.missingFields);
          const outcome = request.kind === "clarification" ? "waiting" : "completed";
          const settled = this.imagePendingRequests.settle({
            sourceRowId: message.id,
            outcome,
            continuation,
            now,
          });
          if (!settled) action = "chat";
          // A short, host-validated target reply bypasses the request
          // understanding model. Keep its parallel pending ledger in lockstep
          // with the image ledger so a completed target cannot be carried into
          // the next ordinary message as a stale "missing target" request.
          else if (hostPendingAvatarTarget && continuation) {
            const expectedSourceRowId = continuation.latestSourceRowId;
            const pendingRequest = this.requestIntents.pending(
              message.group_id,
              message.user_id,
              now,
            );
            // Natural-image-only flows do not have a request-intent wait.
            // They must still retain their image wait when the target filled
            // in here leaves another required field (such as instruction).
            if (pendingRequest?.sourceRowId === expectedSourceRowId && outcome === "completed") {
              if (!this.requestIntents.clearPendingIfSource(
                message.group_id,
                message.user_id,
                expectedSourceRowId,
                now,
              )) throw new ImageIntentRouteLeaseLostError();
            } else if (pendingRequest?.sourceRowId === expectedSourceRowId) {
              const advanced = this.requestIntents.advancePendingIfSource({
                groupId: message.group_id,
                userId: message.user_id,
                expectedSourceRowId,
                successorSourceRowId: message.id,
                result: {
                  action: "avatar_edit",
                  relation: "supplement",
                  sourceRowIds: materialization.sourceRowIds,
                  missingFields: materialization.missingFields,
                  continuesPending: true,
                  modelId: "host",
                  model: "host",
                },
                now,
                expiresAt: continuation.expiresAt,
              });
              // Both ledgers are written in this transaction.  A stale
              // compare-and-set must roll back the image transition too.
              if (!advanced) throw new ImageIntentRouteLeaseLostError();
            }
            if (pendingRequest?.sourceRowId === expectedSourceRowId) this.requestFeedback.settleWaiting(expectedSourceRowId);
          } else if (options.understanding && outcome === "waiting") {
            const previousWait = this.requestIntents.pending(message.group_id, message.user_id, now);
            const published = this.requestIntents.settle(message.group_id, message.user_id, message.id, true, now, now);
            if (published && previousWait && previousWait.sourceRowId < message.id) {
              this.requestFeedback.settleWaiting(previousWait.sourceRowId);
            }
          }
        }
        const completed = this.imageIntentRoutes.complete({
          sourceRowId: message.id, leaseToken: claim.leaseToken, action,
          materialization: { ...materialization, ...(cancelled ? { cancelled: true } : {}) },
          modelId: classified.modelId, model: classified.model,
          now,
        });
        // Never commit a consumed wait without its terminal route. Throwing
        // rolls both writes back if ownership changed or readback failed.
        if (!completed) throw new ImageIntentRouteLeaseLostError();
        return completed;
      });
      if (!saved) {
        // A reclaimed lease completed first. Its durable answer, if any, is
        // the only result allowed to guide this inbound message.
        return this.routeFromPersistedImageIntent(
          this.imageIntentRoutes.getBySourceRow(message.id) ?? claim.route,
          base,
        );
      }
      this.metrics.inc(`image_intent_router_classified_${classified.action}`);
      return this.routeFromPersistedImageIntent(saved, base);
    } catch (error) {
      if (error instanceof ImageIntentRouteLeaseLostError) {
        // Claim performs the expiry transition atomically.  It cannot issue a
        // new router call, so a delayed owner remains fail-closed to chat.
        const recovered = this.imageIntentRoutes.claim({
          sourceRowId: message.id,
          ...(this.options.imageIntentRouteLeaseMs === undefined
            ? {}
            : { leaseMs: this.options.imageIntentRouteLeaseMs }),
        });
        if (recovered.state === "resolved") {
          if (recovered.route.errorCode === "result_unknown") {
            this.metrics.inc("image_intent_router_result_unknown");
          }
          return this.routeFromPersistedImageIntent(recovered.route, base);
        }
        return { ...base, kind: "pending" };
      }
      const routerError = error instanceof ImageIntentRouterError ? error : undefined;
      const errorCode = routerError?.code ?? "unavailable";
      const saved = this.imageIntentRoutes.markUnavailable({
        sourceRowId: message.id,
        leaseToken: claim.leaseToken,
        errorCode,
        ...(routerError?.modelId && routerError.model
          ? { modelId: routerError.modelId, model: routerError.model }
          : {}),
      });
      if (!saved) {
        return this.routeFromPersistedImageIntent(
          this.imageIntentRoutes.getBySourceRow(message.id) ?? claim.route,
          base,
        );
      }
      this.metrics.inc("image_intent_router_unavailable");
      logWarn("Image intent router failed closed to ordinary conversation.", {
        sourceRowId: message.id,
        errorCode,
      });
      return this.routeFromPersistedImageIntent(saved, base);
    }
  }

  /** Reopen only a pre-submission local reference failure. Never retry a submitted image job. */
  private retryImageReference(sourceRowId: number, reason: string) {
    return this.imageIntentRoutes.runAtomically(() => {
      const route = this.imageIntentRoutes.getBySourceRow(sourceRowId);
      const meta = route?.materialization;
      if (route?.action !== "edit" || !meta) return;
      const updated = this.sharedDb.db.prepare(`UPDATE image_pending_requests SET status='waiting'
        WHERE latest_source_row_id=? AND status='completed' AND expires_at>?
        AND NOT EXISTS (SELECT 1 FROM image_requests WHERE source_row_id=?)
        AND NOT EXISTS (SELECT 1 FROM messages original JOIN messages newer ON newer.group_id=original.group_id
          AND newer.user_id=original.user_id AND newer.id>original.id JOIN image_pending_requests p ON p.latest_source_row_id=newer.id
          WHERE original.id=?)`).run(sourceRowId, Date.now(), sourceRowId, sourceRowId);
      if (!updated.changes) return;
      const asked = meta.asked ?? {};
      const text = nextQuestion(asked, "reference", reason);
      const saved = serializeImageIntentMaterialization({ ...meta, missingFields: ["reference"], asked, silent: !text });
      this.sharedDb.db.prepare("UPDATE image_intent_routes SET materialization_json=? WHERE source_row_id=?").run(saved, sourceRowId);
      this.requestIntents.reconcileImageFields(sourceRowId, ["reference"]);
      return { text };
    });
  }

  private imageSourceEvent(id: number, base: NaturalImageRouteBase): NapcatGroupMessageEvent | undefined {
    const source = this.sharedDb.db.prepare("SELECT * FROM messages WHERE id = ?").get(id) as IngressMessageRow | undefined;
    if (!source || source.group_id !== String(base.event.group_id) || source.user_id !== String(base.event.user_id) ||
        this.sharedDb.isRetracted(source.group_id, source.msg_id) || !restoreCanonicalMessageSegments(source.canonical_segments_json)) return undefined;
    return this.buildEvent(source);
  }

  /**
   * Finds only a live same-group/same-user avatar request that explicitly
   * asked for a missing target.  It intentionally rejects a route which
   * already had any target binding, so a later short message cannot replace
   * or reinterpret a previous member selection.
   */
  private pendingAvatarTargetSupplement(message: { id: number; canonical_segments_json?: string | null }): PendingAvatarTargetSupplement | undefined {
    const pending = this.imagePendingRequests.get(message.id);
    if (!pending) return undefined;
    const previous = this.imageIntentRoutes.getBySourceRow(pending.latestSourceRowId);
    if (!isAwaitingUnboundAvatarTarget(previous)) return undefined;
    const excerpt = standaloneAvatarTargetExcerpt(
      restoreCanonicalMessageSegments(message.canonical_segments_json),
      this.options.botApp.getBotQq(),
      message.id,
    );
    return excerpt ? { pending, previous, excerpt } : undefined;
  }

  private findAvatarTargetSpan(
    sourceRowIds: readonly number[],
    excerpt: string,
    base: NaturalImageRouteBase,
    standaloneSourceRowId?: number,
  ): ImageIntentMaterialization["target"] | undefined {
    for (const id of [...sourceRowIds].reverse()) {
      const source = this.imageSourceEvent(id, base);
      if (!source) continue;
      const text = imageIntentText(source.message, this.options.botApp.getBotQq(), id).text;
      const start = text.indexOf(excerpt);
      if (start < 0 || text.indexOf(excerpt, start + 1) >= 0 ||
          !isSafeAvatarTargetExcerpt(text, excerpt, start, id === standaloneSourceRowId)) continue;
      return { sourceRowId: id, start, end: start + excerpt.length };
    }
    return undefined;
  }

  private assembleImageIntent(metadata: ImageIntentMaterialization, base: NaturalImageRouteBase, action: ImageIntentRoute["action"]): {
    base: NaturalImageRouteBase; details: NaturalImageIntentDetails;
  } | undefined {
    const events = metadata.sourceRowIds.map(id => this.imageSourceEvent(id, base));
    if (events.some(event => !event)) return undefined;
    let avatarTargetText: string | undefined;
    let avatarTargetPromptText: string | undefined;
    if (metadata.target) {
      const source = this.imageSourceEvent(metadata.target.sourceRowId, base);
      if (!source) return undefined;
      const display = imageIntentText(source.message, this.options.botApp.getBotQq(), metadata.target.sourceRowId);
      const excerpt = display.text.slice(metadata.target.start, metadata.target.end);
      avatarTargetText = restoreImageIntentTarget(excerpt, display.targets);
      avatarTargetPromptText = /^\[MEMBER_MENTION_(?:S\d+_)?\d+\]$/u.test(excerpt) ? "一位群成员" : avatarTargetText;
    }
    // Preserve every real mention in the target source and current message
    // so local target validation can still reject multiple/conflicting @s.
    // Other historical mentions cannot become targets of this avatar request.
    // A reply to the bot's clarification is a conversation anchor, never the image to edit.
    const parsed = events.map(event => parseGroupMessage(event!.message, this.options.botApp.getBotQq()));
    const merge = multiReference.test(parsed.map(item => item.text).join(" "));
    const includeReply = (id?: string) => id && (!this.sharedDb.isKnownBotMessage(String(base.event.group_id), id) ||
      this.isAvailableGeneratedImageReply(String(base.event.group_id), id));
    let referenceIndex = -1;
    if (action === "edit" && metadata.pendingSourceRowId && !merge) {
      parsed.forEach((item, index) => {
        if (item.images.length || includeReply(item.replyMessageId)) referenceIndex = index;
      });
    }
    const segments = events.flatMap((event, index) => [
      ...(Array.isArray(event!.message) ? event!.message : []).filter(segment => {
        if (typeof segment === "string") return true;
        if (referenceIndex >= 0 && index !== referenceIndex && (segment.type === "image" || segment.type === "reply")) return false;
        if (segment.type === "reply" && metadata.pendingSourceRowId && index > 0 &&
            !includeReply(String(segment.data?.id))) return false;
        return true;
      }).filter(segment =>
        typeof segment === "string" || segment.type !== "at" ||
        !metadata.target ||
        metadata.sourceRowIds[index] === metadata.target.sourceRowId ||
        index === events.length - 1 ||
        String(segment.data?.qq ?? "").trim() === this.options.botApp.getBotQq(),
      ),
      ...(index < events.length - 1 ? [{ type: "text" as const, data: { text: " " } }] : []),
    ]);
    const event = { ...base.event, message: segments };
    const { replyMessageId } = parseGroupMessage(segments, this.options.botApp.getBotQq());
    return {
      base: { ...base, event, hasTrustedReply: Boolean(replyMessageId), replyIsGeneratedImage:
        Boolean(replyMessageId && this.isAvailableGeneratedImageReply(String(event.group_id), replyMessageId)) },
      details: {
        ...(avatarTargetText ? { avatarTargetText } : {}),
        ...(avatarTargetPromptText ? { avatarTargetPromptText } : {}),
        missingFields: metadata.missingFields,
      },
    };
  }

  private async routeFromPersistedImageIntent(
    record: ImageIntentRouteRecord,
    base: NaturalImageRouteBase,
  ): Promise<NaturalImageRoute> {
    if (record.status === "classifying") return { ...base, kind: "pending" };
    if (record.status !== "classified" || !record.action) return { ...base, kind: "chat" };
    if (record.invalidMaterialization) return { ...base, kind: "chat" };

    if (record.materialization?.cancelled) return { ...base, kind: "clarification", request: { kind: "clarification", reason: "request_cancelled" } };
    if (record.action === "chat" || record.action === "clarification") return { ...base, kind: "chat" };
    if (record.action === "edit" && record.materialization?.missingFields.includes("reference") &&
        record.materialization.asked?.reference) {
      return { ...base, kind: "clarification", request: { kind: "clarification", reason: "missing_reference",
        ...(record.materialization.silent ? { followup: "silent" as const } :
          record.materialization.asked.reference === 2 ? { followup: "example" as const } : {}) } };
    }
    const assembled = record.materialization ? this.assembleImageIntent(record.materialization, base, record.action) : undefined;
    if (record.materialization && !assembled) return { ...base, kind: "chat" };
    const effectiveBase = assembled?.base ?? base;
    const request = await this.options.botApp.getNaturalImageRequestForIntent(
      effectiveBase.event, effectiveBase, record.action, assembled?.details,
    );
    if (!request) {
      // The model has no authority to override local trust, group settings, or
      // syntax validation. Treat an unmaterializable action as normal chat.
      this.metrics.inc("image_intent_router_host_rejected");
      return { ...base, kind: "chat" };
    }
    if (request.kind === "clarification") {
      const count = record.materialization?.asked?.[imageQuestionField(request.reason)];
      if (record.materialization?.silent) request.followup = "silent";
      else if (count === 2) request.followup = "example";
      return { ...effectiveBase, kind: "clarification", request };
    }
    return { ...effectiveBase, kind: "image", request };
  }

  /**
   * Older focused Worker fakes do not implement this newer BotApplication
   * method. Production always does, while the optional call keeps those
   * structural test doubles faithful to the legacy interface.
   */
  private async isImageGenerationCommand(text: string): Promise<boolean> {
    return (await this.options.botApp.isImageGenerationCommand?.(text)) ?? false;
  }

  private hasImageRequest(groupId: string, sourceMessageId: string): boolean {
    try {
      return Boolean(this.imageRequests.getSafeBySource(groupId, sourceMessageId));
    } catch {
      // Metrics must never make a message fail if the observability lookup is
      // unavailable. The durable ledger remains the request authority.
      return false;
    }
  }

  /**
   * Status-only accounting for image requests. Counter names are deliberately
   * fixed and the lookup does not emit source ids, prompts, or display names.
   */
  private recordImageRequestMetrics(input: {
    isNaturalImage: boolean;
    hadExistingImageRequest: boolean;
    groupId: string;
    sourceMessageId: string;
  }): void {
    let status: ImageRequestStatus | undefined;
    try {
      status = this.imageRequests.getSafeBySource(input.groupId, input.sourceMessageId)?.status;
    } catch {
      // See hasImageRequest: observability is intentionally best effort.
      status = undefined;
    }

    if (input.hadExistingImageRequest) {
      this.metrics.inc("image_request_duplicate_reused");
    }
    if (input.isNaturalImage && (status === undefined || status === "failed")) {
      this.metrics.inc("natural_image_request_rejected");
    }
    if (status === "outcome_unknown") {
      this.metrics.inc("image_request_outcome_unknown");
    }
    if (status === "delivery_unknown") {
      this.metrics.inc("image_request_delivery_unknown");
    }
  }

  private isAvailableGeneratedImageReply(groupId: string, replyTo: string | null | undefined): boolean {
    const messageId = replyTo?.trim();
    if (!messageId || this.sharedDb.isRetracted(groupId, messageId)) return false;
    return Boolean(this.sharedDb.db.prepare(
      `SELECT 1
         FROM image_previews
        WHERE group_id = ?
          AND output_message_id = ?
          AND status = 'available'
          AND publication_state = 'published'
          AND expires_at > ?
        LIMIT 1`,
    ).get(groupId, messageId, Date.now()));
  }

  private async resolveRoute(message: {
    id: number;
    group_id: string;
    user_id: string;
    msg_id: string;
    msg_time: number;
    text: string;
    images_json?: string;
    sender_card?: string | null;
    sender_nickname?: string | null;
    reply_to?: string | null;
  }): Promise<ConversationRoute> {
    const images = parseImages(message.images_json);
    const input = {
      sourceRowId: message.id,
      groupId: message.group_id,
      userId: message.user_id,
      sourceMessageId: message.msg_id,
      replyToMessageId: message.reply_to ?? undefined,
      text: message.text,
      hasImages: images.length > 0,
      nowMs: message.msg_time,
    };
    const route = await this.options.botApp.prepareConversationRoute?.(input) ?? this.contextRouter.resolve(input);
    this.contextRepository.orchestration.registerTask(route, message.group_id, message.user_id,
      this.contextRepository.orchestration.getResolution(message.id)?.relation ?? "new");
    return route;
  }

  private isBlacklistedMessage(message: { group_id: string; user_id: string }): Promise<boolean> {
    return this.options.isBlacklistedUser(message.group_id, message.user_id);
  }

  /**
   * The decision is persisted before a message enters a per-key queue. Reusing
   * it here keeps worker retries deterministic even when group settings change
   * while a message is waiting, and makes the audit row match actual handling.
   */
  private async getOrRecordParticipationDecision(message: {
    id: number;
    group_id: string;
    user_id: string;
    text: string;
    images_json?: string;
    reply_to?: string | null;
    has_at_bot?: number;
  }): Promise<ParticipationDecision> {
    const persisted = this.sharedDb.getParticipationDecision(message.id);
    if (persisted) {
      return participationDecisionFromRow(persisted);
    }

    const replyToBot = this.sharedDb.isKnownBotMessage(message.group_id, message.reply_to);
    const decision = await this.options.botApp.getParticipationDecision(
      message.group_id,
      message.text,
      Boolean(message.has_at_bot),
      {
        hasImages: parseImages(message.images_json).length > 0,
        replyToBot,
        userId: message.user_id,
      },
    );
    this.sharedDb.recordParticipationDecision({
      sourceRowId: message.id,
      groupId: message.group_id,
      userId: message.user_id,
      action: decision.action,
      reason: decision.reason,
      score: decision.score,
      policyVersion: decision.policyVersion,
      signals: decision.signals,
      createdAt: Date.now(),
    });
    return decision;
  }

  private updateAtmosphere(groupId: string, nowMs: number): void {
    try {
      const rows = this.sharedDb.listRecentGroupMessages(groupId, nowMs - 60 * 60 * 1_000);
      this.atmosphere.update(
        groupId,
        rows.map((row) => ({
          groupId: row.group_id,
          userId: row.user_id,
          messageId: row.msg_id,
          text: row.text || (parseImages(row.images_json).length > 0 ? "[图片消息]" : ""),
          timestamp: new Date(row.msg_time).toISOString(),
        })).filter((message) => Boolean(message.text)),
        nowMs,
      );
    } catch (error) {
      logError("Failed to update sanitized group atmosphere.", {
        groupId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private buildEvent(message: {
    group_id: string;
    user_id: string;
    msg_id: string;
    msg_time: number;
    text: string;
    images_json?: string;
    sender_card?: string | null;
    sender_nickname?: string | null;
    sender_role?: string | null;
    reply_to?: string | null;
    verified_mention_user_ids_json?: string;
    canonical_segments_json?: string | null;
    has_at_bot?: number;
  }): NapcatGroupMessageEvent {
    const images = parseImages(message.images_json);
    const verifiedMentionUserIds = parseVerifiedMentionUserIds(message.verified_mention_user_ids_json);
    const segments = restoreCanonicalMessageSegments(message.canonical_segments_json)
      ?? rebuildLegacyGroupMessageSegments({
        text: message.text,
        images,
        replyTo: message.reply_to,
        hasAtBot: Boolean(message.has_at_bot),
        botQq: this.options.botApp.getBotQq(),
        verifiedMentionUserIds,
      });
    return {
      post_type: "message",
      message_type: "group",
      self_id: Number(this.options.botApp.getBotQq()),
      group_id: Number(message.group_id),
      user_id: Number(message.user_id),
      message_id: Number(message.msg_id),
      time: Math.floor(message.msg_time / 1000),
      raw_message: message.text,
      message: segments,
      sender: {
        user_id: Number(message.user_id),
        ...(message.sender_card ? { card: message.sender_card } : {}),
        ...(message.sender_nickname ? { nickname: message.sender_nickname } : {}),
        ...(message.sender_role ? { role: message.sender_role } : {}),
      },
    };
  }

  start(): void {
    // 清表兜底：水位超过 messages 最大 id 时重置（生产事故根因之一）。
    this.sharedDb.resetWatermarkIfStale(this.options.consumerKey);
    logInfo("Worker started.", {
      consumerKey: this.options.consumerKey,
      dataDir: this.options.dataDir,
    });
  }

  get botApp(): BotApplication {
    return this.options.botApp;
  }

  async stop(): Promise<void> {
    try {
      await this.runner.stop();
    } finally {
      this.stopArtifactObservation();
      this.metrics.stop();
    }
  }
}

async function buildBotApp(
  config: ReturnType<typeof loadConfig>,
  sharedDb: SharedDb,
  transport: MessageTransport,
  imagePipeline?: ImagePipeline,
): Promise<{
  botApp: BotApplication;
  groupConfigService: GroupConfigService;
  imageIntentRouter: ImageIntentRouter;
  requestUnderstandingRouter: RequestUnderstandingRouter;
}> {
  const dataDir = config.dataDir;
  setModelTelemetryStore(new ModelTelemetryStore(sharedDb));
  const v3State = resolveV3RuntimeState(sharedDb, config.stateEncryptionKey);
  v3State?.retireRoastModeForExistingGroupsOnce();
  const capabilityPolicy = v3State ? new V3CapabilityPolicyService(v3State) : undefined;
  const contextRepository = new ConversationContextRepository(sharedDb);
  const replyAiService = new AiService(config.openAiBaseUrl, config.openAiApiKey, config.openAiModel);
  const groupConfigService = new GroupConfigService(
    config.groupsConfigPath,
    v3State ? undefined : new GroupConfigSqliteShadowRepository(sharedDb),
    v3State,
  );
  await groupConfigService.syncShadowFromAuthoritative();
  const groupMemoryStore = new GroupMemoryStore(config.groupMemoryPath, v3State);
  const systemSettingsStore = new SystemSettingsStore(
    config.systemSettingsPath,
    buildDefaultSystemModels(config),
    v3State ? undefined : new SystemSettingsSqliteShadowRepository(sharedDb),
    v3State,
  );
  await systemSettingsStore.syncShadowFromAuthoritative();
  await systemSettingsStore.ensureRequestIntentDefaults();
  const runtimeReplyAiService = new ConfiguredAiService(
    replyAiService,
    systemSettingsStore,
    "reply",
    undefined,
    undefined,
    capabilityPolicy,
  );
  // X lookup translation must never borrow the group reply model or a model
  // fallback. When DS is unavailable, XPostLookupService returns the
  // link-free source text.
  const xPostTranslationAi = new ConfiguredAiService(
    runtimeReplyAiService,
    systemSettingsStore,
    "reply",
    undefined,
    X_POST_TRANSLATION_MODEL_ID,
    capabilityPolicy,
    true,
  );
  // The image router is deliberately a separate, selected-only runtime. It
  // cannot borrow the ordinary reply model when no low-cost tool-capable
  // classifier is configured.
  const imageIntentAiService = new ConfiguredAiService(
    replyAiService,
    systemSettingsStore,
    "image_intent",
    undefined,
    undefined,
    capabilityPolicy,
    true,
  );
  const imageIntentRouter = new ImageIntentRouterPlugin(imageIntentAiService);
  const requestUnderstandingRouter: RequestUnderstandingRouter = {
    isEnabled: async () => (await systemSettingsStore.getInternal()).imageIntentRouting?.enabled !== false,
    isConfigured: () => imageIntentAiService.isRequestIntentConfigured(),
    classify: (input, signal) => imageIntentAiService.classifyRequest(input, signal),
  };
  const intentSettings = await systemSettingsStore.getInternal();
  const intentRouting = normalizeImageIntentRouting(intentSettings.imageIntentRouting);
  const healthHistory = new ModelHealthHistoryStore(config.modelHealthHistoryPath, v3State);
  const readiness = intentRouting.enabled ? await Promise.all([...new Set([intentSettings.selectedModelIds.image_intent, ...(intentRouting.fallbackModelIds ?? [])])].filter((id): id is string => Boolean(id)).slice(0, 2).map(async id => {
    const model = intentSettings.models.find(item => item.id === id && item.enabled && item.hasApiKey && item.capabilities?.toolCalling && item.apiProtocol !== "anthropic");
    if (!model || capabilityPolicy?.isProviderFeatureEnabled("openai", "chat") === false) return { modelId: id, ok: false, detail: "缺少可用的工具调用模型配置或提供方已关闭" };
    const status = await withModelOperation("probe", undefined, () => probeImageIntentModel(model, { ...intentRouting, timeoutMs: Math.min(4000, intentRouting.timeoutMs), requestProfile: id === intentSettings.selectedModelIds.image_intent ? intentRouting.requestProfile : "openai" }), id);
    const detail = status.ok ? "请求判别原生工具调用正常" : `请求判别检测失败：${status.failureKind ?? "unavailable"}`;
    await healthHistory.record({ ...status, detail, id, purpose: "image_intent", name: model.name, shortName: model.shortName, selected: id === intentSettings.selectedModelIds.image_intent, source: "runtime" });
    return { modelId: id, ok: status.ok, detail, latencyMs: status.latencyMs };
  })) : [];
  v3State?.saveDocument("request-intent-readiness", "current", { enabled: intentRouting.enabled, checkedAt: Date.now(), models: readiness });
  logInfo("Request understanding readiness.", { configured: await requestUnderstandingRouter.isConfigured(), models: readiness });
  const htmlPreviewFallbackAiService = new ConfiguredAiService(
    replyAiService,
    systemSettingsStore,
    "reply",
    undefined,
    "ds",
    capabilityPolicy,
    true,
  );
  const knowledgeBaseStore = new KnowledgeBaseStore(config.knowledgeBasePath, v3State);
  const skillService = v3State
    ? new CharacterProfileService(v3State)
    : new SkillService(config.skillsDir);
  if (v3State && !await skillService.getHuixianProfile()) {
    throw new Error("v3_huixian_profile_missing");
  }
  const scheduledReminderService = new ScheduledReminderService(
    new ScheduledReminderStore(config.scheduledReminderStorePath, v3State),
    runtimeReplyAiService,
  );
  const adminOperationLogService = new AdminOperationLogService(config.adminOperationLogPath, v3State);
  const atmosphere = new AtmosphereSummarizer(dataDir, {}, v3State);
  const htmlPreviewService = new HtmlPreviewService({
    sharedDb,
    rootDir: config.htmlPreviewRoot,
    publicBaseUrl: config.htmlPreviewPublicBaseUrl,
  });
  const imageGenerationService = new ConfiguredImageGenerationService(
    systemSettingsStore,
    path.join(dataDir, "generated-images"),
    v3State,
    capabilityPolicy,
    fetch,
    Date.now,
    () => (sharedDb.db.prepare(
      "SELECT text FROM outbox WHERE kind = 'generated_image' AND status IN ('pending', 'sending')",
    ).all() as Array<{ text: string }>).map((row) => row.text),
  );
  const imagePreviewArchiveService = new ImagePreviewArchiveService({
    sharedDb,
    rootDir: path.join(dataDir, "generated-image-previews"),
    stagedRoot: path.join(dataDir, "generated-images"),
  });
  // ConsumerRunner begins polling from its constructor. Reclaim a pending
  // pre-crash archive before the WorkerApp exists so an active request can
  // never be mistaken for an abandoned preview.
  try {
    const recovered = await imagePreviewArchiveService.recoverUnpublished();
    if (recovered) {
      logWarn("Discarded unpublished generated-image previews during worker startup.", { recovered });
    }
  } catch (error) {
    logWarn("Failed to recover unpublished generated-image previews during worker startup.", {
      errorName: error instanceof Error ? error.name : typeof error,
    });
  }
  // Keep the existing fixed blacklist response active until V3 cutover. The
  // library itself deliberately has no legacy persistence fallback.
  const memeLibraryService = v3State ? new MemeLibraryService(dataDir, v3State) : undefined;
  await memeLibraryService?.initialize();

  const botApp = new BotApplication(
    transport,
    groupConfigService,
    skillService,
    v3State ? new SqliteConversationStore(contextRepository) : new ConversationStore(config.conversationsPath),
    runtimeReplyAiService,
    undefined,
    new DailyReportService(
      new DailyReportStore(config.dailyReportStorePath, v3State),
      runtimeReplyAiService,
    ),
    new HolidayCountdownService(
      new HolidayCountdownStore(config.holidayCountdownStorePath, v3State),
      runtimeReplyAiService,
    ),
    scheduledReminderService,
    adminOperationLogService,
    new GroupLock(),
    new LiveChatService(),
    config.botQq,
    false,
    groupMemoryStore,
    knowledgeBaseStore,
    undefined,
    undefined,
    config.adminPublicBaseUrl,
    undefined,
    {
      gpt: config.openAiModel,
    },
    systemSettingsStore,
    undefined,
    new RealtimeLookupService({ searchUrl: config.realtimeSearchUrl, serperApiKey: config.serperApiKey }),
    new GroupTranscriptService(),
    atmosphere,
    undefined,
    imagePipeline,
    () => {
      // The worker counts cancelled tasks via its own metrics instance; this
      // hook is invoked by the bot when a cancelled task suppresses its reply.
    },
    false, // worker 不发送启动运维告警（多进程下由 ingress 感知连接状态）
    contextRepository,
    new ConversationContextRouter(contextRepository),
    capabilityPolicy,
    htmlPreviewService,
    {
      mode: "ds",
      label: "ds",
      service: htmlPreviewFallbackAiService,
    },
    v3State ? new QqAdminAuthorizationService(sharedDb) : undefined,
    new RecentGroupEvidenceService(sharedDb),
    memeLibraryService,
    imageGenerationService,
    loadPrivateEnterpriseRanking(),
    new KnowledgeSourceBindingStore(v3State),
    new BtSearchService({ dataDir: path.join(dataDir, "bt") }),
    imagePreviewArchiveService,
    new QqAvatarReferenceService(),
    new ImageRequestRepository(sharedDb),
    new GroupInteractionService(sharedDb, config.botQq),
  );
  // Only explicitly requested transcript answers use this strict DS runtime.
  const historyAi = new ConfiguredAiService(runtimeReplyAiService, systemSettingsStore, "reply", undefined, "ds", capabilityPolicy, true);
  botApp.setChatHistoryAnswerer((data, signal) => historyAi.answerChatHistory(data, signal));
  if (v3State) botApp.setScheduledModelCallService(new ScheduledModelCallService(sharedDb, systemSettingsStore, groupConfigService, undefined,
    protocol => capabilityPolicy?.isProviderFeatureEnabled(protocol === "anthropic" ? "anthropic" : "openai", "chat") !== false));
  if (v3State) botApp.setSelfMemoryService(new SelfMemoryService(v3State));
  if (v3State) botApp.setPersonalReminderService(new PersonalReminderService(v3State));
  if (v3State) botApp.setAudioGenerationService(new AudioGenerationService(v3State, path.join(dataDir,"audio-assets")));
  const xPostLookupGroups = new Set((process.env.UBOT_X_POST_LOOKUP_GROUP_IDS ?? "").split(",")
    .map(group => group.trim()).filter(group => /^\d+$/.test(group)));
  if (v3State && xPostLookupGroups.size) {
    const apiKey = process.env.UBOT_TWITTERAPIS_API_KEY?.trim();
    botApp.setXPostLookup(xPostLookupGroups, apiKey ? new XPostLookupService(apiKey,
      (text, signal) => xPostTranslationAi.translatePublicPost(X_POST_TRANSLATION_INSTRUCTION, text, signal),
    ) : undefined);
  }
  const chatRanking = new ChatRankingService(new DailyReportStore(config.dailyReportStorePath, v3State), path.join(dataDir, "group-statistics"), v3State);
  await chatRanking.cleanup();
  botApp.setChatRankingService(chatRanking);
  return { botApp, groupConfigService, imageIntentRouter, requestUnderstandingRouter };
}

function parseVerifiedMentionUserIds(value: string | undefined): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return [];
    return [...new Set(
      parsed
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter((item) => /^\d{5,12}$/.test(item)),
    )];
  } catch {
    return [];
  }
}

/** Stage-1 image localization pipeline; NapCat get_image is the localize callback (plan §4). */
function buildImagePipeline(transport: MessageTransport): ImagePipeline {
  return new ImagePipeline({
    localizeDataUrl: (image) => {
      if (!transport.resolveImageInputs) {
        return Promise.resolve(undefined);
      }
      return transport.resolveImageInputs([image]).then((resolved) => {
        const first = resolved[0];
        return first && typeof first.url === "string" && first.url.startsWith("data:")
          ? first.url
          : undefined;
      });
    },
  });
}

export async function main(): Promise<void> {
  const config = loadConfig();
  const readClient = new IngressReadApiClient(
    `http://127.0.0.1:${config.ingressReadApiPort}`,
    config.ingressReadApiToken,
  );
  const sharedDb = openSharedDb(config.dataDir);
  try {
    const transport = new WorkerTransport(sharedDb, {
      resolveImageInputs: (images) => readClient.resolveImages(images),
      listGroupMembers: (groupId, options) => readClient.listGroupMembers(groupId, options),
      listGroupMembersStrict: (groupId, options) => readClient.listGroupMembersStrict(groupId, options),
      listGroups: () => readClient.listGroups(),
      resolveMentionTargets: (groupId, candidates) => readClient.resolveMentionTargets(groupId, candidates),
      resolveMemberIdentities: (groupId, candidates) => readClient.resolveMemberIdentities(groupId, candidates),
      getMessage: (messageId) => readClient.getMessage(messageId),
    });
    const builtBot = await buildBotApp(config, sharedDb, transport, buildImagePipeline(transport));
    const app = new WorkerApp(
      {
        dataDir: config.dataDir,
        sharedDb,
        botApp: builtBot.botApp,
        consumerKey: "worker:main",
        isBlacklistedUser: async (groupId, userId) => {
          const group = await builtBot.groupConfigService.getGroup(groupId);
          return (group?.blacklistedUserIds ?? []).includes(userId);
        },
        stateEncryptionKey: config.stateEncryptionKey,
        imageIntentRouter: builtBot.imageIntentRouter,
        requestUnderstandingRouter: builtBot.requestUnderstandingRouter,
      },
    );
    // Wire the semaphore+breaker gate into the bot's LLM call path.
    const botApp = app.botApp;
    botApp.setLlmGate(app.llmGate);
    botApp.setBackgroundLlmGate(app.backgroundLlmGate);

    botApp.start();
    app.start();

    let stopping = false;
    const shutdown = async () => {
      if (stopping) return;
      stopping = true;
      logInfo("Worker shutting down...");
      let shutdownError: unknown;
      try {
        await app.stop();
      } catch (error) {
        shutdownError = error;
        logError("Worker application shutdown failed.", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      try {
        await botApp.stop();
      } catch (error) {
        shutdownError ??= error;
        logError("Worker bot shutdown failed.", {
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        sharedDb.close();
      }
      if (shutdownError) {
        process.exit(1);
      }
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  } catch (error) {
    sharedDb.close();
    throw error;
  }
}

if (process.argv[1] && process.argv[1].endsWith("index-worker")) {
  void main().catch((error) => {
    logError("Worker startup failed.", {
      error: error instanceof Error ? error.message : String(error),
    });
    process.exitCode = 1;
  });
}

/** Builds a degraded AiReply from a fixed tier wording (plan §2.5). */
function degradedReply(tier: string): AiReply {
  return {
    text: degradedMessage(tier),
    model: "degraded",
    skillId: "degraded",
    promptChars: 0,
  };
}

function parseImages(imagesJson?: string): Array<{ url?: string; file?: string; summary?: string }> {
  try {
    const value = JSON.parse(imagesJson ?? "[]") as unknown;
    return Array.isArray(value) ? value as Array<{ url?: string; file?: string; summary?: string }> : [];
  } catch {
    return [];
  }
}

/** Reject substrings such as the `我` in `我们` before they can select a person. */
function isSafeAvatarTargetExcerpt(
  text: string,
  excerpt: string,
  start: number,
  allowStandaloneTarget: boolean,
): boolean {
  if (!excerpt) return false;
  const before = text.slice(0, start);
  const after = text.slice(start + excerpt.length);
  // The target must be the whole local avatar noun phrase rather than an
  // arbitrary substring (for example, do not allow the `甲` inside `成员甲`).
  // This preserves flexible natural wording while keeping a model-selected
  // target tied to the source text it actually denotes.
  const hasTargetLead = !before.replace(/\[BOT_MENTION\]/gu, "").trim() ||
    /(?:[\s，。！!？?、:：]|[用给把让将以拿为和跟与及])\s*$/u.test(before);
  if (!hasTargetLead) return false;
  if (/^\s*(?:的\s*)?头像/u.test(after)) return true;
  // A pending avatar request that specifically lacks a target may be
  // completed by a concise self phrase or a real @member.
  // This exception is limited to that current follow-up source; old message
  // fragments cannot become a target merely because a later turn is pending.
  return allowStandaloneTarget && /^\s*(?:的\s*)?(?:[，。！!？?、:：]|$)/u.test(after);
}

function isAwaitingUnboundAvatarTarget(route: ImageIntentRouteRecord | undefined): route is ImageIntentRouteRecord & {
  action: "avatar_edit";
  materialization: ImageIntentMaterialization;
} {
  if (route?.status !== "classified" || route.action !== "avatar_edit" || !route.materialization) return false;
  return route.materialization.missingFields.includes("target") && !route.materialization.target;
}

/**
 * The only source forms that can satisfy a pending avatar target without a
 * model decision.  A free-form `@name`, QQ in text, second member mention,
 * image, or explanatory prose remains a normal message and cannot inherit a
 * pending image action.
 */
function imageQuestionField(reason: string) {
  if (reason === "missing_reference") return "reference";
  if (reason === "avatar_syntax" || reason === "missing_avatar_target") return "target";
  if (reason === "invalid_ratio") return "ratio";
  return "instruction";
}

function standaloneAvatarTargetExcerpt(
  segments: NapcatGroupMessageEvent["message"] | undefined,
  botQq: string,
  sourceRowId: number,
): string | undefined {
  if (!Array.isArray(segments)) return undefined;
  let botMentions = 0;
  let memberMentions = 0;
  const text: string[] = [];
  for (const segment of segments) {
    if (typeof segment === "string") {
      text.push(segment);
      continue;
    }
    if (segment.type === "at") {
      const userId = String(segment.data?.qq ?? "").trim();
      if (!userId) return undefined;
      if (userId === botQq) botMentions += 1;
      else memberMentions += 1;
      continue;
    }
    if (segment.type === "text") {
      text.push(String(segment.data?.text ?? ""));
      continue;
    }
    // A quoted reply contributes no target text and is already subject to the
    // normal same-group reply validation downstream.  Images and every other
    // segment would make this more than a target-only supplement.
    if (segment.type !== "reply") return undefined;
  }
  if (botMentions > 1 || memberMentions > 1) return undefined;

  const display = imageIntentText(segments, botQq, sourceRowId);
  const plainText = text.join("");
  if (memberMentions === 1) {
    // Accept only the noun phrase users commonly echo from the clarification;
    // any descriptive prose remains a new request rather than inheriting an
    // old avatar action.
    if (!/^\s*(?:的\s*(?:头像)?)?\s*[，。！!？?、:：；;]*$/u.test(plainText)) return undefined;
    const markers = [...display.targets.keys()].filter((token) =>
      /^\[MEMBER_MENTION_(?:S\d+_)?\d+\]$/u.test(token),
    );
    return markers.length === 1 ? markers[0] : undefined;
  }
  if (memberMentions !== 0) return undefined;

  const candidate = plainText.normalize("NFKC").trim().replace(/[，。！!？?、:：；;]+$/u, "").trim();
  // Preserve a closed, no-prose grammar while recognizing the exact self
  // wording used by the clarification, including "自己的头像".
  const selfTarget = /^(我自己的|我自己|我本人|我的|自己的|自己|本人|我)(?:的?头像)?$/u.exec(candidate)?.[1];
  if (!selfTarget || !isSelfAvatarTargetText(selfTarget)) return undefined;
  // Prevent text such as "我 自己" or a prefixed phrase from becoming a
  // target under a loose normalization rule.
  if (candidate.replace(/\s+/gu, "") !== candidate) return undefined;
  const start = display.text.indexOf(selfTarget);
  return start >= 0 && display.text.indexOf(selfTarget, start + selfTarget.length) < 0 ? selfTarget : undefined;
}

function participationDecisionFromRow(row: {
  action: string;
  reason: string;
  score: number;
  policy_version: string;
  signals_json: string;
}): ParticipationDecision {
  return {
    action: row.action as ParticipationDecision["action"],
    reason: row.reason as ParticipationDecision["reason"],
    score: row.score,
    policyVersion: row.policy_version,
    signals: parseParticipationSignals(row.signals_json),
  };
}

function parseParticipationSignals(value: string): Record<string, boolean> {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    return Object.fromEntries(
      Object.entries(parsed).filter((entry): entry is [string, boolean] => typeof entry[1] === "boolean"),
    );
  } catch {
    return {};
  }
}
