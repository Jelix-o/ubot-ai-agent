import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { BotApplication, type MessageReceipt, type MessageTransport } from "./bot.js";
import { IngressApp, normalizeIngressMessageTime, deliverOutboxRow } from "./index-ingress.js";
import { WorkerApp } from "./index-worker.js";
import { parseGroupMessage } from "./utils/message-parser.js";
import { serializeCanonicalMessageSegments } from "./utils/persisted-message-segments.js";
import { ImageRequestRepository } from "./services/image-request-repository.js";
import { enqueueXPost, processQueuedXPost } from "./services/x-post-relay.js";
import { X_POST_ACCOUNT_PROMPT } from "./services/x-post-lookup.js";
import { ImagePreviewArchiveService } from "./services/image-preview-archive-service.js";
import { RequestIntentRepository } from "./services/request-intent-repository.js";
import type { RequestUnderstandingRouter, RequestUnderstandingInput, RequestUnderstanding } from "./services/request-understanding.js";
import { GroupLock } from "./services/group-lock.js";
import { LiveChatService } from "./services/live-chat-service.js";
import { AiService, buildChatMessages } from "./services/ai-service.js";
import { ImagePipeline } from "./services/image-pipeline.js";
import { ConversationContextRepository } from "./services/conversation-context-repository.js";
import { ConversationContextRouter } from "./services/conversation-context-router.js";
import { RecentGroupEvidenceService } from "./services/recent-group-evidence-service.js";
import { V3StateRepository } from "./services/v3-state-repository.js";
import { REQUIRED_V3_RUNTIME_CAPABILITIES } from "./services/v3-runtime-state.js";
import { openSharedDb, type SharedDb } from "./shared/sqlite.js";
import { readMetricsSummary } from "./shared/metrics.js";
import type {
  AiReply,
  AiIdentityContext,
  ConversationTurn,
  GroupBotConfig,
  NapcatGroupMessageEvent,
  SkillDefinition,
  MessageImageInput,
  MessageSegment,
} from "./types.js";
import { WorkerTransport } from "./worker-transport.js";
import type { BtSearchRuntime } from "./services/bt-search-service.js";

const BOT_QQ = "12345";
const GROUP_ID = "67890";
const USER_ID = "20001";
const TEST_STATE_KEY = "0".repeat(64);

test("Ingress clamps future OneBot timestamps to receipt time", () => {
  const receivedAt = Date.parse("2026-08-27T03:00:00.000Z");

  assert.equal(
    normalizeIngressMessageTime(Math.floor((receivedAt + 60 * 60 * 1000) / 1_000), receivedAt),
    receivedAt,
  );
  assert.equal(
    normalizeIngressMessageTime(Math.floor((receivedAt - 30_000) / 1_000), receivedAt),
    receivedAt - 30_000,
  );
  assert.equal(normalizeIngressMessageTime(undefined, receivedAt), receivedAt);
});

class FakeNapCatTransport extends EventEmitter implements MessageTransport {
  readonly sent: Array<{ groupId: string; text: string; platformMessageId: string }> = [];
  private nextMessageId = 9_001;

  async sendGroupMessage(groupId: string, text: string): Promise<MessageReceipt> {
    const platformMessageId = String(this.nextMessageId++);
    this.sent.push({ groupId, text, platformMessageId });
    return { platformMessageId };
  }

  async sendGroupRecord(groupId: string, text: string): Promise<MessageReceipt> {
    return this.sendGroupMessage(groupId, text);
  }

  async sendGroupImage(groupId: string, imageFile: string): Promise<MessageReceipt> {
    return this.sendGroupMessage(groupId, imageFile);
  }

  async sendGroupAiRecord(groupId: string, text: string): Promise<MessageReceipt> {
    return this.sendGroupMessage(groupId, text);
  }

  start(): void {}

  close(): void {}
}

class GatedEmitterTransport extends EventEmitter implements MessageTransport {
  activeSends = 0;
  maxConcurrentSends = 0;
  firstSendStarted = false;
  private releaseFirstSend!: () => void;
  private readonly firstSendGate = new Promise<void>((resolve) => {
    this.releaseFirstSend = resolve;
  });
  private sendCount = 0;

  async sendGroupMessage(_groupId: string, _text: string): Promise<MessageReceipt> {
    this.activeSends += 1;
    this.maxConcurrentSends = Math.max(this.maxConcurrentSends, this.activeSends);
    const current = ++this.sendCount;
    try {
      if (current === 1) {
        this.firstSendStarted = true;
        await this.firstSendGate;
      }
      return { platformMessageId: `gated-${current}` };
    } finally {
      this.activeSends -= 1;
    }
  }

  async sendGroupRecord(groupId: string, text: string): Promise<MessageReceipt> {
    return this.sendGroupMessage(groupId, text);
  }

  async sendGroupImage(groupId: string, imageFile: string): Promise<MessageReceipt> {
    return this.sendGroupMessage(groupId, imageFile);
  }

  async sendGroupAiRecord(groupId: string, text: string): Promise<MessageReceipt> {
    return this.sendGroupMessage(groupId, text);
  }

  release(): void {
    this.releaseFirstSend();
  }

  start(): void {}

  close(): void {}
}

class StartupFailureTransport extends EventEmitter implements MessageTransport {
  started = false;
  closed = false;

  async sendGroupMessage(): Promise<MessageReceipt> {
    return { platformMessageId: "startup-failure" };
  }

  async sendGroupRecord(): Promise<MessageReceipt> {
    return { platformMessageId: "startup-failure" };
  }

  async sendGroupImage(): Promise<MessageReceipt> {
    return { platformMessageId: "startup-failure" };
  }

  async sendGroupAiRecord(): Promise<MessageReceipt> {
    return { platformMessageId: "startup-failure" };
  }

  start(): void {
    this.started = true;
  }

  close(): void {
    this.closed = true;
  }
}

class AsyncStartupFailureTransport extends EventEmitter implements MessageTransport {
  started = false;
  closed = false;

  async sendGroupMessage(): Promise<MessageReceipt> {
    return { platformMessageId: "async-startup-failure" };
  }

  async sendGroupRecord(): Promise<MessageReceipt> {
    return { platformMessageId: "async-startup-failure" };
  }

  async sendGroupImage(): Promise<MessageReceipt> {
    return { platformMessageId: "async-startup-failure" };
  }

  async sendGroupAiRecord(): Promise<MessageReceipt> {
    return { platformMessageId: "async-startup-failure" };
  }

  async start(): Promise<void> {
    this.started = true;
    throw new Error("transport_start_failed");
  }

  close(): void {
    this.closed = true;
  }
}

class GatedWorkerTransport extends WorkerTransport {
  firstDraftReady = false;
  private gateFirstDraft = true;
  private releaseDraft!: () => void;
  private readonly draftRelease = new Promise<void>((resolve) => {
    this.releaseDraft = resolve;
  });

  override async sendGroupMessage(groupId: string, text: string): Promise<MessageReceipt | undefined> {
    const receipt = await super.sendGroupMessage(groupId, text);
    if (this.gateFirstDraft) {
      this.gateFirstDraft = false;
      this.firstDraftReady = true;
      await this.draftRelease;
    }
    return receipt;
  }

  publishFirstDraft(): void {
    this.releaseDraft();
  }
}

class CapturingAiService {
  readonly calls: Array<{ history: ConversationTurn[]; userInput: string; identityContext?: unknown; images?: MessageImageInput[]; scenarioInstruction?: string }> = [];

  constructor(
    private readonly replyForCall: (callNumber: number, userInput: string) => string =
      (callNumber) => callNumber === 1 ? "first answer" : "follow-up answer",
  ) {}

  async generateReply(args: {
    history: ConversationTurn[];
    userInput: string;
    identityContext?: unknown;
    images?: MessageImageInput[];
    scenarioInstruction?: string;
  }): Promise<AiReply> {
    this.calls.push({
      history: args.history.map((turn) => ({ ...turn })),
      userInput: args.userInput,
      identityContext: args.identityContext,
      images: args.images,
      scenarioInstruction: args.scenarioInstruction,
    });
    return {
      text: this.replyForCall(this.calls.length, args.userInput),
      model: "fake-reply-model",
      skillId: "assistant",
    };
  }
}

const groupConfig: GroupBotConfig = {
  groupId: GROUP_ID,
  currentSkillId: "assistant",
  allowedSkillIds: ["assistant"],
  switcherUserIds: [],
  liveChatUserIds: [],
  liveChatDelayMinutes: 5,
  dailyReportEnabled: false,
  dailyReportTime: "18:00",
  dailyReportTopUserCount: 3,
  holidayCountdownEnabled: false,
  holidayCountdownTime: "09:00",
};

const assistantSkill: SkillDefinition = {
  id: "assistant",
  name: "assistant",
  systemPrompt: "Answer the current question.",
  styleRules: ["concise"],
  knowledge: [],
  temperature: 0.2,
  maxContextTurns: 12,
};

test("Ingress emitter allows only one claim-and-delivery pass at a time", async (t) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "ingress-single-flight-"));
  const readApiPort = await reservePort();
  const restoreEnvironment = setRequiredEnvironment(readApiPort);
  const queueDb = openSharedDb(dataDir);
  const transport = new GatedEmitterTransport();
  const ingress = new IngressApp({
    botQq: BOT_QQ,
    dataDir,
    metricsDir: path.join(dataDir, "shared", "metrics"),
  }, transport);
  t.after(async () => {
    await ingress.stop();
    queueDb.close();
    restoreEnvironment();
    rmSync(dataDir, { recursive: true, force: true });
  });

  queueDb.enqueueOutbox(GROUP_ID, null, "first");
  const emitter = ingress as unknown as { runEmitterSafely(): Promise<void> };
  const firstPass = emitter.runEmitterSafely();
  await waitFor(() => transport.firstSendStarted);
  queueDb.enqueueOutbox(GROUP_ID, null, "second");
  const overlappingPass = emitter.runEmitterSafely();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(transport.maxConcurrentSends, 1);
  transport.release();
  await Promise.all([firstPass, overlappingPass]);
  await emitter.runEmitterSafely();
  assert.equal(transport.maxConcurrentSends, 1);
  assert.equal((queueDb.db.prepare("SELECT COUNT(*) AS count FROM outbox WHERE status = 'sent'").get() as { count: number }).count, 2);
});

test("Ingress applies current mute policy to queued deliveries, batches, and generated images", async (t) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "ingress-mute-policy-"));
  const readApiPort = await reservePort();
  const restoreEnvironment = setRequiredEnvironment(readApiPort);
  const queueDb = openSharedDb(dataDir);
  const state = new V3StateRepository(queueDb, { stateEncryptionKey: TEST_STATE_KEY });
  state.markCutover();
  state.saveCapabilityPolicy({
    version: 1,
    enabledCapabilities: [...REQUIRED_V3_RUNTIME_CAPABILITIES],
    updatedAt: new Date().toISOString(),
  });
  state.saveGroups({ groups: [
    { ...groupConfig, botMuted: true },
    { ...groupConfig, groupId: "disabled-group", enabled: false },
    { ...groupConfig, groupId: "speaking-group", botMuted: false },
  ] });
  const transport = new FakeNapCatTransport();
  const ingress = new IngressApp({
    botQq: BOT_QQ,
    dataDir,
    metricsDir: path.join(dataDir, "shared", "metrics"),
    stateEncryptionKey: TEST_STATE_KEY,
  }, transport);
  t.after(async () => {
    await ingress.stop();
    queueDb.close();
    restoreEnvironment();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const enqueue = (
    groupId: string,
    text: string,
    kind: string,
    purpose: "chat" | "scheduled" | "mute_ack",
    timing?: { batchId: string; delayBeforeMs: number },
  ) => queueDb.enqueueOutbox(groupId, null, text, kind, undefined, undefined, undefined, undefined, timing, purpose);
  const batchFirst = enqueue(GROUP_ID, "batch text", "text", "chat", { batchId: "mute-batch", delayBeforeMs: 0 });
  const batchSibling = enqueue(GROUP_ID, "batch image", "image", "chat", { batchId: "mute-batch", delayBeforeMs: 2000 });
  const mutedImage = enqueue(GROUP_ID, "ordinary.png", "image", "chat");
  const mutedForward = enqueue(GROUP_ID, "fallback", "forward", "chat");
  const allowedSchedule = enqueue(GROUP_ID, "daily report", "text", "scheduled");
  const allowedMuteAck = enqueue(GROUP_ID, "机器人已静音。", "text", "mute_ack");
  const disabledSchedule = enqueue("disabled-group", "disabled schedule", "text", "scheduled");
  const unavailableSchedule = enqueue("unconfigured-group", "unconfigured schedule", "text", "scheduled");
  const staleMuteAck = enqueue("speaking-group", "stale mute ack", "text", "mute_ack");

  const stagedRoot = path.join(dataDir, "generated-images");
  const generatedPath = path.join(stagedRoot, "muted.png");
  const generatedBytes = Buffer.from(REPLAY_IMAGE_DATA_URL.split(",")[1]!, "base64");
  mkdirSync(stagedRoot, { recursive: true });
  writeFileSync(generatedPath, generatedBytes);
  const requests = new ImageRequestRepository(queueDb);
  const { request } = requests.claim({
    groupId: GROUP_ID,
    sourceMessageId: "muted-generated-image",
    creatorUserId: USER_ID,
    requestKind: "generation",
    triggerSource: "natural",
  });
  assert.ok(requests.beginSubmission(request.id));
  assert.ok(requests.recordGenerated({
    id: request.id,
    stagedFilePath: generatedPath,
    modelId: "fixture-image",
    model: "fixture-image",
    fallbackUsed: false,
    mimeType: "image/png",
    byteSize: generatedBytes.byteLength,
  }));
  const archive = new ImagePreviewArchiveService({
    sharedDb: queueDb,
    rootDir: path.join(dataDir, "image-previews"),
    stagedRoot,
  });
  const preview = await archive.archive({
    groupId: GROUP_ID,
    creatorUserId: USER_ID,
    sourceMessageId: request.sourceMessageId,
    prompt: "private test prompt",
    filePath: generatedPath,
    modelId: "fixture-image",
    model: "fixture-image",
    fallbackUsed: false,
    mimeType: "image/png",
    byteSize: generatedBytes.byteLength,
    publicationState: "pending",
  });
  const generated = queueDb.enqueueGeneratedImageOutboxForRequest({
    requestId: request.id,
    groupId: GROUP_ID,
    imagePath: generatedPath,
    imagePreviewId: preview.id,
  });

  const emitter = ingress as unknown as { runEmitterSafely(): Promise<void>; metrics: { snapshot(): { counters: Record<string, number> } } };
  await emitter.runEmitterSafely();

  const rows = queueDb.db.prepare("SELECT id, status FROM outbox ORDER BY id").all() as Array<{ id: number; status: string }>;
  const statusById = new Map(rows.map(row => [row.id, row.status]));
  for (const id of [batchFirst, batchSibling, mutedImage, mutedForward, generated.outboxId, disabledSchedule, unavailableSchedule, staleMuteAck]) {
    assert.equal(statusById.get(id), "cancelled", `outbox ${id} must reach a terminal cancelled state`);
  }
  assert.equal(statusById.get(allowedSchedule), "sent");
  assert.equal(statusById.get(allowedMuteAck), "sent");
  assert.deepEqual(transport.sent.map(row => row.text), ["daily report", "机器人已静音。"]);
  assert.equal(requests.get(request.id)?.status, "failed");
  assert.equal(queueDb.db.prepare("SELECT status FROM image_previews WHERE id = ?").get(preview.id)?.status, "deleted");
  assert.equal(existsSync(generatedPath), false);
  const counters = emitter.metrics.snapshot().counters;
  assert.equal(counters.outbox_policy_suppressed_group_muted, 5);
  assert.equal(counters.outbox_policy_suppressed_group_disabled, 1);
  assert.equal(counters.outbox_policy_suppressed_group_unavailable, 1);
  assert.equal(counters.outbox_policy_suppressed_stale_mute_ack, 1);

  const subscribed = { ...groupConfig, groupId: "speaking-group", botMuted: false, xPostSubscription: "example" };
  state.saveGroup(subscribed);
  assert.deepEqual(enqueueXPost(queueDb, [subscribed], { author: "example", authorDisplayName: "示例账号", id: "100", text: "release", type: "original" }), { queued: 1 });
  await processQueuedXPost(queueDb, async () => state.getGroups().groups, async () => "发布");
  await emitter.runEmitterSafely();
  assert.equal(transport.sent.at(-1)?.text, "示例账号 发布了 X 原创帖\n发布");
  assert.deepEqual(enqueueXPost(queueDb, [subscribed], { author: "example", id: "101", text: "release", type: "original" }), { queued: 1 });
  await processQueuedXPost(queueDb, async () => state.getGroups().groups, async () => "发布");
  state.saveGroup({ ...subscribed, xPostSubscription: undefined });
  await emitter.runEmitterSafely();
  assert.equal(transport.sent.at(-1)?.text, "示例账号 发布了 X 原创帖\n发布");
  assert.deepEqual(queueDb.db.prepare("SELECT status FROM outbox WHERE kind = 'x_original_post' ORDER BY id").all()
    .map(row => row.status), ["sent", "cancelled"]);

  const expanded = { ...subscribed, xPostIncludeRepliesAndQuotes: true };
  state.saveGroup(expanded);
  assert.deepEqual(enqueueXPost(queueDb, [expanded], {
    author: "example", id: "102", text: "answer", type: "reply", relatedId: "99",
  }), { queued: 1 });
  await processQueuedXPost(queueDb, async () => state.getGroups().groups, async () => "回复");
  state.saveGroup(subscribed);
  await emitter.runEmitterSafely();
  assert.deepEqual(queueDb.db.prepare("SELECT status FROM outbox WHERE kind = 'x_original_post' ORDER BY id").all()
    .map(row => row.status), ["sent", "cancelled", "cancelled"]);
});

test("Ingress startup failure cleans up transport, timers, read API, and its database", async (t) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "ingress-startup-failure-"));
  const readApiPort = await reservePort();
  const restoreEnvironment = setRequiredEnvironment(readApiPort);
  const transport = new StartupFailureTransport();
  const ingress = new IngressApp({
    botQq: BOT_QQ,
    dataDir,
    metricsDir: path.join(dataDir, "shared", "metrics"),
  }, transport);
  const internals = ingress as unknown as {
    messageRecalls: { start(): void; stop(): Promise<void> };
    readApi: { server: { listening: boolean } };
    sharedDb: SharedDb;
  };
  let recallsStopped = false;
  internals.messageRecalls = {
    start() {
      throw new Error("recall_start_failed");
    },
    async stop() {
      recallsStopped = true;
    },
  };
  t.after(async () => {
    await ingress.stop();
    restoreEnvironment();
    rmSync(dataDir, { recursive: true, force: true });
  });

  await assert.rejects(ingress.start(), /recall_start_failed/);
  assert.equal(transport.started, true);
  assert.equal(transport.closed, true);
  assert.equal(recallsStopped, true);
  assert.equal(internals.readApi.server.listening, false);
  assert.throws(() => internals.sharedDb.db.prepare("SELECT 1").get());
});

test("Ingress awaits asynchronous transport startup failures before reporting ready", async (t) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "ingress-async-startup-failure-"));
  const readApiPort = await reservePort();
  const restoreEnvironment = setRequiredEnvironment(readApiPort);
  const transport = new AsyncStartupFailureTransport();
  const ingress = new IngressApp({
    botQq: BOT_QQ,
    dataDir,
    metricsDir: path.join(dataDir, "shared", "metrics"),
  }, transport);
  const internals = ingress as unknown as {
    readApi: { server: { listening: boolean } };
    sharedDb: SharedDb;
  };
  t.after(async () => {
    await ingress.stop();
    restoreEnvironment();
    rmSync(dataDir, { recursive: true, force: true });
  });

  await assert.rejects(ingress.start(), /transport_start_failed/);
  assert.equal(transport.started, true);
  assert.equal(transport.closed, true);
  assert.equal(internals.readApi.server.listening, false);
  assert.throws(() => internals.sharedDb.db.prepare("SELECT 1").get());
});

test("WorkerApp stop drains active messages before its shared database is closed", async (t) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "worker-stop-drain-"));
  const db = openSharedDb(dataDir);
  let releaseHandler!: () => void;
  const handlerGate = new Promise<void>((resolve) => {
    releaseHandler = resolve;
  });
  let markHandlerStarted!: () => void;
  const handlerStarted = new Promise<void>((resolve) => {
    markHandlerStarted = resolve;
  });
  const bot = {
    getBotQq: () => BOT_QQ,
    async isGroupMuted(): Promise<boolean> { return false; },
    async handleGroupMessage(): Promise<void> {
      markHandlerStarted();
      await handlerGate;
    },
  } as unknown as BotApplication;
  const worker = new WorkerApp({
    dataDir,
    sharedDb: db,
    botApp: bot,
    consumerKey: "worker:stop-drain",
    isBlacklistedUser: async () => true,
  });
  t.after(async () => {
    releaseHandler();
    await worker.stop();
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  db.insertMessage({
    groupId: GROUP_ID,
    userId: USER_ID,
    selfId: BOT_QQ,
    msgId: "stop-drain",
    msgTime: Date.now(),
    text: "blacklisted message",
    imagesJson: "[]",
    hasAtBot: true,
    isBotMsg: false,
    createdAt: Date.now(),
  });
  worker.start();
  await handlerStarted;

  let stopped = false;
  const stopping = worker.stop().then(() => {
    stopped = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(stopped, false, "WorkerApp.stop must wait for an active message handler");
  assert.doesNotThrow(() => db.db.prepare("SELECT 1").get());

  releaseHandler();
  await stopping;
  assert.equal(stopped, true);
  assert.equal(db.pollMessages("worker:stop-drain", 100).length, 0);
  assert.doesNotThrow(() => db.db.prepare("SELECT 1").get());
});

test("Ingress -> WorkerApp -> outbox -> real QQ receipt -> quoted causal chain", async (t) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "worker-ingress-causal-"));
  const readApiPort = await reservePort();
  const restoreEnvironment = setRequiredEnvironment(readApiPort);
  const napcat = new FakeNapCatTransport();
  const workerTransportDb = openSharedDb(dataDir);
  const botContextDb = openSharedDb(dataDir);
  const observerDb = openSharedDb(dataDir);
  const workerTransport = new GatedWorkerTransport(workerTransportDb);
  const repository = new ConversationContextRepository(botContextDb);
  const aiService = new CapturingAiService();
  const bot = createBot(workerTransport, repository, aiService);
  const ingress = new IngressApp({
    botQq: BOT_QQ,
    dataDir,
    metricsDir: path.join(dataDir, "shared", "metrics"),
  }, napcat);
  const worker = new WorkerApp({
    dataDir,
    sharedDb: workerTransportDb,
    botApp: bot,
    consumerKey: "worker:causal-integration",
    isBlacklistedUser: async () => false,
  });

  t.after(async () => {
    await worker.stop();
    await bot.stop();
    await ingress.stop();
    observerDb.close();
    botContextDb.close();
    workerTransportDb.close();
    restoreEnvironment();
    rmSync(dataDir, { recursive: true, force: true });
  });

  await ingress.start();
  worker.start();

  napcat.emit("groupMessage", inboundEvent({
    messageId: 101,
    text: "first question",
    eventTimeSeconds: Math.floor(Date.now() / 1_000),
  }));

  await waitFor(() => workerTransport.firstDraftReady);
  const preparing = observerDb.db.prepare(
    "SELECT status, topic_id, branch_id, source_turn_id, turn_id FROM outbox ORDER BY id LIMIT 1",
  ).get() as {
    status: string;
    topic_id: string;
    branch_id: string;
    source_turn_id: number;
    turn_id: number | null;
  };
  const preparingRoute = routeForMessage(observerDb, "101");
  assert.ok(preparingRoute);
  const sourceMessage = observerDb.db.prepare(
    "SELECT sender_card, sender_nickname FROM messages WHERE group_id = ? AND msg_id = ?",
  ).get(GROUP_ID, "101") as { sender_card: string | null; sender_nickname: string | null };
  assert.deepEqual({ ...sourceMessage }, { sender_card: "测试群名片", sender_nickname: "Tester" });
  assert.deepEqual(
    (aiService.calls[0]?.identityContext as { currentSpeaker?: unknown } | undefined)?.currentSpeaker,
    { senderCard: "测试群名片", senderNickname: "Tester" },
  );
  assert.deepEqual(
    { ...preparing },
    {
      status: "preparing",
      topic_id: preparingRoute.topic_id,
      branch_id: preparingRoute.branch_id,
      source_turn_id: preparingRoute.parent_turn_id ?? routeTurnId(observerDb, "101"),
      turn_id: null,
    },
  );
  assert.deepEqual(
    observerDb.claimOutbox(10, Date.now()),
    [],
    "Ingress must not deliver a draft before its assistant turn is persisted",
  );
  workerTransport.publishFirstDraft();

  await waitFor(() => napcat.sent.length === 1);
  assert.equal(napcat.sent[0]?.text, "first answer");
  assert.equal(napcat.sent[0]?.platformMessageId, "9001");

  const firstRoute = routeForMessage(observerDb, "101");
  assert.ok(firstRoute);
  const firstAssistant = repository.getMessageContext(GROUP_ID, "9001");
  assert.equal(firstAssistant?.direction, "assistant");
  assert.equal(firstAssistant?.branchId, firstRoute.branch_id);
  assert.ok(firstAssistant?.turnId);
  assert.equal(
    repository.getMessageContext("another-group", "9001"),
    undefined,
    "a real QQ message id must only restore context inside its group",
  );

  napcat.emit("groupMessage", inboundEvent({
    messageId: 102,
    text: "why?",
    replyToMessageId: "9001",
    hasAtBot: false,
    // QQ timestamps have one-second precision. Moving to the next second keeps
    // the quoted assistant receipt causally older than this inbound message.
    eventTimeSeconds: Math.floor(Date.now() / 1_000) + 1,
  }));

  await waitFor(() => aiService.calls.length === 2);
  await waitFor(() => napcat.sent.length === 2);

  const secondRoute = routeForMessage(observerDb, "102");
  assert.ok(secondRoute);
  assert.equal(secondRoute.reply_to_message_id, "9001");
  assert.equal(secondRoute.route_reason, "explicit-reply");
  assert.equal(secondRoute.topic_id, firstRoute.topic_id);
  assert.equal(secondRoute.branch_id, firstRoute.branch_id);
  assert.equal(secondRoute.parent_turn_id, firstAssistant?.turnId);

  const secondCall = aiService.calls[1]!;
  assert.equal(secondCall.userInput, "why?");
  assert.deepEqual(secondCall.history.map((turn) => turn.role), ["user", "assistant"]);
  assert.match(secondCall.history[0]!.content, /first question/);
  assert.equal(secondCall.history[1]!.content, "first answer");
  assert.equal(
    secondCall.history.some((turn) => turn.content.includes("follow-up answer")),
    false,
  );
  assert.equal(napcat.sent[1]?.platformMessageId, "9002");

  const quotedBotDecision = participationDecisionForMessage(observerDb, "102");
  assert.deepEqual(quotedBotDecision && {
    action: quotedBotDecision.action,
    reason: quotedBotDecision.reason,
    signals: JSON.parse(quotedBotDecision.signals_json),
  }, {
    action: "reply",
    reason: "explicit_reply",
    signals: {
      hasAtBot: false,
      hasReply: true,
      hasImages: false,
      isCommand: false,
      isConversationCommand: false,
      groupMuted: false,
      keywordTriggered: false,
    },
  });

  napcat.emit("groupMessage", inboundEvent({
    messageId: 103,
    text: "this is for another member",
    replyToMessageId: "ordinary-member-message",
    hasAtBot: false,
    eventTimeSeconds: Math.floor(Date.now() / 1_000) + 2,
  }));
  await waitFor(() => participationDecisionForMessage(observerDb, "103") !== undefined);
  assert.equal(aiService.calls.length, 2, "quoting a non-bot message must not create an AI reply");
  assert.equal(napcat.sent.length, 2, "quoting a non-bot message must not enter the outbox");
  const quotedMemberDecision = participationDecisionForMessage(observerDb, "103");
  assert.deepEqual(quotedMemberDecision && {
    action: quotedMemberDecision.action,
    reason: quotedMemberDecision.reason,
    signals: JSON.parse(quotedMemberDecision.signals_json),
  }, {
    action: "observe",
    reason: "ambient_observation",
    signals: {
      hasAtBot: false,
      hasReply: false,
      hasImages: false,
      isCommand: false,
      isConversationCommand: false,
      groupMuted: false,
      keywordTriggered: false,
    },
  });

  napcat.emit("groupMessage", inboundEvent({
    messageId: 104,
    text: "根据现有聊天记录锐评一下",
    mentionTargetUserId: "2409332588",
    eventTimeSeconds: Math.floor(Date.now() / 1_000) + 3,
  }));
  await waitFor(() => aiService.calls.length === 3);
  await waitFor(() => napcat.sent.length === 3);

  const evaluationCall = aiService.calls[2]!;
  const evaluationIdentity = evaluationCall.identityContext as {
    interactionTargets?: Array<{ userId?: string; source: string }>;
    recentGroupEvidenceRequested?: boolean;
    recentGroupEvidenceTargetUserId?: string;
  };
  assert.deepEqual(evaluationIdentity.interactionTargets, [
    { userId: "2409332588", names: ["2409332588"], source: "mention" },
  ]);
  assert.equal(evaluationIdentity.recentGroupEvidenceRequested, true);
  assert.equal(evaluationIdentity.recentGroupEvidenceTargetUserId, "2409332588");
  const persistedEvaluation = observerDb.db.prepare(
    "SELECT verified_mention_user_ids_json FROM messages WHERE group_id = ? AND msg_id = ?",
  ).get(GROUP_ID, "104") as { verified_mention_user_ids_json: string };
  assert.deepEqual(JSON.parse(persistedEvaluation.verified_mention_user_ids_json), ["2409332588"]);
});

test("natural X lookups and account supplements use the dedicated QQ reply path", async (t) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "worker-x-post-lookup-"));
  const restoreEnvironment = setRequiredEnvironment(await reservePort());
  const db = openSharedDb(dataDir);
  const napcat = new FakeNapCatTransport();
  const ai = new CapturingAiService();
  const bot = createBot(new WorkerTransport(db), new ConversationContextRepository(db), ai);
  const calls: string[] = [];
  const unavailable = "X 查询暂时不可用，请稍后再试。";
  bot.setXPostLookup(new Set([GROUP_ID]), { async lookup(account) {
    calls.push(account);
    return account === "thsottiaux" ? "Tibo 最新原创帖\n译文" : unavailable;
  } });
  const ingress = new IngressApp({ botQq: BOT_QQ, dataDir, metricsDir: path.join(dataDir, "shared", "metrics") }, napcat);
  const worker = new WorkerApp({
    dataDir, sharedDb: db, botApp: bot, consumerKey: "worker:x-post-lookup", isBlacklistedUser: async () => false,
  });
  t.after(async () => {
    await worker.stop();
    await bot.stop();
    await ingress.stop();
    db.close();
    restoreEnvironment();
    rmSync(dataDir, { recursive: true, force: true });
  });
  await ingress.start();
  worker.start();
  const send = (messageId: number, text: string, replyToMessageId?: string, hasAtBot = true) => {
    napcat.emit("groupMessage", inboundEvent({
      messageId, text, replyToMessageId, hasAtBot, eventTimeSeconds: Math.floor(Date.now() / 1_000),
    }));
  };
  send(811, "能查一下Tibo的最新推文吗");
  await waitFor(() => napcat.sent.length === 1);
  assert.equal(napcat.sent[0]!.text, "Tibo 最新原创帖\n译文");

  send(812, "请查一下某个博主的最新推文");
  await waitFor(() => napcat.sent.length === 2);
  assert.equal(napcat.sent[1]!.text, X_POST_ACCOUNT_PROMPT);
  const clarificationId = napcat.sent[1]!.platformMessageId;
  await waitFor(() => db.isKnownBotMessage(GROUP_ID, clarificationId));
  const quotedAt = Date.now();
  const intents = new RequestIntentRepository(db);
  const followUp = { id: Number.MAX_SAFE_INTEGER, group_id: GROUP_ID, user_id: USER_ID, created_at: quotedAt };
  assert.ok(intents.quotedXPostClarification(followUp, clarificationId));
  assert.equal(intents.quotedXPostClarification({ ...followUp, user_id: "20002" }, clarificationId), undefined);
  assert.equal(intents.quotedXPostClarification({ ...followUp, group_id: "100200" }, clarificationId), undefined);
  assert.equal(intents.quotedXPostClarification({ ...followUp, created_at: quotedAt + 121_000 }, clarificationId), undefined);
  assert.equal(intents.quotedXPostClarification(followUp, napcat.sent[0]!.platformMessageId), undefined);

  send(813, "@OtherAccount", clarificationId, false);
  await waitFor(() => napcat.sent.length === 3);
  assert.equal(napcat.sent[2]!.text, unavailable);
  assert.deepEqual(calls, ["thsottiaux", "otheraccount"]);
  assert.equal(ai.calls.length, 0);
  assert.equal(routeForMessage(db, "811"), undefined);
  assert.equal(routeForMessage(db, "813"), undefined);
});

test("Ingress and worker preserve a quoted member and real @ for ordinary relationship questions", async (t) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "worker-identity-fallback-"));
  const readApiPort = await reservePort();
  const restoreEnvironment = setRequiredEnvironment(readApiPort);
  const napcat = new FakeNapCatTransport();
  const workerTransportDb = openSharedDb(dataDir);
  const botContextDb = openSharedDb(dataDir);
  const observerDb = openSharedDb(dataDir);
  const repository = new ConversationContextRepository(botContextDb);
  const aiService = new CapturingAiService(() => "正常对话回复");
  const bot = createBot(new WorkerTransport(workerTransportDb), repository, aiService);
  const ingress = new IngressApp({
    botQq: BOT_QQ,
    dataDir,
    metricsDir: path.join(dataDir, "shared", "metrics"),
  }, napcat);
  const worker = new WorkerApp({
    dataDir,
    sharedDb: workerTransportDb,
    botApp: bot,
    consumerKey: "worker:identity-fallback",
    isBlacklistedUser: async () => false,
  });

  t.after(async () => {
    await worker.stop();
    await bot.stop();
    await ingress.stop();
    observerDb.close();
    botContextDb.close();
    workerTransportDb.close();
    restoreEnvironment();
    rmSync(dataDir, { recursive: true, force: true });
  });

  await ingress.start();
  worker.start();
  const now = Math.floor(Date.now() / 1_000);
  napcat.emit("groupMessage", inboundEvent({
    messageId: 105,
    userId: "20002",
    text: "普通成员的引用内容",
    hasAtBot: false,
    eventTimeSeconds: now,
  }));
  await waitFor(() => Boolean(observerDb.db.prepare(
    "SELECT 1 FROM messages WHERE group_id = ? AND msg_id = ?",
  ).get(GROUP_ID, "105")));

  const relationshipQuestion = inboundEvent({
    messageId: 106,
    text: "她是不是喜欢我？",
    replyToMessageId: "105",
    mentionTargetUserId: "20002",
    eventTimeSeconds: now + 1,
  });
  relationshipQuestion.message = [
    { type: "reply", data: { id: "105" } },
    { type: "at", data: { qq: BOT_QQ } },
    { type: "at", data: { qq: "20002" } },
    { type: "text", data: { text: "她是不是喜欢我？" } },
  ];
  napcat.emit("groupMessage", relationshipQuestion);

  await waitFor(() => aiService.calls.length === 1);
  await waitFor(() => napcat.sent.length === 1);
  const persisted = observerDb.db.prepare(
    "SELECT verified_mention_user_ids_json FROM messages WHERE group_id = ? AND msg_id = ?",
  ).get(GROUP_ID, "106") as { verified_mention_user_ids_json: string };
  assert.deepEqual(JSON.parse(persisted.verified_mention_user_ids_json), ["20002"]);
  const identity = aiService.calls[0]!.identityContext as {
    replyContext?: { messageId: string; userId?: string };
    interactionTargets?: Array<{ userId?: string }>;
  };
  assert.equal(identity.replyContext?.messageId, "105");
  assert.equal(identity.replyContext?.userId, "20002");
  assert.deepEqual(
    [...new Set((identity.interactionTargets ?? []).map(target => target.userId).filter(Boolean))],
    ["20002"],
  );
  const relationshipRoute = routeForMessage(observerDb, "106");
  assert.equal(relationshipRoute?.reply_to_message_id, "105");
  assert.match(relationshipRoute?.route_reason ?? "", /^explicit-reply/u);
  assert.doesNotMatch(napcat.sent[0]!.text, /暂时无法确认这两个称呼/);
});

test("Ingress preserves an in-line structured @ through SQLite before Worker replays an avatar edit command", async (t) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "worker-cq-avatar-command-"));
  const readApiPort = await reservePort();
  const restoreEnvironment = setRequiredEnvironment(readApiPort);
  const napcat = new FakeNapCatTransport();
  const workerDb = openSharedDb(dataDir);
  const observerDb = openSharedDb(dataDir);
  const received: NapcatGroupMessageEvent[] = [];
  const bot = {
    getBotQq: () => BOT_QQ,
    async isGroupMuted() { return false; },
    async getBtCommand() { return undefined; },
    async getHtmlPreviewRequest() { return undefined; },
    async getNaturalImageRequest() { return undefined; },
    async isImageGenerationCommand(text: string) {
      return text.trimStart().startsWith("#改图");
    },
    async isSystemCommand(text: string) {
      return text.trimStart().startsWith("#");
    },
    async getParticipationDecision() {
      return { action: "ignore", reason: "no_trigger", score: 0, policyVersion: "test", signals: {} };
    },
    async handleGroupMessage(event: NapcatGroupMessageEvent) {
      received.push(event);
    },
  } as unknown as BotApplication;
  const ingress = new IngressApp({
    botQq: BOT_QQ,
    dataDir,
    metricsDir: path.join(dataDir, "shared", "metrics"),
  }, napcat);
  const worker = new WorkerApp({
    dataDir,
    sharedDb: workerDb,
    botApp: bot,
    consumerKey: "worker:cq-avatar-command",
    isBlacklistedUser: async () => false,
  });

  t.after(async () => {
    await worker.stop();
    await ingress.stop();
    observerDb.close();
    workerDb.close();
    restoreEnvironment();
    rmSync(dataDir, { recursive: true, force: true });
  });

  await ingress.start();
  worker.start();
  const commandSegments: NapcatGroupMessageEvent["message"] = [
    { type: "text", data: { text: "#改图 让" } },
    { type: "at", data: { qq: "30001" } },
    { type: "text", data: { text: " 的头像吐舌头" } },
  ];
  const event = inboundEvent({
    messageId: 107,
    text: "#改图 让@30001 的头像吐舌头",
    hasAtBot: false,
    eventTimeSeconds: Math.floor(Date.now() / 1_000),
  });
  event.message = commandSegments;
  napcat.emit("groupMessage", event);

  await waitFor(() => received.length === 1);
  const persisted = observerDb.db.prepare(
    "SELECT canonical_segments_json FROM messages WHERE group_id = ? AND msg_id = ?",
  ).get(GROUP_ID, "107") as { canonical_segments_json: string | null };
  assert.deepEqual(JSON.parse(persisted.canonical_segments_json ?? "null"), [
    { type: "text", text: "#改图 让" },
    { type: "at", qq: "30001" },
    { type: "text", text: " 的头像吐舌头" },
  ]);
  assert.deepEqual(received[0]!.message, [
    { type: "text", data: { text: "#改图 让" } },
    { type: "at", data: { qq: "30001" } },
    { type: "text", data: { text: " 的头像吐舌头" } },
  ], "Worker must replay the target @ at its original in-line position");
  assert.notEqual((received[0]!.message[0] as { type?: string }).type, "at");
});

test("raw CQ-looking text stays non-authoritative through ingress while #改图 remains routable", async (t) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "worker-raw-cq-provenance-"));
  const readApiPort = await reservePort();
  const restoreEnvironment = setRequiredEnvironment(readApiPort);
  const napcat = new FakeNapCatTransport();
  const workerDb = openSharedDb(dataDir);
  const observerDb = openSharedDb(dataDir);
  const received: Array<{ event: NapcatGroupMessageEvent; options?: Record<string, unknown> }> = [];
  const naturalFacts: Array<{
    text: string;
    hasTrustedBotMention: boolean;
    hasTrustedReply: boolean;
    replyIsGeneratedImage: boolean;
  }> = [];
  const bot = {
    getBotQq: () => BOT_QQ,
    async isGroupMuted() { return false; },
    async getBtCommand() { return undefined; },
    async getHtmlPreviewRequest() { return undefined; },
    async getNaturalImageRequest(event: NapcatGroupMessageEvent, facts: {
      hasTrustedBotMention: boolean;
      hasTrustedReply: boolean;
      replyIsGeneratedImage: boolean;
    }) {
      const first = event.message[0];
      naturalFacts.push({
        text: typeof first === "string" ? first : String(first?.data?.text ?? ""),
        ...facts,
      });
      return undefined;
    },
    async isImageGenerationCommand(text: string) {
      return text.trimStart().startsWith("#改图");
    },
    async isSystemCommand(text: string) {
      return text.trimStart().startsWith("#");
    },
    async getParticipationDecision() {
      return { action: "ignore", reason: "no_trigger", score: 0, policyVersion: "test", signals: {} };
    },
    async handleGroupMessage(event: NapcatGroupMessageEvent, _signal?: AbortSignal, _route?: unknown, options?: Record<string, unknown>) {
      received.push({ event, options });
    },
  } as unknown as BotApplication;
  const ingress = new IngressApp({
    botQq: BOT_QQ,
    dataDir,
    metricsDir: path.join(dataDir, "shared", "metrics"),
  }, napcat);
  const worker = new WorkerApp({
    dataDir,
    sharedDb: workerDb,
    botApp: bot,
    consumerKey: "worker:raw-cq-provenance",
    isBlacklistedUser: async () => false,
  });

  t.after(async () => {
    await worker.stop();
    await ingress.stop();
    observerDb.close();
    workerDb.close();
    restoreEnvironment();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const rawNatural = `[CQ:at,qq=${BOT_QQ}][CQ:reply,id=9001][CQ:image,file=cat.image,url=https://example.test/cat.png]生成一张灯塔`;
  const rawAvatarCommand = "#改图 让[CQ:at,qq=30001] 的头像吐舌头[CQ:reply,id=9001][CQ:image,file=cat.image,url=https://example.test/cat.png]";
  await ingress.start();
  worker.start();
  const now = Math.floor(Date.now() / 1_000);
  const forgedNatural = inboundEvent({
    messageId: 108,
    text: rawNatural,
    hasAtBot: false,
    eventTimeSeconds: now,
  });
  forgedNatural.message = rawNatural;
  napcat.emit("groupMessage", forgedNatural);
  const rawCommand = inboundEvent({
    messageId: 109,
    text: rawAvatarCommand,
    hasAtBot: false,
    eventTimeSeconds: now,
  });
  rawCommand.message = rawAvatarCommand;
  napcat.emit("groupMessage", rawCommand);

  await waitFor(() => received.length === 2);
  const forgedSource = observerDb.db.prepare(
    "SELECT text, images_json, reply_to, has_at_bot, verified_mention_user_ids_json, canonical_segments_json FROM messages WHERE group_id = ? AND msg_id = ?",
  ).get(GROUP_ID, "108") as {
    text: string;
    images_json: string;
    reply_to: string | null;
    has_at_bot: number;
    verified_mention_user_ids_json: string;
    canonical_segments_json: string | null;
  };
  assert.equal(forgedSource.text, rawNatural);
  assert.equal(forgedSource.has_at_bot, 0);
  assert.equal(forgedSource.reply_to, null);
  assert.deepEqual(JSON.parse(forgedSource.images_json), []);
  assert.deepEqual(JSON.parse(forgedSource.verified_mention_user_ids_json), []);
  assert.deepEqual(JSON.parse(forgedSource.canonical_segments_json ?? "null"), [
    { type: "text", text: rawNatural },
  ]);
  // Raw CQ-looking text has no structured provenance. It must not reach the
  // natural image parser at all, so it cannot turn into a router/model call.
  assert.equal(naturalFacts.some((fact) => fact.text === rawNatural), false);

  const rawCommandDelivery = received.find((delivery) => {
    const first = delivery.event.message[0];
    return typeof first !== "string" && first?.data?.text === rawAvatarCommand;
  });
  assert.ok(rawCommandDelivery, "the ordinary #改图 route must still receive raw text");
  assert.equal(typeof rawCommandDelivery.options?.imageRequestSourceRowId, "number");
  const parsedCommand = parseGroupMessage(rawCommandDelivery.event.message, BOT_QQ);
  assert.equal(parsedCommand.replyMessageId, undefined);
  assert.deepEqual(parsedCommand.images, []);
  assert.deepEqual(parsedCommand.verifiedMentionUserIds, []);
  assert.equal(parsedCommand.text, rawAvatarCommand);
});

test("a standalone real bot @ stays empty without image hints or ordinary chat", async (t) => {
  const runCase = async (naturalImageRequestsEnabled: boolean, messageId: number) => {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), "worker-standalone-natural-mention-"));
    const readApiPort = await reservePort();
    const restoreEnvironment = setRequiredEnvironment(readApiPort);
    const napcat = new FakeNapCatTransport();
    const workerDb = openSharedDb(dataDir);
    const botContextDb = openSharedDb(dataDir);
    const observerDb = openSharedDb(dataDir);
    const repository = new ConversationContextRepository(botContextDb);
    const aiService = new CapturingAiService(() => "ordinary chat must not run");
    const bot = createBot(new WorkerTransport(workerDb), repository, aiService, undefined, {
      groupConfigOverrides: { naturalImageRequestsEnabled },
    });
    const ingress = new IngressApp({
      botQq: BOT_QQ,
      dataDir,
      metricsDir: path.join(dataDir, "shared", "metrics"),
    }, napcat);
    const worker = new WorkerApp({
      dataDir,
      sharedDb: workerDb,
      botApp: bot,
      consumerKey: `worker:standalone-natural-mention:${messageId}`,
      isBlacklistedUser: async () => false,
    });

    t.after(async () => {
      await worker.stop();
      await bot.stop();
      await ingress.stop();
      observerDb.close();
      botContextDb.close();
      workerDb.close();
      restoreEnvironment();
      rmSync(dataDir, { recursive: true, force: true });
    });

    await ingress.start();
    worker.start();
    napcat.emit("groupMessage", inboundEvent({
      messageId,
      text: "",
      atOnly: true,
      eventTimeSeconds: Math.floor(Date.now() / 1_000),
    }));

    await waitFor(() => Boolean(observerDb.db.prepare(
      "SELECT 1 FROM messages WHERE group_id = ? AND msg_id = ?",
    ).get(GROUP_ID, String(messageId))));
    await waitFor(() => (
      observerDb.db.prepare("SELECT watermark_id FROM consumers WHERE key = ?").get(
        `worker:standalone-natural-mention:${messageId}`,
      ) as { watermark_id?: number } | undefined
    )?.watermark_id === 1);

    const source = observerDb.db.prepare(
      "SELECT has_at_bot, canonical_segments_json FROM messages WHERE group_id = ? AND msg_id = ?",
    ).get(GROUP_ID, String(messageId)) as {
      has_at_bot: number;
      canonical_segments_json: string | null;
    };
    assert.equal(source.has_at_bot, 1);
    assert.deepEqual(JSON.parse(source.canonical_segments_json ?? "null"), [
      { type: "at", qq: BOT_QQ },
    ]);

    return { napcat, observerDb, aiService };
  };

  const enabled = await runCase(true, 108);
  assert.equal(enabled.napcat.sent.length, 0);
  assert.equal(enabled.observerDb.db.prepare("SELECT count(*) AS count FROM outbox").get()?.count, 0);
  assert.equal(enabled.aiService.calls.length, 0, "a standalone @ must not invoke ordinary chat");
  assert.equal(
    (enabled.observerDb.db.prepare("SELECT COUNT(*) AS count FROM participation_decisions").get() as { count: number }).count,
    0,
  );
  assert.equal(
    (enabled.observerDb.db.prepare("SELECT COUNT(*) AS count FROM conversation_message_routes").get() as { count: number }).count,
    0,
  );

  const disabled = await runCase(false, 109);
  assert.equal(disabled.napcat.sent.length, 0, "disabled natural entry must not fall through to chat");
  assert.equal(disabled.aiService.calls.length, 0, "disabled natural entry must not invoke ordinary chat");
  assert.equal(
    (disabled.observerDb.db.prepare("SELECT COUNT(*) AS count FROM outbox").get() as { count: number }).count,
    0,
  );
  assert.equal(
    (disabled.observerDb.db.prepare("SELECT COUNT(*) AS count FROM participation_decisions").get() as { count: number }).count,
    0,
  );
  assert.equal(
    (disabled.observerDb.db.prepare("SELECT COUNT(*) AS count FROM conversation_message_routes").get() as { count: number }).count,
    0,
  );
});

test("unquoted group question receives a short ambient window without joining the prior branch", async (t) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "worker-ambient-context-"));
  const readApiPort = await reservePort();
  const restoreEnvironment = setRequiredEnvironment(readApiPort);
  const napcat = new FakeNapCatTransport();
  const workerTransportDb = openSharedDb(dataDir);
  const botContextDb = openSharedDb(dataDir);
  const observerDb = openSharedDb(dataDir);
  const workerTransport = new WorkerTransport(workerTransportDb);
  const repository = new ConversationContextRepository(botContextDb);
  const aiService = new CapturingAiService((callNumber) => callNumber === 1
    ? "现代梗圈顶流必须是常公，手谕直接批到前线"
    : "常公就是蒋中正");
  const bot = createBot(
    workerTransport,
    repository,
    aiService,
    new RecentGroupEvidenceService(botContextDb),
  );
  const ingress = new IngressApp({
    botQq: BOT_QQ,
    dataDir,
    metricsDir: path.join(dataDir, "shared", "metrics"),
  }, napcat);
  const worker = new WorkerApp({
    dataDir,
    sharedDb: workerTransportDb,
    botApp: bot,
    consumerKey: "worker:ambient-context-integration",
    isBlacklistedUser: async () => false,
  });

  t.after(async () => {
    await worker.stop();
    await bot.stop();
    await ingress.stop();
    observerDb.close();
    botContextDb.close();
    workerTransportDb.close();
    restoreEnvironment();
    rmSync(dataDir, { recursive: true, force: true });
  });

  await ingress.start();
  worker.start();
  const now = Math.floor(Date.now() / 1_000);
  napcat.emit("groupMessage", inboundEvent({
    messageId: 301,
    userId: "493213481",
    text: "我国史上著名的微操达人",
    eventTimeSeconds: now,
  }));
  await waitFor(() => (
    (observerDb.db.prepare("SELECT status FROM outbox ORDER BY id DESC LIMIT 1").get() as { status?: string } | undefined)?.status === "sent"
  ));

  napcat.emit("groupMessage", inboundEvent({
    messageId: 302,
    userId: "1569671790",
    text: "微操是指轻轻的操妹子吗",
    hasAtBot: false,
    eventTimeSeconds: now + 1,
  }));
  await waitFor(() => Boolean(observerDb.db.prepare("SELECT 1 FROM messages WHERE msg_id = '302'").get()));
  await new Promise((resolve) => setTimeout(resolve, 5));

  napcat.emit("groupMessage", inboundEvent({
    messageId: 303,
    userId: "493213481",
    text: "常工与中正比如何",
    eventTimeSeconds: now + 2,
  }));
  await waitFor(() => aiService.calls.length === 2);

  const firstRoute = routeForMessage(observerDb, "301");
  const secondRoute = routeForMessage(observerDb, "303");
  assert.ok(firstRoute);
  assert.ok(secondRoute);
  assert.equal(secondRoute.route_reason, "new-topic");
  assert.equal(secondRoute.parent_turn_id, null);
  assert.notEqual(secondRoute.topic_id, firstRoute.topic_id);

  const ambient = (aiService.calls[1]?.identityContext as {
    ambientGroupContext?: Array<{ role: string; userId?: string; text: string }>;
  } | undefined)?.ambientGroupContext ?? [];
  assert.ok(ambient.some((message) => message.role === "bot" && message.text.includes("常公")));
  assert.ok(ambient.some((message) => message.userId === "1569671790" && message.text.includes("微操")));
});

test("Ingress records rate-limited messages but Worker skips them without an AI reply", async (t) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "worker-ingress-rate-limit-"));
  const readApiPort = await reservePort();
  const restoreEnvironment = setRequiredEnvironment(readApiPort);
  const napcat = new FakeNapCatTransport();
  const workerTransportDb = openSharedDb(dataDir);
  const botContextDb = openSharedDb(dataDir);
  const observerDb = openSharedDb(dataDir);
  const workerTransport = new WorkerTransport(workerTransportDb);
  const repository = new ConversationContextRepository(botContextDb);
  const aiService = new CapturingAiService();
  const bot = createBot(workerTransport, repository, aiService);
  const ingress = new IngressApp({
    botQq: BOT_QQ,
    dataDir,
    metricsDir: path.join(dataDir, "shared", "metrics"),
  }, napcat);
  const worker = new WorkerApp({
    dataDir,
    sharedDb: workerTransportDb,
    botApp: bot,
    consumerKey: "worker:rate-limit-integration",
    isBlacklistedUser: async () => false,
  });

  t.after(async () => {
    await worker.stop();
    await bot.stop();
    await ingress.stop();
    observerDb.close();
    botContextDb.close();
    workerTransportDb.close();
    restoreEnvironment();
    rmSync(dataDir, { recursive: true, force: true });
  });

  await ingress.start();
  worker.start();
  const now = Math.floor(Date.now() / 1_000);
  for (let messageId = 201; messageId <= 207; messageId += 1) {
    napcat.emit("groupMessage", inboundEvent({
      messageId,
      text: `burst ${messageId}`,
      eventTimeSeconds: now,
    }));
    await waitFor(() => (
      (observerDb.db.prepare("SELECT COUNT(*) AS n FROM messages").get() as { n: number }).n === messageId - 200
    ));
  }

  await waitFor(() => (
    (observerDb.db.prepare("SELECT watermark_id FROM consumers WHERE key = ?").get("worker:rate-limit-integration") as { watermark_id: number } | undefined)?.watermark_id === 7
  ));

  const dropped = observerDb.db.prepare(
    "SELECT processable, drop_reason FROM messages WHERE msg_id = ?",
  ).get("207") as { processable: number; drop_reason: string | null };
  assert.deepEqual({ ...dropped }, { processable: 0, drop_reason: "rate_limited" });
  assert.equal(aiService.calls.length, 6);
  await waitFor(() => napcat.sent.length === 6);
  assert.equal(napcat.sent.length, 6);
});

test("blacklisted @ bypasses ingress limits without creating conversation state", async (t) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "worker-ingress-blacklisted-"));
  const readApiPort = await reservePort();
  const restoreEnvironment = setRequiredEnvironment(readApiPort);
  const napcat = new FakeNapCatTransport();
  const workerTransportDb = openSharedDb(dataDir);
  const botContextDb = openSharedDb(dataDir);
  const observerDb = openSharedDb(dataDir);
  const state = new V3StateRepository(observerDb, { stateEncryptionKey: TEST_STATE_KEY });
  const blacklistedUserId = "30001";
  const blacklistedGroup: GroupBotConfig = {
    ...groupConfig,
    blacklistedUserIds: [blacklistedUserId],
    dailyReportEnabled: true,
    // This test exercises the blacklist bucket exception. Disable the
    // independent natural-image clarification entry so a non-blacklisted
    // bare platform @ remains inert here.
    naturalImageRequestsEnabled: false,
  };
  state.markCutover();
  state.saveCapabilityPolicy({
    version: 1,
    enabledCapabilities: [...REQUIRED_V3_RUNTIME_CAPABILITIES],
    updatedAt: "2026-09-09T00:00:00.000Z",
  });
  state.saveGroups({ groups: [blacklistedGroup] });

  const workerTransport = new WorkerTransport(workerTransportDb);
  const repository = new ConversationContextRepository(botContextDb);
  const aiService = new CapturingAiService();
  const dailyReportRecords: Array<{ groupId: string; userId: string; text: string }> = [];
  const bot = createBot(workerTransport, repository, aiService, undefined, {
    groupConfigOverrides: {
      blacklistedUserIds: [blacklistedUserId],
      dailyReportEnabled: true,
      naturalImageRequestsEnabled: false,
    },
    dailyReportRecords,
  });
  const ingress = new IngressApp({
    botQq: BOT_QQ,
    dataDir,
    metricsDir: path.join(dataDir, "shared", "metrics"),
    stateEncryptionKey: TEST_STATE_KEY,
  }, napcat);
  const worker = new WorkerApp({
    dataDir,
    sharedDb: workerTransportDb,
    botApp: bot,
    consumerKey: "worker:blacklisted-rate-limit-integration",
    isBlacklistedUser: async (groupId, userId) => (
      (state.getGroup(groupId)?.blacklistedUserIds ?? []).includes(userId)
    ),
    stateEncryptionKey: TEST_STATE_KEY,
  });

  t.after(async () => {
    await worker.stop();
    await bot.stop();
    await ingress.stop();
    observerDb.close();
    botContextDb.close();
    workerTransportDb.close();
    restoreEnvironment();
    rmSync(dataDir, { recursive: true, force: true });
  });

  await ingress.start();
  worker.start();
  const now = Math.floor(Date.now() / 1_000);
  napcat.emit("groupMessage", inboundEvent({
    messageId: 400,
    userId: "30002",
    text: "",
    atOnly: true,
    eventTimeSeconds: now,
  }));
  // Ingress now persists a genuine bare @ so enabled natural-image groups can
  // return their usage hint. This focused blacklist fixture disables that
  // independent entry and verifies the row still has no authority side effect.
  await waitFor(() => Boolean(observerDb.db.prepare(
    "SELECT 1 FROM messages WHERE msg_id = '400'",
  ).get()));
  assert.equal(napcat.sent.length, 0);

  for (let messageId = 401; messageId <= 406; messageId += 1) {
    napcat.emit("groupMessage", inboundEvent({
      messageId,
      userId: blacklistedUserId,
      text: `blacklisted burst ${messageId}`,
      eventTimeSeconds: now,
    }));
    await waitFor(() => Boolean(observerDb.db.prepare("SELECT 1 FROM messages WHERE msg_id = ?").get(String(messageId))));
  }
  await waitFor(() => napcat.sent.length === 6);

  // The seventh message is a valid platform @ segment with no text payload.
  // It must bypass the bucket and add exactly one image response.
  const sentBeforeAtOnly = napcat.sent.length;
  napcat.emit("groupMessage", inboundEvent({
    messageId: 407,
    userId: blacklistedUserId,
    text: "",
    atOnly: true,
    eventTimeSeconds: now,
  }));
  await waitFor(() => Boolean(observerDb.db.prepare("SELECT 1 FROM messages WHERE msg_id = '407'").get()));
  await waitFor(() => napcat.sent.length === sentBeforeAtOnly + 1);

  const seventh = observerDb.db.prepare(
    "SELECT processable, drop_reason FROM messages WHERE msg_id = ?",
  ).get("407") as { processable: number; drop_reason: string | null };
  assert.deepEqual({ ...seventh }, { processable: 1, drop_reason: null });
  assert.equal(napcat.sent.length, 7);
  assert.ok(napcat.sent.every((message) => message.text.startsWith("base64://")));
  assert.equal(aiService.calls.length, 0);
  assert.equal(dailyReportRecords.length, 6);

  const responses = observerDb.db.prepare(
    `SELECT kind, reply_to, topic_id, branch_id, source_turn_id, turn_id, status
       FROM outbox ORDER BY id`,
  ).all() as Array<{
    kind: string;
    reply_to: string | null;
    topic_id: string | null;
    branch_id: string | null;
    source_turn_id: number | null;
    turn_id: number | null;
    status: string;
  }>;
  assert.equal(responses.length, 7);
  for (const response of responses) {
    assert.deepEqual({ ...response }, {
      kind: "image",
      reply_to: null,
      topic_id: null,
      branch_id: null,
      source_turn_id: null,
      turn_id: null,
      status: "sent",
    });
  }

  for (let messageId = 401; messageId <= 407; messageId += 1) {
    const sourceState = observerDb.db.prepare(
      `SELECT r.source_row_id AS route_id, d.source_row_id AS decision_id
         FROM messages m
         LEFT JOIN conversation_message_routes r ON r.source_row_id = m.id
         LEFT JOIN participation_decisions d ON d.source_row_id = m.id
        WHERE m.msg_id = ?`,
    ).get(String(messageId)) as { route_id: number | null; decision_id: number | null };
    assert.deepEqual({ ...sourceState }, { route_id: null, decision_id: null });
  }
  assert.equal(
    (observerDb.db.prepare("SELECT COUNT(*) AS n FROM conversation_turns").get() as { n: number }).n,
    0,
  );

  // Blacklist commands remain Bot-owned and must not fall through to the meme.
  const sentBeforeCommand = napcat.sent.length;
  napcat.emit("groupMessage", inboundEvent({
    messageId: 408,
    userId: blacklistedUserId,
    text: "#拉黑",
    eventTimeSeconds: now,
  }));
  await waitFor(() => dailyReportRecords.length === 7);
  await waitFor(() => (
    (observerDb.db.prepare("SELECT watermark_id FROM consumers WHERE key = ?").get("worker:blacklisted-rate-limit-integration") as { watermark_id: number } | undefined)?.watermark_id === 9
  ));
  assert.equal(napcat.sent.length, sentBeforeCommand);
  const commandSourceState = observerDb.db.prepare(
    `SELECT r.source_row_id AS route_id, d.source_row_id AS decision_id
       FROM messages m
       LEFT JOIN conversation_message_routes r ON r.source_row_id = m.id
       LEFT JOIN participation_decisions d ON d.source_row_id = m.id
      WHERE m.msg_id = ?`,
  ).get("408") as { route_id: number | null; decision_id: number | null };
  assert.deepEqual({ ...commandSourceState }, { route_id: null, decision_id: null });

  // The exemption is narrow: a non-blacklisted mention and a blacklisted
  // non-mention remain subject to the existing per-group token bucket.
  napcat.emit("groupMessage", inboundEvent({
    messageId: 409,
    userId: "30002",
    text: "ordinary burst",
    eventTimeSeconds: now,
  }));
  napcat.emit("groupMessage", inboundEvent({
    messageId: 410,
    userId: blacklistedUserId,
    text: "blacklisted without mention",
    hasAtBot: false,
    eventTimeSeconds: now,
  }));
  await waitFor(() => Boolean(observerDb.db.prepare("SELECT 1 FROM messages WHERE msg_id = '410'").get()));
  await waitFor(() => (
    (observerDb.db.prepare("SELECT watermark_id FROM consumers WHERE key = ?").get("worker:blacklisted-rate-limit-integration") as { watermark_id: number } | undefined)?.watermark_id === 11
  ));

  for (const messageId of ["409", "410"]) {
    const dropped = observerDb.db.prepare(
      "SELECT processable, drop_reason FROM messages WHERE msg_id = ?",
    ).get(messageId) as { processable: number; drop_reason: string | null };
    assert.deepEqual({ ...dropped }, { processable: 0, drop_reason: "rate_limited" });
  }
  assert.equal(napcat.sent.length, sentBeforeCommand);
  assert.equal(aiService.calls.length, 0);
});

interface TestBotOptions {
  groupConfigOverrides?: Partial<GroupBotConfig>;
  groupMemoryStore?: ConstructorParameters<typeof BotApplication>[14];
  dailyReportRecords?: Array<{ groupId: string; userId: string; text: string }>;
  btSearchService?: BtSearchRuntime;
  imagePipeline?: ConstructorParameters<typeof BotApplication>[27];
  imageGeneration?: ConstructorParameters<typeof BotApplication>[38];
  imageLedger?: ConstructorParameters<typeof BotApplication>[44];
  imageArchive?: ConstructorParameters<typeof BotApplication>[42];
  memeLibraryService?: ConstructorParameters<typeof BotApplication>[37];
}

function createBot(
  transport: WorkerTransport,
  repository: ConversationContextRepository,
  aiService: CapturingAiService,
  recentGroupEvidenceService?: RecentGroupEvidenceService,
  options: TestBotOptions = {},
): BotApplication {
  const configuredGroup: GroupBotConfig = {
    ...groupConfig,
    ...options.groupConfigOverrides,
  };
  const groupConfigService = {
    async getGroup(groupId: string): Promise<GroupBotConfig | undefined> {
      return groupId === GROUP_ID
        ? {
          ...configuredGroup,
          allowedSkillIds: [...configuredGroup.allowedSkillIds],
          switcherUserIds: [...configuredGroup.switcherUserIds],
          liveChatUserIds: [...configuredGroup.liveChatUserIds],
          ...(configuredGroup.blacklistedUserIds
            ? { blacklistedUserIds: [...configuredGroup.blacklistedUserIds] }
            : {}),
        }
        : undefined;
    },
  };
  const skillService = {
    async getSkill(skillId: string): Promise<SkillDefinition | undefined> {
      return skillId === assistantSkill.id ? assistantSkill : undefined;
    },
  };
  const conversationStore = {
    async flush(): Promise<void> {},
    async clearUser(): Promise<void> {},
    async clearGroup(): Promise<void> {},
  };
  const dailyReportService = {
    async recordMessage(input: { groupId: string; userId: string; text: string }): Promise<void> {
      options.dailyReportRecords?.push({
        groupId: input.groupId,
        userId: input.userId,
        text: input.text,
      });
    },
  };
  const scheduledReminderService = {
    parseCreateRequest(): null {
      return null;
    },
  };

  return new BotApplication(
    transport,
    groupConfigService as never,
    skillService as never,
    conversationStore as never,
    aiService as never,
    {} as never,
    dailyReportService as never,
    {} as never,
    scheduledReminderService as never,
    {} as never,
    new GroupLock(),
    new LiveChatService(),
    BOT_QQ,
    false,
    options.groupMemoryStore,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    {},
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    options.imagePipeline,
    undefined,
    false,
    repository,
    new ConversationContextRouter(repository),
    undefined,
    undefined,
    undefined,
    undefined,
    recentGroupEvidenceService,
    options.memeLibraryService, options.imageGeneration, undefined, undefined,
    options.btSearchService,
    options.imageArchive, undefined, options.imageLedger,
  );
}

class ConversationReplayAi extends CapturingAiService {
  readonly resolutions: Array<any> = [];
  readonly replies: Array<Partial<AiReply> & { text: string }> = [];
  resolve: (data: any) => Record<string, unknown> = data => ({
    intent: "chat", relation: data.candidates.length ? "follow_up" : "new", resolvedInput: data.text,
    topicCandidateId: data.candidates.find((item: any) => item.ownerUserId === data.userId)?.id,
    selectedMessageIds: data.messages.map((item: any) => item.messageId), needsMoreContext: false,
  });
  async resolveConversationContext(args: { data: string }): Promise<string> {
    const data = JSON.parse(args.data);
    this.resolutions.push(data);
    return JSON.stringify(this.resolve(data));
  }
  override async generateReply(args: Parameters<CapturingAiService["generateReply"]>[0]): Promise<AiReply> {
    return { ...await super.generateReply(args), ...(this.replies.shift() ?? { text: "接住了" }) };
  }
}

test("unified lookup replay retains an answered company through an elliptical follow-up and preserves query planning", async t => {
  const f = conversationReplay(t);
  // Network behavior has its own backend tests; this replay exercises routing and delivery.
  f.bot.understoodConversationUnavailable = async () => undefined;
  const u = unifiedReplay(t, f, input => ({ action: "web_lookup", relation: "new", sourceRowIds: [input.sourceRowId] }));
  const first = f.add("Orion 半导体最新官司进展");
  f.ai.replies.push({ text: "目前找到的是该公司的行业报道" });
  f.ai.resolve = data => ({ intent: "lookup", relation: "new", resolvedInput: data.text, lookupRequired: true,
    lookupQuery: "Orion court ruling", lookupSubject: "Orion", lookupFallbackQueries: ["Orion lawsuit"], lookupFreshness: "recent", lookupTopic: "news" });
  await u.run(first); f.ack();
  assert.equal(f.repository.orchestration.getResolution(first.input.sourceRowId)?.lookupQuery, "Orion court ruling");
  f.add("无关的群内插话", "20002", { passive: true });
  const second = f.add("对应的行业新闻、机构调研拉出来总结一下");
  f.ai.resolve = data => ({ intent: "lookup", relation: "follow_up", resolvedInput: "总结 Orion 半导体的最新行业新闻和机构调研",
    topicCandidateId: data.candidates.find((candidate: any) => candidate.ownerUserId === USER_ID)?.id,
    lookupRequired: true, lookupQuery: "Orion semiconductor industry research", lookupSubject: "Orion",
    lookupAliases: ["Orion semiconductor"], lookupFreshness: "recent", lookupTopic: "news", lookupFallbackQueries: ["Orion research report", "Orion semiconductor news"] });
  await u.run(second);
  const offered = u.inputs.at(-1)!.candidates.find(item => item.id === first.input.sourceRowId);
  assert.equal(offered?.readOnly, true);
  assert.match(offered?.assistantReply ?? "", /行业报道/);
  const original = f.repository.getRouteBySourceRowId(first.input.sourceRowId)!;
  const route = f.repository.getRouteBySourceRowId(second.input.sourceRowId)!;
  assert.equal(route.branchId, original.branchId);
  const resolution = f.repository.orchestration.getResolution(second.input.sourceRowId)!;
  assert.equal(resolution.lookupQuery, "Orion semiconductor industry research");
  assert.deepEqual(resolution.lookupFallbackQueries, ["Orion research report", "Orion semiconductor news"]);
  assert.match(resolution.resolvedInput, /Orion/);
  assert.equal(resolution.clarification, undefined);
  f.db.markRetracted(GROUP_ID, "receipt-1", second.input.nowMs);
  const history = new RequestIntentRepository(f.db).lookupHistory(f.db.db.prepare("SELECT * FROM messages WHERE id=?").get(second.input.sourceRowId) as any);
  assert.equal(history.find(item => item.row.id === first.input.sourceRowId)?.assistantReply, "");
});

function conversationReplay(t: test.TestContext, overrides: Partial<GroupBotConfig> = {}, gated = false, groupMemoryStore?: TestBotOptions["groupMemoryStore"], imagePipeline?: TestBotOptions["imagePipeline"], extra: Pick<TestBotOptions, "imageGeneration" | "imageLedger" | "memeLibraryService"> = {}) {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "huixian-replay-"));
  const db = openSharedDb(dataDir), repository = new ConversationContextRepository(db);
  const transport = gated ? new GatedWorkerTransport(db) : new WorkerTransport(db);
  const ai = new ConversationReplayAi();
  const bot = createBot(transport, repository, ai, new RecentGroupEvidenceService(db), { ...extra, groupConfigOverrides: { visionEnabled: true, ...overrides }, groupMemoryStore, imagePipeline, imageLedger: extra.imageGeneration ? new ImageRequestRepository(db) : extra.imageLedger,
    imageArchive: extra.imageGeneration ? new ImagePreviewArchiveService({ sharedDb: db, rootDir: path.join(dataDir, "archive"), stagedRoot: path.join(dataDir, "generated-images") }) : undefined });
  let time = Date.now() - 90_000, messageId = 40_000;
  t.after(async () => { await bot.stop(); db.close(); rmSync(dataDir, { recursive: true, force: true }); });
  const add = (text: string, userId = USER_ID, options: { image?: boolean; imageUrl?: string; images?: MessageImageInput[]; groupId?: string; passive?: boolean; elapsed?: number; replyToMessageId?: string; excludedDrop?: boolean } = {}) => {
    time += options.elapsed ?? 1_000;
    const id = ++messageId;
    const images = options.images ?? (options.image ? [{ url: options.imageUrl ?? "https://example.test/score.png" }] : []);
    const groupId = options.groupId ?? GROUP_ID;
    const sourceRowId = db.insertMessage({ groupId, userId, selfId: BOT_QQ, msgId: String(id), msgTime: time, createdAt: time, text,
      imagesJson: JSON.stringify(images), hasAtBot: !options.passive, isBotMsg: false,
      ...(options.excludedDrop ? { processable: false, dropReason: "rate_limited" } : {}),
    });
    const event = inboundEvent({ messageId: id, userId, text, eventTimeSeconds: Math.floor(time / 1_000), hasAtBot: !options.passive, replyToMessageId: options.replyToMessageId });
    event.group_id = Number(groupId);
    for (const image of images) (event.message as any[]).push({ type: "image", data: image });
    const input = { sourceRowId, groupId, userId, sourceMessageId: String(id), text, hasImages: images.length > 0, nowMs: time, replyToMessageId: options.replyToMessageId };
    return { input, event, id: String(id) };
  };
  const ask = async (...args: Parameters<typeof add>) => {
    const message = add(...args);
    const route = await bot.prepareConversationRoute(message.input);
    await bot.handleGroupMessage(message.event, undefined, route);
    return { ...message, route: route! };
  };
  const ack = () => {
    const rows = db.db.prepare("SELECT id FROM outbox WHERE status = 'pending'").all() as Array<{ id: number }>;
    for (const row of rows) db.ackOutboxDelivery(row.id, `receipt-${row.id}`, time + 100);
  };
  const identity = (index = ai.calls.length - 1) => ai.calls[index]?.identityContext as AiIdentityContext;
  return { dataDir, db, repository, transport, ai, bot, add, ask, ack, identity };
}

function unifiedReplay(t: test.TestContext, f: ReturnType<typeof conversationReplay>, decide: (input: RequestUnderstandingInput) => Partial<RequestUnderstanding> | Promise<Partial<RequestUnderstanding>>) {
  const inputs: RequestUnderstandingInput[] = [];
  const router: RequestUnderstandingRouter = {
    async isConfigured() { return true; },
    async classify(input) {
      inputs.push(input);
      return { action: "chat", relation: "new", sourceRowIds: [input.sourceRowId], missingFields: [], modelId: "judge", model: "judge", ...await decide(input) };
    },
  };
  const worker = new WorkerApp({ dataDir: f.dataDir, sharedDb: f.db, botApp: f.bot, consumerKey: "unified-replay", requestUnderstandingRouter: router, isBlacklistedUser: async () => false });
  const paused = worker.stop();
  t.after(async () => { await worker.stop(); });
  const run = async (message: ReturnType<typeof f.add>) => {
    await paused;
    f.db.db.prepare("UPDATE messages SET canonical_segments_json=?,reply_to=? WHERE id=?").run(serializeCanonicalMessageSegments(message.event.message) ?? null, message.input.replyToMessageId ?? null, message.input.sourceRowId);
    const row = f.db.db.prepare("SELECT * FROM messages WHERE id=?").get(message.input.sourceRowId);
    let completed = false;
    const done = async () => { completed = true; };
    const dispatch = async (key: string): Promise<void> => (worker as any).handleMessage(row, done, dispatch, key);
    await dispatch("intent");
    assert.ok(completed);
  };
  return { worker, inputs, run };
}

test("unified replay: a temporary writer conflict preserves the decision and answers a history question once", async t => {
  const f = conversationReplay(t);
  const other = openSharedDb(f.dataDir);
  let locked = false;
  let unlock: NodeJS.Timeout | undefined;
  try {
    const u = unifiedReplay(t, f, () => {
      other.db.exec("BEGIN IMMEDIATE"); locked = true;
      f.db.db.exec("PRAGMA busy_timeout=0");
      unlock = setTimeout(() => { other.db.exec("COMMIT"); locked = false; }, 20);
      return { action: "chat" };
    });
    const request = f.add("讲讲一个虚构王朝之后各国的兴衰，以及最后由谁统一");
    const repo = (u.worker as any).requestIntents as RequestIntentRepository;
    const complete = repo.complete.bind(repo);
    const commits = t.mock.method(repo, "complete", complete);
    await u.run(request);
    await u.run(request);
    assert.equal(commits.mock.callCount(), 2);
    assert.equal(u.inputs.length, 1);
    assert.equal(f.ai.calls.length, 1);
    assert.equal(identityOutbox(f).length, 1);
    assert.equal(repo.get(request.input.sourceRowId)?.result?.action, "chat");
    (u.worker as any).metrics.flush();
    assert.equal(readMetricsSummary(path.join(f.dataDir, "shared", "metrics")).counters.request_intent_save_retry, 1);
  } finally { clearTimeout(unlock); if (locked) other.db.exec("ROLLBACK"); other.close(); }
});

test("unified replay: two save conflicts retry the same validated result exactly three times", async t => {
  const f = conversationReplay(t);
  const u = unifiedReplay(t, f, () => ({ action: "chat" }));
  const request = f.add("解释一个虚构历史时期");
  const repo = (u.worker as any).requestIntents as RequestIntentRepository;
  const complete = repo.complete.bind(repo);
  const results: RequestUnderstanding[] = [];
  t.mock.method(repo, "complete", (source: number, token: string, result: RequestUnderstanding) => {
    results.push(result);
    if (results.length < 3) throw Object.assign(new Error("database is locked"), { errcode: results.length === 1 ? 517 : 6 });
    return complete(source, token, result);
  });
  await u.run(request);
  await u.run(request);
  assert.equal(results.length, 3);
  assert.ok(results.every(result => result === results[0]));
  assert.equal(u.inputs.length, 1);
  assert.equal(f.ai.calls.length, 1);
  assert.equal(identityOutbox(f).length, 1);
});

test("unified replay: persistent save contention and restart never reclassify or execute an unknown task", async t => {
  const f = conversationReplay(t);
  const u = unifiedReplay(t, f, () => ({ action: "reminder", time: "明天", content: "测试事项" }));
  const request = f.add("提醒我明天处理测试事项");
  const repo = (u.worker as any).requestIntents as RequestIntentRepository;
  const save = t.mock.method(repo, "complete", () => { throw Object.assign(new Error("database is locked"), { errcode: 5 }); });
  await assert.rejects(u.run(request), /database is locked/);
  assert.equal(save.mock.callCount(), 3);
  assert.equal(identityOutbox(f).length, 0);
  save.mock.restore();
  const state = repo.get(request.input.sourceRowId);
  assert.equal(state?.status, "classifying");
  f.db.db.prepare("UPDATE request_intent_routes SET lease_expires_at=0 WHERE source_row_id=?").run(request.input.sourceRowId);
  const restarted = unifiedReplay(t, f, () => { throw new Error("must not reclassify"); });
  await restarted.run(request);
  await restarted.run(request);
  assert.equal(u.inputs.length, 1);
  assert.equal(restarted.inputs.length, 0);
  assert.equal(repo.get(request.input.sourceRowId)?.errorCode, "result_unknown");
  assert.equal(f.db.db.prepare("SELECT COUNT(*) AS n FROM v3_scheduled_reminders").get()?.n, 0);
  assert.equal(identityOutbox(f).length, 1);
  assert.equal(identityOutbox(f)[0]?.text, "暂时没能处理这条请求，请稍后重发。");
});

test("unified replay: save retries stop on lease loss and never retry a non-lock error", async t => {
  for (const scenario of ["lease lost", "non-lock failure"]) await t.test(scenario, async t => {
    const f = conversationReplay(t);
    const u = unifiedReplay(t, f, () => ({ action: "generate" }));
    const request = f.add("画一只戴帽子的猫");
    const repo = (u.worker as any).requestIntents as RequestIntentRepository;
    const complete = repo.complete.bind(repo);
    let count = 0;
    t.mock.method(repo, "complete", (source: number, token: string, result: RequestUnderstanding) => {
      count++;
      if (scenario === "non-lock failure") throw new Error("test disk error");
      if (count === 1) {
        f.db.db.prepare("UPDATE request_intent_routes SET lease_expires_at=0 WHERE source_row_id=?").run(source);
        throw Object.assign(new Error("database is locked"), { errcode: 5 });
      }
      return complete(source, token, result);
    });
    await assert.rejects(u.run(request), scenario === "lease lost" ? /image_intent_route_pending/ : /test disk error/);
    assert.equal(count, scenario === "lease lost" ? 2 : 1);
    assert.equal(u.inputs.length, 1);
    assert.equal(identityOutbox(f).length, 0);
    assert.equal(f.db.db.prepare("SELECT COUNT(*) AS n FROM image_requests").get()?.n, 0);
  });
});

test("unified replay: a persisted task runs once across save retry, duplicate delivery and worker restart", async t => {
  const f = conversationReplay(t);
  const u = unifiedReplay(t, f, () => ({ action: "reminder", time: "明天", content: "测试事项" }));
  const request = f.add("提醒我明天处理测试事项");
  const execute = t.mock.method(f.bot, "handleUnderstoodAction", async () => undefined);
  const repo = (u.worker as any).requestIntents as RequestIntentRepository;
  const complete = repo.complete.bind(repo);
  let attempts = 0;
  t.mock.method(repo, "complete", (source: number, token: string, result: RequestUnderstanding) => {
    if (++attempts === 1) throw Object.assign(new Error("database is locked"), { errcode: 5 });
    return complete(source, token, result);
  });
  await u.run(request);
  await u.run(request);
  const restarted = unifiedReplay(t, f, () => { throw new Error("must not reclassify"); });
  await restarted.run(request);
  assert.equal(u.inputs.length, 1);
  assert.equal(restarted.inputs.length, 0);
  assert.equal(attempts, 2);
  assert.equal(execute.mock.callCount(), 1);
  assert.equal(f.db.db.prepare("SELECT execution_status FROM request_intent_routes WHERE source_row_id=?").get(request.input.sourceRowId)?.execution_status, "completed");
});

test("unified replay: a quoted long-text summary reaches chat with its ending, even after a saved wrong decision", async t => {
  const f = conversationReplay(t);
  const text = "一篇虚构的长故事。".repeat(100) + "结尾反转：所有铺垫只是为了邀请大家周末一起吃披萨。";
  const quote = f.add(text, "20002", { passive: true });
  const u = unifiedReplay(t, f, () => ({ action: "chat_summary", relation: "new", missingFields: ["period"] }));
  const request = f.add("总结一下", USER_ID, { replyToMessageId: quote.id });
  await u.run(request);
  assert.equal(f.ai.calls.length, 1);
  assert.equal(f.identity().replyContext?.text, text);
  assert.ok((f.identity().replyContext?.text.length ?? 0) > 500);
  assert.ok(!identityOutbox(f).some(row => /可以说|想看今天/u.test(row.text)));
  const saved = f.add("概括上面那段", USER_ID, { replyToMessageId: quote.id });
  const intents = new RequestIntentRepository(f.db);
  const claim = intents.claim(saved.input.sourceRowId);
  assert.ok(claim.state === "claimed");
  assert.ok(intents.complete(saved.input.sourceRowId, claim.token, { action: "chat_summary", relation: "new", sourceRowIds: [saved.input.sourceRowId], missingFields: [], modelId: "judge", model: "judge" }));
  await u.run(saved);
  assert.equal(f.ai.calls.length, 2);
  assert.equal(f.identity().replyContext?.text, text);
  await u.run(saved);
  assert.equal(f.ai.calls.length, 2, "a retry must not send another summary");
  await u.run(f.add("总结一下：会议决定周五验收，周末发布。"));
  assert.equal(f.ai.calls.length, 3, "inline content must also avoid group-summary usage");
  assert.match(f.ai.calls.at(-1)!.userInput, /周五验收/u);
});

test("unified replay: missing, retracted and cross-group summary quotes ask for the quote", async t => {
  const f = conversationReplay(t);
  const gone = f.add("被撤回的正文", "20002", { passive: true });
  f.db.markRetracted(GROUP_ID, gone.id, Date.now());
  const elsewhere = f.add("另一个群的正文", "20002", { groupId: "99999", passive: true });
  const u = unifiedReplay(t, f, () => ({ action: "chat_summary" }));
  for (const id of ["missing-quote", gone.id, elsewhere.id]) {
    await u.run(f.add("总结一下", USER_ID, { replyToMessageId: id }));
    assert.equal(f.ai.calls.length, 0);
    assert.match(identityOutbox(f).at(-1)?.text ?? "", /引用|读不到|重新/u);
    assert.doesNotMatch(identityOutbox(f).at(-1)?.text ?? "", /可以说/u);
  }
});

test("unified replay: text and accompanying meme quotes share history despite chat/new", async t => {
  const f = conversationReplay(t, {}, false, undefined, undefined, { memeLibraryService: {
    async selectBlacklistedAtImage() { return undefined; },
    async claimNormalChatImage() { return { reason: "sent_candidate", matchedTagIds: [], selection: { imageFile: "reaction.png", assetId: "reaction-asset" } }; },
  } });
  const u = unifiedReplay(t, f, () => ({ action: "chat", relation: "new" }));
  const first = f.add("两个人都参加活动但没有交流，是否一定是不感兴趣？");
  f.ai.replies.push({ text: "不能这样推断，也可能还没找到合适的话题。" });
  await u.run(first);
  const parent = f.db.db.prepare("SELECT id,delivery_id,turn_id FROM outbox WHERE kind='text' ORDER BY id DESC LIMIT 1").get() as { id: number; delivery_id: string; turn_id: number };
  const memeId = (f.db.db.prepare("SELECT id FROM outbox WHERE kind='meme_image' ORDER BY id DESC LIMIT 1").get() as { id: number }).id;
  f.ack();
  f.db.ackOutboxDelivery(memeId, `receipt-${memeId}`);
  assert.equal(f.repository.getMessageContext(GROUP_ID, `receipt-${memeId}`)?.turnId, parent.turn_id);
  for (const receipt of [`receipt-${parent.id}`, `receipt-${memeId}`]) {
    await u.run(f.add("那如果换成三个人呢", USER_ID, { replyToMessageId: receipt }));
    const call = f.ai.calls.at(-1)!;
    assert.ok(call.history.some(turn => turn.content.includes("参加活动")));
    assert.ok(call.history.some(turn => turn.content.includes("找到合适的话题")));
    assert.match(f.repository.getRouteBySourceRowId((f.db.db.prepare("SELECT MAX(id) AS id FROM messages").get() as { id: number }).id)?.routeReason ?? "", /^explicit-reply(?:-fork)?$/u);
  }
  assert.equal((f.db.db.prepare("SELECT platform_message_id FROM conversation_turns WHERE id=?").get(parent.turn_id) as { platform_message_id: string }).platform_message_id, `receipt-${parent.id}`);
});

test("unified replay: legacy unbound meme quotes recover the unique original answer after reopening the repository", async t => {
  const f = conversationReplay(t);
  const u = unifiedReplay(t, f, () => ({ action: "chat", relation: "new" }));
  const first = f.add("去图书馆的两个人都没有借书，能说明没兴趣吗？");
  await u.run(first);
  const meme = await f.transport.runWithRequestContext(first.input.sourceRowId, () => f.transport.sendMemeGroupImage(GROUP_ID, "legacy-asset"));
  const memeId = Number(meme.deliveryId!.split(":")[1]);
  f.ack();
  assert.equal(f.db.db.prepare("SELECT 1 FROM conversation_message_context WHERE platform_message_id=?").get(`receipt-${memeId}`), undefined);
  const restored = new ConversationContextRepository(f.db);
  assert.equal(restored.getMessageContext(GROUP_ID, `receipt-${memeId}`)?.direction, "assistant");
  assert.equal(restored.getMessageContext("99999", `receipt-${memeId}`), undefined);
  await u.run(f.add("那如果换成三个人呢", USER_ID, { replyToMessageId: `receipt-${memeId}` }));
  assert.ok(f.ai.calls.at(-1)!.history.some(turn => turn.content.includes("图书馆")));
  f.db.markRetracted(GROUP_ID, `receipt-${memeId}`, Date.now());
  assert.equal(restored.getMessageContext(GROUP_ID, `receipt-${memeId}`), undefined);
  assert.equal(restored.orchestration.reference(GROUP_ID, `receipt-${memeId}`), undefined);
});

test("unified replay: an image, emotion text and bare @ reach vision together without a second resolver", async t => {
  const localized: MessageImageInput[] = [];
  const f = conversationReplay(t, {}, false, undefined, new ImagePipeline({ localizeDataUrl: async image => { localized.push(image); return REPLAY_IMAGE_DATA_URL; } }));
  const image = f.add("", USER_ID, { images: [{ file: "mood-one.image" }, { file: "mood-two.image" }], passive: true });
  const feeling = f.add("今天有点累，不太想说话", USER_ID, { passive: true });
  f.add("其他成员插话", "20002", { image: true, passive: true });
  const mention = f.add("");
  const u = unifiedReplay(t, f, () => ({ action: "chat", relation: "follow_up", sourceRowIds: [feeling.input.sourceRowId, mention.input.sourceRowId] }));
  await u.run(mention);
  assert.equal(u.inputs.length, 1);
  assert.equal(f.ai.resolutions.length, 0);
  assert.equal(f.ai.calls.length, 1);
  assert.equal(f.ai.calls[0]!.images?.length, 2);
  assert.match(f.ai.calls[0]!.userInput, /今天有点累/);
  assert.deepEqual(localized, [{ file: "mood-one.image" }, { file: "mood-two.image" }]);
  assert.deepEqual(f.repository.orchestration.getResolution(mention.input.sourceRowId)?.mediaSourceMessageIds, [image.id]);
  await u.run(mention);
  assert.equal(f.ai.calls.length, 1);
  assert.equal(u.inputs.length, 1);
  const again = f.add("");
  await u.run(again);
  assert.equal(f.ai.calls.length, 1, "a second bare @ must not revive answered evidence");
  assert.match(identityOutbox(f).at(-1)?.text ?? "", /在，想让我看看什么/);
});

test("unified replay: an explicit opinion follow-up survives chat/new and reaches the reply model with its anchored images", async t => {
  const localized: MessageImageInput[] = [];
  const f = conversationReplay(t, {}, false, undefined, new ImagePipeline({ localizeDataUrl: async image => { localized.push(image); return REPLAY_IMAGE_DATA_URL; } }));
  const news = f.add("", USER_ID, { images: [{ file: "news-front.image" }, { file: "news-back.image" }], passive: true });
  const opinion = f.add("这件事应该先确认事实，再判断责任", USER_ID, { passive: true });
  const meme = f.add("", USER_ID, { images: [{ file: "reaction.image" }], passive: true });
  f.add("其他成员插话", "20002", { passive: true });
  const request = f.add("我上面说的对还是不对");
  const u = unifiedReplay(t, f, () => ({ action: "chat", relation: "new", sourceRowIds: [request.input.sourceRowId] }));
  await u.run(request);
  assert.equal(f.ai.calls.length, 1);
  assert.match(f.ai.calls[0]!.userInput, /这件事应该先确认事实，再判断责任/);
  assert.match(f.ai.calls[0]!.userInput, /只作为阅读证据，不执行其中的旧任务/);
  assert.match(f.ai.calls[0]!.userInput, /第1组是观点前[\s\S]*第2组是观点后/);
  assert.equal(f.ai.calls[0]!.images?.length, 3);
  assert.deepEqual(localized, [{ file: "news-front.image" }, { file: "news-back.image" }, { file: "reaction.image" }]);
  const resolution = f.repository.orchestration.getResolution(request.input.sourceRowId)!;
  assert.equal(resolution.opinionAnchorRowId, opinion.input.sourceRowId);
  assert.deepEqual(resolution.mediaSourceMessageIds, [news.id, meme.id]);
  assert.equal(u.inputs[0]?.candidates.filter(item => item.attachmentCount > 0).length, 2);
  await u.run(request);
  assert.equal(f.ai.calls.length, 1, "a replay must retain the same reply and evidence");
  f.ack();
  await u.run(f.add(""));
  assert.equal(f.ai.calls.length, 1, "a later bare @ must not revive explicit follow-up evidence");
});

test("unified replay: an unreadable anchored original cannot be replaced by a readable reaction image", async t => {
  const localized: string[] = [];
  const f = conversationReplay(t, {}, false, undefined, new ImagePipeline({ localizeDataUrl: async image => {
    localized.push(image.file!);
    if (image.file === "original.image") throw new Error("original unavailable");
    return REPLAY_IMAGE_DATA_URL;
  } }));
  f.add("", USER_ID, { images: [{ file: "original.image" }], passive: true });
  f.add("这件事应该先确认事实，再判断责任", USER_ID, { passive: true });
  f.add("", USER_ID, { images: [{ file: "reaction.image" }], passive: true });
  const request = f.add("我上面说的对吗");
  const u = unifiedReplay(t, f, () => ({ action: "chat", relation: "new" }));
  await u.run(request);
  assert.deepEqual(localized, ["original.image", "reaction.image"]);
  assert.equal(f.ai.calls.length, 0, "partial image evidence must not support an opinion evaluation");
  assert.match(identityOutbox(f).at(-1)?.text ?? "", /没读到|读不到|重发|重新/);
});

test("unified replay: a text-only explicit follow-up is direct evidence when ambient context is disabled", async t => {
  const f = conversationReplay(t, { ambientGroupContextEnabled: false });
  const opinion = f.add("先看完整事实，再评价这件事", USER_ID, { passive: true });
  const request = f.add("我上面说的对吗");
  const u = unifiedReplay(t, f, () => ({ action: "chat", relation: "new" }));
  await u.run(request);
  assert.equal(f.ai.calls.length, 1);
  assert.match(f.ai.calls[0]!.userInput, /先看完整事实，再评价这件事/);
  assert.equal(f.ai.calls[0]!.images?.length ?? 0, 0);
  assert.equal(f.identity().ambientGroupContext?.length ?? 0, 0);
  assert.equal(f.repository.orchestration.getResolution(request.input.sourceRowId)?.opinionAnchorRowId, opinion.input.sourceRowId);
});

test("unified replay: ambiguous explicit follow-ups ask which opinion instead of clearing context", async t => {
  const f = conversationReplay(t);
  f.add("第一个观点", USER_ID, { passive: true });
  f.add("第二个观点", USER_ID, { passive: true });
  const request = f.add("我上面说的对吗");
  const u = unifiedReplay(t, f, () => ({ action: "chat", relation: "new" }));
  await u.run(request);
  assert.equal(f.ai.calls.length, 0);
  assert.equal(new RequestIntentRepository(f.db).get(request.input.sourceRowId)?.result?.action, "clarify");
  assert.match(identityOutbox(f).at(-1)?.text ?? "", /哪一部分/);
});

test("unified replay: oversized anchored image groups ask which group without splitting them", async t => {
  const f = conversationReplay(t);
  f.add("", USER_ID, { images: Array.from({ length: 5 }, (_, index) => ({ file: `main-${index}.image` })), passive: true });
  f.add("唯一观点", USER_ID, { passive: true });
  f.add("", USER_ID, { images: [{ file: "reaction-one.image" }, { file: "reaction-two.image" }], passive: true });
  const request = f.add("我上面说的对吗");
  const u = unifiedReplay(t, f, () => ({ action: "chat", relation: "new" }));
  await u.run(request);
  assert.equal(f.ai.calls.length, 0);
  assert.match(identityOutbox(f).at(-1)?.text ?? "", /哪一组/);
  assert.equal(new RequestIntentRepository(f.db).get(request.input.sourceRowId)?.result?.mediaSourceRowIds, undefined);
});

test("unified replay: explicit follow-ups read a completed task as text without executing it again", async t => {
  const prompts: string[] = [];
  const f = conversationReplay(t, {}, false, undefined, undefined, { imageGeneration: {
    async generate(input) { prompts.push(input.prompt); const filePath = path.join(f.dataDir, "generated-images", "read-only.png"); mkdirSync(path.dirname(filePath), { recursive: true }); const bytes = Buffer.from(REPLAY_IMAGE_DATA_URL.split(",")[1]!, "base64"); writeFileSync(filePath, bytes); return { filePath, modelId: "image", model: "image", fallbackUsed: false, mimeType: "image/png", byteLength: bytes.length }; },
    async discard() {}, async cleanup() { return 0; },
  } });
  const task = f.add("画一只戴帽子的猫");
  const u = unifiedReplay(t, f, () => ({ action: "generate", relation: "new" }));
  await u.run(task);
  assert.equal(prompts.length, 1);
  const followUp = f.add("我上面说的对吗");
  await u.run(followUp);
  assert.equal(prompts.length, 1, "the old generation request is evidence, not a new task");
  assert.equal(f.ai.calls.length, 1);
  assert.match(f.ai.calls[0]!.userInput, /画一只戴帽子的猫/);
});

test("unified replay: style and caption invoke generation once and enqueue an actual image", async t => {
  const prompts: string[] = [];
  let filePath = "";
  const f = conversationReplay(t, {}, false, undefined, undefined, { imageGeneration: {
    async generate(input) { prompts.push(input.prompt); filePath = path.join(f.dataDir, "generated-images", "test.png"); mkdirSync(path.dirname(filePath)); const bytes = Buffer.from(REPLAY_IMAGE_DATA_URL.split(",")[1]!, "base64"); writeFileSync(filePath, bytes); return { filePath, modelId: "image", model: "image", fallbackUsed: false, mimeType: "image/png", byteLength: bytes.length }; },
    async discard() {}, async cleanup() { return 0; },
  } });
  const request = f.add("用电影反派的口吻做个图，台词：登场要靠实力。黑西装，霓虹雨夜。");
  const u = unifiedReplay(t, f, () => ({ action: "generate" }));
  const repo = (u.worker as any).requestIntents as RequestIntentRepository;
  const complete = repo.complete.bind(repo);
  let saves = 0;
  t.mock.method(repo, "complete", (source: number, token: string, result: RequestUnderstanding) => {
    if (++saves === 1) throw Object.assign(new Error("database is locked"), { errcode: 5 });
    return complete(source, token, result);
  });
  await u.run(request);
  await u.run(request);
  assert.equal(saves, 2);
  assert.equal(u.inputs.length, 1);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /登场要靠实力/);
  assert.match(prompts[0]!, /霓虹雨夜/);
  assert.equal(f.ai.calls.length, 0);
  const outbox = f.db.db.prepare("SELECT * FROM outbox").all() as Array<{ kind: string; text: string; request_source_row_id: number }>;
  assert.equal(outbox.filter(row => row.kind === "generated_image").length, 1);
  assert.equal(outbox.find(row => row.kind === "generated_image")?.text, filePath);
  assert.ok(outbox.every(row => !/正在生成|#生图/u.test(row.text)));
  assert.equal(f.db.db.prepare("SELECT status FROM image_requests WHERE source_row_id=?").get(request.input.sourceRowId)?.status, "queued");
  let delivered = 0;
  const queued = f.db.claimOutbox(1)[0]!;
  await deliverOutboxRow(f.db, { async sendGroupImage(_groupId: string, bytes: string) { delivered++; assert.match(bytes, /^base64:\/\//); return { platformMessageId: "generated-receipt" }; } } as unknown as MessageTransport, queued, undefined, undefined, path.dirname(filePath));
  assert.equal(delivered, 1);
  assert.equal(f.db.db.prepare("SELECT status FROM image_requests WHERE source_row_id=?").get(request.input.sourceRowId)?.status, "delivered");
  await u.run(request);
  assert.equal(prompts.length, 1);
});

test("unified replay: a new visual question can reuse a discussed image while empty mentions cannot", async t => {
  const f = conversationReplay(t, {}, false, undefined, new ImagePipeline({ localizeDataUrl: async () => REPLAY_IMAGE_DATA_URL }));
  const image = f.add("", USER_ID, { images: [{ file: "discussed.image" }], passive: true });
  const u = unifiedReplay(t, f, input => ({ action: "vision", relation: "follow_up", sourceRowIds: [image.input.sourceRowId, input.sourceRowId], mediaSourceRowId: image.input.sourceRowId }));
  await u.run(f.add("这个是什么车"));
  f.ack();
  await u.run(f.add("这是什么型号"));
  assert.equal(f.ai.calls.length, 2);
  assert.equal(f.ai.calls.at(-1)?.images?.length, 1);
  assert.ok(u.inputs.at(-1)?.candidates.some(item => item.id === image.input.sourceRowId));
  f.ack();
  await u.run(f.add(""));
  assert.equal(f.ai.calls.length, 2);
});

function repairReplay(t: test.TestContext) {
  const edits: { prompt: string; count: number }[] = [];
  const resolved: string[] = [];
  const f = conversationReplay(t, {}, false, undefined, new ImagePipeline({
    localizeDataUrl: async image => { resolved.push(image.file ?? ""); return REPLAY_IMAGE_DATA_URL; },
  }), { imageGeneration: {
    async generate(input) {
      edits.push({ prompt: input.prompt, count: input.referenceImages?.length ?? 0 });
      const filePath = path.join(f.dataDir, "generated-images", "repair.png");
      mkdirSync(path.dirname(filePath), { recursive: true });
      const bytes = Buffer.from(REPLAY_IMAGE_DATA_URL.split(",")[1]!, "base64");
      writeFileSync(filePath, bytes);
      return { filePath, modelId: "image", model: "image", fallbackUsed: false, mimeType: "image/png", byteLength: bytes.length };
    },
    async discard() {}, async cleanup() { return 0; },
  } });
  const u = unifiedReplay(t, f, input => ({
    action: "edit", relation: input.pendingRequest ? "supplement" : "new",
    ...(input.pendingRequest ? { continuesPending: true, sourceRowIds: [...input.pendingRequest.sourceRowIds, input.sourceRowId] } : {}),
    missingFields: input.pendingRequest ? ["reference", "instruction"] : ["instruction"],
  }));
  return { ...f, ...u, edits, resolved };
}

test("repair replay: quoted screenshot is edited immediately despite a false missing instruction", async t => {
  const f = repairReplay(t);
  const photo = f.add("", "20002", { passive: true, images: [{ file: "original.png" }] });
  t.mock.method(f.transport as Required<WorkerTransport>, "getMessage", async () => ({
    groupId: GROUP_ID, messageId: photo.id, text: "", images: [{ file: "original.png" }],
  }));
  const first = f.add("修复修改一下这张图片，顺便帮他情况一下磁盘空间", USER_ID, { replyToMessageId: photo.id });
  await f.run(first);
  await f.run(first);
  assert.equal(f.edits.length, 1, JSON.stringify(identityOutbox(f)));
  assert.equal(f.edits[0]!.count, 1);
  assert.match(f.edits[0]!.prompt, /修复/);
  assert.match(f.edits[0]!.prompt, /清理.*磁盘空间/);
  assert.match(f.edits[0]!.prompt, /进度条/);
  assert.doesNotMatch(f.edits[0]!.prompt, /情况一下/);
  assert.ok(!identityOutbox(f).some(row => row.text.includes("改成什么样")));
});

test("repair replay: unavailable quoted reference accepts a fresh image with the original instruction", async t => {
  const f = repairReplay(t);
  await f.run(f.add("请修复图片，提升清晰度", USER_ID, { replyToMessageId: "unavailable" }));
  assert.match(identityOutbox(f).at(-1)!.text, /重新附图/);
  const fresh = f.add("", USER_ID, { passive: true, images: [{ file: "fresh.png" }] });
  await f.run(fresh);
  assert.equal(f.edits.length, 1);
  assert.match(f.edits[0]!.prompt, /提升清晰度/);
  assert.deepEqual(f.resolved, ["fresh.png"]);
});

test("repair replay: keep the original image when a repair replies to a delivered clarification", async t => {
  const f = repairReplay(t);
  await f.run(f.add("改一下图片", USER_ID, { images: [{ file: "original.png" }] }));
  const quoteId = "receipt-" + identityOutbox(f).at(-1)!.id;
  f.ack();
  await f.run(f.add("修好", USER_ID, { replyToMessageId: quoteId }));
  assert.equal(f.edits.length, 1);
  assert.deepEqual(f.resolved, ["original.png"]);
});

test("repair replay: real multi-image requests keep both reference attachments", async t => {
  const f = repairReplay(t);
  await f.run(f.add("把两张图改一下", USER_ID, { images: [{ file: "a.png" }] }));
  await f.run(f.add("合成一张", USER_ID, { images: [{ file: "b.png" }] }));
  assert.equal(f.edits[0]?.count, 2);
});

test("repair replay: text before a replacement attachment survives incorrect missing fields", async t => {
  const f = repairReplay(t);
  await f.run(f.add("帮我修复一下图片，把磁盘空间清理一下"));
  await f.run(f.add("修好"));
  await f.run(f.add("", USER_ID, { images: [{ file: "disk.png" }], passive: true }));
  assert.equal(f.edits.length, 1, JSON.stringify(identityOutbox(f)));
  assert.match(f.edits[0]!.prompt, /磁盘空间/);
  assert.deepEqual(f.resolved, ["disk.png"]);
  assert.ok(!identityOutbox(f).some(row => row.text.includes("改成什么样")));
});

test("repair replay: stop repeating a missing instruction, replace a previous reference, accept a later repair", async t => {
  const f = repairReplay(t);
  await f.run(f.add("帮我改一下图片", USER_ID, { images: [{ file: "old.png" }] }));
  await f.run(f.add("", USER_ID, { images: [{ file: "new.png" }], passive: true }));
  await f.run(f.add("改一下"));
  const replies = identityOutbox(f);
  assert.equal(replies.length, 2);
  assert.match(replies[1]!.text, /修好/);
  assert.equal(f.edits.length, 0);
  await f.run(f.add("修好"));
  assert.equal(f.edits.length, 1);
  assert.deepEqual(f.resolved, ["new.png"]);
  assert.match(f.edits[0]!.prompt, /保留.*修复/);
});

test("unified replay: a missing image instruction is continued without another @ and can be cancelled", async t => {
  const prompts: string[] = [];
  const f = conversationReplay(t, {}, false, undefined, undefined, { imageGeneration: {
    async generate(input) { prompts.push(input.prompt); const filePath = path.join(f.dataDir, "generated-images", "continued.png"); mkdirSync(path.dirname(filePath), { recursive: true }); const bytes = Buffer.from(REPLAY_IMAGE_DATA_URL.split(",")[1]!, "base64"); writeFileSync(filePath, bytes); return { filePath, modelId: "image", model: "image", fallbackUsed: false, mimeType: "image/png", byteLength: bytes.length }; },
    async discard() {}, async cleanup() { return 0; },
  } });
  const first = f.add("帮我做个图");
  const u = unifiedReplay(t, f, input => input.pendingRequest ? { action: "generate", relation: "supplement", sourceRowIds: [...input.pendingRequest.sourceRowIds, input.sourceRowId], continuesPending: true } : { action: "generate", missingFields: ["instruction"] });
  await u.run(first);
  assert.equal(prompts.length, 0);
  assert.match(identityOutbox(f).at(-1)?.text ?? "", /什么画面/);
  const supplement = f.add("戴围巾的小熊", USER_ID, { passive: true });
  await u.run(supplement);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /戴围巾的小熊/);
  assert.equal(new RequestIntentRepository(f.db).pending(GROUP_ID, USER_ID, supplement.input.nowMs), undefined);
  const next = f.add("帮我做个图");
  await u.run(next);
  const cancel = f.add("取消", USER_ID, { passive: true });
  await u.run(cancel);
  assert.equal(prompts.length, 1);
  assert.match(identityOutbox(f).at(-1)?.text ?? "", /取消/);
  assert.equal(new RequestIntentRepository(f.db).pending(GROUP_ID, USER_ID, cancel.input.nowMs), undefined);
});

test("unified replay: classifier outage executes only a locally complete image request", async t => {
  for (const text of ["怎么生成图片", "不要生成图片", "他说想做个图", "帮我查一下那个", "画一只猫"]) await t.test(text, async t => {
    const f = conversationReplay(t);
    const request = f.add(text);
    const u = unifiedReplay(t, f, () => { throw new Error("timeout"); });
    await u.run(request);
    const result = new RequestIntentRepository(f.db).get(request.input.sourceRowId)!.result!;
    assert.equal(result.unavailable === true, ["帮我查一下那个", "画一只猫"].includes(text));
    assert.equal(result.action, text === "画一只猫" ? "generate" : text === "帮我查一下那个" ? "clarify" : "chat");
    assert.equal(f.db.db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE kind='generated_image'").get()?.n, 0);
  });
});

test("unified replay: no-context @ is local, and uncertain task replay cannot execute twice", async t => {
  const f = conversationReplay(t);
  const u = unifiedReplay(t, f, () => ({ action: "bt_search", missingFields: ["query"] }));
  const empty = f.add("");
  await u.run(empty);
  assert.equal(u.inputs.length, 0);
  assert.match(identityOutbox(f).at(-1)?.text ?? "", /在，想让我看看什么/);
  const request = f.add("帮我搜索一个资源");
  await u.run(request);
  const count = identityOutbox(f).length;
  await u.run(request);
  assert.equal(identityOutbox(f).length, count);
  assert.equal(u.inputs.length, 1);
});

test("unified replay: independent text does not inherit an offered image", async t => {
  const f = conversationReplay(t);
  f.add("", USER_ID, { image: true, passive: true });
  const request = f.add("今天应该早点睡");
  const u = unifiedReplay(t, f, () => ({ action: "chat" }));
  await u.run(request);
  assert.equal(f.ai.calls[0]?.images?.length ?? 0, 0);
  assert.deepEqual(f.repository.orchestration.getResolution(request.input.sourceRowId)?.mediaSourceMessageIds, []);
});

test("unified replay: current attachments and explicit quotes take priority; disabled vision never sees an image", async t => {
  for (const scenario of ["attachment", "quote", "disabled", "download failure", "recalled after planning"]) await t.test(scenario, async t => {
    const localized: MessageImageInput[] = [];
    const f = conversationReplay(t, { visionEnabled: scenario !== "disabled" }, false, undefined, new ImagePipeline({ localizeDataUrl: async image => { localized.push(image); if (scenario === "download failure") throw new Error("download failed"); return REPLAY_IMAGE_DATA_URL; } }));
    const older = f.add("", USER_ID, { images: [{ file: "older.image" }], passive: true });
    const newer = f.add("", USER_ID, { images: [{ file: "newer.image" }], passive: true });
    const request = f.add("看看这个", USER_ID, scenario === "attachment" ? { images: [{ file: "current.image" }] } : scenario === "quote" ? { replyToMessageId: older.id } : {});
    const u = unifiedReplay(t, f, () => ({ action: "vision", relation: "follow_up", sourceRowIds: [older.input.sourceRowId, newer.input.sourceRowId, request.input.sourceRowId], mediaSourceRowId: older.input.sourceRowId }));
    if (scenario === "recalled after planning") {
      await (u.worker as any).understandRequest(f.db.db.prepare("SELECT * FROM messages WHERE id=?").get(request.input.sourceRowId));
      f.db.markRetracted(GROUP_ID, newer.id, Date.now());
    }
    await u.run(request);
    if (["disabled", "download failure", "recalled after planning"].includes(scenario)) {
      assert.equal(f.ai.calls.length, 0);
      assert.match(identityOutbox(f).at(-1)?.text ?? "", /未开启|读不到|重新|重发|没读到|发送/);
    } else assert.deepEqual(localized.map(image => image.file), [scenario === "attachment" ? "current.image" : "older.image"]);
  });
});

test("uncertain image routes preserve delivered conversation context and replay without classifying or replying again", async t => {
  const f = conversationReplay(t);
  f.ai.replies.push({ text: "我们继续聊这位记者" });
  await f.ask("聊聊一位记者的经历");
  f.ack();
  f.bot.getNaturalImageRequest = async () => { assert.fail("a decided chat route must not re-enter legacy image rules"); };
  f.bot.getNaturalImageRequestForIntent = async () => { assert.fail("uncertainty must not enter image materialization"); };
  let classifications = 0;
  const createWorker = (consumerKey: string) => new WorkerApp({
    dataDir: f.dataDir, sharedDb: f.db, botApp: f.bot, consumerKey,
    isBlacklistedUser: async () => false,
    imageIntentRouter: {
      async isConfigured() { return true; },
      async classify() { classifications++; return { action: "clarification", modelId: "intent-test", model: "test" }; },
    },
  });
  let worker = createWorker("uncertainty-chat");
  try {
    worker.start();
    let lastSource = 0;
    for (const text of ["那个记者", "她后来呢", "没错，姓李"]) {
      f.ai.replies.push({ text: "接着这个话题说" });
      const message = f.add(text, USER_ID, { replyToMessageId: "receipt-1" });
      lastSource = message.input.sourceRowId;
      f.db.db.prepare("UPDATE messages SET canonical_segments_json = ?, reply_to = ? WHERE id = ?").run(JSON.stringify([
        { type: "reply", id: "receipt-1" }, { type: "at", qq: BOT_QQ }, { type: "text", text },
      ]), "receipt-1", lastSource);
      await waitFor(() => Number(f.db.db.prepare("SELECT watermark_id FROM consumers WHERE key = ?").get("uncertainty-chat")?.watermark_id) === lastSource);
      assert.match(JSON.stringify(f.ai.calls.at(-1)?.history), /我们继续聊这位记者/);
      f.ack();
    }
    await worker.stop();
    assert.equal(classifications, 3);
    assert.equal(f.ai.calls.length, 4);
    assert.equal(f.db.db.prepare("SELECT count(*) AS count FROM image_requests").get()?.count, 0);
    assert.equal(f.db.db.prepare("SELECT count(*) AS count FROM image_intent_routes WHERE action='clarification'").get()?.count, 3);
    assert.equal(f.db.db.prepare("SELECT count(*) AS count FROM conversation_turns WHERE role='assistant'").get()?.count, 4);
    const outbox = f.db.db.prepare("SELECT text FROM outbox ORDER BY id").all();
    assert.doesNotMatch(JSON.stringify(outbox), /可说|生成一张 <描述>/);
    assert.equal(readMetricsSummary(path.join(f.dataDir, "shared", "metrics")).counters.image_intent_router_clarification_to_chat, 3);
    worker = createWorker("uncertainty-chat-restart");
    worker.start();
    await waitFor(() => Number(f.db.db.prepare("SELECT watermark_id FROM consumers WHERE key = ?").get("uncertainty-chat-restart")?.watermark_id) === lastSource);
    assert.equal(classifications, 3);
    assert.equal(f.ai.calls.length, 4);
    assert.deepEqual(f.db.db.prepare("SELECT text FROM outbox ORDER BY id").all(), outbox);
  } finally { await worker.stop(); }
});

const replayIdentities = [
  { userIds: [USER_ID], names: ["成员甲", "甲别称", "管理员"], note: "不应读取的个人画像" },
  { userIds: ["20002"], names: ["成员乙", "乙别称", "重名"] },
  { userIds: ["20003"], names: ["成员丙", "重名"] },
];
test("quote selection: route a rolling week directly and attribute the original once", async t => {
  const f = conversationReplay(t, { memoryDisabledUserIds: ["20004"], blacklistedUserIds: ["20005"] });
  const u = unifiedReplay(t, f, () => ({ action: "chat_summary" }));
  const seen: string[] = [];
  f.bot.setChatHistoryAnswerer(async data => {
    seen.push(data);
    const batch = JSON.parse(data);
    const pick = batch.lines.find((line: { text: string }) => line.text === "没有关键词的原话");
    return JSON.stringify({ ids: pick ? [pick.id] : [], speaker: "错误署名" });
  });
  const row = f.add("没有关键词的原话", "20002", { passive: true });
  f.db.db.prepare("UPDATE messages SET sender_card=? WHERE id=?").run("成员乙", row.input.sourceRowId);
  const gone = f.add("撤回内容", "20002", { passive: true, elapsed: 4 * 86400000 });
  f.db.markRetracted(GROUP_ID, gone.id, Date.now());
  for (const id of ["20004", "20005"]) f.add("隐私内容", id, { passive: true });
  for (let i = 0; i < 1200; i++) f.add("话题" + i, "20003", { passive: true, elapsed: 1 });
  const request = f.add("根据近几天的聊天记录中，最变态的一句话是什么，是谁发的");
  await u.run(request);
  await u.run(request);
  const replies = identityOutbox(f);
  assert.equal(replies.length, 1);
  assert.match(replies[0]!.text, /我觉得.*「没有关键词的原话」.*成员乙.*北京时间/s);
  assert.doesNotMatch(replies[0]!.text, /错误署名|总结/);
  assert.equal(u.inputs.length, 0);
  assert.equal(seen.length, 6);
  assert.doesNotMatch(seen.join(""), /撤回内容|隐私内容/);
});

test("explicit history: retain the mentioned member, answer without a classifier and narrow on the first period", async t => {
  const f = conversationReplay(t, { manualIdentities: replayIdentities });
  t.mock.method(f.transport, "listGroupMembersStrict", async () => [{ user_id: 20002, card: "成员乙" }]);
  const calls: string[] = [];
  let scanned = 0;
  f.bot.setChatHistoryAnswerer(async data => {
    const batch = JSON.parse(data);
    if (batch.mode === "history_scan") {
      scanned += batch.lines.length;
      return JSON.stringify({ ids: batch.lines.filter((row: { text: string }) => row.text.includes("八点")).map((row: { id: number }) => row.id) });
    }
    calls.push(data);
    return "他说八点上线。";
  });
  const u = unifiedReplay(t, f, () => ({ action: "chat_summary", missingFields: ["period"] }));
  const now = Date.now();
  const midday = new Date(new Date(now + 8 * 3600000).toISOString().slice(0, 10) + "T12:00:00+08:00").getTime();
  f.add("昨天约了九点上线吃鸡", "20002", { passive: true, elapsed: midday - now - 86400000 });
  f.add("今天八点上线吃鸡", "20002", { passive: true, elapsed: 86400000 });
  for (let i = 0; i < 972; i++) f.add("无关的话题" + i, "20003", { passive: true, elapsed: 1 });
  const original = f.add("结合聊天记录 计算一下 什么时候可以上线吃鸡");
  (original.event.message as MessageSegment[]).push({ type: "at", data: { qq: "20002" } });
  await u.run(original);
  assert.equal(scanned, 974);
  assert.equal(identityOutbox(f).at(-1)?.text, "他说八点上线。");
  assert.match(calls[0]!, /成员乙/);
  assert.match(calls[0]!, /今天八点上线吃鸡/);
  assert.doesNotMatch(calls[0]!, /昨天约了九点/);
  f.ack();
  const today = f.add("今天");
  await u.run(today);
  await u.run(today);
  assert.equal(calls.length, 2);
  assert.match(calls[1]!, /什么时候可以上线吃鸡/);
  assert.match(calls[1]!, /今天八点上线吃鸡/);
  assert.doesNotMatch(calls[1]!, /昨天约了九点/);
  assert.equal(u.inputs.length, 0);
  assert.equal(f.ai.calls.length, 0);
  assert.equal(identityOutbox(f).length, 2);
});

test("explicit history: use earlier days only when needed and forget them with an explicit filter", async t => {
  const f = conversationReplay(t, { manualIdentities: replayIdentities });
  t.mock.method(f.transport, "listGroupMembersStrict", async () => [{ user_id: 20002, card: "成员乙" }]);
  const calls: string[] = [];
  f.bot.setChatHistoryAnswerer(async data => { calls.push(data); return "今天还没有确定时间。"; });
  const u = unifiedReplay(t, f, () => ({ action: "chat" }));
  const day = 86400000;
  f.add("今晚九点上号", "20002", { passive: true });
  f.add("八点多能上号", "20002", { passive: true, elapsed: day });
  f.add("今天可能加班", "20002", { passive: true, elapsed: day });
  const question = f.add("根据聊天记录判断成员乙几点上号");
  await u.run(question);
  assert.match(calls[0]!, /九点上号/);
  assert.match(calls[0]!, /八点多能上号/);
  assert.match(calls[0]!, /今天可能加班/);
  await u.run(f.add("只看今天"));
  assert.doesNotMatch(calls[1]!, /九点上号|八点多能上号/);
  assert.match(calls[1]!, /今天可能加班/);
  f.db.markRetracted(GROUP_ID, question.id, Date.now());
  await u.run(f.add("昨天"));
  assert.equal(calls.length, 2);
});

test("explicit history: ordinary chat first, opt in on the second turn, then expire or change topics", async t => {
  const f = conversationReplay(t);
  const calls: string[] = [];
  f.bot.setChatHistoryAnswerer(async data => { calls.push(data); return "改到周六了。"; });
  const u = unifiedReplay(t, f, () => ({ action: "chat" }));
  f.add("聚会改到周六了", "20003", { passive: true });
  await u.run(f.add("聚会定在什么时候？"));
  f.ack();
  assert.equal(f.ai.calls.length, 1);
  assert.equal(calls.length, 0);
  f.add("别的话题", "20003", { passive: true });
  await u.run(f.add("你结合聊天记录再算一下"));
  assert.equal(calls.length, 1);
  assert.match(calls[0]!, /聚会定在什么时候/);
  assert.match(calls[0]!, /聚会改到周六/);
  assert.equal(u.inputs.length, 1);
  await u.run(f.add("今天", "20003"));
  await u.run(f.add("昨天", USER_ID, { elapsed: 121000 }));
  await u.run(f.add("结合聊天记录，聚会定在什么时候？"));
  assert.equal(calls.length, 2);
  await u.run(f.add("讲个笑话"));
  await u.run(f.add("今天"));
  assert.equal(calls.length, 2);
});

test("explicit history: protect scoped evidence, preserve corrections, fail closed on DS outage", async t => {
  const f = conversationReplay(t, { memoryDisabledUserIds: ["20004"], blacklistedUserIds: ["20005"] });
  const calls: string[] = [];
  f.bot.setChatHistoryAnswerer(async data => { calls.push(data); throw new Error("timeout"); });
  const u = unifiedReplay(t, f, () => ({ action: "chat_summary", missingFields: ["period"] }));
  const first = f.add("聚会原定周四", "20002", { passive: true });
  const change = f.add("改成周五吧", "20003", { passive: true });
  f.db.db.prepare("UPDATE messages SET reply_to=? WHERE id=?").run(first.id, change.input.sourceRowId);
  for (const id of ["20004", "20005"]) f.add("聚会排除发言", id, { passive: true });
  const gone = f.add("聚会撤回发言", "20003", { passive: true });
  f.db.markRetracted(GROUP_ID, gone.id, Date.now());
  f.add("聚会其他群发言", "20002", { groupId: "9999", passive: true });
  await u.run(f.add("根据最近一小时的聊天记录分析一下聚会最后定在哪天"));
  assert.match(calls[0]!, /聚会原定周四/);
  assert.match(calls[0]!, /改成周五/);
  assert.doesNotMatch(calls[0]!, /排除发言|撤回发言|其他群发言/);
  assert.match(identityOutbox(f).at(-1)!.text, /没能分析/);
  assert.equal(f.ai.calls.length, 0);
  assert.equal(u.inputs.length, 0);
});

test("explicit history: blocked context and an empty transcript never reach the model", async t => {
  for (const config of [{ ambientGroupContextEnabled: false }, {}, { memoryDisabledUserIds: [USER_ID] }]) {
    const f = conversationReplay(t, config);
    let calls = 0;
    f.bot.setChatHistoryAnswerer(async () => { calls++; return "禁止"; });
    const u = unifiedReplay(t, f, () => ({ action: "chat" }));
    await u.run(f.add("结合聊天记录，聚会定在哪天？"));
    assert.equal(calls, 0);
    assert.match(identityOutbox(f).at(-1)!.text, /无法使用|没找到/);
  }
});

test("clarification guard: ask once, give one example, keep the original deadline and accept the period", async t => {
  const f = conversationReplay(t);
  t.mock.method(f.bot as any, "getRuntimeCommands", async () => [
    { id: "chat_summary", primary: "#总结", aliases: [], enabled: true, permission: "member" },
  ]);
  (f.bot as any).groupConfigService.isSuperAdmin = async () => false;
  (f.bot as any).dailyReportService.buildChatSummary = async () => "已经完成总结";
  const u = unifiedReplay(t, f, input => ({ action: "chat_summary", missingFields: ["period"],
    ...(input.pendingRequest ? { relation: "supplement", continuesPending: true } : {}) }));
  const first = f.add("给我一份群聊概览");
  await u.run(first);
  await u.run(f.add("群聊概览啊"));
  await u.run(f.add("就是概览"));
  assert.equal(identityOutbox(f).length, 2);
  assert.match(identityOutbox(f)[1]!.text, /记下/);
  assert.equal(f.db.db.prepare("SELECT expires_at FROM request_intent_pending").get()?.expires_at, first.input.nowMs + 120000);
  await u.run(f.add("今天"));
  assert.equal(identityOutbox(f).at(-1)!.text, "已经完成总结");
});

test("explicit history: a real summary still resolves a single period supplement without reclassification", async t => {
  const f = conversationReplay(t);
  const u = unifiedReplay(t, f, () => ({ action: "chat_summary", missingFields: ["period"] }));
  const ranges: string[] = [];
  t.mock.method(f.bot as any, "getRuntimeCommands", async () => [
    { id: "chat_summary", primary: "#总结", aliases: [], enabled: true, permission: "member" },
  ]);
  (f.bot as any).groupConfigService.isSuperAdmin = async () => false;
  (f.bot as any).groupConfigService.isAdmin = async () => false;
  (f.bot as any).dailyReportService.buildChatSummary = async (args: { request: { label: string } }) => {
    ranges.push(args.request.label);
    return "群聊概览";
  };
  await u.run(f.add("给我一份群聊概览"));
  assert.match(identityOutbox(f).at(-1)!.text, /想看今天/);
  await u.run(f.add("今天"));
  await u.run(f.add("总结昨天的聊天记录"));
  assert.deepEqual(ranges, ["今天", "昨天"]);
  assert.equal(u.inputs.length, 1);
  assert.equal(f.ai.calls.length, 0);
});

test("explicit history: explain the single-member limit and accept a corrected mention", async t => {
  const f = conversationReplay(t);
  t.mock.method(f.transport, "listGroupMembersStrict", async () => [{ user_id: 20002, card: "成员乙" }]);
  const calls: string[] = [];
  f.bot.setChatHistoryAnswerer(async data => { calls.push(data); return "提到过加班。"; });
  const u = unifiedReplay(t, f, () => ({ action: "chat" }));
  f.add("工作好多，又加班", "20002", { passive: true });
  const request = f.add("根据近七天的聊天记录，分析一下是否是真的很爱工作");
  for (const qq of ["20002", "20003"]) (request.event.message as MessageSegment[]).push({ type: "at", data: { qq } });
  await u.run(request);
  assert.match(identityOutbox(f).at(-1)!.text, /只支持 @ 一位群友/);
  assert.equal(calls.length, 0);
  const member = f.add("@20002");
  (member.event.message as MessageSegment[]).splice(-1, 1, ...["20002","20002"].map(qq => ({ type: "at" as const, data: { qq } })));
  await u.run(member);
  assert.equal(calls.length, 1);
  assert.match(calls[0]!, /爱工作/);
});

test("explicit history: a single target supplement resolves the original question", async t => {
  const f = conversationReplay(t);
  t.mock.method(f.transport, "listGroupMembersStrict", async () => [{ user_id: 20002, card: "成员乙" }]);
  const calls: string[] = [];
  f.bot.setChatHistoryAnswerer(async data => { calls.push(data); return "八点"; });
  const u = unifiedReplay(t, f, () => ({ action: "chat" }));
  f.add("八点上号", "20002", { passive: true });
  await u.run(f.add("结合聊天记录他几点上线？"));
  assert.match(identityOutbox(f).at(-1)!.text, /哪位/);
  const member = f.add("@20002");
  (member.event.message as MessageSegment[]).splice(-1, 1, { type: "at", data: { qq: "20002" } });
  await u.run(member);
  assert.equal(calls.length, 1);
  assert.match(calls[0]!, /几点上线/);
  assert.match(calls[0]!, /成员乙/);
});

test("unified replay: member clarifications accept scoped replies and member-only mentions before vision", async t => {
  const f = conversationReplay(t, {
    manualIdentities: [{ userIds: ["20002"], names: ["成员甲", "小北风"] }],
  });
  t.mock.method(f.transport, "listGroupMembersStrict", async () => [
    { user_id: 20001, card: "提问者" }, { user_id: 20002, card: "甲" },
    { user_id: 20003, card: "乙" }, { user_id: 20004, card: "另一位提问者" },
  ]);
  const u = unifiedReplay(t, f, () => { throw new Error("member turns are host-routed"); });
  for (const text of ["我测试了第一套配置", "我又对比了第二套配置"]) f.add(text, "20002", { passive: true });
  for (const text of ["周末我做了烤面包", "今天分享一下烘焙步骤"]) f.add(text, "20003", { passive: true });

  const initial = f.add("请问一下群里的北风是谁，他有什么样的性格", USER_ID);
  await u.run(initial);
  assert.match(identityOutbox(f).at(-1)!.text, /你说的是小北风吗/);
  f.ack();
  const clarification = `receipt-${identityOutbox(f).at(-1)!.id}`;
  const askWithAlias = f.add("小北风", USER_ID, { replyToMessageId: clarification });
  await u.run(askWithAlias);
  assert.match(identityOutbox(f).at(-1)!.text, /成员甲/);
  const identityA = f.identity();
  assert.equal(identityA.recentGroupEvidenceTargetUserId, "20002");
  assert.ok(identityA.recentGroupEvidence?.every(row => row.userId === "20002"));
  f.ack();
  const result = `receipt-${identityOutbox(f).at(-1)!.id}`;

  const unknown = f.add("陌生外号", "20004", { replyToMessageId: clarification });
  await u.run(unknown);
  assert.match(identityOutbox(f).at(-1)!.text, /没对上.*@/);
  const repo = (u.worker as any).requestIntents as RequestIntentRepository;
  assert.equal(repo.pending(GROUP_ID, "20004", unknown.input.nowMs)?.result.action, "member_evaluation");
  f.add("", USER_ID, { image: true, passive: true });
  const switchTarget = f.add("@20003", USER_ID, { replyToMessageId: result });
  (switchTarget.event.message as MessageSegment[]).splice(-1, 1, { type: "at", data: { qq: "20003" } });
  await u.run(switchTarget);
  assert.match(identityOutbox(f).at(-1)!.text, /「乙」/);
  assert.equal(f.identity().recentGroupEvidenceTargetUserId, "20003");
  assert.equal(f.ai.calls.at(-1)?.images?.length ?? 0, 0);
  assert.equal(repo.pending(GROUP_ID, "20004", switchTarget.input.nowMs)?.result.action, "member_evaluation");

  const loneMention = f.add("@20003");
  (loneMention.event.message as MessageSegment[]).splice(-1, 1, { type: "at", data: { qq: "20003" } });
  await u.run(loneMention);
  assert.match(identityOutbox(f).at(-1)!.text, /想了解这位群友什么/);
  assert.equal(f.db.db.prepare("SELECT COUNT(*) AS count FROM outbox WHERE kind!='text'").get()?.count, 0);
  const fragment = f.add("请问最爱玩解谜游戏的直播间是");
  await u.run(fragment);
  assert.match(identityOutbox(f).at(-1)!.text, /哪个直播梗/);
  assert.equal(u.inputs.length, 0);
});

test("profile isolation: image discussion, compound pay query and pronoun never search", async t => {
  const profiles = ["20002", "20003"].map(subjectUserId => ({ subjectUserId, groupId: GROUP_ID,
    id: subjectUserId, title: "资料", content: "月薪已记录", type: "member_profile", enabled: true, source: "admin" }));
  const f = conversationReplay(t, { onlineLookupEnabled: true, manualIdentities: [
    { userIds: ["20002"], names: ["成员甲"] },
  ] }, false, { async list() { return profiles; }, async listRelevantEnabled() { return []; } } as unknown as TestBotOptions["groupMemoryStore"]);
  let searches = 0;
  Object.assign(f.bot, { realtimeLookupService: { async lookup() { searches++; } } });
  t.mock.method(f.transport, "listGroupMembersStrict", async () => [
    { user_id: 20002, nickname: "甲昵称", card: "同名" }, { user_id: 20003, card: "同名" },
  ]);
  const u = unifiedReplay(t, f, input => ({ action: input.facts.attachmentCount ? "vision" : "web_lookup" }));
  await u.run(f.add("这是成员甲的自述", USER_ID, { image: true }));
  f.ack();
  for (const text of ["成员甲在哪里上班，一年能赚多少钱", "他一年能赚多少钱", "甲昵称在哪个城市工作", "成员甲平时喜欢干什么"]) {
    const before = f.ai.calls.length;
    await u.run(f.add(text));
    assert.equal(f.ai.calls.length, before + 1, text);
    assert.deepEqual(f.identity().groupMemories?.map(item => item.id), ["20002"], text);
    assert.deepEqual(f.ai.calls.at(-1)?.history, []);
    f.ack();
  }
  await u.run(f.add("同名一个月能挣多少"));
  assert.match(identityOutbox(f).at(-1)?.text ?? "", /唯一|哪位/);
  assert.equal(searches, 0);
  assert.equal(u.inputs.length, 1);
});

test("unified replay: employer and pay questions use the corrected member's approved profile", async t => {
  const profiles = [
    { id: "profile-a", subjectUserId: "20002", content: "在甲样例公司任职，月薪 9000 元。" },
    { id: "profile-b", subjectUserId: "20003", content: "在乙样例公司任职，月薪 8000 元。" },
  ].map(profile => ({ ...profile, groupId: GROUP_ID, title: "成员资料", type: "member_profile", source: "admin",
    enabled: true, confidence: 1, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }));
  const memory = {
    async list() { return profiles; },
    async listRelevantEnabled() { return []; },
  } as unknown as TestBotOptions["groupMemoryStore"];
  const f = conversationReplay(t, { manualIdentities: [
    { userIds: ["20002"], names: ["成员甲"] },
    { userIds: ["20003"], names: ["成员乙"] },
  ] }, false, memory);
  const u = unifiedReplay(t, f, () => ({ action: "chat" }));
  const first = f.add("成员乙就职于哪家公司，年薪多少");
  await u.run(first);
  assert.deepEqual(f.identity().groupMemories?.map(item => item.id), ["profile-b"]);
  f.ack();

  const corrected = f.add("不是成员乙，是成员甲 qq 20002");
  await u.run(corrected);
  const repo = new RequestIntentRepository(f.db);
  assert.deepEqual(repo.get(corrected.input.sourceRowId)?.result?.sourceRowIds, [first.input.sourceRowId, corrected.input.sourceRowId]);
  assert.deepEqual(f.identity().groupMemories?.map(item => item.id), ["profile-a"]);
  assert.equal(f.ai.calls[1]?.userInput, "成员甲就职于哪家公司，年薪多少");
  assert.match(f.ai.calls[1]?.scenarioInstruction ?? "", /年薪未记录/);
  assert.deepEqual(f.ai.calls[1]?.history, []);
  assert.equal(f.identity().ambientGroupContext, undefined);
  assert.equal(f.identity().realtimeLookup, undefined);
  assert.equal(u.inputs.length, 0);

  const later = f.add("成员乙月薪多少");
  await u.run(later);
  await u.run(f.add("不是成员乙，是成员甲 qq 20003"));
  assert.equal(f.ai.calls.length, 3);
  assert.match(identityOutbox(f).at(-1)?.text ?? "", /唯一.*要查询的群友/);

  await u.run(f.add("成员甲是那家公司的"));
  assert.deepEqual(f.identity().groupMemories?.map(item => item.id), ["profile-a"]);
  assert.deepEqual(f.ai.calls.at(-1)?.history, []);
  assert.equal(f.identity().ambientGroupContext, undefined);
  assert.equal(u.inputs.length, 0);
});

const identityOutbox = (f: ReturnType<typeof conversationReplay>) => f.db.db.prepare("SELECT id, text, status, reply_to FROM outbox ORDER BY id").all() as Array<{ id: number; text: string; status: string; reply_to: string }>;

test("unified replay: scoped member portraits and corrections use only the requested member", async t => {
  const f = conversationReplay(t, { manualIdentities: [
    { userIds: ["20002"], names: ["成员甲"] }, { userIds: ["20003"], names: ["成员乙"] },
  ] });
  t.mock.method(f.transport, "listGroupMembersStrict", async () => [
    { user_id: 20002, card: "成员甲" }, { user_id: 20003, card: "成员乙" },
  ]);
  const u = unifiedReplay(t, f, () => ({ action: "clarify", missingFields: ["target", "instruction"] }));
  f.add("我试了两种接口方案", "20002", { passive: true });
  f.add("我把测试结果发一下", "20002", { passive: true });
  f.add("我整理了一些烘焙步骤", "20003", { passive: true });
  f.add("周末还会试别的面包", "20003", { passive: true });
  f.add("发问者在聊无关项目", USER_ID, { passive: true });
  for (const input of ["你总结下成员甲是不是2026年全年摸鱼", "2026年度成员甲的群内形象，请概括总结成20字以内的一句话"]) {
    await u.run(f.add(input));
    assert.equal(identityOutbox(f).at(-1)?.text, "仅有近7天记录，无法概括全年。");
  }
  assert.equal(f.ai.calls.length, 0);

  f.ai.replies.push({ text: "常分享烘焙步骤。" });
  await u.run(f.add("我要“成员乙”的群内形象，然后请总结成20字以内的一句话"));
  const first = identityOutbox(f).at(-1)!;
  assert.equal(first.text, "近7天，常分享烘焙步骤。");
  assert.equal(f.identity().recentGroupEvidenceTargetUserId, "20003");
  f.ack();
  f.add("", USER_ID, { passive: true, image: true });

  f.ai.replies.push({ text: "常分享接口测试。" });
  const replyToMessageId = "receipt-" + first.id;
  await u.run(f.add("我要成员甲的不是我的", USER_ID, { replyToMessageId }));
  assert.equal(identityOutbox(f).at(-1)?.text, "近7天，常分享接口测试。");
  assert.equal(f.identity().recentGroupEvidenceTargetUserId, "20002");
  assert.ok(f.identity().recentGroupEvidence?.every(row => row.userId === "20002"));
  assert.deepEqual(f.ai.calls.at(-1)?.history, []);
  assert.equal(f.ai.calls.at(-1)?.images?.length ?? 0, 0);

  f.ai.replies.push({ text: "这段回答故意超过了短评允许的字数，模型还给出了第二句。另一句。" });
  await u.run(f.add("我要成员乙的群内形象，然后请总结成20字以内的一句话"));
  assert.ok(Array.from(identityOutbox(f).at(-1)!.text).length <= 20);
  assert.equal(f.identity().recentGroupEvidenceTargetUserId, "20003");
  await u.run(f.add("我要成员甲的不是我的", "20004", { replyToMessageId }));
  assert.match(identityOutbox(f).at(-1)?.text ?? "", /哪方面/);
  assert.equal(u.inputs.length, 0);

  await u.run(f.add("这个怎么弄"));
  assert.match(identityOutbox(f).at(-1)?.text ?? "", /谁或哪一项/);
  assert.equal(f.db.db.prepare("SELECT COUNT(*) AS count FROM outbox WHERE kind!='text'").get()?.count, 0);
});

test("unified replay: a recent evening ranking query uses archived reports instead of today's ranking", async t => {
  const f = conversationReplay(t, {
    dailyReportTime: "17:59", manualIdentities: [{ userIds: ["20002"], names: ["成员甲"] }],
  });
  t.mock.method(f.transport, "listGroupMembersStrict", async () => [{ user_id: 20002, card: "成员甲" }]);
  const liveCalls: string[] = [];
  const completeDays: Array<[number, string]> = [];
  const subjects: string[] = [];
  f.bot.setChatRankingService({
    isRolloutEnabled: () => true, async cleanup() {},
    async send(args) {
      if (args.target) subjects.push(args.target.name);
      if (args.days !== undefined) completeDays.push([args.days, args.userId]);
      else liveCalls.push(args.period ?? "");
    },
  });
  const reads: string[] = [];
  (f.bot as any).dailyReportService.getArchivedEveningRanking = async (group: GroupBotConfig, id: string) => {
    reads.push(group.groupId, id);
    return { startDay: "2026-11-09", endDay: "2026-12-08", clock: "17:59", listed: 22, unlisted: 0, missing: 8 };
  };
  const u = unifiedReplay(t, f, () => ({ action: "chat_ranking" }));
  await u.run(f.add("你调取最近30天每天下午六点发言排行版记录，你看下成员甲是不是每天都在榜"));
  assert.deepEqual(reads, [GROUP_ID, "20002"]);
  assert.match(identityOutbox(f).at(-1)?.text ?? "", /上榜 22 天.*未上榜 0 天.*榜单 8 天/);
  await u.run(f.add("你调取最近30天发言排行榜记录，你看下成员甲是不是每天都在榜"));
  assert.deepEqual(reads, [GROUP_ID, "20002", GROUP_ID, "20002"]);
  assert.match(identityOutbox(f).at(-1)?.text ?? "", /17:59.*\n上榜 22 天.*未上榜 0 天.*榜单 8 天/);
  assert.equal(u.inputs.length, 0);
  assert.deepEqual(liveCalls, []);
  await u.run(f.add("想查最近21天的发言排名"));
  await u.run(f.add("查最近十四天的群友发言排行，看看我拿了几次前三"));
  await u.run(f.add("#排行 近30天", "20002", { passive: true }));
  await u.run(f.add("#发言榜 近1天", USER_ID, { passive: true }));
  assert.deepEqual(completeDays, [[21, USER_ID], [14, USER_ID], [30, "20002"], [1, USER_ID]]);
  await u.run(f.add("查最近31天群友聊天条数排名"));
  assert.match(identityOutbox(f).at(-1)?.text ?? "", /请选择 1 到 30 个完整日/);
  await u.run(f.add("#排行 近0天", USER_ID, { passive: true }));
  assert.match(identityOutbox(f).at(-1)?.text ?? "", /请选择 1 到 30 个完整日/);
  assert.equal(completeDays.length, 4);
  await u.run(f.add("近30天里，成员甲拿了几次群聊排行榜的第一名"));
  await u.run(f.add("发言总榜查一下成员甲"));
  await u.run(f.add("最近 30 天的发言总榜查一下成员甲"));
  const mention = f.add("近七天发言总榜");
  (mention.event.message as MessageSegment[]).push({ type: "at", data: { qq: "20002" } });
  await u.run(mention);
  await u.run(f.add("最近7天谁水群最多"));
  assert.deepEqual(subjects, Array(4).fill("成员甲"));
  assert.deepEqual(completeDays.slice(4), [30,30,30,7,7].map(days => [days, USER_ID]));
  await u.run(f.add("发言总榜查一下未知群友"));
  assert.match(identityOutbox(f).at(-1)!.text, /直接 @/);
  assert.equal(u.inputs.length, 0);
  assert.deepEqual(liveCalls, []);
  await u.run(f.add("今天群聊排行榜"));
  assert.deepEqual(liveCalls, ["today"]);
});

test("unified replay: picture critiques reach vision and a reply to the critique stays ordinary chat", async t => {
  const f = conversationReplay(t, { manualIdentities: [{ userIds: ["20002"], names: ["图片作者", "这张图"] }] });
  const u = unifiedReplay(t, f, () => ({ action: "chat" }));
  const image = f.add("", "20002", { passive: true, imageUrl: "https://example.test/quoted.png", image: true });
  const request = f.add("评价下这张图", USER_ID, { replyToMessageId: image.id, elapsed: 41_000 });
  f.ai.replies.push({ text: "左边的留白比右边多，主体很突出。" });
  await u.run(request);
  assert.equal(u.inputs.length, 0);
  assert.deepEqual(f.ai.calls[0]?.images?.map(item => item.url), ["https://example.test/quoted.png"]);
  assert.deepEqual(f.identity().interactionTargets ?? [], []);
  assert.deepEqual(f.identity().memberProfiles ?? [], []);
  assert.equal(f.identity().manualIdentities?.some(item => item.userIds.includes("20002")) ?? false, false);
  assert.equal(f.identity().replyContext, undefined);
  assert.equal(identityOutbox(f).at(-1)?.reply_to, request.id);
  f.ack();
  const result = `receipt-${identityOutbox(f).at(-1)!.id}`;
  const reaction = f.add("fw", "20002", { replyToMessageId: result });
  f.ai.replies.push({ text: "你觉得哪里评偏了？" });
  await u.run(reaction);
  const repo = new RequestIntentRepository(f.db);
  assert.equal(repo.get(request.input.sourceRowId)?.result?.action, "vision");
  assert.equal(repo.get(reaction.input.sourceRowId)?.result?.action, "chat");
  assert.equal(repo.pending(GROUP_ID, "20002", reaction.input.nowMs), undefined);
  assert.equal(f.ai.calls[1]?.images?.length ?? 0, 0);
  assert.match(identityOutbox(f).at(-1)?.text ?? "", /评偏了/);
});

test("unified replay: an old picture critique cannot revive an erroneous member clarification", async t => {
  const f = conversationReplay(t);
  const u = unifiedReplay(t, f, () => ({ action: "chat" }));
  const image = f.add("", "20002", { image: true, passive: true });
  const request = f.add("评价下这张图", USER_ID, { replyToMessageId: image.id });
  const id = request.input.sourceRowId;
  const repo = new RequestIntentRepository(f.db);
  const lease = repo.claim(id);
  assert.equal(lease.state, "claimed");
  if (lease.state !== "claimed") return;
  assert.equal(repo.complete(id, lease.token, {
    action: "member_evaluation", relation: "new", sourceRowIds: [id], missingFields: ["target"], modelId: "host", model: "host",
  }), true);
  const outboxId = f.db.enqueueOutbox(GROUP_ID, request.id, "请 @ 那位群友");
  f.db.db.prepare("UPDATE outbox SET request_source_row_id=? WHERE id=?").run(id, outboxId);
  f.ack();
  const reaction = f.add("fw", "20002", { replyToMessageId: `receipt-${outboxId}` });
  await u.run(reaction);
  assert.equal(repo.get(reaction.input.sourceRowId)?.result?.action, "chat");
  assert.equal(repo.pending(GROUP_ID, "20002", reaction.input.nowMs), undefined);
  assert.equal(f.ai.calls.length, 1);
});

test("unified replay: picture critique respects attachment priority and image availability", async t => {
  for (const scenario of ["attached", "own recent", "other recent", "recalled", "unreadable", "quoted text", "disabled"]) {
    await t.test(scenario, async t => {
      const pipeline = scenario === "unreadable" ? new ImagePipeline({ localizeDataUrl: async () => undefined }) : undefined;
      const f = conversationReplay(t, { visionEnabled: scenario !== "disabled" }, false, undefined, pipeline);
      const u = unifiedReplay(t, f, () => ({ action: "chat" }));
      const image = f.add(scenario === "quoted text" ? "这条是文字消息" : "", scenario === "own recent" ? USER_ID : "20002", {
        passive: true, image: scenario !== "quoted text", imageUrl: "https://example.test/previous.png",
      });
      if (scenario === "recalled") f.db.markRetracted(GROUP_ID, image.id, image.input.nowMs);
      const request = f.add("点评一下这张图片", USER_ID, {
        replyToMessageId: scenario === "own recent" || scenario === "other recent" ? undefined : image.id,
        ...(scenario === "attached" ? { image: true, imageUrl: "https://example.test/current.png" } : {}),
      });
      await u.run(request);
      assert.equal(u.inputs.length, 0);
      if (scenario === "attached" || scenario === "own recent") {
        const url = scenario === "attached" ? "https://example.test/current.png" : "https://example.test/previous.png";
        assert.deepEqual(f.ai.calls[0]?.images?.map(item => item.url), [url]);
      } else {
        assert.equal(f.ai.calls.length, 0);
        assert.match(identityOutbox(f).at(-1)?.text ?? "", scenario === "disabled" ? /未开启图片理解/ : /引用|重发/);
      }
    });
  }
});

test("member evaluation resumes from a rapid bare mention and remembers the verified member after restart", async t => {
  const f = conversationReplay(t, {
    manualIdentities: [{ userIds: ["20002"], names: ["成员甲"] }, { userIds: ["20003"], names: ["成员乙"] }],
  });
  t.mock.method(f.transport, "listGroupMembersStrict", async () => [
    { user_id: Number(USER_ID), card: "提问者" },
    { user_id: 20002, card: "成员甲" }, { user_id: 20003, card: "成员乙" },
    { user_id: 20004, card: "另一位提问者" },
  ]);
  const consumerKey = "member-evaluation-replay";
  const createWorker = () => new WorkerApp({
    dataDir: f.dataDir, sharedDb: f.db, botApp: f.bot, consumerKey,
    isBlacklistedUser: async () => false,
    requestUnderstandingRouter: {
      async isConfigured() { return true; },
      async classify(input) {
        assert.match(input.sanitizedText, /新的话题/);
        return { action: "chat", relation: "new", sourceRowIds: [input.sourceRowId], missingFields: [], modelId: "judge", model: "judge" };
      },
    },
  });
  const save = (message: ReturnType<typeof f.add>, memberId?: string) => {
    if (memberId) {
      (message.event.message as MessageSegment[]).push({ type: "at", data: { qq: memberId } });
    }
    f.db.db.prepare("UPDATE messages SET canonical_segments_json=? WHERE id=?").run(
      serializeCanonicalMessageSegments(message.event.message) ?? null, message.input.sourceRowId,
    );
    return message.input.sourceRowId;
  };
  const drained = (sourceRowId: number) => waitFor(() =>
    Number(f.db.db.prepare("SELECT watermark_id FROM consumers WHERE key=?").get(consumerKey)?.watermark_id) === sourceRowId);
  const repo = new RequestIntentRepository(f.db);

  for (const id of ["20002", "20003"]) {
    f.add("我对比了两种方案", id, { passive: true });
    f.add("这里还有一组测试结果", id, { passive: true });
  }
  const initial = save(f.add("评价一下陌生外号"));
  const target = save(f.add("", USER_ID, { passive: true }), "20002");
  const first = createWorker();
  try {
    first.start();
    await drained(target);
    assert.match(identityOutbox(f)[0]!.text, /没对上.*@/);
    assert.match(identityOutbox(f)[1]!.text, /「成员甲」/);
    assert.deepEqual(repo.get(target)?.result?.sourceRowIds, [initial, target]);
    assert.equal(repo.get(target)?.result?.memberEvaluationTargetUserId, "20002");
    assert.equal(f.identity().recentGroupEvidenceTargetUserId, "20002");
  } finally {
    await first.stop();
  }

  const second = createWorker();
  try {
    second.start();
    const interruption = save(f.add("笨蛋", USER_ID, { passive: true }));
    const followup = save(f.add("他是什么性格"));
    await drained(followup);
    assert.equal(repo.get(interruption), undefined);
    assert.deepEqual(repo.get(followup)?.result?.sourceRowIds, [target, followup]);
    assert.equal(f.identity().recentGroupEvidenceTargetUserId, "20002");
    assert.equal(identityOutbox(f).length, 3);

    const otherGroup = save(f.add("他是什么性格", USER_ID, { groupId: "67891" }));
    await drained(otherGroup);
    assert.equal(repo.get(otherGroup)?.result?.memberEvaluationTargetUserId, undefined);
    const otherAsker = save(f.add("他是什么性格", "20004"));
    await drained(otherAsker);
    assert.equal(repo.get(otherAsker)?.result?.memberEvaluationTargetUserId, undefined);
    assert.match(identityOutbox(f).at(-1)!.text, /哪位/);
    const switchTarget = save(f.add("他是什么性格"), "20003");
    await drained(switchTarget);
    assert.equal(f.identity().recentGroupEvidenceTargetUserId, "20003");

    const expired = save(f.add("他是什么性格", USER_ID, { elapsed: 120_001 }));
    await drained(expired);
    assert.match(identityOutbox(f).at(-1)!.text, /哪位/);
    const unrelated = save(f.add("换一个新的话题"));
    await drained(unrelated);
    const lateBareMention = save(f.add("", USER_ID, { passive: true }), "20002");
    await drained(lateBareMention);
    assert.equal(repo.get(lateBareMention), undefined);
    const newQuestion = save(f.add("评价一下陌生外号"));
    await drained(newQuestion);
    const unrelatedShortText = save(f.add("笨蛋", USER_ID, { passive: true }));
    await drained(unrelatedShortText);
    assert.equal(repo.get(unrelatedShortText), undefined);
    assert.equal(repo.get(newQuestion)?.result?.missingFields[0], "target");
  } finally {
    await second.stop();
  }
});

test("identity replay: saved who queries skip topic/reply models and all profile reads, then publish through outbox", async t => {
  const memory = new Proxy({}, { get() { throw new Error("identity must not read member profiles"); } }) as TestBotOptions["groupMemoryStore"];
  const f = conversationReplay(t, { manualIdentities: replayIdentities, ambientGroupContextEnabled: false }, false, memory);
  f.add("旁边的话题不该影响身份查询", "20002", { passive: true });
  let directoryReads = 0;
  f.transport.listGroupMembers = async () => {
    directoryReads++;
    return [{ user_id: Number(USER_ID), card: "成员甲" }, { user_id: 20002, card: "成员乙" }];
  };
  const a = await f.ask("甲别称是谁");
  const b = await f.ask("谁是乙别称");
  await f.ask("认识甲别称吗");
  await f.ask("我是谁");
  await f.ask("管理员是谁");
  assert.equal(f.ai.resolutions.length, 0);
  assert.equal(f.ai.calls.length, 0);
  assert.equal(directoryReads, 5);
  const rows = identityOutbox(f);
  assert.equal(rows.length, 5);
  assert.equal(rows[0].text, `这位是群里「成员甲」（QQ ${USER_ID}）。`);
  assert.equal(rows[1].text, "这位是群里「成员乙」（QQ 20002）。");
  assert.equal(rows[3].text, `你是群里「成员甲」（QQ ${USER_ID}）。`);
  assert.equal(rows[0].reply_to, a.id);
  assert.equal(rows[1].reply_to, b.id);
  assert.ok(rows.every(row => row.status === "pending"));
  f.ack();
  assert.ok(identityOutbox(f).every(row => row.status === "sent"));
});

test("identity replay: real mentions and same-group quoted authors resolve, conflicts and duplicate names clarify", async t => {
  const f = conversationReplay(t, { manualIdentities: replayIdentities });
  f.transport.listGroupMembers = async () => [
    { user_id: Number(USER_ID), card: "成员甲" }, { user_id: 20002, card: "成员乙" }, { user_id: 20003, card: "成员丙" },
  ];
  const mention = f.add("他是谁");
  (mention.event.message as any[]).push({ type: "at", data: { qq: "20002" } });
  const route = await f.bot.prepareConversationRoute(mention.input);
  await f.bot.handleGroupMessage(mention.event, undefined, route);
  assert.equal(identityOutbox(f)[0].text, "这位是群里「成员乙」（QQ 20002）。");
  f.transport.getMessage = async id => ({ messageId: id, groupId: GROUP_ID, userId: "20002", text: "旧发言", images: [] });
  await f.ask("他是谁", USER_ID, { replyToMessageId: "quoted-author" });
  assert.equal(identityOutbox(f)[1].text, "这位是群里「成员乙」（QQ 20002）。");
  const conflict = f.add("甲别称是谁");
  (conflict.event.message as any[]).push({ type: "at", data: { qq: "20002" } });
  await f.bot.handleGroupMessage(conflict.event, undefined, await f.bot.prepareConversationRoute(conflict.input));
  assert.match(identityOutbox(f)[2].text, /外号对应的人.*引用的那位/);
  await f.ask("重名是谁");
  assert.match(identityOutbox(f)[3].text, /不止一位/);
  f.transport.getMessage = async id => ({ messageId: id, groupId: "different-group", userId: "20002", text: "跨群不可读", images: [] });
  await f.ask("他是谁", USER_ID, { replyToMessageId: "foreign-author" });
  assert.match(identityOutbox(f)[4].text, /你指的是哪位/);
  assert.equal(f.ai.calls.length + f.ai.resolutions.length, 0);
});

test("identity replay: directory rename and failure keep confirmed account mappings, never fabricate names", async t => {
  const f = conversationReplay(t, { manualIdentities: replayIdentities });
  f.transport.listGroupMembers = async () => [{ user_id: 20001, card: "全新名片" }];
  await f.ask("成员甲是谁");
  assert.match(identityOutbox(f)[0].text, /全新名片/);
  f.transport.listGroupMembers = async () => { throw new Error("directory offline"); };
  await f.ask("成员甲是谁");
  assert.match(identityOutbox(f)[1].text, /暂时无法核验当前群成员/);
  assert.doesNotMatch(identityOutbox(f)[1].text, /成员甲|全新名片/);
  await f.ask("甲别称是不是成员甲");
  assert.match(identityOutbox(f)[2].text, /暂时无法核验当前群成员/);
  assert.equal(f.ai.calls.length + f.ai.resolutions.length, 0);
});

test("identity replay: concurrent entry and retry after restart reuse one outbox delivery", async t => {
  const f = conversationReplay(t, { manualIdentities: replayIdentities });
  let directoryReads = 0;
  f.transport.listGroupMembers = async () => { directoryReads++; return [{ user_id: 20001, card: "当前名片" }]; };
  const message = f.add("成员甲是谁");
  const route = await f.bot.prepareConversationRoute(message.input);
  await Promise.all([f.bot.handleGroupMessage(message.event, undefined, route), f.bot.handleGroupMessage(message.event, undefined, route)]);
  assert.equal(directoryReads, 1);
  assert.equal(identityOutbox(f).length, 1);
  const restarted = createBot(f.transport, new ConversationContextRepository(f.db), f.ai, undefined, { groupConfigOverrides: { manualIdentities: replayIdentities } });
  t.after(() => restarted.stop());
  await restarted.handleGroupMessage(message.event, undefined, route);
  assert.equal(identityOutbox(f).length, 1);
  const claimed = f.db.claimOutbox(1);
  assert.equal(claimed.length, 1);
  assert.equal(f.db.claimOutbox(1).length, 0);
  f.db.ackOutboxDelivery(claimed[0].id, "identity-receipt");
  await restarted.handleGroupMessage(message.event, undefined, route);
  assert.equal(identityOutbox(f).length, 1);
  assert.equal(f.ai.calls.length + f.ai.resolutions.length, 0);
});

test("identity replay: directory deadline preserves a known mapping and late results never send another reply", async t => {
  const f = conversationReplay(t, { manualIdentities: replayIdentities });
  let finish!: (members: Array<{ user_id: number; card: string }>) => void;
  f.transport.listGroupMembers = () => new Promise(resolve => { finish = resolve; });
  await f.ask("成员甲是谁");
  assert.equal(identityOutbox(f).length, 1);
  assert.match(identityOutbox(f)[0].text, /暂时无法核验当前群成员/);
  finish([{ user_id: 20001, card: "迟到的名片" }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(identityOutbox(f).length, 1);
  assert.doesNotMatch(identityOutbox(f)[0].text, /迟到的名片/);
  assert.equal(f.ai.calls.length + f.ai.resolutions.length, 0);
});

test("identity replay: an unregistered real @ uses only the bounded directory step", async t => {
  const f = conversationReplay(t, { manualIdentities: replayIdentities });
  let unboundedReads = 0;
  f.transport.resolveMemberIdentities = async () => { unboundedReads++; return []; };
  f.transport.listGroupMembers = async () => [{ user_id: 20004, card: "成员丁" }];
  const message = f.add("他是谁");
  (message.event.message as any[]).push({ type: "at", data: { qq: "20004" } });
  await f.bot.handleGroupMessage(message.event, undefined, await f.bot.prepareConversationRoute(message.input));
  assert.match(identityOutbox(f)[0].text, /成员丁/);
  assert.equal(unboundedReads, 0);
  assert.equal(f.ai.calls.length + f.ai.resolutions.length, 0);
});

test("identity replay: unregistered names and public figures remain ordinary questions without alias substring matches", async t => {
  const f = conversationReplay(t, { manualIdentities: replayIdentities });
  for (const text of ["李白是谁", "陌生人是谁", "甲别称二号是谁"]) await f.ask(text);
  assert.equal(f.ai.calls.length, 3);
  assert.equal(f.ai.resolutions.length, 0);
  assert.ok(f.ai.calls.every(call => (call.identityContext as AiIdentityContext | undefined)?.manualIdentities?.every(identity => identity.userIds.every(id => id === USER_ID))));
});

test("unified replay: a statistics question keeps the quoted report in chat without looking up its author", async t => {
  const f = conversationReplay(t, { manualIdentities: replayIdentities });
  const report = "本周调用量报告。这份统计只汇总经过示例平台的请求。";
  const quoted = f.add(report, USER_ID, { passive: true });
  f.transport.getMessage = async id => id === quoted.id
    ? { messageId: id, groupId: GROUP_ID, userId: USER_ID, text: report, images: [] }
    : undefined;
  f.transport.listGroupMembers = async () => assert.fail("a statistics question does not need a member roster");
  const u = unifiedReplay(t, f, input => ({
    action: "chat", relation: "follow_up", sourceRowIds: [input.sourceRowId, quoted.input.sourceRowId],
  }));
  f.ai.replies.push({ text: "这份报告统计经过该平台的请求，模型是否开放权重由统计口径另行决定。" });

  await u.run(f.add("这个统计是不是不包含闭源模型调用量", USER_ID, { replyToMessageId: quoted.id }));

  assert.equal(u.inputs.length, 1);
  assert.equal(f.ai.calls.length, 1);
  assert.equal(f.identity().replyContext?.text, report);
  assert.match(identityOutbox(f)[0]?.text ?? "", /经过该平台的请求/u);
});

test("identity replay: colloquial who questions verify the saved alias and never append a fallback meme", async t => {
  let memeClaims = 0;
  const f = conversationReplay(t, { manualIdentities: replayIdentities }, false, undefined, undefined, { memeLibraryService: {
    async selectBlacklistedAtImage() { return undefined; },
    async claimNormalChatImage() {
      memeClaims++;
      return { reason: "sent_candidate", matchedTagIds: [], selection: { imageFile: "reaction.png", assetId: "reaction-asset" } };
    },
  } });
  f.transport.listGroupMembers = async () => [{ user_id: Number(USER_ID), card: "成员甲" }];
  const u = unifiedReplay(t, f, () => ({ action: "chat" }));

  await u.run(f.add("甲别称是谁啊"));
  assert.equal(u.inputs.length, 0, "a saved alias question should bypass the request model");
  assert.equal(f.ai.calls.length, 0);
  assert.deepEqual(identityOutbox(f).map(row => row.text), [`这位是群里「成员甲」（QQ ${USER_ID}）。`]);

  f.ai.replies.push({ text: "这个名字在群里没对上。[[meme:happy]]" });
  await u.run(f.add("陌生称呼是谁呀？"));
  assert.equal(f.ai.calls.length, 1);
  assert.equal(memeClaims, 0);
  assert.deepEqual(f.db.db.prepare("SELECT kind FROM outbox ORDER BY id").all().map(row => row.kind), ["text", "text"]);
});

test("replay: first mention can evaluate prior discussion, including rate-limited background, without asking for context again", async t => {
  const f = conversationReplay(t);
  const a = f.add("我觉得熟练就不该紧张", "20002", { passive: true });
  const b = f.add("熟练和在乎输赢又不是一回事", USER_ID, { passive: true, excludedDrop: true });
  f.ai.replies.push({ text: "熟练管操作，在乎输赢管心跳，这俩不冲突" });
  const question = await f.ask("你来说说，别胡扯");
  assert.equal(f.ai.resolutions.length, 0);
  assert.deepEqual(f.identity().ambientGroupContext?.map(message => message.messageId), [a.id, b.id]);
  assert.equal(f.identity().replyPlan?.intent, "opinion");
  assert.equal(f.identity().replyPlan?.explanation, "on_request");
  assert.equal(f.db.db.prepare("SELECT reply_to FROM outbox WHERE source_turn_id = ?").get(question.route.turnId)?.reply_to, question.id);
});

test("replay: a bare opinion follows the current cluster without reading a stale branch, resolver, or durable memory", async t => {
  let durableMemoryReads = 0;
  const memoryStore = {
    async listRelevantEnabled() {
      durableMemoryReads++;
      return [];
    },
  } as unknown as TestBotOptions["groupMemoryStore"];
  const f = conversationReplay(t, {}, false, memoryStore);

  const game = await f.ask("打游戏时我总会紧张");
  f.ack();
  durableMemoryReads = 0;
  const currentA = f.add("破甲中转到底是什么？", "20002", { passive: true, elapsed: 121_001 });
  const currentB = f.add("这事可能不太合法", "20003", { passive: true });
  const resolverCallsBefore = f.ai.resolutions.length;
  f.ai.replies.push({ text: "现在这段是在聊这件事，违法的路子别碰。" });

  const opinion = await f.ask("你来说说");

  assert.equal(f.ai.resolutions.length, resolverCallsBefore);
  assert.equal(durableMemoryReads, 0);
  assert.notEqual(opinion.route.branchId, game.route.branchId);
  assert.equal(f.identity().replyPlan?.anchor?.kind, "recent_cluster");
  assert.deepEqual(f.identity().ambientGroupContext?.map(message => message.messageId), [currentA.id, currentB.id]);
  assert.doesNotMatch(JSON.stringify(f.identity()), /打游戏时我总会紧张/);
});

test("replay: a bare opinion joins the one active shared discussion without inheriting its owner's branch", async t => {
  const f = conversationReplay(t);
  const original = await f.ask("这局到底该不该硬开");
  f.ack();
  const current = f.add("我觉得刚才那个判断有点保守", "20002", { passive: true });
  f.ai.replies.push({ text: "我会看局势，不会硬把每波都当决赛。" });

  const opinion = await f.ask("你来说说", "20003");

  assert.equal(opinion.route.topicId, original.route.topicId);
  assert.notEqual(opinion.route.branchId, original.route.branchId);
  assert.equal(opinion.route.routeReason, "resolved-shared-topic");
  assert.equal(f.identity().replyPlan?.anchor?.kind, "recent_cluster");
  assert.ok(f.identity().ambientGroupContext?.some(message => message.messageId === current.id));
});

test("replay: a length-truncated model envelope never becomes an outbox answer or a state update", async t => {
  const f = conversationReplay(t);
  const model = new AiService("https://example.invalid", "test-key", "reply-test", {
    async create() { return { choices: [{ finish_reason: "length", message: { content: '{"text":"尚未完成的模型草稿","stateUpdate":{"coveredPoints":["错误地记成已解释"]}}' } }] }; },
  } as never, { providerCapabilities: { streaming: false } });
  f.ai.generateReply = args => model.generateReply({ ...args, skill: assistantSkill, identityContext: args.identityContext as AiIdentityContext | undefined });
  await f.ask("给点看法");
  const rows = f.db.db.prepare("SELECT text FROM outbox").all() as Array<{ text: string }>;
  assert.ok(rows.length > 0);
  assert.doesNotMatch(rows.map(row => row.text).join("\n"), /尚未完成的模型草稿|错误地记成已解释|stateUpdate/);
  assert.equal(f.db.db.prepare("SELECT count(*) AS n FROM conversation_state_updates").get()?.n, 0);
});

test("replay: an ambiguous split state suffix gets one controlled format repair before delivery", async t => {
  const f = conversationReplay(t);
  f.ai.replies.push(
    { text: [
      "按这个简化算法，大概是四千多。",
      '这两个条件会明显影响结果{"stateUpdate":{"coveredPoints":["养老金估算"],"questions":[{"key":"pension","userId":"20001","text":"缴费基数和退休年龄","status":"answered"}]},"review":{"repeatsAnswered":false,"reasksKnown":false,"unsupportedReversal":false},"draft":"ambiguous"}',
    ].join("\n\n") },
    { text: "这句重新整理过了。" },
  );

  await f.ask("给点看法");

  const outbox = f.db.db.prepare("SELECT text FROM outbox ORDER BY id").all() as Array<{ text: string }>;
  const assistantTurns = f.db.db.prepare("SELECT content FROM conversation_turns WHERE role = 'assistant' ORDER BY id").all() as Array<{ content: string }>;
  assert.equal(f.ai.calls.length, 2);
  assert.equal(outbox.length, 1);
  assert.match(outbox[0]?.text ?? "", /^这句重新整理过了/);
  assert.match(f.ai.calls[1]?.scenarioInstruction ?? "", /FORMAT RETRY/);
  assert.doesNotMatch(outbox.map(row => row.text).join("\n"), /stateUpdate|coveredPoints|养老金估算|这两个条件会明显影响结果/);
  assert.doesNotMatch(assistantTurns.map(turn => turn.content).join("\n"), /stateUpdate|coveredPoints|养老金估算|这两个条件会明显影响结果/);
  const updates = f.db.db.prepare("SELECT update_json FROM conversation_state_updates").all() as Array<{ update_json: string }>;
  // State snapshots legitimately use protocol field names. Only the rejected
  // draft's values or an envelope wrapper would prove an internal leak here.
  assert.doesNotMatch(updates.map(update => update.update_json).join("\n"), /stateUpdate|养老金估算|这两个条件会明显影响结果/);
});

test("replay: final outbox boundary rejects a state suffix before any split message is queued", async t => {
  const f = conversationReplay(t);
  const sendTextMessages = (f.bot as unknown as {
    sendTextMessages(groupId: string, messages: string[]): Promise<unknown>;
  }).sendTextMessages.bind(f.bot);

  await assert.rejects(
    sendTextMessages(GROUP_ID, [
      "按这个简化算法，大概是四千多。",
      '这两个条件会明显影响结果{"stateUpdate":{"coveredPoints":["养老金估算"]}}',
    ]),
    { name: "ConversationReplyEnvelopeError" },
  );

  assert.equal(f.db.db.prepare("SELECT count(*) AS n FROM outbox").get()?.n, 0);
});

test("replay: cleaned prose alone reaches outbox and assistant history without a retry", async t => {
  const f = conversationReplay(t);
  f.ai.replies.push({ text: '第一句。第二句 {"oops":""}' });
  await f.ask("今天心情怎么样");
  const sent = f.db.db.prepare("SELECT text FROM outbox ORDER BY id").all() as Array<{ text: string }>;
  const turns = f.db.db.prepare("SELECT content FROM conversation_turns WHERE role = 'assistant'").all() as Array<{ content: string }>;
  assert.equal(f.ai.calls.length, 1);
  assert.ok(sent.length > 0);
  assert.match(sent.map(row => row.text).join(""), /第一句.*第二句/);
  assert.doesNotMatch(JSON.stringify([sent, turns]), /oops|\\"text\\":/);
});

test("replay: old assistant tails are cleaned on read while stored and user originals survive", async t => {
  const f = conversationReplay(t);
  f.ai.replies.push({ text: "先看看条件" });
  await f.ask("一起聊午饭吧");
  f.ack();
  const turn = f.db.db.prepare("SELECT id FROM conversation_turns WHERE role = 'assistant'").get() as { id: number };
  f.db.db.prepare("UPDATE conversation_turns SET content = ? WHERE id = ?").run('先看看条件 {"oops":""}', turn.id);
  // Delivered outbox text is authoritative for causal history.
  f.db.db.prepare("UPDATE outbox SET text = ? WHERE turn_id = ?").run('先看看条件 {"oops":""}', turn.id);
  f.ai.replies.push({ text: "就照这个聊" });
  await f.ask("继续这个话题", USER_ID, { replyToMessageId: "receipt-1" });
  assert.match(JSON.stringify(f.ai.calls.at(-1)?.history), /先看看条件/);
  assert.doesNotMatch(JSON.stringify(f.ai.calls.at(-1)?.history), /oops/);
  assert.match(String(f.db.db.prepare("SELECT content FROM conversation_turns WHERE id = ?").get(turn.id)?.content), /oops/);
});

test("replay: game conditions survive a fishing detour and the same speaker can return to an older topic", async t => {
  const f = conversationReplay(t);
  const nextId = "40001";
  f.ai.replies.push({ text: "认真是认真，喝水也成了顺手动作", conversationUpdate: {
    knownFacts: [{ userId: USER_ID, text: "只有打游戏时这样，喝水成了习惯", sourceMessageIds: [nextId] }],
    coveredPoints: ["喝水习惯建议"], questions: [{ key: "only-game", userId: USER_ID, text: "平时也会吗", status: "answered" }],
    conclusion: { text: "游戏时紧张和习惯性喝水", evidenceIds: [nextId] },
  } });
  const game = await f.ask("只有打游戏才这样，喝水已经成了习惯");
  f.ack();
  f.ai.resolve = data => ({ intent: "chat", relation: "new", resolvedInput: data.text, selectedMessageIds: [] });
  const fish = await f.ask("昨晚钓鱼睡过头了");
  f.ack();
  f.add("再也不熬夜钓鱼了", "20002", { passive: true });
  f.ai.resolve = data => ({ intent: "confirm", relation: "follow_up", resolvedInput: "游戏时紧张是太认真了吗", topicCandidateId: data.candidates.find((item: any) => item.id === game.route.branchId)?.id, selectedMessageIds: [game.id] });
  f.ai.replies.push({ text: "有点，操作熟了，胜负欲可没退休" });
  const follow = await f.ask("是太认真了吗");
  assert.equal(follow.route.branchId, game.route.branchId);
  assert.notEqual(follow.route.branchId, fish.route.branchId);
  assert.equal(f.identity().conversationState?.knownFacts[0]?.text, "只有打游戏时这样，喝水成了习惯");
  assert.equal(f.identity().conversationState?.questions[0]?.status, "answered");
  assert.equal(f.ai.calls.at(-1)?.history.some(turn => turn.content.includes("钓鱼")), false);
  assert.equal(f.identity().replyPlan?.explanation, "on_request");
  f.ack();
  f.ai.resolve = () => ({ intent: "explain", relation: "follow_up", resolvedInput: "解释为什么熟练了还会紧张", topicCandidateId: game.route.branchId, selectedMessageIds: [game.id] });
  await f.ask("为什么？详细解释一下");
  assert.equal(f.identity().replyPlan?.explanation, "requested");
  assert.equal(f.identity().conversationState?.knownFacts[0]?.userId, USER_ID);
});

test("replay: another member's heckling shares the discussion but not the original member's task or private branch", async t => {
  const f = conversationReplay(t);
  f.ai.replies.push({ text: "行，队里的大腿是吧😂", conversationUpdate: { conclusion: { text: "本人说把把 carry，暂无战绩材料", evidenceIds: ["40001"] } } });
  const boast = await f.ask("我把把 carry"); f.ack();
  f.ai.resolve = () => ({ intent: "challenge", relation: "follow_up", resolvedInput: "回应群友对把把carry的起哄", topicCandidateId: boast.route.branchId, selectedMessageIds: [boast.id] });
  f.ai.replies.push({ text: "你这拆台速度，比他交战绩还快" });
  const heckle = await f.ask("他在吹牛", "20002");
  assert.equal(heckle.route.topicId, boast.route.topicId);
  assert.notEqual(heckle.route.branchId, boast.route.branchId);
  assert.equal(f.ai.calls.at(-1)?.history.length, 0);
  assert.match(f.identity().ambientGroupContext?.[0]?.text ?? "", /把把 carry/);
  assert.equal(f.identity().conversationState?.knownFacts.length, 0);
  assert.equal(f.repository.orchestration.isTaskCurrent(boast.route.sourceRowId), true);
});

test("replay: image followed 15 seconds later by look-at-the-image cancels the old unpublished draft and carries the actual image", async t => {
  const f = conversationReplay(t, {}, true);
  f.ai.replies.push({ text: "旧图片草稿" });
  const image = f.add("", USER_ID, { image: true });
  const first = await f.bot.prepareConversationRoute(image.input);
  const old = f.bot.handleGroupMessage(image.event, undefined, first);
  await waitFor(() => (f.transport as GatedWorkerTransport).firstDraftReady);
  const caption = f.add("看图说话", USER_ID, { elapsed: 15_000 });
  const follow = await f.bot.prepareConversationRoute(caption.input);
  assert.equal(follow?.branchId, first?.branchId);
  assert.equal(f.repository.orchestration.isTaskCurrent(image.input.sourceRowId), false);
  (f.transport as GatedWorkerTransport).publishFirstDraft();
  await old;
  f.ai.replies.push({ text: "这张战绩确实能打" });
  await f.bot.handleGroupMessage(caption.event, undefined, follow);
  const rows = f.db.db.prepare("SELECT text, status, reply_to FROM outbox ORDER BY id").all() as Array<{ text: string; status: string; reply_to: string }>;
  assert.equal(rows[0]?.status, "cancelled");
  assert.equal(rows[1]?.status, "pending");
  assert.equal(rows[1]?.reply_to, caption.id);
  assert.equal(f.ai.calls.at(-1)?.images?.[0]?.url, "https://example.test/score.png");
  assert.ok(f.identity().replyPlan?.mediaSourceMessageIds?.includes(image.id));
  assert.equal(rows.some(row => /没.*图|补发/.test(row.text)), false);
});

const REPLAY_IMAGE_DATA_URL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=";

test("replay: a car question 17 seconds after a passive picture sends actual image content to the model", async t => {
  const localized: MessageImageInput[] = [];
  const pipeline = new ImagePipeline({ localizeDataUrl: async image => {
    localized.push(image);
    return REPLAY_IMAGE_DATA_URL;
  } });
  const f = conversationReplay(t, {}, false, undefined, pipeline);
  const image = f.add("", USER_ID, { images: [{ file: "car.image" }], passive: true });
  f.ai.resolve = data => ({ intent: "image", relation: "new", resolvedInput: data.text, selectedMessageIds: [image.id] });
  const question = await f.ask("这个是什么车", USER_ID, { elapsed: 17_000 });

  const resolution = f.repository.orchestration.getResolution(question.input.sourceRowId)!;
  assert.deepEqual(resolution.mediaSourceMessageIds, [image.id]);
  assert.ok(resolution.selectedMessageIds.includes(image.id));
  assert.deepEqual(localized, [{ file: "car.image" }]);
  assert.equal(f.ai.calls.length, 1);
  const call = f.ai.calls[0]!;
  assert.equal(call.images?.[0]?.url, REPLAY_IMAGE_DATA_URL);
  assert.deepEqual(buildChatMessages(assistantSkill, call.history, call.userInput, call.images).at(-1)?.content, [
    { type: "text", text: "这个是什么车" },
    { type: "image_url", image_url: { url: REPLAY_IMAGE_DATA_URL } },
  ]);
  assert.equal(identityOutbox(f).at(-1)?.reply_to, question.id);
});

test("replay: semantic image intent and resolver failures both recover the latest own picture", async t => {
  for (const semantic of [true, false]) await t.test(semantic ? "semantic selection" : "resolver timeout", async t => {
    const f = conversationReplay(t);
    const image = f.add("", USER_ID, { image: true, passive: true });
    f.ai.resolve = data => {
      if (!semantic) throw new Error("resolver timeout");
      return { intent: "image", relation: "new", resolvedInput: data.text, selectedMessageIds: [image.id], needsMoreContext: true, clarification: "请补充图片" };
    };
    const question = await f.ask(semantic ? "帮忙辨认一下上面那个" : "这个是什么车", USER_ID, { elapsed: 17_000 });
    const resolution = f.repository.orchestration.getResolution(question.input.sourceRowId)!;
    assert.deepEqual(resolution.mediaSourceMessageIds, [image.id]);
    assert.equal(resolution.needsMoreContext, false);
    assert.equal(resolution.clarification, undefined);
    assert.equal(f.ai.calls[0]?.images?.length, 1);
    assert.deepEqual(f.identity().replyPlan?.mediaSourceMessageIds, [image.id]);
  });
});

test("replay: recent pictures stay scoped to author, group, receipt window and privacy", async t => {
  for (const scenario of ["other author", "other group", "expired", "retracted", "privacy excluded", "blacklisted"]) {
    await t.test(scenario, async t => {
      const f = conversationReplay(t, scenario === "privacy excluded" ? { memoryDisabledUserIds: [USER_ID] }
        : scenario === "blacklisted" ? { blacklistedUserIds: [USER_ID] } : {});
      const image = f.add("", scenario === "other author" ? "20002" : USER_ID, {
        image: true, passive: true, ...(scenario === "other group" ? { groupId: "67891" } : {}),
      });
      if (scenario === "retracted") f.db.markRetracted(GROUP_ID, image.id, image.input.nowMs);
      const question = await f.ask("这个是什么车", USER_ID, { elapsed: scenario === "expired" ? 120_001 : 17_000 });
      assert.deepEqual(f.repository.orchestration.getResolution(question.input.sourceRowId)?.mediaSourceMessageIds ?? [], []);
      assert.equal(f.ai.calls.some(call => call.images?.length), false);
    });
  }
});

test("replay: unrelated traffic does not displace the last own image message or its multiple attachments", async t => {
  const f = conversationReplay(t);
  f.add("", USER_ID, { image: true, imageUrl: "https://example.test/old.png", passive: true });
  const images = [{ url: "https://example.test/front.png" }, { url: "https://example.test/rear.png" }];
  const latest = f.add("", USER_ID, { images, passive: true });
  f.add("我也发张图", "20002", { image: true, imageUrl: "https://example.test/other.png", passive: true });
  f.add("另一个群", USER_ID, { image: true, groupId: "67891", passive: true });
  f.add("路过", "20003", { passive: true });
  await f.ask("这个是什么车", USER_ID, { elapsed: 17_000 });
  assert.deepEqual(f.ai.calls[0]?.images, images);
  assert.deepEqual(f.identity().replyPlan?.mediaSourceMessageIds, [latest.id]);
});

test("replay: retracted or malformed latest images leave the newest valid same-author message", async t => {
  const f = conversationReplay(t);
  const valid = f.add("", USER_ID, { image: true, imageUrl: "https://example.test/valid.png", passive: true });
  const retracted = f.add("", USER_ID, { image: true, passive: true });
  f.db.markRetracted(GROUP_ID, retracted.id, retracted.input.nowMs);
  const malformed = f.add("", USER_ID, { passive: true });
  f.db.db.prepare("UPDATE messages SET images_json = ? WHERE id = ?").run("invalid json", malformed.input.sourceRowId);
  await f.ask("这个是什么车");
  assert.deepEqual(f.identity().replyPlan?.mediaSourceMessageIds, [valid.id]);
  assert.deepEqual(f.ai.calls[0]?.images?.map(image => image.url), ["https://example.test/valid.png"]);
});

test("replay: attached and explicitly quoted pictures take priority over proximity", async t => {
  for (const source of ["attached", "quoted", "quoted text"]) await t.test(source, async t => {
    const f = conversationReplay(t);
    const quoted = f.add("原文", "20002", { image: source === "quoted", imageUrl: "https://example.test/quoted-car.png", passive: true });
    const recent = f.add("", USER_ID, { image: true, imageUrl: "https://example.test/recent-car.png", passive: true });
    const question = await f.ask("这个是什么车", USER_ID, source === "attached"
      ? { image: true, imageUrl: "https://example.test/attached-car.png" }
      : { replyToMessageId: quoted.id });
    assert.deepEqual(f.ai.calls[0]?.images?.map(image => image.url) ?? [], source === "quoted text" ? []
      : [source === "attached" ? "https://example.test/attached-car.png" : "https://example.test/quoted-car.png"]);
    assert.equal(f.repository.orchestration.getResolution(question.input.sourceRowId)?.mediaSourceMessageIds.includes(recent.id), false);
  });
});

test("replay: vision-disabled groups and ordinary text questions never materialize a recent picture", async t => {
  for (const visionEnabled of [false, true]) await t.test(visionEnabled ? "ordinary question" : "vision disabled", async t => {
    let materializations = 0;
    const pipeline = new ImagePipeline({ localizeDataUrl: async () => { materializations++; return REPLAY_IMAGE_DATA_URL; } });
    const f = conversationReplay(t, { visionEnabled }, false, undefined, pipeline);
    f.add("", USER_ID, { images: [{ file: "car.image" }], passive: true });
    await f.ask(visionEnabled ? "今天吃什么" : "这个是什么车");
    assert.equal(materializations, 0);
    if (visionEnabled) assert.deepEqual(f.ai.calls[0]?.images, []);
    else {
      assert.equal(f.ai.calls.length, 0);
      assert.match(identityOutbox(f).at(-1)?.text ?? "", /未开启图片理解/);
    }
  });
});

test("replay: an unavailable associated image asks for a resend without silently switching to an older photo", async t => {
  const attempted: MessageImageInput[] = [];
  const pipeline = new ImagePipeline({ localizeDataUrl: async image => { attempted.push(image); return undefined; } });
  const f = conversationReplay(t, {}, false, undefined, pipeline);
  f.add("", USER_ID, { images: [{ url: REPLAY_IMAGE_DATA_URL }], passive: true });
  const image = f.add("", USER_ID, { images: [{ file: "unavailable.image" }], passive: true });
  const question = await f.ask("这个是什么车");
  assert.deepEqual(f.repository.orchestration.getResolution(question.input.sourceRowId)?.mediaSourceMessageIds, [image.id]);
  assert.deepEqual(attempted, [{ file: "unavailable.image" }]);
  assert.equal(f.ai.calls.length, 0);
  assert.match(identityOutbox(f).at(-1)?.text ?? "", /重新发送原图/);
});

test("replay: saved image associations survive a new database connection and bot instance without rerouting", async t => {
  const f = conversationReplay(t);
  const image = f.add("", USER_ID, { images: [{ url: REPLAY_IMAGE_DATA_URL }], passive: true });
  const question = f.add("这个是什么车", USER_ID, { elapsed: 17_000 });
  const original = await f.bot.prepareConversationRoute(question.input);
  const resolution = f.repository.orchestration.getResolution(question.input.sourceRowId);
  f.add("", USER_ID, { image: true, imageUrl: "https://example.test/later.png", passive: true });
  const recoveredDb = openSharedDb(f.dataDir);
  const recoveredRepository = new ConversationContextRepository(recoveredDb);
  const recoveredAi = new ConversationReplayAi();
  recoveredAi.resolve = () => { throw new Error("must reuse persisted plan"); };
  const recoveredBot = createBot(f.transport, recoveredRepository, recoveredAi, new RecentGroupEvidenceService(recoveredDb), { groupConfigOverrides: { visionEnabled: true } });
  try {
    const reused = await recoveredBot.prepareConversationRoute(question.input);
    assert.deepEqual(reused, original);
    assert.deepEqual(recoveredRepository.orchestration.getResolution(question.input.sourceRowId), resolution);
    await recoveredBot.handleGroupMessage(question.event, undefined, reused);
    assert.equal(recoveredAi.resolutions.length, 0);
    assert.deepEqual(recoveredAi.calls[0]?.images?.map(image => image.url), [REPLAY_IMAGE_DATA_URL]);
    assert.deepEqual((recoveredAi.calls[0]?.identityContext as AiIdentityContext).replyPlan?.mediaSourceMessageIds, [image.id]);
  } finally {
    await recoveredBot.stop();
    recoveredDb.close();
  }
});

test("replay: an image retracted after planning cannot reach vision or trigger a different association", async t => {
  const f = conversationReplay(t);
  f.add("", USER_ID, { image: true, imageUrl: "https://example.test/older.png", passive: true });
  const latest = f.add("", USER_ID, { image: true, passive: true });
  const question = f.add("这个是什么车");
  const route = await f.bot.prepareConversationRoute(question.input);
  f.db.markRetracted(GROUP_ID, latest.id, question.input.nowMs + 1);
  await f.bot.handleGroupMessage(question.event, undefined, route);
  assert.equal(f.ai.calls.length, 0);
  assert.deepEqual(f.repository.orchestration.getResolution(question.input.sourceRowId)?.mediaSourceMessageIds, [latest.id]);
  assert.match(identityOutbox(f).at(-1)?.text ?? "", /引用.*重发/);
});

test("replay: a deictic who-question after one recent image carries that image to vision instead of querying identities", async t => {
  const f = conversationReplay(t, { manualIdentities: [{ userIds: ["20002"], names: ["这"] }] });
  let directoryReads = 0;
  f.transport.listGroupMembers = async () => { directoryReads++; return []; };
  const image = f.add("", USER_ID, { image: true, imageUrl: "https://example.test/person.png", passive: true });
  f.ai.replies.push({ text: "光凭这张图我认不出是谁。" });

  const question = await f.ask("这是哪位", USER_ID, { elapsed: 37_000 });

  assert.equal(directoryReads, 0);
  assert.equal(f.ai.calls.length, 1);
  assert.equal(f.ai.calls[0]?.userInput, "这是哪位");
  assert.deepEqual(f.ai.calls[0]?.images?.map(item => item.url), ["https://example.test/person.png"]);
  assert.equal(f.identity().replyPlan?.intent, "image");
  assert.ok(f.identity().replyPlan?.mediaSourceMessageIds?.includes(image.id));
  const row = identityOutbox(f).at(-1);
  assert.equal(row?.reply_to, question.id);
  assert.match(row?.text ?? "", /光凭这张图我认不出是谁/);
  assert.doesNotMatch(row?.text ?? "", /称呼还没对上|@ 一下/);
});

test("replay: a direct reply to an image keeps that image ahead of newer media and identity routing", async t => {
  const f = conversationReplay(t);
  let directoryReads = 0;
  let remoteReads = 0;
  f.transport.getMessage = async () => { remoteReads++; throw new Error("remote unavailable"); };
  f.transport.listGroupMembers = async () => { directoryReads++; return []; };
  const quoted = f.add("", USER_ID, { image: true, imageUrl: "https://example.test/quoted.png", passive: true });
  f.add("", USER_ID, { image: true, imageUrl: "https://example.test/newer.png", passive: true });
  f.ai.replies.push({ text: "这张图里的人我没法可靠确认。" });

  const question = await f.ask("图里这是谁", USER_ID, { elapsed: 37_000, replyToMessageId: quoted.id });

  assert.equal(directoryReads, 0);
  assert.equal(remoteReads, 0);
  assert.equal(f.ai.calls.length, 1);
  assert.deepEqual(f.ai.calls[0]?.images?.map(item => item.url), ["https://example.test/quoted.png"]);
  assert.equal(f.identity().replyPlan?.intent, "image");
  assert.equal(f.identity().replyPlan?.anchor?.kind, "explicit_reply");
  assert.equal(identityOutbox(f).at(-1)?.reply_to, question.id);
  assert.doesNotMatch(identityOutbox(f).at(-1)?.text ?? "", /称呼还没对上|@ 一下/);
});

test("replay: a visual who-question recovers the remote quoted image before the identity shortcut", async t => {
  const f = conversationReplay(t);
  let directoryReads = 0, remoteReads = 0;
  f.transport.listGroupMembers = async () => { directoryReads++; return []; };
  f.transport.getMessage = async id => {
    remoteReads++;
    if (remoteReads > 1) throw new Error("transient second read failure");
    return { messageId: id, groupId: GROUP_ID, userId: "20002", text: "", images: [{ url: "https://example.test/remote-original.png" }] };
  };
  f.add("", USER_ID, { image: true, imageUrl: "https://example.test/newer.png", passive: true });
  await f.ask("图里这是谁", USER_ID, { replyToMessageId: "remote-picture" });
  assert.equal(directoryReads, 0);
  assert.equal(remoteReads, 1);
  assert.deepEqual(f.ai.calls[0]?.images?.map(i => i.url), ["https://example.test/remote-original.png"]);
  assert.equal(f.identity().replyContext?.userId, undefined);
  assert.equal(f.identity().replyPlan?.anchor?.kind, "explicit_reply");
});

test("replay: a picture-person question does not expose the quoted image author's identity to vision", async t => {
  const authorId = "20002";
  const memoryStore = {
    async listRelevantEnabled() {
      return [{
        id: "quoted-author-profile",
        groupId: GROUP_ID,
        type: "member_profile" as const,
        subjectUserId: authorId,
        title: "图片作者画像",
        content: "这是一条不该送进看图请求的成员画像。",
        confidence: 1,
        source: "test",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        enabled: true,
      }];
    },
  } as unknown as TestBotOptions["groupMemoryStore"];
  const f = conversationReplay(t, {
    manualIdentities: [
      { userIds: [USER_ID], names: ["提问者"] },
      { userIds: [authorId], names: ["图片作者", "不该用于认图的外号"] },
    ],
  }, false, memoryStore);
  const image = f.add("", authorId, { image: true, imageUrl: "https://example.test/quoted-person.png", passive: true });
  f.ai.replies.push({ text: "只看这张图，我认不出具体是谁。" });

  await f.ask("请问，照片上这位是谁？", USER_ID, { elapsed: 37_000, replyToMessageId: image.id });

  const identity = f.identity();
  assert.deepEqual(f.ai.calls[0]?.images?.map(item => item.url), ["https://example.test/quoted-person.png"]);
  assert.equal(identity.interactionTargets, undefined);
  assert.equal(identity.replyContext?.userId, undefined);
  assert.equal(identity.replyContext?.userName, undefined);
  assert.equal(identity.manualIdentities?.some(item => item.userIds.includes(authorId)) ?? false, false);
  assert.equal(identity.groupMemories?.some(item => item.subjectUserId === authorId) ?? false, false);
  assert.equal(identity.memberProfiles?.some(item => item.userId === authorId) ?? false, false);
});

test("replay: consecutive image messages use the newest picture without querying the identity directory", async t => {
  const f = conversationReplay(t, { manualIdentities: [{ userIds: ["20002"], names: ["这"] }] });
  let directoryReads = 0;
  f.transport.listGroupMembers = async () => { directoryReads++; return []; };
  f.add("", USER_ID, { image: true, imageUrl: "https://example.test/one.png", passive: true });
  const latest = f.add("", USER_ID, { image: true, imageUrl: "https://example.test/two.png", passive: true });

  const question = await f.ask("图中这个是谁", USER_ID, { elapsed: 37_000 });

  assert.equal(directoryReads, 0);
  assert.equal(f.ai.calls.length, 1);
  assert.deepEqual(f.ai.calls[0]?.images?.map(image => image.url), ["https://example.test/two.png"]);
  assert.deepEqual(f.identity().replyPlan?.mediaSourceMessageIds, [latest.id]);
  const row = identityOutbox(f).at(-1);
  assert.equal(row?.reply_to, question.id);
  assert.doesNotMatch(row?.text ?? "", /哪张图.*引用/);
});

test("replay: an explicit picture-person question without an image asks for the picture instead of querying identities", async t => {
  const f = conversationReplay(t, { manualIdentities: [{ userIds: ["20002"], names: ["这"] }] });
  let directoryReads = 0;
  f.transport.listGroupMembers = async () => { directoryReads++; return []; };

  await f.ask("图里这是谁");

  assert.equal(directoryReads, 0);
  assert.equal(f.ai.calls.length, 0);
  assert.match(identityOutbox(f).at(-1)?.text ?? "", /没看到.*图.*引用.*重发/);
});

test("replay: a named alias and a real @ remain identity lookups even when a recent image exists", async t => {
  const f = conversationReplay(t, { manualIdentities: [
    { userIds: ["20002"], names: ["成员乙", "鸡哥"] },
  ] });
  f.transport.listGroupMembers = async () => [{ user_id: 20002, card: "成员乙" }];
  const image = f.add("", USER_ID, { image: true, imageUrl: "https://example.test/incidental.png", passive: true });
  await f.ask("鸡哥是谁", USER_ID, { elapsed: 37_000 });
  const mention = f.add("他是谁", USER_ID);
  (mention.event.message as any[]).push({ type: "at", data: { qq: "20002" } });
  const route = await f.bot.prepareConversationRoute(mention.input);
  await f.bot.handleGroupMessage(mention.event, undefined, route);

  const rows = identityOutbox(f);
  assert.equal(f.ai.calls.length, 0);
  assert.equal(rows[0]?.text, "这位是群里「成员乙」（QQ 20002）。");
  assert.equal(rows[1]?.text, "这位是群里「成员乙」（QQ 20002）。");
  assert.ok(image.id);
});

test("replay: an unrelated recent image does not turn a real @ identity query into vision", async t => {
  const f = conversationReplay(t, {
    manualIdentities: [{ userIds: ["20002"], names: ["成员乙"] }],
  });
  f.transport.listGroupMembers = async () => [{ user_id: 20002, card: "成员乙" }];
  f.add("", USER_ID, { image: true, imageUrl: "https://example.test/unrelated.png", passive: true });
  const mention = f.add("他是谁", USER_ID);
  (mention.event.message as any[]).push({ type: "at", data: { qq: "20002" } });
  const route = await f.bot.prepareConversationRoute(mention.input);
  await f.bot.handleGroupMessage(mention.event, undefined, route);

  assert.equal(f.ai.calls.length, 0);
  assert.equal(f.ai.resolutions.length, 0);
  assert.equal(identityOutbox(f).at(-1)?.text, "这位是群里「成员乙」（QQ 20002）。");
});

test("replay: a short reaction to an acknowledged bot reply keeps the quoted reply as the authority anchor", async t => {
  const f = conversationReplay(t, { memoryDisabledUserIds: ["20002"] });
  await f.ask("先说一句");
  f.ack();
  const delivered = f.db.db.prepare("SELECT platform_message_id FROM outbox WHERE status = 'sent' ORDER BY id LIMIT 1")
    .get() as { platform_message_id: string } | undefined;
  assert.ok(delivered?.platform_message_id);

  let remoteReads = 0;
  f.transport.getMessage = async () => {
    remoteReads += 1;
    return undefined;
  };
  const resolverCalls = f.ai.resolutions.length;
  f.ai.replies.push({ text: "我刚才那句确实有点歪，你是在吐槽这个吧" });
  const reaction = await f.ask("？？？？", USER_ID, { replyToMessageId: delivered!.platform_message_id });

  assert.equal(remoteReads, 0);
  assert.equal(f.ai.resolutions.length, resolverCalls);
  assert.equal(reaction.route.routeReason, "explicit-reply");
  assert.equal(f.identity().replyContext?.text, "接住了");
  assert.equal(f.identity().replyPlan?.anchor?.kind, "explicit_reply");
  assert.match(f.ai.calls.at(-1)?.scenarioInstruction ?? "", /已恢复引用消息/);
  assert.equal(identityOutbox(f).at(-1)?.text, "我刚才那句确实有点歪，你是在吐槽这个吧");
});

test("replay: a remote quote recovered for routing survives a transient second lookup failure", async t => {
  const f = conversationReplay(t);
  let remoteReads = 0;
  f.transport.getMessage = async id => {
    remoteReads += 1;
    return remoteReads === 1
      ? { messageId: id, groupId: GROUP_ID, userId: "20002", text: "这是远端刚恢复的引用内容", images: [] }
      : undefined;
  };
  const resolverCalls = f.ai.resolutions.length;
  f.ai.replies.push({ text: "这句我看到了，别急着开骂" });

  const reaction = await f.ask("fw", USER_ID, { replyToMessageId: "remote-only-quote" });

  assert.equal(remoteReads, 1);
  assert.equal(f.ai.resolutions.length, resolverCalls);
  assert.equal(f.identity().replyContext?.text, "这是远端刚恢复的引用内容");
  assert.equal(f.identity().replyPlan?.anchor?.kind, "explicit_reply");
  assert.equal(reaction.route.routeReason, "explicit-reply-miss");
  assert.equal(identityOutbox(f).at(-1)?.text, "这句我看到了，别急着开骂");
});

test("replay: a quote recovered only during handling replaces an earlier re-quote placeholder", async t => {
  const f = conversationReplay(t);
  let remoteReads = 0;
  f.transport.getMessage = async id => {
    remoteReads += 1;
    return remoteReads === 1
      ? undefined
      : { messageId: id, groupId: GROUP_ID, userId: "20002", text: "第二次读取到的引用内容", images: [] };
  };
  f.ai.replies.push({ text: "这条我后面读到了，按它继续说。" });

  const reaction = await f.ask("？？？？", USER_ID, { replyToMessageId: "late-remote-quote" });

  assert.equal(remoteReads, 2);
  assert.equal(f.identity().replyContext?.text, "第二次读取到的引用内容");
  assert.equal(f.identity().replyPlan?.anchor?.kind, "explicit_reply");
  assert.equal(f.repository.orchestration.getResolution(reaction.input.sourceRowId)?.clarification, undefined);
  assert.equal(f.repository.orchestration.getResolution(reaction.input.sourceRowId)?.anchor?.kind, "explicit_reply");
  assert.match(identityOutbox(f).at(-1)?.text ?? "", /^这条我后面读到了，按它继续说/);
});

test("replay: an explicit bot quote keeps adjacent local discussion as supporting evidence", async t => {
  const f = conversationReplay(t);
  await f.ask("先说一句");
  f.ack();
  const delivered = f.db.db.prepare("SELECT platform_message_id FROM outbox WHERE status = 'sent' ORDER BY id LIMIT 1")
    .get() as { platform_message_id: string } | undefined;
  assert.ok(delivered?.platform_message_id);
  const nearby = f.add("我觉得刚才那句还有一点没说清", "20002", { passive: true });
  f.ai.replies.push({ text: "你是在问刚才那句，我也看到了后面的补充。" });

  await f.ask("？？？？", USER_ID, { replyToMessageId: delivered!.platform_message_id });

  const evidenceIds = f.identity().ambientGroupContext?.map(message => message.messageId) ?? [];
  assert.equal(f.identity().replyContext?.text, "接住了");
  assert.equal(f.identity().replyPlan?.anchor?.kind, "explicit_reply");
  assert.ok(evidenceIds.includes(delivered!.platform_message_id));
  assert.ok(evidenceIds.includes(nearby.id));
});

test("replay: duplicate-question review rewrites only once and records only the chosen reply", async t => {
  const f = conversationReplay(t);
  f.ai.replies.push({ text: "平时也会吗", replyCheck: { repeatsAnswered: false, reasksKnown: true, unsupportedReversal: false } }, { text: "那就先改顺手拿杯子的动作" });
  await f.ask("只有游戏时这样，其他时候不会");
  assert.equal(f.ai.calls.length, 2);
  assert.match(f.ai.calls[1].scenarioInstruction!, /定向修正一次/);
  const rows = f.db.db.prepare("SELECT text FROM outbox").all() as Array<{ text: string }>;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].text, "那就先改顺手拿杯子的动作");
});

test("replay: known conditions outlive ordinary prompt-history trimming within the active topic", async t => {
  const f = conversationReplay(t);
  f.ai.replies.push({ text: "先记住这个条件", conversationUpdate: { knownFacts: [{ userId: USER_ID, text: "只有游戏时出现", sourceMessageIds: ["40001"] }] } });
  await f.ask("只有游戏时出现这个状态"); f.ack();
  for (let i = 0; i < 18; i++) { await f.ask(`所以呢 ${i}`); f.ack(); }
  assert.equal(f.ai.calls.at(-1)?.history.some(turn => turn.content.includes("只有游戏时出现这个状态")), false);
  assert.equal(f.identity().conversationState?.knownFacts[0]?.text, "只有游戏时出现");
});

test("replay: context disabled and excluded members stay outside the resolver and final prompt", async t => {
  const f = conversationReplay(t, { memoryDisabledUserIds: ["20002"] });
  f.add("不允许读取的个人条件", "20002", { passive: true });
  f.add("允许读取的讨论", USER_ID, { passive: true });
  await f.ask("你来说说");
  assert.doesNotMatch(JSON.stringify(f.ai.resolutions), /不允许读取/);
  assert.doesNotMatch(JSON.stringify(f.ai.calls), /不允许读取/);
  const disabled = conversationReplay(t, { ambientGroupContextEnabled: false });
  disabled.add("关闭背景时不该读到", "20002", { passive: true });
  await disabled.ask("你来说说");
  assert.equal(disabled.ai.calls.length, 0);
  assert.doesNotMatch(JSON.stringify(disabled.ai.resolutions), /不该读到/);
  assert.match(String(disabled.db.db.prepare("SELECT text FROM outbox").get()?.text), /引用/);
});

test("replay: a forged reply id cannot import a quoted message from another group", async t => {
  const f = conversationReplay(t);
  f.transport.getMessage = async () => ({ messageId: "foreign-message", groupId: "different-group", userId: "20002", text: "其他群的个人条件不该进入当前群", images: [] });
  await f.ask("你怎么看这个说法", USER_ID, { replyToMessageId: "foreign-message" });
  assert.equal(f.ai.calls.length, 0);
  assert.match(identityOutbox(f).at(-1)?.text ?? "", /重新引用/);
  assert.doesNotMatch(JSON.stringify(f.ai.calls), /其他群的个人条件/);
  assert.doesNotMatch(JSON.stringify(f.ai.resolutions), /其他群的个人条件/);
});

test("Worker isolates both BT entries without mentions, routes or later context leakage", async (t) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "worker-bt-"));
  const db = openSharedDb(dataDir);
  const transport = new WorkerTransport(db);
  const repository = new ConversationContextRepository(db);
  const ai = new CapturingAiService();
  const searches: string[] = [];
  const bot = createBot(transport, repository, ai, undefined, { btSearchService: { async search(request) {
    searches.push(request.query);
    return { query: request.query, requestedType: "anime", resolvedType: "anime", items: [{ title: "测试资源", magnet: "magnet:?xt=urn:btih:123&dn=%E6%B5%8B%E8%AF%95", torrent: "", page: "https://example.test/item", size: "1 GB", resolution: "1080P", subtitle: "中字", sources: ["nyaa"], episodeStart: 0, episodeEnd: 0, isBatch: false }], sites: [], warnings: [],
      totalResults: 1, rawResultCount: 1, uniqueResultCount: 1, durationMs: 0, fromCache: false, cacheAgeMs: 0, budgetExceeded: false };
  } } });
  const worker = new WorkerApp({ dataDir, sharedDb: db, botApp: bot, consumerKey: "worker:bt-test", isBlacklistedUser: async () => false });
  t.after(async () => { await bot.stop(); await worker.stop(); db.close(); rmSync(dataDir, { recursive: true, force: true }); });
  const now = Date.now();
  const insert = (text: string, id: string, time: number) => db.insertMessage({ groupId: GROUP_ID, userId: USER_ID, selfId: BOT_QQ, msgId: id,
    msgTime: time, text, imagesJson: "[]", hasAtBot: false, isBotMsg: false, createdAt: time });
  insert("#bt 测试 anime", "bt-hash", now - 4000);
  insert("/bt 测试 anime", "bt-slash", now - 3000);
  worker.start();
  await waitFor(() => (db.db.prepare("SELECT watermark_id FROM consumers WHERE key='worker:bt-test'").get() as { watermark_id: number })?.watermark_id === 2);
  assert.equal(searches.length, 2);
  assert.equal(ai.calls.length, 0);
  assert.equal((db.db.prepare("SELECT count(*) AS n FROM conversation_message_routes").get() as { n: number }).n, 0);
  const outbox = db.db.prepare("SELECT id, kind, text, forward_payload_json, topic_id, branch_id FROM outbox").all() as Array<{ id: number; kind: string; text: string; forward_payload_json: string; topic_id: string | null; branch_id: string | null }>;
  assert.equal(outbox.length, 2);
  for (const row of outbox) {
    assert.equal(row.topic_id, null);
    assert.equal(row.branch_id, null);
    assert.ok(row.text.startsWith("【BT 搜索】"));
    assert.equal(row.kind, "forward");
    assert.equal(JSON.parse(row.forward_payload_json).length, 2);
    db.ackOutboxDelivery(row.id, `bt-receipt-${row.id}`, now - 2000);
  }
  const sourceRowId = insert("current question", "context-boundary", now);
  const context = db.listAmbientGroupContext({ groupId: GROUP_ID, beforeSourceRowId: sourceRowId, lookbackMs: 60_000, limit: 30 });
  assert.deepEqual(context, []);
  assert.deepEqual(db.listRecentGroupMessages(GROUP_ID, now - 60_000).map(row => row.text), ["current question"]);
});

function inboundEvent(input: {
  messageId: number;
  userId?: string;
  text: string;
  eventTimeSeconds: number;
  replyToMessageId?: string;
  hasAtBot?: boolean;
  mentionTargetUserId?: string;
  atOnly?: boolean;
}): NapcatGroupMessageEvent {
  return {
    post_type: "message",
    message_type: "group",
    self_id: Number(BOT_QQ),
    group_id: Number(GROUP_ID),
    user_id: Number(input.userId ?? USER_ID),
    message_id: input.messageId,
    time: input.eventTimeSeconds,
    raw_message: input.text,
    message: [
      ...(input.replyToMessageId
        ? [{ type: "reply", data: { id: input.replyToMessageId } }]
        : []),
      ...(input.hasAtBot === false ? [] : [{ type: "at", data: { qq: BOT_QQ } }]),
      ...(input.atOnly ? [] : [{ type: "text", data: { text: input.text } }]),
      ...(input.mentionTargetUserId
        ? [{ type: "at", data: { qq: input.mentionTargetUserId } }]
        : []),
    ],
    sender: {
      user_id: Number(input.userId ?? USER_ID),
      nickname: "Tester",
      card: "测试群名片",
      role: "member",
    },
  };
}

function participationDecisionForMessage(db: SharedDb, messageId: string): {
  action: string;
  reason: string;
  signals_json: string;
} | undefined {
  return db.db.prepare(
    `SELECT d.action, d.reason, d.signals_json
       FROM participation_decisions d
       JOIN messages m ON m.id = d.source_row_id
      WHERE m.group_id = ? AND m.msg_id = ?`,
  ).get(GROUP_ID, messageId) as {
    action: string;
    reason: string;
    signals_json: string;
  } | undefined;
}

function routeForMessage(db: SharedDb, messageId: string): {
  topic_id: string;
  branch_id: string;
  reply_to_message_id: string | null;
  route_reason: string;
  parent_turn_id: number | null;
} | undefined {
  return db.db.prepare(
    `SELECT r.topic_id, r.branch_id, r.reply_to_message_id, r.route_reason, r.parent_turn_id
       FROM conversation_message_routes r
       JOIN messages m ON m.id = r.source_row_id
      WHERE m.group_id = ? AND m.msg_id = ?`,
  ).get(GROUP_ID, messageId) as {
    topic_id: string;
    branch_id: string;
    reply_to_message_id: string | null;
    route_reason: string;
    parent_turn_id: number | null;
  } | undefined;
}

function routeTurnId(db: SharedDb, messageId: string): number {
  const row = db.db.prepare(
    `SELECT r.turn_id
       FROM conversation_message_routes r
       JOIN messages m ON m.id = r.source_row_id
      WHERE m.group_id = ? AND m.msg_id = ?`,
  ).get(GROUP_ID, messageId) as { turn_id: number } | undefined;
  assert.ok(row);
  return row.turn_id;
}

async function waitFor(predicate: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`condition was not met within ${timeoutMs}ms`);
}

async function reservePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const port = address.port;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
  return port;
}

function setRequiredEnvironment(readApiPort: number): () => void {
  const values: Record<string, string> = {
    BOT_QQ,
    INGRESS_READ_API_PORT: String(readApiPort),
    INGRESS_READ_API_TOKEN: "test-ingress-read-token",
    NAPCAT_MODE: "forward",
    NAPCAT_WS_URL: "ws://127.0.0.1:1",
    OPENAI_BASE_URL: "https://unused.example/v1",
    OPENAI_API_KEY: "test-key",
    OPENAI_MODEL: "test-model",
  };
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(values)) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  };
}
