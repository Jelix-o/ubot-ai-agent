import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { access, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import test from "node:test";

import {
  BotApplication,
  type ForwardAutoRecallOptions,
  type HtmlPreviewFallbackRoute,
  type MemeLibraryRuntimeService,
  type MessageTransport,
} from "./bot.js";
import { StaticHtmlOutputTruncatedError, type AiToolRuntime } from "./services/ai-service.js";
import type { AdminOperationLogEntry } from "./services/admin-operation-log-service.js";
import { GroupLock } from "./services/group-lock.js";
import { LiveChatService } from "./services/live-chat-service.js";
import { RealtimeLookupService } from "./services/realtime-lookup-service.js";
import { DailyReportService } from "./services/daily-report-service.js";
import { DailyReportStore } from "./services/daily-report-store.js";
import { ScheduledReminderService } from "./services/scheduled-reminder-service.js";
import { ScheduledReminderStore } from "./services/scheduled-reminder-store.js";
import { SystemSettingsStore } from "./services/system-settings-store.js";
import { HtmlPreviewError, type HtmlPreviewMetadata, type HtmlPreviewProcessResult } from "./services/html-preview-service.js";
import { loadPrivateEnterpriseRanking, type PrivateEnterpriseRanking } from "./services/private-enterprise-ranking.js";
import { KnowledgeSourceBindingStore } from "./services/knowledge-source-binding-store.js";
import { KnowledgeBaseStore } from "./services/knowledge-base-store.js";
import { V3StateRepository } from "./services/v3-state-repository.js";
import { SharedDb } from "./shared/sqlite.js";
import { ImageGenerationError, type ImageGenerationRuntime, type ImageReference } from "./services/image-generation-service.js";
import type { QqAvatarReferenceResolver } from "./services/qq-avatar-reference-service.js";
import type {
  ImagePreviewArchiveInput,
} from "./services/image-preview-archive-service.js";
import { ImagePreviewArchiveService } from "./services/image-preview-archive-service.js";
import { ImageRequestRepository } from "./services/image-request-repository.js";
import { WorkerTransport } from "./worker-transport.js";
import { BtSearchError, type BtSearchRuntime } from "./services/bt-search-service.js";
import { BT_FORWARD_FALLBACK_TEXT, type ForwardMessageNode } from "./forward-message.js";
import { BT_ADULT_CONTENT_WARNING } from "./services/bt-search-renderer.js";
import { NapCatActionRejectedError, NapCatActionOutcomeUnknownError } from "./napcat-action-errors.js";
import type { MemeTag, MemeLibraryUploadInput } from "./services/meme-library-service.js";
import { GroupInteractionService } from "./services/group-interaction-service.js";
import type { AudioGenerationService } from "./services/audio-generation-service.js";
import { PersonalReminderService } from "./services/personal-reminder-service.js";
import { ReminderInteractionService } from "./services/reminder-interaction-service.js";
import { RequestFeedbackService } from "./services/request-feedback-service.js";
import { ConversationContextRepository } from "./services/conversation-context-repository.js";
import { WorkerApp } from "./index-worker.js";
import type { ConversationRoute } from "./services/conversation-context-repository.js";
import { resolveMentionTargetsFromMembers } from "./utils/mention-resolver.js";
import type {
  AiReply,
  AiIdentityContext,
  ControlledMentionDecision,
  ConversationTurn,
  GroupBotConfig,
  GroupMemory,
  KnowledgeBaseEntry,
  MessageImageInput,
  MessageSegment,
  NapcatGroupMember,
  NapcatGroupMessageEvent,
  ReferencedMessage,
  RealtimeLookupResult,
  SharedConversationTopic,
  SkillDefinition,
  SystemCommandConfig,
  SystemSettings,
} from "./types.js";

class FakeTransport implements MessageTransport {
  readonly sent: Array<{ groupId: string; text: string; deliveryPurpose?: "chat" | "scheduled" | "mute_ack" }> = [];
  readonly forwards: Array<{ groupId: string; nodes: ForwardMessageNode[]; options?: ForwardAutoRecallOptions }> = [];
  readonly scheduledRecalls: Array<{ groupId: string; platformMessageId: string; policy: NonNullable<ForwardAutoRecallOptions["autoRecall"]> }> = [];
  sendForwardError?: Error;
  scheduleMessageRecallError?: Error;
  async sendGroupForwardMessage(groupId: string, nodes: ForwardMessageNode[], options?: ForwardAutoRecallOptions) {
    if (this.sendForwardError) throw this.sendForwardError;
    this.forwards.push({ groupId, nodes, options });
    return { messageId: String(this.nextSentMessageId++) };
  }
  async scheduleMessageRecall(groupId: string, platformMessageId: string, policy: NonNullable<ForwardAutoRecallOptions["autoRecall"]>) {
    if (this.scheduleMessageRecallError) throw this.scheduleMessageRecallError;
    this.scheduledRecalls.push({ groupId, platformMessageId, policy });
  }
  readonly images: Array<{ groupId: string; imageFile: string }> = [];
  readonly generatedImages: Array<{ groupId: string; imagePath: string }> = [];
  readonly outbound: Array<{ kind: "text" | "image"; groupId: string }> = [];
  readonly records: Array<{ groupId: string; recordFile: string }> = [];
  readonly aiRecords: Array<{ groupId: string; text: string }> = [];
  messagesById: Record<string, ReferencedMessage> = {};
  getMessageError?: Error;
  sendGroupMessageError?: Error;
  sendGroupImageError?: Error;
  private nextSentMessageId = 10_000;
  allowOpsAlertWhenSendFails = false;
  memberDirectoryByGroup: Record<string, NapcatGroupMember[]> = {
    "67890": [
      { user_id: 67890, nickname: "小王", card: "项目经理" },
      { user_id: 55667788, nickname: "老张", card: "张三" },
      { user_id: 20001, nickname: "Tester", card: "测试同学" },
    ],
  };
  memberDirectoryError?: Error;
  readonly memberDirectoryCalls: Array<{ groupId: string; options?: { refresh?: boolean } }> = [];
  healthStatus = { ok: true, detail: "测试传输层已连接" };
  imageResolutionCalls = 0;

  async sendGroupMessage(
    groupId: string,
    text: string,
    options?: { replyToMessageId?: string; deliveryPurpose?: "chat" | "scheduled" | "mute_ack" },
  ): Promise<{ messageId: string }> {
    if (this.sendGroupMessageError && !(this.allowOpsAlertWhenSendFails && text.includes("【运维告警】"))) {
      throw this.sendGroupMessageError;
    }
    this.sent.push({
      groupId,
      text,
      ...(options?.deliveryPurpose ? { deliveryPurpose: options.deliveryPurpose } : {}),
    });
    this.outbound.push({ kind: "text", groupId });
    return { messageId: String(this.nextSentMessageId++) };
  }

  async sendGroupImage(groupId: string, imageFile: string): Promise<{ messageId: string }> {
    if (this.sendGroupImageError) {
      throw this.sendGroupImageError;
    }
    this.images.push({ groupId, imageFile });
    this.outbound.push({ kind: "image", groupId });
    return { messageId: String(this.nextSentMessageId++) };
  }

  async sendGeneratedGroupImage(groupId: string, imagePath: string): Promise<{ messageId: string }> {
    this.generatedImages.push({ groupId, imagePath });
    return { messageId: String(this.nextSentMessageId++) };
  }

  async sendGroupRecord(groupId: string, recordFile: string): Promise<{ messageId: string }> {
    this.records.push({ groupId, recordFile });
    return { messageId: String(this.nextSentMessageId++) };
  }

  async sendGroupAiRecord(groupId: string, text: string): Promise<{ messageId: string }> {
    this.aiRecords.push({ groupId, text });
    return { messageId: String(this.nextSentMessageId++) };
  }

  async resolveImageInputs(
    images: Array<{ url?: string; file?: string; summary?: string }>,
  ): Promise<Array<{ url?: string; file?: string; summary?: string }>> {
    this.imageResolutionCalls += 1;
    return images.map((image) =>
      image.url
        ? image
        : image.file
          ? {
              ...image,
              url: `https://resolved.example/${image.file}.png`,
            }
          : image,
    );
  }

  async resolveMentionTargets(groupId: string, candidates: string[]): Promise<string[]> {
    return resolveMentionTargetsFromMembers(this.memberDirectoryByGroup[groupId] ?? [], candidates);
  }

  async resolveMemberIdentities(
    groupId: string,
    candidates: string[],
  ): Promise<Array<{ userId: string; names: string[] }>> {
    const members = this.memberDirectoryByGroup[groupId] ?? [];
    const userIds = new Set(resolveMentionTargetsFromMembers(members, candidates));
    return members
      .filter((member) => userIds.has(String(member.user_id)))
      .map((member) => ({
        userId: String(member.user_id),
        names: [member.card?.trim(), member.nickname?.trim(), String(member.user_id)].filter(
          (name): name is string => Boolean(name),
        ),
      }));
  }

  async getMessage(messageId: string): Promise<ReferencedMessage | undefined> {
    if (this.getMessageError) {
      throw this.getMessageError;
    }
    return this.messagesById[messageId];
  }

  async getHealthStatus(): Promise<{ ok: boolean; detail: string }> {
    return this.healthStatus;
  }

  async listGroupMembers(groupId: string, options?: { refresh?: boolean }): Promise<NapcatGroupMember[]> {
    this.memberDirectoryCalls.push({ groupId, options });
    if (this.memberDirectoryError) throw this.memberDirectoryError;
    return this.memberDirectoryByGroup[groupId] ?? [];
  }
}

class FakeImagePipeline {
  readonly calls: MessageImageInput[][] = [];

  async resolveForVision(images: MessageImageInput[]): Promise<Array<{ input: MessageImageInput; dataUrl: string }>> {
    this.calls.push(images.map((image) => ({ ...image })));
    return images.map((image) => ({
      input: image,
      dataUrl: image.url ?? `data:image/png;base64,${image.file ?? "resolved"}`,
    }));
  }
}

class DraftWorkerTransport extends FakeTransport {
  discardCalls = 0;

  override async sendGroupMessage(
    groupId: string,
    text: string,
    options?: { replyToMessageId?: string; deliveryPurpose?: "chat" | "scheduled" | "mute_ack" },
  ): Promise<{ messageId: string; deliveryId: string }> {
    const receipt = await super.sendGroupMessage(groupId, text, options);
    return { ...receipt, deliveryId: "outbox:1" };
  }

  discardConversationDrafts(): void {
    this.discardCalls += 1;
  }
}

class FakeGroupConfigService {
  constructor(
    public groups: GroupBotConfig[],
    public superAdminUserIds: string[] = [],
    private readonly v3Runtime = false,
  ) {}

  isV3Runtime(): boolean {
    return this.v3Runtime;
  }

  async getAll(): Promise<GroupBotConfig[]> {
    return this.groups.map((group) => cloneGroup(group));
  }

  async getGroup(groupId: string): Promise<GroupBotConfig | undefined> {
    const group = this.groups.find((item) => item.groupId === groupId);
    return group ? cloneGroup(group) : undefined;
  }

  async updateCurrentSkill(groupId: string, skillId: string): Promise<GroupBotConfig> {
    const group = this.requireGroup(groupId);
    group.currentSkillId = skillId;
    return cloneGroup(group);
  }

  async updateReplyModelMode(groupId: string, mode: string): Promise<GroupBotConfig> {
    const group = this.requireGroup(groupId);
    group.replyModelMode = mode;
    group.replyModelSource = "override";
    return cloneGroup(group);
  }

  async addLiveChatUser(groupId: string, userId: string): Promise<GroupBotConfig> {
    const group = this.requireGroup(groupId);
    group.liveChatUserIds = Array.from(new Set([...group.liveChatUserIds, userId]));
    return cloneGroup(group);
  }

  async removeLiveChatUser(groupId: string, userId: string): Promise<GroupBotConfig> {
    const group = this.requireGroup(groupId);
    group.liveChatUserIds = group.liveChatUserIds.filter((item) => item !== userId);
    return cloneGroup(group);
  }

  async updateLiveChatDelay(groupId: string, delayMinutes: number): Promise<GroupBotConfig> {
    const group = this.requireGroup(groupId);
    group.liveChatDelayMinutes = delayMinutes;
    return cloneGroup(group);
  }

  async updateLiveChatDelaySeconds(groupId: string, delaySeconds: number): Promise<GroupBotConfig> {
    const group = this.requireGroup(groupId);
    group.liveChatDelaySeconds = delaySeconds;
    return cloneGroup(group);
  }

  async updateDailyReportEnabled(groupId: string, enabled: boolean): Promise<GroupBotConfig> {
    const group = this.requireGroup(groupId);
    group.dailyReportEnabled = enabled;
    return cloneGroup(group);
  }

  async updateDailyReportTime(groupId: string, time: string): Promise<GroupBotConfig> {
    const group = this.requireGroup(groupId);
    group.dailyReportTime = time;
    return cloneGroup(group);
  }

  async updateHolidayCountdownEnabled(groupId: string, enabled: boolean): Promise<GroupBotConfig> {
    const group = this.requireGroup(groupId);
    group.holidayCountdownEnabled = enabled;
    return cloneGroup(group);
  }

  async updateHolidayCountdownTime(groupId: string, time: string): Promise<GroupBotConfig> {
    const group = this.requireGroup(groupId);
    group.holidayCountdownTime = time;
    return cloneGroup(group);
  }

  async updateBotMuted(groupId: string, muted: boolean): Promise<GroupBotConfig> {
    const group = this.requireGroup(groupId);
    group.botMuted = muted;
    return cloneGroup(group);
  }

  async updateScheduledRemindersEnabled(groupId: string, enabled: boolean): Promise<GroupBotConfig> {
    const group = this.requireGroup(groupId);
    group.scheduledRemindersEnabled = enabled;
    return cloneGroup(group);
  }

  async updateOpsAlertsEnabled(groupId: string, enabled: boolean): Promise<GroupBotConfig> {
    const group = this.requireGroup(groupId);
    group.opsAlertsEnabled = enabled;
    return cloneGroup(group);
  }

  async updateGroupConfig(groupId: string, input: Partial<GroupBotConfig>): Promise<GroupBotConfig> {
    const group = this.requireGroup(groupId);
    Object.assign(group, input);
    return cloneGroup(group);
  }

  async addBlacklistedUser(groupId: string, userId: string): Promise<GroupBotConfig> {
    const group = this.requireGroup(groupId);
    group.blacklistedUserIds = Array.from(new Set([...(group.blacklistedUserIds ?? []), userId]));
    return cloneGroup(group);
  }

  async removeBlacklistedUser(groupId: string, userId: string): Promise<GroupBotConfig> {
    const group = this.requireGroup(groupId);
    group.blacklistedUserIds = (group.blacklistedUserIds ?? []).filter((item) => item !== userId);
    return cloneGroup(group);
  }

  async getSuperAdminUserIds(): Promise<string[]> {
    return [...this.superAdminUserIds];
  }

  async isSuperAdmin(userId: string): Promise<boolean> {
    return this.superAdminUserIds.includes(userId);
  }

  async addAdminUser(groupId: string, userId: string): Promise<GroupBotConfig> {
    const group = this.requireGroup(groupId);
    group.switcherUserIds = Array.from(new Set([...group.switcherUserIds, userId]));
    return cloneGroup(group);
  }

  async removeAdminUser(groupId: string, userId: string): Promise<GroupBotConfig> {
    const group = this.requireGroup(groupId);
    group.switcherUserIds = group.switcherUserIds.filter((item) => item !== userId);
    return cloneGroup(group);
  }

  private requireGroup(groupId: string): GroupBotConfig {
    const group = this.groups.find((item) => item.groupId === groupId);
    if (!group) {
      throw new Error("Group not found");
    }
    return group;
  }
}

class FakeSystemSettingsStore {
  constructor(
    private readonly commands: SystemCommandConfig[] = [],
    private readonly defaultTriggerKeywords: SystemSettings["defaultTriggerKeywords"] = [{ keyword: "乘风", enabled: true }],
    private readonly models: SystemSettings["models"] = [],
    private readonly tokenCostControl: Partial<SystemSettings["tokenCostControl"]> = {},
    private readonly onlineLookupEnabled = false,
  ) {}

  async get(): Promise<SystemSettings> {
    return {
      onlineLookupEnabled: this.onlineLookupEnabled,
      tokenCostControl: {
        dailyReportAiQuipEnabled: false,
        chatSummaryAiEnabled: false,
        scheduledReminderAiRewriteEnabled: false,
        modelHealthAutoProbeEnabled: false,
        ...this.tokenCostControl,
      },
      defaultTriggerKeywords: this.defaultTriggerKeywords,
      models: this.models,
      selectedModelIds: {},
      commands: this.commands,
      updatedAt: new Date().toISOString(),
    };
  }

  async getInternal(): Promise<SystemSettings> {
    return this.get();
  }
}

test("only a super administrator can restore global model following while members can read status", async () => {
  const { app, transport, groupConfigService, aiService } = createApp();
  groupConfigService.superAdminUserIds.push("99999");
  groupConfigService.groups[0]!.replyModelSource = "override";
  const owner = createEvent("#模型 跟随", 20001); owner.sender!.role = "owner";
  await app.handleGroupMessage(owner);
  assert.equal(groupConfigService.groups[0]?.replyModelSource, "override");
  assert.match(transport.sent.at(-1)?.text ?? "", /权限/);
  await app.handleGroupMessage(createEvent("#模型 状态", 20001));
  assert.match(transport.sent.at(-1)?.text ?? "", /当前群聊回复模型/);
  await app.handleGroupMessage(createEvent("#模型 跟随", 99999));
  assert.equal(groupConfigService.groups[0]?.replyModelSource, "global");
  assert.match(transport.sent.at(-1)?.text ?? "", /已恢复跟随/);
  assert.equal(aiService.calls.length, 0);
});

test("image permission covers renamed primary, aliases, help and disabled commands without chat fallthrough", async () => {
  const command: SystemCommandConfig = { id: "image_generation", title: "图片", primary: "#绘图", aliases: ["/draw", "#生图"], permission: "super_admin", enabled: true, help: "", updatedAt: "" };
  const settings = new FakeSystemSettingsStore([command]);
  let generated = 0;
  const { app, transport, aiService, conversationStore } = createApp({ systemSettingsStore: settings, imageGenerationService: { async generate() { generated++; return { stagedFile: "/tmp/test.png" }; }, async discard() {}, async cleanup() { return 0; } } as unknown as ImageGenerationRuntime });
  for (const text of ["#绘图 test", "/draw test", "#生图 test", "#改图 test"]) await app.handleGroupMessage(createEvent([{ type: "at", data: { qq: "12345" } }, { type: "text", data: { text } }]));
  assert.equal(generated, 0);
  assert.equal(transport.sent.length, 4);
  assert.ok(transport.sent.every(message => message.text.includes("权限")));
  await app.handleGroupMessage(createEvent("#功能"));
  assert.doesNotMatch(transport.sent.at(-1)?.text ?? "", /画图：|#绘图|#生图/);
  command.permission = "member"; command.enabled = false;
  await app.handleGroupMessage(createEvent("/draw test"));
  await app.handleGroupMessage(createEvent("#改图 test"));
  assert.equal(transport.sent.length, 5);
  assert.equal(aiService.calls.length, 0);
  assert.deepEqual(conversationStore.turnsByKey, {});
});

class FakeSkillService {
  constructor(private readonly skills: SkillDefinition[]) {}

  async getSkill(skillId: string): Promise<SkillDefinition | undefined> {
    return this.skills.find((skill) => skill.id === skillId);
  }
}

class FakeConversationStore {
  async flush(): Promise<void> {}
  turnsByKey: Record<string, ConversationTurn[]> = {};
  sharedTopics: Record<string, SharedConversationTopic> = {};
  sharedTopicMessageIndex: Record<string, string> = {};
  clearedGroups: string[] = [];
  clearedUsers: Array<{ groupId: string; userId: string }> = [];
  private nextTopicId = 1;

  async getTurns(groupId: string, userId: string): Promise<ConversationTurn[]> {
    return this.turnsByKey[toConversationKey(groupId, userId)] ?? [];
  }

  async appendDialogue(groupId: string, userId: string, turns: ConversationTurn[]): Promise<void> {
    const key = toConversationKey(groupId, userId);
    this.turnsByKey[key] = [...(this.turnsByKey[key] ?? []), ...turns];
  }

  async getSharedTopic(
    groupId: string,
    replyMessageId?: string,
    now = new Date(),
  ): Promise<SharedConversationTopic | undefined> {
    this.pruneSharedTopics(now);
    if (replyMessageId) {
      const topicId = this.sharedTopicMessageIndex[`${groupId}:${replyMessageId}`];
      const topic = topicId ? this.sharedTopics[topicId] : undefined;
      return topic?.groupId === groupId ? cloneSharedTopic(topic) : undefined;
    }
    return undefined;
  }

  async appendSharedDialogue(args: {
    groupId: string;
    topicId?: string;
    userId: string;
    userContent: string;
    senderCard?: string;
    senderNickname?: string;
    assistantContent: string;
    sourceMessageId?: string;
    botMessageIds?: string[];
  }): Promise<SharedConversationTopic> {
    const now = new Date().toISOString();
    const existing = args.topicId ? this.sharedTopics[args.topicId] : undefined;
    let topic: SharedConversationTopic;
    if (existing?.groupId === args.groupId) {
      topic = existing;
    } else {
      topic = {
        id: `${args.groupId}:topic-${this.nextTopicId++}`,
        groupId: args.groupId,
        createdAt: now,
        updatedAt: now,
        turns: [],
      };
    }
    topic.turns = [
      ...topic.turns,
      {
        role: "user" as const,
        content: args.userContent,
        userId: args.userId,
        ...(args.senderCard ? { senderCard: args.senderCard } : {}),
        ...(args.senderNickname ? { senderNickname: args.senderNickname } : {}),
        timestamp: now,
      },
      { role: "assistant" as const, content: args.assistantContent, timestamp: now },
    ].slice(-20);
    topic.updatedAt = now;
    this.sharedTopics[topic.id] = topic;
    for (const messageId of [args.sourceMessageId, ...(args.botMessageIds ?? [])]) {
      if (messageId) {
        this.sharedTopicMessageIndex[`${args.groupId}:${messageId}`] = topic.id;
      }
    }
    return cloneSharedTopic(topic);
  }

  async clearUser(groupId: string, userId: string): Promise<void> {
    this.clearedUsers.push({ groupId, userId });
    delete this.turnsByKey[toConversationKey(groupId, userId)];
  }

  async clearGroup(groupId: string): Promise<void> {
    this.clearedGroups.push(groupId);
    const prefix = `${groupId}:`;
    for (const key of Object.keys(this.turnsByKey)) {
      if (key === groupId || key.startsWith(prefix)) {
        delete this.turnsByKey[key];
      }
    }
    for (const [topicId, topic] of Object.entries(this.sharedTopics)) {
      if (topic.groupId === groupId) {
        delete this.sharedTopics[topicId];
      }
    }
    for (const key of Object.keys(this.sharedTopicMessageIndex)) {
      if (key.startsWith(`${groupId}:`)) {
        delete this.sharedTopicMessageIndex[key];
      }
    }
  }

  private pruneSharedTopics(now: Date): void {
    const cutoff = now.getTime() - 30 * 60 * 1000;
    for (const [topicId, topic] of Object.entries(this.sharedTopics)) {
      if (Date.parse(topic.updatedAt) < cutoff) {
        delete this.sharedTopics[topicId];
      }
    }
    for (const [key, topicId] of Object.entries(this.sharedTopicMessageIndex)) {
      if (!this.sharedTopics[topicId]) {
        delete this.sharedTopicMessageIndex[key];
      }
    }
  }
}

class FakeAiService {
  calls: Array<{
    skill: SkillDefinition;
    history: ConversationTurn[];
    userInput: string;
    images?: Array<{ url?: string; file?: string; summary?: string }>;
    identityContext?: AiIdentityContext;
    scenarioInstruction?: string;
    toolRuntime?: AiToolRuntime;
  }> = [];
  controlledMentionCalls: Array<{
    skill: SkillDefinition;
    history: ConversationTurn[];
    userInput: string;
    assistantReply: string;
    identityContext: AiIdentityContext;
  }> = [];
  staticHtmlCalls: string[] = [];
  constructor(
    private readonly responder: () => Promise<AiReply>,
    private readonly controlledMentionResponder: () => Promise<ControlledMentionDecision> = async () => ({
      shouldMention: false,
    }),
    private readonly staticHtmlResponder: (request: string) => Promise<{ text: string; model: string }> = async () => ({
      text: '{"title":"测试页面","html":"<!doctype html><html><head><title>测试</title></head><body><main>ok</main></body></html>"}',
      model: "test-model",
    }),
  ) {}

  async generateReply(args: {
    skill: SkillDefinition;
    history: ConversationTurn[];
    userInput: string;
    images?: Array<{ url?: string; file?: string; summary?: string }>;
    identityContext?: AiIdentityContext;
    scenarioInstruction?: string;
    toolRuntime?: AiToolRuntime;
  }): Promise<AiReply> {
    this.calls.push(args);
    return this.responder();
  }

  async generateStaticHtml(args: { request: string }): Promise<{ text: string; model: string }> {
    this.staticHtmlCalls.push(args.request);
    return this.staticHtmlResponder(args.request);
  }

  async evaluateControlledMention(args: {
    skill: SkillDefinition;
    history: ConversationTurn[];
    userInput: string;
    assistantReply: string;
    identityContext: AiIdentityContext;
  }): Promise<ControlledMentionDecision> {
    this.controlledMentionCalls.push(args);
    return this.controlledMentionResponder();
  }

  async generateDailyReportInsights(): Promise<null> {
    return null;
  }

  async generateChatPeriodSummary(): Promise<string | null> {
    return null;
  }

  async generateScheduledReminderText(args: {
    topic: string;
    groupId: string;
    intervalMinutes: number;
    recentMessages?: string[];
  }): Promise<string | null> {
    return args.recentMessages?.length ? `又到点了，继续${args.topic}` : `提醒：${args.topic}`;
  }
}

class FakeMemeLibraryService implements MemeLibraryRuntimeService {
  readonly collected: MemeLibraryUploadInput[] = [];
  readonly tags: MemeTag[] = [{ id: "happy-tag", name: "happy", description: "开心", keywords: ["开心"], createdAt: "2026-01-01", updatedAt: "2026-01-01" }];
  async listTags(): Promise<MemeTag[]> { return this.tags; }
  async getReplyTags(): Promise<MemeTag[]> { return this.tags; }
  async uploadAsset(input: MemeLibraryUploadInput) { this.collected.push(input); return {}; }
  blacklistedSelections: Array<{ groupId?: string }> = [];
  claimCalls: Array<{ groupId: string; userText: string; tagId?: string; now?: number }> = [];
  onClaim?: () => void;

  constructor(
    private readonly options: {
      blacklistedImageFile?: string;
      claimedImageFile?: string;
      claimError?: Error;
      claimReason?: "sent_candidate" | "no_match" | "policy_disabled" | "probability_miss" | "cooldown" | "asset_unavailable";
      matchedTagIds?: string[];
    } = {},
  ) {}

  async selectBlacklistedAtImage(groupId?: string): Promise<{ imageFile: string } | undefined> {
    this.blacklistedSelections.push({ groupId });
    return this.options.blacklistedImageFile ? { imageFile: this.options.blacklistedImageFile } : undefined;
  }

  async claimNormalChatImage(input: {
    groupId: string;
    userText: string;
    tagId?: string;
    now?: number;
  }): ReturnType<MemeLibraryRuntimeService["claimNormalChatImage"]> {
    this.claimCalls.push({ ...input });
    this.onClaim?.();
    if (this.options.claimError) throw this.options.claimError;
    const selection = this.options.claimedImageFile ? { imageFile: this.options.claimedImageFile } : undefined;
    return {
      reason: this.options.claimReason ?? (selection ? "sent_candidate" : "no_match"),
      ...(selection ? { selection } : {}),
      matchedTagIds: [...(this.options.matchedTagIds ?? [])],
    };
  }
}

class FakeTtsService {
  calls: Array<{ text: string; skill: SkillDefinition; options?: { mode?: "speech" | "singing" } }> = [];

  constructor(
    private readonly responder: () => Promise<{
      filePath: string;
      recordFile: string;
      cleanup(): Promise<void>;
    }>,
  ) {}

  async synthesize(text: string, skill: SkillDefinition, options?: { mode?: "speech" | "singing" }): Promise<{
    filePath: string;
    recordFile: string;
    cleanup(): Promise<void>;
  }> {
    this.calls.push({ text, skill, options });
    return this.responder();
  }
}

class FakeDailyReportService {
  recorded: Array<{ groupId: string; userId: string; userName: string; text: string; timestamp?: string }> = [];
  reports: Array<{ groupId: string; now: string; useAiQuip?: boolean; members?: readonly NapcatGroupMember[] }> = [];
  marked: Array<{ groupId: string; now: string; renderedText?: string }> = [];
  delivered: Array<{ groupId: string; renderedText: string; now: string }> = [];
  summaries: Array<{ groupId: string; label: string; now: string; useAiSummary?: boolean }> = [];

  constructor(
    private readonly shouldSend = async (_groupConfig?: GroupBotConfig, _now?: Date) => false,
    private readonly reportText = async (_groupConfig?: GroupBotConfig, _now?: Date) => "日报内容",
  ) {}

  async recordMessage(args: {
    groupId: string;
    userId: string;
    userName: string;
    text: string;
    timestamp?: string;
  }): Promise<void> {
    this.recorded.push(args);
  }

  async shouldSendScheduledReport(groupConfig: GroupBotConfig, now = new Date()): Promise<boolean> {
    return this.shouldSend(groupConfig, now);
  }

  async buildReport(
    groupConfig: GroupBotConfig,
    now = new Date(),
    options: { useAiQuip?: boolean; members?: readonly NapcatGroupMember[] } = {},
  ): Promise<string> {
    this.reports.push({
      groupId: groupConfig.groupId,
      now: now.toISOString(),
      useAiQuip: options.useAiQuip,
      members: options.members,
    });
    return this.reportText(groupConfig, now);
  }

  async buildChatSummary(args: {
    groupId: string;
    request: { label: string };
    now?: Date;
    useAiSummary?: boolean;
    members?: readonly NapcatGroupMember[];
  }): Promise<string> {
    this.summaries.push({
      groupId: args.groupId,
      label: args.request.label,
      now: (args.now ?? new Date()).toISOString(),
      useAiSummary: args.useAiSummary,
    });
    return `${args.request.label}聊天总结`;
  }

  async markSent(groupId: string, now = new Date(), renderedText?: string): Promise<void> {
    this.marked.push({ groupId, now: now.toISOString(), renderedText });
  }

  async recordDeliveredReport(groupId: string, renderedText: string, now = new Date()): Promise<void> {
    this.delivered.push({ groupId, renderedText, now: now.toISOString() });
  }
}

class FakeHolidayCountdownService {
  marked: Array<{ groupId: string; now: string }> = [];
  messages: Array<{ now: string; useAiQuip?: boolean }> = [];

  constructor(
    private readonly shouldSend = async (_groupConfig?: GroupBotConfig, _now?: Date) => false,
    private readonly messageFactory = (_now?: Date) => "节假日倒计时",
  ) {}

  async shouldSendScheduledMessage(groupConfig: GroupBotConfig, now = new Date()): Promise<boolean> {
    return this.shouldSend(groupConfig, now);
  }

  buildCountdownMessage(now = new Date(), options: { useAiQuip?: boolean } = {}): string {
    this.messages.push({ now: now.toISOString(), useAiQuip: options.useAiQuip });
    return this.messageFactory(now);
  }

  async markSent(groupId: string, now = new Date()): Promise<void> {
    this.marked.push({ groupId, now: now.toISOString() });
  }
}

class FakeAdminOperationLogService {
  entries: AdminOperationLogEntry[] = [];

  async record(entry: Omit<AdminOperationLogEntry, "timestamp"> & { timestamp?: string }): Promise<void> {
    this.entries.push({
      timestamp: entry.timestamp ?? new Date().toISOString(),
      groupId: entry.groupId,
      operatorUserId: entry.operatorUserId,
      ...(entry.operatorAccountId ? { operatorAccountId: entry.operatorAccountId } : {}),
      ...(entry.operatorUsername ? { operatorUsername: entry.operatorUsername } : {}),
      ...(entry.operatorRole ? { operatorRole: entry.operatorRole } : {}),
      action: entry.action,
      ...(entry.target ? { target: entry.target } : {}),
      ...(entry.detail ? { detail: entry.detail } : {}),
    });
  }

  async listRecent(groupId: string, limit = 10): Promise<AdminOperationLogEntry[]> {
    return this.entries
      .filter((entry) => entry.groupId === groupId)
      .slice(-limit)
      .reverse();
  }
}

class FakeGroupMemoryStore {
  memories: GroupMemory[] = [];
  relevantCalls: Array<{
    groupId: string;
    currentUserId: string;
    relatedUserIds?: string[];
    excludedSubjectUserIds?: string[];
    queryText?: string;
    identityTerms?: string[];
    limit?: number;
    maxChars?: number;
  }> = [];

  async list(groupId?: string): Promise<GroupMemory[]> {
    return this.memories.filter((memory) => !groupId || memory.groupId === groupId);
  }

  async listEnabled(groupId: string): Promise<GroupMemory[]> {
    return this.memories.filter((memory) => memory.groupId === groupId && memory.enabled);
  }

  async listRelevantEnabled(args: {
    groupId: string;
    currentUserId: string;
    relatedUserIds?: string[];
    excludedSubjectUserIds?: string[];
    queryText?: string;
    identityTerms?: string[];
    limit?: number;
    maxChars?: number;
  }): Promise<GroupMemory[]> {
    this.relevantCalls.push({
      ...args,
      ...(args.relatedUserIds ? { relatedUserIds: [...args.relatedUserIds] } : {}),
      ...(args.excludedSubjectUserIds ? { excludedSubjectUserIds: [...args.excludedSubjectUserIds] } : {}),
    });
    const excludedSubjectUserIds = new Set(args.excludedSubjectUserIds ?? []);
    return (await this.listEnabled(args.groupId))
      .filter((memory) => !memory.subjectUserId || !excludedSubjectUserIds.has(memory.subjectUserId))
      .slice(0, args.limit ?? 8);
  }

  async create(input: Omit<GroupMemory, "id" | "createdAt" | "updatedAt">): Promise<GroupMemory> {
    const now = new Date().toISOString();
    const memory: GroupMemory = {
      id: `memory-${this.memories.length + 1}`,
      ...input,
      createdAt: now,
      updatedAt: now,
    };
    this.memories.push(memory);
    return memory;
  }
}

class FakeKnowledgeBaseStore {
  entries: KnowledgeBaseEntry[] = [];
  queries: Array<{ groupId: string; query: string }> = [];

  async list(groupId?: string): Promise<KnowledgeBaseEntry[]> {
    return this.entries.filter((entry) => !groupId || entry.groupId === groupId);
  }

  async search(groupId: string, query: string): Promise<Array<{ entry: KnowledgeBaseEntry; score: number }>> {
    this.queries.push({ groupId, query });
    return this.entries
      .filter((entry) => entry.groupId === groupId && entry.enabled)
      .map((entry) => ({ entry, score: 10 }));
  }

  async listEnabledDirectory(groupId: string): Promise<KnowledgeBaseEntry[]> {
    return this.entries
      .filter((entry) => entry.groupId === groupId && entry.enabled)
      .map((entry) => ({ ...entry, keywords: [...entry.keywords] }));
  }
}

const assistantSkill: SkillDefinition = {
  id: "assistant",
  name: "assistant",
  systemPrompt: "you are an assistant",
  styleRules: ["short answer"],
  knowledge: ["qq group chat"],
  temperature: 0.7,
  maxContextTurns: 12,
};

const teacherSkill: SkillDefinition = {
  ...assistantSkill,
  id: "teacher",
  name: "teacher",
};

function enabledReplyModel(id = "reply-pro"): SystemSettings["models"][number] {
  return {
    id,
    name: "Reply Pro",
    shortName: id,
    baseUrl: "https://reply.example/v1",
    model: `${id}-model`,
    purpose: "reply",
    apiKey: `${id}-key`,
    hasApiKey: true,
    enabled: true,
    createdAt: "2026-06-04T00:00:00.000Z",
    updatedAt: "2026-06-04T00:00:00.000Z",
  };
}

class FakeRealtimeLookupService {
  calls: Array<{ text: string }> = [];

  constructor(private readonly result?: RealtimeLookupResult) {}

  async lookup(args: { text: string }): Promise<RealtimeLookupResult | undefined> {
    this.calls.push(args);
    return this.result;
  }
}

test("a superseded conversation cannot enqueue a batch of bubbles", async () => {
  let batches = 0;
  const app = Object.create(BotApplication.prototype) as BotApplication;
  Object.assign(app, {
    transport: { async sendGroupMessageBatch() { batches++; return []; } },
    conversationContextRepository: { orchestration: { isTaskCurrent: () => false } },
  });
  const send = Reflect.get(app, "sendTextMessages") as (groupId: string, texts: string[], mentions: string[], route: ConversationRoute) => Promise<unknown>;
  await assert.rejects(() => send.call(app, "100", ["旧回复首句", "旧回复尾句"], [], { sourceRowId: 1 } as ConversationRoute), /conversation_task_superseded/);
  assert.equal(batches, 0);
});

function cloneGroup(group: GroupBotConfig): GroupBotConfig {
  return {
    ...group,
    allowedSkillIds: [...group.allowedSkillIds],
    switcherUserIds: [...group.switcherUserIds],
    liveChatUserIds: [...group.liveChatUserIds],
    blacklistedUserIds: [...(group.blacklistedUserIds ?? [])],
    opsAlertsEnabled: group.opsAlertsEnabled === true,
    manualIdentities: group.manualIdentities?.map((identity) => ({
      ...identity,
      userIds: [...identity.userIds],
      names: [...identity.names],
    })),
  memoryDisabledUserIds: group.memoryDisabledUserIds ? [...group.memoryDisabledUserIds] : undefined,
  };
}

function toConversationKey(groupId: string, userId: string): string {
  return `${groupId}:${userId}`;
}

function cloneSharedTopic(topic: SharedConversationTopic): SharedConversationTopic {
  return { ...topic, turns: topic.turns.map((turn) => ({ ...turn })) };
}

async function withMockedNow<T>(value: number, run: () => Promise<T>): Promise<T> {
  const OriginalDate = Date;
  class MockDate extends OriginalDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) {
        super(value);
      } else {
        super(...(args as [string | number | Date]));
      }
    }

    static now(): number {
      return value;
    }
  }
  globalThis.Date = MockDate as DateConstructor;
  try {
    return await run();
  } finally {
    globalThis.Date = OriginalDate;
  }
}

async function withMockedMemoryUsage<T>(args: { total: number; free: number }, run: () => Promise<T>): Promise<T> {
  const mutableOs = os as unknown as {
    totalmem(): number;
    freemem(): number;
  };
  const originalTotalmem = mutableOs.totalmem;
  const originalFreemem = mutableOs.freemem;
  mutableOs.totalmem = () => args.total;
  mutableOs.freemem = () => args.free;
  try {
    return await run();
  } finally {
    mutableOs.totalmem = originalTotalmem;
    mutableOs.freemem = originalFreemem;
  }
}

async function withTestScheduledReminderService<T>(
  aiService: FakeAiService,
  run: (service: ScheduledReminderService) => Promise<T>,
): Promise<T> {
  const filePath = `data/test-scheduled-reminders-${Date.now()}-${Math.random()}.json`;
  try {
    return await run(new ScheduledReminderService(new ScheduledReminderStore(filePath), aiService as never));
  } finally {
    await rm(filePath, { force: true });
  }
}

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let index = 0; index < 50; index += 1) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  assert.equal(predicate(), true);
}

function createEvent(
  message: NapcatGroupMessageEvent["message"],
  userId = 20001,
  groupId = 67890,
  messageId = 1,
): NapcatGroupMessageEvent {
  return {
    post_type: "message",
    message_type: "group",
    self_id: 12345,
    group_id: groupId,
    user_id: userId,
    message_id: messageId,
    raw_message: "",
    message,
    sender: {
      user_id: userId,
      nickname: "Tester",
      role: "member",
    },
  };
}

function createApp(options?: {
  groupConfigService?: FakeGroupConfigService;
  transport?: FakeTransport;
  /** Lets focused integration tests exercise the real worker Outbox adapter. */
  messageTransport?: MessageTransport;
  aiService?: FakeAiService;
  conversationStore?: FakeConversationStore;
  ttsService?: FakeTtsService;
  dailyReportService?: FakeDailyReportService;
  holidayCountdownService?: FakeHolidayCountdownService;
  scheduledReminderService?: ScheduledReminderService;
  adminOperationLogService?: FakeAdminOperationLogService;
  groupMemoryStore?: FakeGroupMemoryStore;
  knowledgeBaseStore?: FakeKnowledgeBaseStore;
  allowNapCatAiVoiceFallback?: boolean;
  skills?: SkillDefinition[];
  systemSettingsStore?: FakeSystemSettingsStore | SystemSettingsStore;
  realtimeLookupService?: FakeRealtimeLookupService;
  imagePipeline?: FakeImagePipeline;
  conversationContextRepository?: {
    getSourceRowId?(groupId: string, sourceMessageId: string): number | undefined;
    getCausalTurnsBeforeTurn(branchId: string, turnId: number): ConversationTurn[];
    appendAssistantTurn(input: unknown): never;
  };
  recentGroupEvidenceService?: {
    list(input: {
      groupId: string;
      beforeSourceRowId: number;
      sinceMs: number;
      excludedUserIds?: string[];
      limit?: number;
    }): NonNullable<AiIdentityContext["recentGroupEvidence"]>;
    listAmbient?(input: {
      groupId: string;
      beforeSourceRowId: number;
      lookbackMs: number;
      excludedUserIds?: string[];
      limit?: number;
    }): NonNullable<AiIdentityContext["ambientGroupContext"]>;
  };
  htmlPreviewService?: {
    enqueue(input: { groupId: string; creatorUserId: string; sourceMessageId: string; request?: string }): Promise<{ page: HtmlPreviewMetadata; created: boolean }>;
    processNext(input: { id?: string; request?: string; generate: (request: string, signal?: AbortSignal) => Promise<unknown> }): Promise<HtmlPreviewProcessResult>;
    cleanup(): Promise<{ expired: number; temp: number; orphans: number }>;
  };
  htmlPreviewFallbackRoute?: HtmlPreviewFallbackRoute;
  qqAdminAuthorization?: {
    resolve(qqUserId: string, groupId: string): {
      accountId: string;
      username: string;
      role: "super_admin" | "group_admin";
      qqUserId: string;
    } | undefined;
  };
  memeLibraryService?: FakeMemeLibraryService;
  groupInteractionService?: GroupInteractionService;
  imageGenerationService?: ImageGenerationRuntime;
  privateEnterpriseRanking?: PrivateEnterpriseRanking;
  knowledgeSourceBindingStore?: KnowledgeSourceBindingStore;
  btSearchService?: BtSearchRuntime;
  imagePreviewArchiveService?: Pick<ImagePreviewArchiveService, "archive" | "cleanup"> & Partial<Pick<ImagePreviewArchiveService, "resolveReference">>;
  avatarReferenceResolver?: QqAvatarReferenceResolver;
  imageRequestRepository?: Pick<ImageRequestRepository, "claim" | "beginSubmission" | "recordGenerated" | "markFailed" | "markOutcomeUnknown">;
}): {
  app: BotApplication;
  transport: FakeTransport;
  groupConfigService: FakeGroupConfigService;
  aiService: FakeAiService;
  conversationStore: FakeConversationStore;
  ttsService: FakeTtsService;
  dailyReportService: FakeDailyReportService;
  holidayCountdownService: FakeHolidayCountdownService;
  scheduledReminderService: ScheduledReminderService;
  adminOperationLogService: FakeAdminOperationLogService;
  groupMemoryStore: FakeGroupMemoryStore;
  knowledgeBaseStore: FakeKnowledgeBaseStore;
} {
  const transport = options?.transport ?? new FakeTransport();
  const groupConfigService =
    options?.groupConfigService ??
    new FakeGroupConfigService([
      {
        groupId: "67890",
        currentSkillId: "assistant",
        allowedSkillIds: ["assistant", "teacher"],
        switcherUserIds: ["99999"],
        liveChatUserIds: [],
        participationMode: "mentions_and_keywords",
        liveChatDelayMinutes: 5,
        dailyReportEnabled: true,
        dailyReportTime: "18:00",
        dailyReportTopUserCount: 3,
        holidayCountdownEnabled: true,
        holidayCountdownTime: "09:00",
        opsAlertsEnabled: false,
      },
    ]);
  const conversationStore = options?.conversationStore ?? new FakeConversationStore();
  const aiService =
    options?.aiService ??
    new FakeAiService(async () => ({
      text: "AI reply",
      model: "test-model",
      skillId: "assistant",
    }));
  const ttsService =
    options?.ttsService ??
    new FakeTtsService(async () => ({
      filePath: "tts.wav",
      recordFile: "base64://dHRz",
      async cleanup() {},
    }));
  const dailyReportService =
    options?.dailyReportService ?? new FakeDailyReportService(async () => false);
  const holidayCountdownService =
    options?.holidayCountdownService ?? new FakeHolidayCountdownService(async () => false);
  const scheduledReminderService =
    options?.scheduledReminderService ??
    new ScheduledReminderService(
      new ScheduledReminderStore(`data/test-scheduled-reminders-${Date.now()}-${Math.random()}.json`),
      aiService as never,
    );
  const adminOperationLogService = options?.adminOperationLogService ?? new FakeAdminOperationLogService();
  const groupMemoryStore = options?.groupMemoryStore ?? new FakeGroupMemoryStore();
  const knowledgeBaseStore = options?.knowledgeBaseStore ?? new FakeKnowledgeBaseStore();

  const app = new BotApplication(
    options?.messageTransport ?? transport,
    groupConfigService as never,
    new FakeSkillService(options?.skills ?? [assistantSkill, teacherSkill]) as never,
    conversationStore as never,
    aiService as never,
    ttsService as never,
    dailyReportService as never,
    holidayCountdownService as never,
    scheduledReminderService,
    adminOperationLogService as never,
    new GroupLock(),
    new LiveChatService(),
    "12345",
    options?.allowNapCatAiVoiceFallback ?? false,
    groupMemoryStore as never,
    knowledgeBaseStore as never,
    undefined,
    undefined,
    "https://bot.9958.uk",
    undefined,
    {
      gpt: "gpt-5.5",
      mimo: "mimo-v2.5-pro",
    },
    options?.systemSettingsStore as never,
    undefined,
    options?.realtimeLookupService as never,
    undefined,
    undefined,
    undefined,
    options?.imagePipeline as never,
    undefined,
    true,
    options?.conversationContextRepository as never,
    undefined,
    undefined,
    options?.htmlPreviewService as never,
    options?.htmlPreviewFallbackRoute,
    options?.qqAdminAuthorization,
    options?.recentGroupEvidenceService,
    options?.memeLibraryService,
    options?.imageGenerationService,
    options?.privateEnterpriseRanking,
    options?.knowledgeSourceBindingStore,
    options?.btSearchService,
    options?.imagePreviewArchiveService,
    options?.avatarReferenceResolver,
    options?.imageRequestRepository,
    options?.groupInteractionService,
  );

  return {
    app,
    transport,
    groupConfigService,
    aiService,
    conversationStore,
    ttsService,
    dailyReportService,
    holidayCountdownService,
    scheduledReminderService,
    adminOperationLogService,
    groupMemoryStore,
    knowledgeBaseStore,
  };
}

test("BT entries work for ordinary members without @ and never call chat or record memory", async () => {
  const calls: string[] = [];
  const btSearchService: BtSearchRuntime = { async search(request, options) {
    calls.push(request.query);
    await options?.onStarted?.();
    return { query: request.query, requestedType: "anime", resolvedType: "anime", items: [], sites: [], warnings: [],
      totalResults: 0, rawResultCount: 0, uniqueResultCount: 0, durationMs: 1, fromCache: false, cacheAgeMs: 0, budgetExceeded: false };
  } };
  const { app, transport, aiService, groupMemoryStore, conversationStore, dailyReportService } = createApp({ btSearchService });
  for (const text of ["#bt 测试 anime", "/bt 测试 anime", "#bt", "#bt --help", "/bt --bad 测试"]) await app.handleGroupMessage(createEvent(text));
  assert.deepEqual(calls, ["测试", "测试"]);
  assert.equal(aiService.calls.length, 0);
  assert.equal(groupMemoryStore.memories.length, 0);
  assert.deepEqual(conversationStore.turnsByKey, {});
  assert.equal(dailyReportService.recorded.length, 0);
  assert.ok(transport.sent.some(message => message.text.includes("未找到")));
  assert.ok(transport.sent.some(message => message.text.includes("--source")));
  const briefHelp = transport.sent.find(message => message.text.startsWith("【BT 搜索】 #bt <"));
  assert.equal(briefHelp?.text.split("\n").length, 4);
});

function btCardResult(query = "测试", fromCache = false) {
  return { query, requestedType: "anime" as const, resolvedType: "anime" as const,
    items: Array.from({ length: 5 }, (_, index) => ({ title: `资源 ${index + 1}`, magnet: `magnet:?xt=urn:btih:${"a".repeat(40)}&dn=%E5%AE%8C%E6%95%B4&tr=udp%3A%2F%2Ftracker.test`,
      page: "https://example.test/item", torrent: "https://example.test/item.torrent", resolution: "1080P", size: "1 GiB", subtitle: "中字", sources: ["Nyaa"], episodeStart: 1, episodeEnd: 1, isBatch: false })),
    sites: [], warnings: [], totalResults: 5, rawResultCount: 5, uniqueResultCount: 5, durationMs: 3_000, fromCache, cacheAgeMs: 0, budgetExceeded: false };
}

test("BT fast and cached results send only one card, including full/debug/JSON output", async t => {
  const { app, transport, aiService, conversationStore } = createApp({ btSearchService: { async search(request, options) {
    await options?.onStarted?.();
    return btCardResult(request.query, request.query === "缓存");
  } } });
  t.after(() => app.stop());
  for (const command of ["#bt 测试 anime --fast", "/bt 缓存 anime", "#bt 测试 --full --debug", "#bt 测试 --json"]) {
    await app.handleGroupMessage(createEvent(command));
  }
  assert.equal(transport.sent.length, 0);
  assert.equal(transport.forwards.length, 4);
  for (const card of transport.forwards.slice(0, 3)) assert.equal(card.nodes.filter(node => node.text.includes("磁力（完整链接）")).length, 5);
  for (const node of transport.forwards[3]!.nodes.slice(1)) assert.doesNotThrow(() => JSON.parse(node.text));
  assert.equal(aiService.calls.length, 0);
  assert.deepEqual(conversationStore.turnsByKey, {});
});

test("BT adult cards receive a 90-second auto-recall policy and one in-card warning", async t => {
  const adult = (query: string, fromCache = false) => ({
    ...btCardResult(query, fromCache),
    requestedType: "adult" as const,
    resolvedType: "adult" as const,
  });
  const { app, transport } = createApp({ btSearchService: { async search(request, options) {
    await options?.onStarted?.();
    if (request.query === "无结果") return { ...adult(request.query), items: [], totalResults: 0, rawResultCount: 0, uniqueResultCount: 0 };
    if (request.query === "动漫") return btCardResult(request.query);
    return adult(request.query, request.query === "缓存");
  } } });
  t.after(() => app.stop());
  for (const command of ["#bt 成人 adult", "#bt 缓存 adult", "#bt 成人 adult --full", "#bt 成人 adult --debug", "#bt 成人 adult --json"]) {
    await app.handleGroupMessage(createEvent(command));
  }
  await app.handleGroupMessage(createEvent("#bt 动漫 anime"));
  await app.handleGroupMessage(createEvent("#bt 无结果 adult"));
  for (const command of ["#bt 无结果 adult --full", "#bt 无结果 adult --debug", "#bt 无结果 adult --json"]) {
    await app.handleGroupMessage(createEvent(command));
  }

  assert.equal(transport.forwards.length, 9);
  for (const card of transport.forwards.slice(0, 5)) {
    assert.deepEqual(card.options, { autoRecall: { afterMs: 90_000, deadlineMs: 105_000 } });
    assert.equal(card.nodes[0]!.text.split("\n")[0], BT_ADULT_CONTENT_WARNING);
    assert.equal(card.nodes.flatMap(node => node.text.split("\n")).filter(line => line.includes("【成人内容提示】")).length, 1);
  }
  for (const card of transport.forwards.slice(5)) assert.equal(card.options, undefined);
  for (const card of transport.forwards.slice(6)) {
    assert.equal(card.nodes[0]!.text.includes(BT_ADULT_CONTENT_WARNING), false);
  }
  assert.equal(transport.sent.length, 1);
  assert.equal(transport.scheduledRecalls.length, 5);
  for (const recall of transport.scheduledRecalls) {
    assert.equal(recall.groupId, "67890");
    assert.deepEqual(recall.policy, { afterMs: 90_000, deadlineMs: 105_000 });
  }

  transport.sendForwardError = new NapCatActionRejectedError("unsupported");
  await app.handleGroupMessage(createEvent("#bt 降级 adult"));
  assert.equal(transport.scheduledRecalls.length, 5);
  assert.deepEqual(transport.sent.at(-1), { groupId: "67890", text: BT_FORWARD_FALLBACK_TEXT });

  transport.sendForwardError = undefined;
  transport.scheduleMessageRecallError = new Error("sqlite busy");
  await app.handleGroupMessage(createEvent("#bt 调度失败 adult"));
  assert.equal(transport.forwards.length, 10);
  assert.equal(transport.scheduledRecalls.length, 5);
  assert.equal(transport.sent.length, 2);
});

test("BT delegates progress to the durable request tracker and emits no private timer notices", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let complete!: () => void;
  let started = false;
  const { app, transport } = createApp({ btSearchService: { async search(request, options) {
    await options?.onStarted?.();
    started = true;
    await new Promise<void>(resolve => { complete = resolve; });
    return btCardResult(request.query);
  } } });
  t.after(() => app.stop());
  const pending = app.handleGroupMessage(createEvent("#bt 慢搜索"));
  while (!started) await new Promise<void>(resolve => setImmediate(resolve));
  t.mock.timers.tick(4_999);
  assert.equal(transport.sent.length, 0);
  t.mock.timers.tick(2);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(transport.sent.length, 0);
  complete(); await pending;
  t.mock.timers.tick(10_000);
  assert.equal(transport.sent.length, 0);
  assert.equal(transport.forwards.length, 1);

  started = false;
  const controller = new AbortController();
  const cancelled = app.handleGroupMessage(createEvent("#bt 取消搜索"), controller.signal);
  while (!started) await new Promise<void>(resolve => setImmediate(resolve));
  controller.abort(); t.mock.timers.tick(6_000);
  complete(); await cancelled;
  assert.equal(transport.sent.length, 0);
  assert.equal(transport.forwards.length, 1);
});

test("BT card rejection produces one short fallback and unknown delivery produces no duplicate", async t => {
  const { app, transport } = createApp({ btSearchService: { async search() { return btCardResult(); } } });
  t.after(() => app.stop());
  transport.sendForwardError = new NapCatActionRejectedError("unsupported");
  await app.handleGroupMessage(createEvent("#bt 测试"));
  assert.deepEqual(transport.sent.map(message => message.text), [BT_FORWARD_FALLBACK_TEXT]);
  transport.sendForwardError = new NapCatActionOutcomeUnknownError("timeout");
  await app.handleGroupMessage(createEvent("#bt 测试"));
  assert.equal(transport.sent.length, 1);
  assert.equal(transport.forwards.length, 0);
});

test("BT respects group silence, blacklist, command disabling and configured renaming", async () => {
  let count = 0;
  const btSearchService: BtSearchRuntime = { async search() { count++; throw new BtSearchError("busy"); } };
  const settings = new FakeSystemSettingsStore([{ id: "bt_search", title: "搜索", primary: "/搜索", aliases: ["#资源"], enabled: true, permission: "member", help: "", updatedAt: "" }]);
  const { app, transport, aiService, groupConfigService, dailyReportService, conversationStore } = createApp({ btSearchService, systemSettingsStore: settings });
  await app.handleGroupMessage(createEvent("/搜索 test"));
  await app.handleGroupMessage(createEvent("#资源 test"));
  assert.equal(count, 2);
  assert.ok(transport.sent.every(message => message.text.includes("繁忙")));
  groupConfigService.groups[0]!.botMuted = true;
  await app.handleGroupMessage(createEvent("/搜索 test"));
  groupConfigService.groups[0]!.botMuted = false;
  groupConfigService.groups[0]!.blacklistedUserIds = ["20001"];
  await app.handleGroupMessage(createEvent("/搜索 test"));
  groupConfigService.groups[0]!.blacklistedUserIds = [];
  groupConfigService.groups[0]!.enabled = false;
  await app.handleGroupMessage(createEvent("/搜索 test"));
  groupConfigService.groups[0]!.enabled = true;
  (await settings.get()).commands[0]!.enabled = false;
  await app.handleGroupMessage(createEvent([{ type: "at", data: { qq: "12345" } }, { type: "text", data: { text: "/搜索 test 创建网页" } }]));
  assert.equal(count, 2);
  assert.equal(aiService.calls.length, 0);
  assert.equal(transport.sent.length, 2);
  assert.equal(dailyReportService.recorded.length, 1, "muting retains passive daily-report evidence only");
  assert.deepEqual(conversationStore.turnsByKey, {});
});

test("responds to mentioned group message without writing legacy personal history", async () => {
  const { app, transport, aiService, conversationStore } = createApp();

  await app.handleGroupMessage(
    createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "text", data: { text: " summarize this " } },
    ]),
  );

  assert.equal(aiService.calls.length, 1);
  assert.equal(aiService.calls[0]?.userInput, "summarize this");
  assert.equal(transport.sent[0]?.text, "AI reply");
  assert.equal(conversationStore.turnsByKey["67890:20001"], undefined);
});

test("mentioned ranking questions use the shared verified dataset without calling AI", async () => {
  const { app, transport, aiService } = createApp({ privateEnterpriseRanking: loadPrivateEnterpriseRanking() });
  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: "腾讯在2026中国民营企业500强排名第几？" } },
  ]));
  assert.match(transport.sent[0]?.text ?? "", /第6/);
  assert.equal(aiService.calls.length, 0);
  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: "杭州有多少家民营企业500强？" } },
  ], 20002));
  assert.match(transport.sent[1]?.text ?? "", /总部城市尚未全部核验/);
  assert.equal(aiService.calls.length, 0);

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: "民营企业排名里浙江有几家？" } },
  ], 20003));
  assert.match(transport.sent[2]?.text ?? "", /浙江省共104家/);
  assert.equal(aiService.calls.length, 0);

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: "中国民营企业500强排名第一是谁？" } },
  ], 20004));
  assert.match(transport.sent[3]?.text ?? "", /第1名是京东集团/);
  assert.equal(aiService.calls.length, 0);
});

test("top-N and provincial ranking follow-ups stay deterministic without AI", async () => {
  const { app, transport, aiService } = createApp({ privateEnterpriseRanking: loadPrivateEnterpriseRanking() });

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: "#民营企业排名 列出前十名" } },
  ], 20011));
  assert.equal((transport.sent[0]?.text.match(/第\d+名 /g) ?? []).length, 10);

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: "浙江省有多少家2026民营企业500强？" } },
  ], 20012));
  assert.match(transport.sent[1]?.text ?? "", /浙江省共104家/);

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: "按省份排名呢" } },
  ], 20012));
  assert.match(transport.sent[2]?.text ?? "", /1\. 浙江省104家；2\. 江苏省90家/);

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: "排名第二的省份呢" } },
  ], 20012));
  assert.match(transport.sent[3]?.text ?? "", /排名第2的是江苏省.*90家/);
  assert.equal(aiService.calls.length, 0);
});

test("long deterministic province lists are delivered in rank-ordered batches without AI", async () => {
  const { app, transport, aiService } = createApp({ privateEnterpriseRanking: loadPrivateEnterpriseRanking() });
  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: "浙江省有哪些2026民营企业500强？" } },
  ]));

  assert.equal(transport.sent.length, 6);
  assert.match(transport.sent[0]?.text ?? "", /浙江省共104家.*1\/6/);
  assert.match(transport.sent[0]?.text ?? "", /第7名 浙江荣盛控股集团有限公司/);
  assert.match(transport.sent[5]?.text ?? "", /6\/6/);
  assert.match(transport.sent[5]?.text ?? "", /第474名 人本集团有限公司/);
  assert.equal(aiService.calls.length, 0);
});

test("named ranking requests bypass vision and never fall back to AI", async () => {
  const { app, transport, aiService } = createApp({ privateEnterpriseRanking: loadPrivateEnterpriseRanking() });

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: "2025中国民营企业500强第2名是谁？" } },
  ], 20001, 67890, 301));
  assert.match(transport.sent[0]?.text ?? "", /仅收录2026|不能用这份榜单回答其他年份/);
  assert.equal(aiService.calls.length, 0);

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: "2026中国民营企业500强前10名有哪些？" } },
    { type: "image", data: { url: "https://example.test/incidental.png", file: "incidental.png" } },
  ], 20001, 67890, 302));
  assert.match(transport.sent[1]?.text ?? "", /第1名 京东集团/);
  assert.match(transport.sent[1]?.text ?? "", /第10名 山东魏桥创业集团/);
  assert.equal(aiService.calls.length, 0);
});

test("ranking follow-ups with incidental images bypass the vision gate", async () => {
  const route: ConversationRoute = {
    sourceRowId: 302,
    sourceMessageId: "ranking-followup",
    topicId: "ranking-topic",
    branchId: "ranking-branch",
    routeReason: "same-user-similar",
    turnId: 9,
  };
  const { app, transport, aiService } = createApp({
    privateEnterpriseRanking: loadPrivateEnterpriseRanking(),
    conversationContextRepository: {
      getCausalTurnsBeforeTurn: () => [{
        groupId: "67890",
        role: "assistant",
        content: "2026中国民营企业500强：湖北省共12家（按榜单省份；2025年营收）。",
        timestamp: "2026-09-23T00:00:00.000Z",
      }],
      appendAssistantTurn: (() => ({ id: 10 })) as never,
    },
  });

  await app.handleGroupMessage(createEvent("#民营企业排名 湖北省有多少家", 20001, 67890, 303));
  transport.sent.length = 0;
  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: "那个省最多？" } },
    { type: "image", data: { url: "https://example.test/incidental-followup.png", file: "incidental-followup.png" } },
  ], 20001, 67890, 304), undefined, route);

  assert.match(transport.sent[0]?.text ?? "", /浙江省.*104家/);
  assert.equal(transport.sent.map((message) => message.text).join("\n").includes("本群未开启图片理解"), false);
  assert.equal(aiService.calls.length, 0);
});

test("ordinary questions that merely mention 2026 remain normal chat", async () => {
  const { app, transport, aiService } = createApp({ privateEnterpriseRanking: loadPrivateEnterpriseRanking() });

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: "2026年天气怎么样？" } },
  ], 20001, 67890, 303));

  assert.equal(aiService.calls.length, 1);
  assert.equal(aiService.calls[0]?.toolRuntime?.forceToolName, undefined);
  assert.equal(aiService.calls[0]?.toolRuntime, undefined);
  assert.equal(transport.sent[0]?.text, "AI reply");
});

test("ordinary questions after a ranking reply call the model without exposing the ranking tool", async () => {
  const route: ConversationRoute = {
    sourceRowId: 303,
    sourceMessageId: "ordinary-after-ranking",
    topicId: "ranking-topic",
    branchId: "ranking-branch",
    routeReason: "same-user-similar",
    turnId: 10,
  };
  const rankingHistory = [
    {
      id: 1,
      topicId: "ranking-topic",
      branchId: "ranking-branch",
      groupId: "67890",
      role: "user" as const,
      content: "浙江省有多少家2026民营企业500强？",
      createdAt: Date.parse("2026-09-23T00:00:00.000Z"),
    },
    {
      id: 2,
      topicId: "ranking-topic",
      branchId: "ranking-branch",
      groupId: "67890",
      role: "assistant" as const,
      content: "2026中国民营企业500强：浙江省共104家（按榜单省份；2025年营收）。",
      createdAt: Date.parse("2026-09-23T00:00:01.000Z"),
    },
  ];
  const { app, transport, aiService } = createApp({
    privateEnterpriseRanking: loadPrivateEnterpriseRanking(),
    conversationContextRepository: {
      getCausalTurnsBeforeTurn: () => rankingHistory as never,
      appendAssistantTurn: (() => ({ id: 11 })) as never,
    },
  });

  for (const [index, question] of [
    "南京的本科院校有哪些？",
    "金山办公是什么公司？",
    "武汉的本科院校有多少个，前十的分别是？",
    "前十名",
    "第2名是谁",
    "浙江有几家",
    "民营企业排名",
    "民营企业排名这句话是什么意思",
    "群知识库怎么设计",
    "群知识库是什么",
  ].entries()) {
    await app.handleGroupMessage(createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "text", data: { text: question } },
    ], 20001, 67890, 310 + index), undefined, { ...route, turnId: route.turnId + index });
  }

  assert.equal(aiService.calls.length, 10);
  assert.deepEqual(transport.sent.map((message) => message.text), Array(10).fill("AI reply"));
  for (const call of aiService.calls) {
    assert.equal(call.toolRuntime?.forceToolName, undefined);
    assert.equal(call.toolRuntime, undefined);
  }
});

test("runtime reloads saved source commands and FAQ queries obey SQLite group/pack boundaries", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ubot-source-runtime-"));
  const db = new SharedDb(path.join(dir, "shared.db"));
  try {
    const repository = new V3StateRepository(db);
    const bindings = new KnowledgeSourceBindingStore(repository);
    const faq = new KnowledgeBaseStore(path.join(dir, "unused.json"), repository);
    await faq.create({ groupId: "67890", title: "报销", question: "怎么报销", answer: "本群提交发票。", keywords: ["报销"] });
    await faq.create({ groupId: "67891", title: "秘密", question: "秘密规则", answer: "其他群专属信息", keywords: ["秘密"] });
    const { app, transport, aiService } = createApp({
      knowledgeSourceBindingStore: bindings, knowledgeBaseStore: faq as never,
      privateEnterpriseRanking: loadPrivateEnterpriseRanking(),
    });
    bindings.save({ source: "group_faq", groupId: "67890", command: "#本群资料" });
    bindings.save({ source: "private_enterprise_ranking", groupId: "", command: "#企业榜" });
    await app.handleGroupMessage(createEvent("#本群资料 报销"));
    assert.equal(transport.sent.at(-1)?.text, "本群提交发票。");
    await app.handleGroupMessage(createEvent("#本群资料 秘密"));
    assert.match(transport.sent.at(-1)?.text ?? "", /未找到/);
    await app.handleGroupMessage(createEvent("#企业榜 阿里排几名"));
    assert.match(transport.sent.at(-1)?.text ?? "", /阿里巴巴.*排名第2/);
    const pack = repository.getKnowledgePack("67890")!;
    repository.saveKnowledgePack({ ...pack, enabled: false });
    await app.handleGroupMessage(createEvent("#本群资料 报销"));
    assert.match(transport.sent.at(-1)?.text ?? "", /未找到/);
    assert.equal(aiService.calls.length, 0);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("knowledge commands isolate sources, preserve status access and do not fall back", async () => {
  const { app, transport, aiService, knowledgeBaseStore } = createApp({ privateEnterpriseRanking: loadPrivateEnterpriseRanking() });
  await app.handleGroupMessage(createEvent("#民营企业排名 阿里排几名"));
  assert.match(transport.sent.at(-1)?.text ?? "", /阿里巴巴.*排名第2/);
  assert.deepEqual(knowledgeBaseStore.queries, []);
  await app.handleGroupMessage(createEvent("#民营企业排名 万向排几名"));
  assert.match(transport.sent.at(-1)?.text ?? "", /多个可能/);
  await app.handleGroupMessage(createEvent("#民营企业排名 字节跳动排几名"));
  assert.match(transport.sent.at(-1)?.text ?? "", /没有在/);
  await app.handleGroupMessage(createEvent("#民营企业排名 南京的本科院校有哪些"));
  assert.match(transport.sent.at(-1)?.text ?? "", /可查询企业名次/);
  assert.deepEqual(knowledgeBaseStore.queries, []);
  await app.handleGroupMessage(createEvent("#群知识库 阿里在2026中国民营企业500强排几名"));
  assert.match(transport.sent.at(-1)?.text ?? "", /当前群知识库未找到/);
  assert.equal(knowledgeBaseStore.queries.length, 1);
  await app.handleGroupMessage(createEvent("#知识库", 99999));
  assert.match(transport.sent.at(-1)?.text ?? "", /知识库状态/);
  await app.handleGroupMessage(createEvent("#知识库", 20001));
  assert.match(transport.sent.at(-1)?.text ?? "", /没有查看/);
  assert.equal(aiService.calls.length, 0);
});

test("knowledge continuation expires and is scoped to the initiating user, group and current topic", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const groups = ["67890", "67891"].map((groupId) => ({
    groupId, currentSkillId: "assistant", allowedSkillIds: ["assistant"], switcherUserIds: [], liveChatUserIds: [],
    participationMode: "mentions_only" as const,
  }));
  const { app, transport, aiService, knowledgeBaseStore } = createApp({
    groupConfigService: new FakeGroupConfigService(groups), privateEnterpriseRanking: loadPrivateEnterpriseRanking(),
  });
  let id = 400;
  const ask = async (text: string, userId = 20001, groupId = 67890, mention = true) => {
    await app.handleGroupMessage(createEvent([
      ...(mention ? [{ type: "at" as const, data: { qq: "12345" } }] : []),
      { type: "text", data: { text } },
    ], userId, groupId, ++id));
    return transport.sent.at(-1)?.text ?? "";
  };
  await ask("#民营企业排名 湖南有几家", 20001, 67890, false);
  assert.equal(await ask("分别是哪些", 20002), "AI reply");
  assert.equal(await ask("分别是哪些", 20001, 67891), "AI reply");
  assert.match(await ask("分别是哪些"), /湖南省共10家.*1\/1/);
  assert.match(await ask("阿里排几名"), /阿里巴巴.*排名第2/);
  await ask("金山办公是什么公司");
  assert.equal(await ask("前十名"), "AI reply");

  await ask("#民营企业排名 浙江有几家");
  await ask("南京本科院校有哪些", 20001, 67890, false);
  assert.equal(await ask("分别是哪些"), "AI reply", "a passive new topic clears the chain");

  await ask("#民营企业排名 浙江有几家");
  now += 10 * 60 * 1000;
  assert.equal(await ask("分别是哪些"), "AI reply");

  await ask("#民营企业排名 湖南有几家");
  await ask("#群知识库 报销");
  assert.equal(await ask("前十名"), "AI reply", "source switching clears ranking context");
  await ask("#群知识库 报销");
  await ask("再详细点");
  assert.match(knowledgeBaseStore.queries.at(-1)?.query ?? "", /报销.*再详细点/);
  await ask("#民营企业排名 湖南有几家");
  const faqCalls = knowledgeBaseStore.queries.length;
  assert.equal(await ask("再详细点"), "AI reply", "switching back does not revive FAQ context");
  assert.equal(knowledgeBaseStore.queries.length, faqCalls);
  for (const call of aiService.calls) assert.equal(call.toolRuntime, undefined);
});

test("knowledge followups retain mention/reply requirements and cannot quote another chain", async () => {
  const route: ConversationRoute = {
    sourceRowId: 500, sourceMessageId: "500", topicId: "k", branchId: "k",
    routeReason: "new-topic", turnId: 1,
  };
  const { app, transport, aiService } = createApp({
    privateEnterpriseRanking: loadPrivateEnterpriseRanking(),
    conversationContextRepository: {
      getCausalTurnsBeforeTurn: () => [],
      appendAssistantTurn: (() => ({ id: 2 })) as never,
    },
  });
  const start = () => app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: "民营企业排名 湖南有多少家" } },
  ], 20001, 67890, 500), undefined, route);
  await start();
  const count = transport.sent.length;
  transport.messagesById["bot-k"] = {
    messageId: "bot-k", groupId: "67890", userId: "12345",
    text: "湖南省共10家。", images: [],
  };
  await app.handleGroupMessage(createEvent("分别是哪些", 20001, 67890, 501));
  assert.equal(transport.sent.length, count, "a source session does not authorize an unmentioned message");
  await start();
  await app.handleGroupMessage(createEvent([
    { type: "reply", data: { id: "bot-k" } },
    { type: "text", data: { text: "分别是哪些" } },
  ], 20001, 67890, 502), undefined, { ...route, turnId: 3 }, { allowReplyWithoutMention: true });
  assert.match(transport.sent.at(-1)?.text ?? "", /湖南省共10家/);
  await start();
  await app.handleGroupMessage(createEvent([
    { type: "reply", data: { id: "other-bot" } },
    { type: "text", data: { text: "分别是哪些" } },
  ], 20001, 67890, 503), undefined, { ...route, branchId: "other", turnId: 4 }, { allowReplyWithoutMention: true });
  assert.match(transport.sent.at(-1)?.text ?? "", /重新引用/);
  assert.equal(aiService.calls.length, 0);
});

test("#网页 routes an explicit page request to the durable publisher instead of normal chat", async () => {
  const calls: Array<{ request?: string; id?: string }> = [];
  const publisher = {
    async enqueue(input: { groupId: string; creatorUserId: string; sourceMessageId: string; request?: string }) {
      calls.push({ request: input.request });
      return {
        created: true,
        page: {
          id: "A".repeat(43),
          groupId: input.groupId,
          creatorUserId: input.creatorUserId,
          sourceMessageId: input.sourceMessageId,
          title: "网页预览",
          previewUrl: "https://preview.9958.uk/p/test/",
          status: "pending" as const,
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 1_000).toISOString(),
        },
      };
    },
    async processNext(input: { id?: string; request?: string; generate: (request: string, signal?: AbortSignal) => Promise<unknown> }) {
      calls.push({ id: input.id, request: input.request });
      await input.generate(input.request ?? "", undefined);
      return { status: "published" as const };
    },
    async cleanup() { return { expired: 0, temp: 0, orphans: 0 }; },
  };
  const { app, aiService, transport } = createApp({ htmlPreviewService: publisher });

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#网页 做一个待办清单" } }]));

  assert.deepEqual(calls.map((call) => call.request), ["做一个待办清单", "做一个待办清单"]);
  assert.equal(aiService.calls.length, 0);
  assert.equal(transport.sent.length, 0);
});

test("#画图 queues the generated file without invoking conversational AI", async () => {
  const prompts: string[] = [];
  const imageGenerationService: ImageGenerationRuntime = {
    async generate(input) {
      prompts.push(input.prompt);
      await input.onStarted?.();
      return {
        filePath: "D:\\managed\\generated.png",
        modelId: "image-primary",
        model: "gpt-image-test",
        fallbackUsed: false,
        mimeType: "image/png",
        byteLength: 123,
      };
    },
    async discard() {},
    async cleanup() { return 0; },
  };
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "assistant",
    allowedSkillIds: ["assistant"],
    switcherUserIds: [],
    liveChatUserIds: [],
    imageGenerationEnabled: true,
  }], ["20001"]);
  const { app, transport, aiService } = createApp({ groupConfigService, imageGenerationService });

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#生图  海边灯塔" } }]));

  assert.deepEqual(prompts, ["海边灯塔"]);
  assert.deepEqual(transport.generatedImages, [{ groupId: "67890", imagePath: "D:\\managed\\generated.png" }]);
  assert.equal(aiService.calls.length, 0);
  assert.deepEqual(transport.sent.map((item) => item.text), []);
});

test("a Worker-owned image command persists one request, forwards its upstream key, and never resubmits a replay", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ubot-image-request-bot-"));
  const db = new SharedDb(path.join(root, "shared.db"));
  const stagedRoot = path.join(root, "generated-images");
  const archiveRoot = path.join(root, "generated-image-previews");
  const stagedFile = path.join(stagedRoot, "worker-owned.png");
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAEAQH/cetH5QAAAABJRU5ErkJggg==",
    "base64",
  );
  await mkdir(stagedRoot, { recursive: true });
  await writeFile(stagedFile, png, { mode: 0o600 });
  t.after(async () => {
    db.close();
    await rm(root, { recursive: true, force: true });
  });

  const sourceMessageId = "9001";
  const now = Date.now();
  const sourceRowId = db.insertMessage({
    groupId: "67890",
    userId: "20001",
    selfId: "12345",
    msgId: sourceMessageId,
    msgTime: now,
    text: "#生图 河畔灯塔",
    imagesJson: "[]",
    hasAtBot: false,
    isBotMsg: false,
    createdAt: now,
  });
  assert.ok(sourceRowId > 0);

  const repository = new ImageRequestRepository(db);
  const archive = new ImagePreviewArchiveService({
    sharedDb: db,
    rootDir: archiveRoot,
    stagedRoot,
  });
  const generationInputs: Array<Parameters<ImageGenerationRuntime["generate"]>[0]> = [];
  const imageGenerationService: ImageGenerationRuntime = {
    async generate(input) {
      generationInputs.push(input);
      await input.onStarted?.();
      return {
        filePath: stagedFile,
        modelId: "image-primary",
        model: "gpt-image-test",
        fallbackUsed: false,
        mimeType: "image/png",
        byteLength: png.byteLength,
        outputSize: "1024x1024",
      };
    },
    async discard() {},
    async cleanup() { return 0; },
  };
  const workerTransport = new WorkerTransport(db);
  const { app } = createApp({
    messageTransport: workerTransport,
    imageGenerationService,
    imagePreviewArchiveService: archive,
    imageRequestRepository: repository,
  });
  t.after(() => app.stop());

  const event = createEvent("#生图 河畔灯塔", 20001, 67890, Number(sourceMessageId));
  await app.handleGroupMessage(event, undefined, undefined, { imageRequestSourceRowId: sourceRowId });
  await app.handleGroupMessage(event, undefined, undefined, { imageRequestSourceRowId: sourceRowId });

  assert.equal(generationInputs.length, 1);
  const request = repository.getSafeBySource("67890", sourceMessageId);
  assert.ok(request);
  assert.match(request.id, /^imgreq_[a-f0-9-]{36}$/);
  const internalRequest = repository.get(request.id);
  assert.ok(internalRequest);
  assert.equal(generationInputs[0]?.requestId, internalRequest.upstreamRequestKey);
  assert.notEqual(generationInputs[0]?.requestId, internalRequest.id);
  assert.deepEqual(
    {
      requestKind: request.requestKind,
      triggerSource: request.triggerSource,
      status: request.status,
      sourceRowId: request.sourceRowId,
      outputSize: request.outputSize,
    },
    {
      requestKind: "generation",
      triggerSource: "command",
      status: "queued",
      sourceRowId,
      outputSize: "1024x1024",
    },
  );
  assert.ok(request.imagePreviewId);
  assert.ok(request.outboxId);

  const generatedOutbox = db.db.prepare(
    "SELECT id, kind, status, image_preview_id FROM outbox WHERE id = ?",
  ).get(request.outboxId) as {
    id: number;
    kind: string;
    status: string;
    image_preview_id: string | null;
  };
  assert.deepEqual({ ...generatedOutbox }, {
    id: request.outboxId,
    kind: "generated_image",
    status: "pending",
    image_preview_id: request.imagePreviewId,
  });
  const generatedOutboxCount = db.db.prepare(
    "SELECT COUNT(*) AS count FROM outbox WHERE kind = 'generated_image'",
  ).get() as { count: number };
  assert.equal(generatedOutboxCount.count, 1);
  const preview = await archive.get(request.imagePreviewId);
  assert.equal(preview?.requestStatus, "queued");
});

test("a Worker replay quarantines ambiguous image requests without resubmitting and removes an unqueued staged file", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ubot-image-request-replay-"));
  const db = new SharedDb(path.join(root, "shared.db"));
  const stagedRoot = path.join(root, "generated-images");
  const stagedFile = path.join(stagedRoot, "unqueued.png");
  await mkdir(stagedRoot, { recursive: true });
  await writeFile(stagedFile, "staged", { mode: 0o600 });
  t.after(async () => {
    db.close();
    await rm(root, { recursive: true, force: true });
  });

  const repository = new ImageRequestRepository(db);
  const generatedInputs: Array<Parameters<ImageGenerationRuntime["generate"]>[0]> = [];
  const discardedPaths: string[] = [];
  const imageGenerationService: ImageGenerationRuntime = {
    async generate(input) {
      generatedInputs.push(input);
      throw new Error("a replayed image request must not reach the model");
    },
    async discard(filePath) {
      discardedPaths.push(filePath);
      await rm(filePath, { force: true });
    },
    async cleanup() { return 0; },
  };
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "assistant",
    allowedSkillIds: ["assistant"],
    switcherUserIds: [],
    liveChatUserIds: [],
    imageGenerationEnabled: true,
  }], ["20001"]);
  const { app } = createApp({ groupConfigService, imageGenerationService, imageRequestRepository: repository });
  t.after(() => app.stop());

  const rows = [
    { messageId: "9101", state: "accepted" as const },
    { messageId: "9102", state: "submitting" as const },
    { messageId: "9103", state: "generated" as const },
  ];
  for (const { messageId, state } of rows) {
    const sourceRowId = db.insertMessage({
      groupId: "67890",
      userId: "20001",
      selfId: "12345",
      msgId: messageId,
      msgTime: Date.now(),
      text: "#生图 河畔灯塔",
      imagesJson: "[]",
      hasAtBot: false,
      isBotMsg: false,
      createdAt: Date.now(),
    });
    const request = repository.claim({
      groupId: "67890",
      sourceMessageId: messageId,
      sourceRowId,
      creatorUserId: "20001",
      requestKind: "generation",
      triggerSource: "command",
    }).request;
    if (state !== "accepted") {
      assert.ok(repository.beginSubmission(request.id));
    }
    if (state === "generated") {
      assert.ok(repository.recordGenerated({
        id: request.id,
        stagedFilePath: stagedFile,
        modelId: "image-primary",
        model: "gpt-image-test",
        fallbackUsed: false,
        mimeType: "image/png",
        byteSize: 6,
        outputSize: "1024x1024",
      }));
    }

    await app.handleGroupMessage(
      createEvent("#生图 河畔灯塔", 20001, 67890, Number(messageId)),
      undefined,
      undefined,
      { imageRequestSourceRowId: sourceRowId },
    );
    assert.equal(repository.get(request.id)?.status, "outcome_unknown", `${state} replay should be quarantined`);
  }

  assert.equal(generatedInputs.length, 0);
  assert.deepEqual(discardedPaths, [stagedFile]);
  await assert.rejects(() => access(stagedFile), { code: "ENOENT" });
});

test("a Worker-owned uncertain upstream failure is quarantined without a replay submission", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ubot-image-request-unknown-"));
  const db = new SharedDb(path.join(root, "shared.db"));
  t.after(async () => {
    db.close();
    await rm(root, { recursive: true, force: true });
  });

  const sourceRowId = db.insertMessage({
    groupId: "67890", userId: "20001", selfId: "12345", msgId: "9201", msgTime: Date.now(),
    text: "#生图 山间湖泊", imagesJson: "[]", hasAtBot: false, isBotMsg: false, createdAt: Date.now(),
  });
  const repository = new ImageRequestRepository(db);
  let submissions = 0;
  const imageGenerationService: ImageGenerationRuntime = {
    async generate(input) {
      submissions += 1;
      await input.onStarted?.();
      throw new ImageGenerationError("upstream_unavailable", "gateway_result_unknown");
    },
    async discard() {},
    async cleanup() { return 0; },
  };
  const { app } = createApp({ imageGenerationService, imageRequestRepository: repository });
  t.after(() => app.stop());

  const event = createEvent("#生图 山间湖泊", 20001, 67890, 9201);
  await app.handleGroupMessage(event, undefined, undefined, { imageRequestSourceRowId: sourceRowId });
  await app.handleGroupMessage(event, undefined, undefined, { imageRequestSourceRowId: sourceRowId });

  assert.equal(submissions, 1);
  const request = repository.getSafeBySource("67890", "9201");
  assert.equal(request?.status, "outcome_unknown");
  assert.equal(request?.errorCode, "upstream_unavailable");
});

test("a Worker-owned exhausted rate limit is recorded as a known failure", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ubot-image-request-rate-limit-"));
  const db = new SharedDb(path.join(root, "shared.db"));
  t.after(async () => {
    db.close();
    await rm(root, { recursive: true, force: true });
  });

  const sourceRowId = db.insertMessage({
    groupId: "67890", userId: "20001", selfId: "12345", msgId: "9202", msgTime: Date.now(),
    text: "#生图 山间湖泊", imagesJson: "[]", hasAtBot: false, isBotMsg: false, createdAt: Date.now(),
  });
  const repository = new ImageRequestRepository(db);
  const imageGenerationService: ImageGenerationRuntime = {
    async generate(input) {
      await input.onStarted?.();
      throw new ImageGenerationError("upstream_unavailable", "rate_limited", undefined, { failureKind: "rate_limit" });
    },
    async discard() {},
    async cleanup() { return 0; },
  };
  const { app } = createApp({ imageGenerationService, imageRequestRepository: repository });
  t.after(() => app.stop());

  await app.handleGroupMessage(
    createEvent("#生图 山间湖泊", 20001, 67890, 9202),
    undefined,
    undefined,
    { imageRequestSourceRowId: sourceRowId },
  );

  const request = repository.getSafeBySource("67890", "9202");
  assert.equal(request?.status, "failed");
  assert.equal(request?.errorCode, "upstream_rate_limit");
});

test("a Worker-owned confirmed upstream diagnostic records a failed request", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ubot-image-request-confirmed-failure-"));
  const db = new SharedDb(path.join(root, "shared.db"));
  t.after(async () => {
    db.close();
    await rm(root, { recursive: true, force: true });
  });

  const cases = [
    { messageId: "9203", failureKind: "auth" as const, expectedErrorCode: "upstream_rejected" },
    { messageId: "9204", failureKind: "content_blocked" as const, expectedErrorCode: "content_blocked" },
    { messageId: "9205", failureKind: "format_error" as const, expectedErrorCode: "invalid_image_response" },
  ];

  for (const { messageId, failureKind, expectedErrorCode } of cases) {
    const sourceRowId = db.insertMessage({
      groupId: "67890", userId: "20001", selfId: "12345", msgId: messageId, msgTime: Date.now(),
      text: "#生图 山间湖泊", imagesJson: "[]", hasAtBot: false, isBotMsg: false, createdAt: Date.now(),
    });
    const repository = new ImageRequestRepository(db);
    const imageGenerationService: ImageGenerationRuntime = {
      async generate(input) {
        await input.onStarted?.();
        throw new ImageGenerationError("upstream_unavailable", "confirmed_upstream_failure", undefined, { failureKind });
      },
      async discard() {},
      async cleanup() { return 0; },
    };
    const { app } = createApp({ imageGenerationService, imageRequestRepository: repository });
    t.after(() => app.stop());

    await app.handleGroupMessage(
      createEvent("#生图 山间湖泊", 20001, 67890, Number(messageId)),
      undefined,
      undefined,
      { imageRequestSourceRowId: sourceRowId },
    );

    const request = repository.getSafeBySource("67890", messageId);
    assert.equal(request?.status, "failed", `${failureKind} must not be quarantined as an unknown result`);
    assert.equal(request?.errorCode, expectedErrorCode);
  }
});

test("a Worker-owned image archive is discarded when its generated-image Outbox link fails", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ubot-image-request-outbox-failure-"));
  const db = new SharedDb(path.join(root, "shared.db"));
  const stagedRoot = path.join(root, "generated-images");
  const archiveRoot = path.join(root, "generated-image-previews");
  const stagedFile = path.join(stagedRoot, "outbox-failure.png");
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAEAQH/cetH5QAAAABJRU5ErkJggg==",
    "base64",
  );
  await mkdir(stagedRoot, { recursive: true });
  await writeFile(stagedFile, png, { mode: 0o600 });
  t.after(async () => {
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  const sourceRowId = db.insertMessage({
    groupId: "67890", userId: "20001", selfId: "12345", msgId: "9051", msgTime: Date.now(),
    text: "#生图 山间小屋", imagesJson: "[]", hasAtBot: false, isBotMsg: false, createdAt: Date.now(),
  });
  const repository = new ImageRequestRepository(db);
  const archive = new ImagePreviewArchiveService({
    sharedDb: db,
    rootDir: archiveRoot,
    stagedRoot,
  });
  const runtime: ImageGenerationRuntime = {
    async generate(input) {
      await input.onStarted?.();
      return {
        filePath: stagedFile, modelId: "image-primary", model: "gpt-image-test", fallbackUsed: false,
        mimeType: "image/png", byteLength: png.byteLength, outputSize: "1024x1024",
      };
    },
    async discard(filePath) { await rm(filePath, { force: true }); },
    async cleanup() { return 0; },
  };
  const transport = new WorkerTransport(db);
  const originalSend = transport.sendGeneratedGroupImage.bind(transport);
  transport.sendGeneratedGroupImage = async () => {
    throw new Error("simulated_outbox_link_failure");
  };
  const { app } = createApp({
    messageTransport: transport,
    imageGenerationService: runtime,
    imagePreviewArchiveService: archive,
    imageRequestRepository: repository,
  });
  t.after(() => app.stop());

  await app.handleGroupMessage(
    createEvent("#生图 山间小屋", 20001, 67890, 9051),
    undefined,
    undefined,
    { imageRequestSourceRowId: sourceRowId },
  );
  transport.sendGeneratedGroupImage = originalSend;

  const request = repository.getSafeBySource("67890", "9051");
  assert.deepEqual({ status: request?.status, errorCode: request?.errorCode }, {
    status: "failed",
    errorCode: "delivery_not_queued",
  });
  assert.equal((db.db.prepare("SELECT COUNT(*) AS count FROM outbox WHERE kind = 'generated_image'").get() as { count: number }).count, 0);
  const preview = db.db.prepare(
    "SELECT status, publication_state, prompt FROM image_previews WHERE group_id = ? AND source_message_id = ?",
  ).get("67890", "9051") as { status: string; publication_state: string; prompt: string | null };
  assert.deepEqual({ ...preview }, { status: "deleted", publication_state: "pending", prompt: null });
  const archiveFileCount = (await readdir(archiveRoot)).filter(name => /\.(?:png|jpg|webp)$/u.test(name)).length;
  assert.equal(archiveFileCount, 0);
  await assert.rejects(() => access(stagedFile), { code: "ENOENT" });
});

test("#画图 archives the validated request before handing the image to QQ", async () => {
  const calls: string[] = [];
  const archived: ImagePreviewArchiveInput[] = [];
  const transport = new FakeTransport();
  const sendGeneratedGroupImage = transport.sendGeneratedGroupImage.bind(transport);
  transport.sendGeneratedGroupImage = async (groupId, imagePath) => {
    calls.push("qq_delivery");
    return sendGeneratedGroupImage(groupId, imagePath);
  };
  const imageGenerationService: ImageGenerationRuntime = {
    async generate(input) {
      calls.push("generation");
      await input.onStarted?.();
      return {
        filePath: "D:\\managed\\generated.png",
        modelId: "image-fallback",
        model: "gpt-image-test",
        fallbackUsed: true,
        mimeType: "image/png",
        byteLength: 123,
      };
    },
    async discard() {},
    async cleanup() { return 0; },
  };
  const imagePreviewArchiveService: Pick<ImagePreviewArchiveService, "archive" | "cleanup"> = {
    async archive(input) {
      calls.push("archive");
      archived.push({ ...input });
      return {} as never;
    },
    async cleanup() { return { expired: 0, temp: 0, orphans: 0 }; },
  };
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "assistant",
    allowedSkillIds: ["assistant"],
    switcherUserIds: [],
    liveChatUserIds: [],
  }], ["20001"]);
  const { app } = createApp({
    transport,
    groupConfigService,
    imageGenerationService,
    imagePreviewArchiveService,
  });

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#生图  海边\n灯塔  " } }], 20001, 67890, 731));

  assert.deepEqual(calls, ["generation", "archive", "qq_delivery"]);
  assert.deepEqual(archived, [{
    groupId: "67890",
    creatorUserId: "20001",
    sourceMessageId: "731",
    prompt: "海边 灯塔",
    operation: "generation",
    referenceCount: 0,
    parentIds: [],
    outputSize: "1024x1024",
    filePath: "D:\\managed\\generated.png",
    modelId: "image-fallback",
    model: "gpt-image-test",
    fallbackUsed: true,
    mimeType: "image/png",
    byteSize: 123,
  }]);
});

test("a private image archive failure does not block QQ delivery or log the prompt", async t => {
  const warnings: string[] = [];
  t.mock.method(console, "warn", (line: string) => warnings.push(line));
  let archiveCalls = 0;
  const imageGenerationService: ImageGenerationRuntime = {
    async generate(input) {
      await input.onStarted?.();
      return {
        filePath: "D:\\managed\\generated.png",
        modelId: "image-primary",
        model: "gpt-image-test",
        fallbackUsed: false,
        mimeType: "image/webp",
        byteLength: 456,
      };
    },
    async discard() { throw new Error("delivery must own the staged file"); },
    async cleanup() { return 0; },
  };
  const imagePreviewArchiveService: Pick<ImagePreviewArchiveService, "archive" | "cleanup"> = {
    async archive() {
      archiveCalls += 1;
      throw new Error("archive storage unavailable");
    },
    async cleanup() { return { expired: 0, temp: 0, orphans: 0 }; },
  };
  const { app, transport } = createApp({ imageGenerationService, imagePreviewArchiveService });

  await app.handleGroupMessage(createEvent("#画图 只应发送到模型的私密提示词", 20001, 67890, 732));

  assert.equal(archiveCalls, 1);
  assert.deepEqual(transport.generatedImages, [{ groupId: "67890", imagePath: "D:\\managed\\generated.png" }]);
  assert.deepEqual(transport.sent.map((message) => message.text), []);
  assert.match(warnings.join("\n"), /Private generated-image archive failed/);
  assert.doesNotMatch(warnings.join("\n"), /只应发送到模型的私密提示词/);
});

test("private image preview archive cleanup is part of BotApplication maintenance", async () => {
  let cleanupCalls = 0;
  const imagePreviewArchiveService: Pick<ImagePreviewArchiveService, "archive" | "cleanup"> = {
    async archive() { return {} as never; },
    async cleanup() {
      cleanupCalls += 1;
      return { expired: 1, temp: 0, orphans: 2 };
    },
  };
  const { app } = createApp({ imagePreviewArchiveService });

  await (app as unknown as {
    runImagePreviewCleanupTick(): Promise<void>;
  }).runImagePreviewCleanupTick();

  assert.equal(cleanupCalls, 1);
  await app.stop();
});

test("#画图 explains missing prompts and ignores the retired per-group switch", async () => {
  let calls = 0;
  const imageGenerationService: ImageGenerationRuntime = {
    async generate(input) {
      calls += 1;
      await input.onStarted?.();
      return {
        filePath: "D:\\managed\\generated.png",
        modelId: "image-primary",
        model: "gpt-image-test",
        fallbackUsed: false,
        mimeType: "image/png",
        byteLength: 123,
      };
    },
    async discard() {},
    async cleanup() { return 0; },
  };
  const enabledGroups = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "assistant",
    allowedSkillIds: ["assistant"],
    switcherUserIds: [],
    liveChatUserIds: [],
    imageGenerationEnabled: false,
  }], ["20001"]);
  const enabled = createApp({ groupConfigService: enabledGroups, imageGenerationService });
  await enabled.app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#画图" } }]));
  assert.match(enabled.transport.sent[0]?.text ?? "", /想生成什么画面/);
  await enabled.app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#画图 海边灯塔" } }]));
  assert.equal(calls, 1);
  assert.equal(enabled.transport.sent.length, 1);
  assert.equal(enabled.transport.generatedImages.length, 1);
});

test("V3 image generation is available to members and administrators by default", async () => {
  let calls = 0;
  const imageGenerationService: ImageGenerationRuntime = {
    async generate(input) {
      calls += 1;
      await input.onStarted?.();
      return {
        filePath: "D:\\managed\\generated.png",
        modelId: "image-primary",
        model: "gpt-image-test",
        fallbackUsed: false,
        mimeType: "image/png",
        byteLength: 123,
      };
    },
    async discard() {},
    async cleanup() { return 0; },
  };
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "huixian",
    allowedSkillIds: ["huixian"],
    switcherUserIds: [],
    liveChatUserIds: [],
    imageGenerationEnabled: false,
  }], [], true);
  const { app, transport } = createApp({
    groupConfigService,
    imageGenerationService,
    qqAdminAuthorization: {
      resolve(qqUserId) {
        if (qqUserId === "20001") return { accountId: "super", username: "root", role: "super_admin", qqUserId };
        if (qqUserId === "20002") return { accountId: "group", username: "operator", role: "group_admin", qqUserId };
        return undefined;
      },
    },
  });

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#画图 普通成员" } }], 20003));
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#生图 群管理员" } }], 20002));
  assert.equal(calls, 2);
  assert.equal(transport.sent.length, 0);
  assert.equal(transport.generatedImages.length, 2);

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#画图 超级管理员" } }], 20001));
  assert.equal(calls, 3);
  assert.deepEqual(transport.sent.map((item) => item.text), []);
  assert.equal(transport.generatedImages.length, 3);
});

test("#画图 reports the exact Unicode prompt overage before starting generation", async () => {
  let calls = 0;
  const imageGenerationService: ImageGenerationRuntime = {
    async generate() { calls += 1; throw new Error("must not run"); },
    async discard() {},
    async cleanup() { return 0; },
  };
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "assistant",
    allowedSkillIds: ["assistant"],
    switcherUserIds: [],
    liveChatUserIds: [],
  }], ["20001"]);
  const { app, transport } = createApp({ groupConfigService, imageGenerationService });
  await app.handleGroupMessage(createEvent([{
    type: "text",
    data: { text: `#画图 ${"😀".repeat(5_001)}` },
  }]));
  assert.equal(calls, 0);
  assert.equal(transport.sent[0]?.text, "提示词当前 5001 字，最多 5000 字，请删减 1 字");
});

test("image generation help is visible to all members by default", async () => {
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "assistant",
    allowedSkillIds: ["assistant"],
    switcherUserIds: [],
    liveChatUserIds: [],
  }], ["20001"]);
  const { app, transport } = createApp({ groupConfigService });
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#功能" } }], 20002));
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#功能 画图" } }], 20002));
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#功能 画图" } }], 20001));
  assert.match(transport.sent[0]?.text ?? "", /画图|#画图|#生图/);
  assert.match(transport.sent[1]?.text ?? "", /画图|生图/);
  assert.match(transport.sent[2]?.text ?? "", /画图|生图/);
  assert.match(transport.sent[2]?.text ?? "", /最多 5000 字/);
});

test("image failures distinguish moderation from temporary outages and log diagnostic fields", async t => {
  const warnings: string[] = [];
  t.mock.method(console, "warn", (line: string) => warnings.push(line));
  for (const code of ["content_blocked", "upstream_unavailable"] as const) {
    const { app, transport } = createApp({ imageGenerationService: {
      async generate(input) {
        await input.onStarted?.();
        throw new ImageGenerationError(code, code, undefined, {
          modelId: "primary", model: "image-model", statusCode: code === "content_blocked" ? 400 : 503,
          upstreamCode: code === "content_blocked" ? "moderation_blocked" : "server_error",
          moderationStage: code === "content_blocked" ? "output" : undefined,
          requestId: "diagnostic-request-id",
        });
      },
      async discard() {},
      async cleanup() { return 0; },
    } });
    t.after(() => app.stop());
    await app.handleGroupMessage(createEvent("#生图 private prompt"));
    assert.deepEqual(transport.sent.map(message => message.text), [
      code === "content_blocked" ? "本次图片未通过上游内容审核，请调整描述后重试" : "图片生成失败，请稍后再试",
    ]);
    assert.equal(transport.generatedImages.length, 0);
  }
  const log = warnings.find(line => line.includes('"upstreamCode":"moderation_blocked"')) ?? "";
  assert.match(log, /"modelId":"primary"/);
  assert.match(log, /"statusCode":400/);
  assert.match(log, /"moderationStage":"output"/);
  assert.match(log, /"requestId":"diagnostic-request-id"/);
  assert.doesNotMatch(warnings.join("\n"), /private prompt/);
});

test("HTML preview sticks to the silent ds fallback after a transient GPT failure", async () => {
  const primary = new FakeAiService(
    async () => ({ text: "unused", model: "primary", skillId: "assistant" }),
    undefined,
    async () => { throw Object.assign(new Error("service unavailable"), { status: 503 }); },
  );
  const fallbackCalls: string[] = [];
  const fallback = {
    async generateStaticHtml(args: { request: string }) {
      fallbackCalls.push(args.request);
      return { text: '{"title":"鹈鹕","html":"<!doctype html><html><head><title>鹈鹕</title></head><body><main>ok</main></body></html>"}', model: "deepseek" };
    },
  };
  const publisher = {
    async enqueue(input: { groupId: string; creatorUserId: string; sourceMessageId: string }) {
      return { created: true, page: { id: "F".repeat(43), groupId: input.groupId, creatorUserId: input.creatorUserId, sourceMessageId: input.sourceMessageId, title: "网页预览", previewUrl: "https://preview.9958.uk/p/test/", status: "pending" as const, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 1_000).toISOString() } };
    },
    async processNext(input: { request?: string; generate: (request: string) => Promise<unknown> }) {
      await input.generate(input.request ?? "");
      await input.generate(`${input.request ?? ""} repair`);
      return { status: "published" as const };
    },
    async cleanup() { return { expired: 0, temp: 0, orphans: 0 }; },
  };
  const { app, transport } = createApp({
    aiService: primary,
    htmlPreviewService: publisher,
    htmlPreviewFallbackRoute: { mode: "ds", label: "ds", service: fallback },
  });

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#网页 SVG 鹈鹕骑自行车" } }]));

  assert.equal(primary.staticHtmlCalls.length, 1);
  assert.deepEqual(fallbackCalls, ["SVG 鹈鹕骑自行车", "SVG 鹈鹕骑自行车 repair"]);
  assert.equal(transport.sent.length, 0, "a successful silent fallback must not add a group notice");
});

test("HTML preview switches to the silent ds fallback after primary output truncation", async () => {
  const primary = new FakeAiService(
    async () => ({ text: "unused", model: "primary", skillId: "assistant" }),
    undefined,
    async () => { throw new StaticHtmlOutputTruncatedError("gemini", "length", 16_380, 48_000); },
  );
  const fallbackCalls: string[] = [];
  const fallback = {
    async generateStaticHtml(args: { request: string }) {
      fallbackCalls.push(args.request);
      return { text: '{"title":"凤凰","html":"<!doctype html><html><body>ok</body></html>"}', model: "deepseek" };
    },
  };
  const publisher = {
    async enqueue(input: { groupId: string; creatorUserId: string; sourceMessageId: string }) {
      return { created: true, page: { id: "T".repeat(43), groupId: input.groupId, creatorUserId: input.creatorUserId, sourceMessageId: input.sourceMessageId, title: "网页预览", previewUrl: "https://preview.9958.uk/p/test/", status: "pending" as const, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 1_000).toISOString() } };
    },
    async processNext(input: { request?: string; generate: (request: string) => Promise<unknown> }) {
      await input.generate(input.request ?? "");
      await input.generate(`${input.request ?? ""} repair`);
      return { status: "published" as const };
    },
    async cleanup() { return { expired: 0, temp: 0, orphans: 0 }; },
  };
  const { app, transport } = createApp({
    aiService: primary,
    htmlPreviewService: publisher,
    htmlPreviewFallbackRoute: { mode: "ds", label: "ds", service: fallback },
  });

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#网页 SVG 凤凰骑独轮车" } }]));

  assert.equal(primary.staticHtmlCalls.length, 1);
  assert.deepEqual(fallbackCalls, ["SVG 凤凰骑独轮车", "SVG 凤凰骑独轮车 repair"]);
  assert.equal(transport.sent.length, 0);
});

test("HTML preview reports a dedicated error when primary and fallback outputs are truncated", async () => {
  const primary = new FakeAiService(
    async () => ({ text: "unused", model: "primary", skillId: "assistant" }),
    undefined,
    async () => { throw new StaticHtmlOutputTruncatedError("gemini", "length", 16_380, 48_000); },
  );
  let observedErrorCode = "";
  const publisher = {
    async enqueue(input: { groupId: string; creatorUserId: string; sourceMessageId: string }) {
      return { created: true, page: { id: "U".repeat(43), groupId: input.groupId, creatorUserId: input.creatorUserId, sourceMessageId: input.sourceMessageId, title: "网页预览", previewUrl: "https://preview.9958.uk/p/test/", status: "pending" as const, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 1_000).toISOString() } };
    },
    async processNext(input: { request?: string; generate: (request: string) => Promise<unknown> }) {
      try {
        await input.generate(input.request ?? "");
      } catch (error) {
        observedErrorCode = error instanceof HtmlPreviewError ? error.code : "unknown";
      }
      return { status: "failed" as const, errorCode: observedErrorCode };
    },
    async cleanup() { return { expired: 0, temp: 0, orphans: 0 }; },
  };
  const { app } = createApp({
    aiService: primary,
    htmlPreviewService: publisher,
    htmlPreviewFallbackRoute: {
      mode: "ds",
      label: "ds",
      service: { async generateStaticHtml() { throw new StaticHtmlOutputTruncatedError("deepseek", "max_tokens", 16_380, 47_000); } },
    },
  });

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#网页 超复杂 SVG 动画" } }]));

  assert.equal(observedErrorCode, "html_preview_output_truncated");
});

test("HTML preview does not switch providers for a non-retryable client error", async () => {
  const primary = new FakeAiService(
    async () => ({ text: "unused", model: "primary", skillId: "assistant" }),
    undefined,
    async () => { throw Object.assign(new Error("invalid request"), { status: 400 }); },
  );
  let fallbackCalls = 0;
  const publisher = {
    async enqueue(input: { groupId: string; creatorUserId: string; sourceMessageId: string }) {
      return { created: true, page: { id: "G".repeat(43), groupId: input.groupId, creatorUserId: input.creatorUserId, sourceMessageId: input.sourceMessageId, title: "网页预览", previewUrl: "https://preview.9958.uk/p/test/", status: "pending" as const, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 1_000).toISOString() } };
    },
    async processNext(input: { request?: string; generate: (request: string) => Promise<unknown> }) {
      await input.generate(input.request ?? "");
      return { status: "published" as const };
    },
    async cleanup() { return { expired: 0, temp: 0, orphans: 0 }; },
  };
  const { app } = createApp({
    aiService: primary,
    htmlPreviewService: publisher,
    htmlPreviewFallbackRoute: {
      mode: "ds",
      label: "ds",
      service: { async generateStaticHtml() { fallbackCalls += 1; return { text: "", model: "ds" }; } },
    },
  });

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#网页 非法请求" } }]));

  assert.equal(primary.staticHtmlCalls.length, 1);
  assert.equal(fallbackCalls, 0);
});

test("HTML preview maps exhausted primary and fallback providers to provider unavailable", async () => {
  const primary = new FakeAiService(
    async () => ({ text: "unused", model: "primary", skillId: "assistant" }),
    undefined,
    async () => { throw Object.assign(new Error("pool=0"), { status: 503 }); },
  );
  let observedErrorCode = "";
  const publisher = {
    async enqueue(input: { groupId: string; creatorUserId: string; sourceMessageId: string }) {
      return { created: true, page: { id: "H".repeat(43), groupId: input.groupId, creatorUserId: input.creatorUserId, sourceMessageId: input.sourceMessageId, title: "网页预览", previewUrl: "https://preview.9958.uk/p/test/", status: "pending" as const, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 1_000).toISOString() } };
    },
    async processNext(input: { request?: string; generate: (request: string) => Promise<unknown> }) {
      try {
        await input.generate(input.request ?? "");
      } catch (error) {
        observedErrorCode = error instanceof HtmlPreviewError ? error.code : "unknown";
      }
      return { status: "failed" as const, errorCode: observedErrorCode };
    },
    async cleanup() { return { expired: 0, temp: 0, orphans: 0 }; },
  };
  const { app } = createApp({
    aiService: primary,
    htmlPreviewService: publisher,
    htmlPreviewFallbackRoute: {
      mode: "ds",
      label: "ds",
      service: { async generateStaticHtml() { throw Object.assign(new Error("upstream unavailable"), { status: 503 }); } },
    },
  });

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#网页 鹈鹕动画" } }]));

  assert.equal(observedErrorCode, "html_preview_provider_unavailable");
});

test("natural page generation requires an @ and explicit creation wording", async () => {
  const requests: string[] = [];
  const publisher = {
    async enqueue(input: { request?: string; groupId: string; creatorUserId: string; sourceMessageId: string }) {
      requests.push(input.request ?? "");
      return {
        created: true,
        page: {
          id: "B".repeat(43), groupId: input.groupId, creatorUserId: input.creatorUserId, sourceMessageId: input.sourceMessageId,
          title: "网页预览", previewUrl: "https://preview.9958.uk/p/test/", status: "pending" as const,
          createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 1_000).toISOString(),
        },
      };
    },
    async processNext() { return { status: "published" as const }; },
    async cleanup() { return { expired: 0, temp: 0, orphans: 0 }; },
  };
  const { app, aiService } = createApp({ htmlPreviewService: publisher });

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "生成一个网页做展示" } }]));
  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: "生成一个网页做展示" } },
  ], 20001, 67890, 22));

  assert.deepEqual(requests, ["生成一个网页做展示"]);
  assert.equal(aiService.calls.length, 0, "explicit page generation must not fall through to normal chat");
});
test("verified reply anchors continue mentions-only conversations without an @", async () => {
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "assistant",
    allowedSkillIds: ["assistant"],
    switcherUserIds: ["99999"],
    liveChatUserIds: [],
    participationMode: "mentions_only",
  }]);
  const { app, transport, aiService } = createApp({ groupConfigService });
  transport.messagesById["9001"] = {
    messageId: "9001", groupId: "67890", userId: "12345",
    text: "前一条会仙回复", images: [],
  };
  const replyEvent = createEvent([
    { type: "reply", data: { id: "9001" } },
    { type: "text", data: { text: "why?" } },
  ], 20001, 67890, 2);

  assert.equal(
    await app.shouldRouteConversation("67890", "why?", false, { replyToBot: false }),
    false,
    "an arbitrary group-member quote must not authorize a reply",
  );
  assert.equal(
    await app.shouldRouteConversation("67890", "why?", false, { replyToBot: true }),
    true,
    "a verified bot receipt must be allowed even in mentions-only mode",
  );

  await app.handleGroupMessage(replyEvent);
  assert.equal(aiService.calls.length, 0);
  assert.equal(transport.sent.length, 0);

  await app.handleGroupMessage(replyEvent, undefined, undefined, { allowReplyWithoutMention: true });
  assert.equal(aiService.calls.length, 1);
  assert.equal(transport.sent.length, 1);
  assert.equal(transport.sent[0]?.text, "AI reply");
});
test("any legacy current skill falls back to huixian", async () => {
  const huixianSkill: SkillDefinition = { ...assistantSkill, id: "huixian", name: "会仙" };
  const retiredGroupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "zxp",
    allowedSkillIds: ["zxp"],
    switcherUserIds: ["99999"],
    liveChatUserIds: [],
  }]);
  const { app: retiredApp, aiService: retiredAiService } = createApp({
    groupConfigService: retiredGroupConfigService,
    skills: [huixianSkill],
  });

  await retiredApp.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: " continue safely " } },
  ]));

  assert.equal(retiredAiService.calls[0]?.skill.id, "huixian");

  const unknownGroupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "missing",
    allowedSkillIds: ["missing"],
    switcherUserIds: ["99999"],
    liveChatUserIds: [],
  }]);
  const { app: unknownApp, aiService: unknownAiService } = createApp({
    groupConfigService: unknownGroupConfigService,
    skills: [huixianSkill],
  });

  await unknownApp.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: " this must fall back to huixian " } },
  ]));
  assert.equal(unknownAiService.calls[0]?.skill.id, "huixian");
});
test("Huixian omits in-memory group traffic when no durable ambient context source is available", async () => {
  const huixianSkill: SkillDefinition = { ...assistantSkill, id: "huixian", maxContextTurns: 16 };
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "huixian",
    allowedSkillIds: ["huixian"],
    switcherUserIds: ["99999"],
    liveChatUserIds: ["20001"],
    blacklistedUserIds: ["30004"],
    manualIdentities: [
      { userIds: ["1569671790"], names: ["季博神", "季博霸王"] },
      { userIds: ["289513186"], names: ["季博初"] },
    ],
  }]);
  const { app, aiService } = createApp({ groupConfigService, skills: [huixianSkill] });

  const firstMessage = createEvent(
    [{ type: "text", data: { text: "后端设计表逻辑还得考虑。" } }],
    1_569_671_790,
    67890,
    101,
  );
  firstMessage.sender = { user_id: 1_569_671_790, card: "空白名", nickname: "季博初" };
  await app.handleGroupMessage(firstMessage);
  await app.handleGroupMessage(createEvent([
    { type: "text", data: { text: "前端也得看审美。" } },
  ], 289_513_186, 67890, 102));
  await app.handleGroupMessage(createEvent([
    { type: "image", data: { file: "recent.gif" } },
  ], 20002, 67890, 103));
  await app.handleGroupMessage(createEvent([
    { type: "text", data: { text: "#状态" } },
  ], 20003, 67890, 104));
  await app.handleGroupMessage(createEvent([
    { type: "text", data: { text: "不应进入群聊上下文" } },
  ], 30004, 67890, 105));
  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: "群里在聊啥" } },
  ], 30003, 67890, 106));

  assert.equal(aiService.calls.length, 1);
  const identityContext = aiService.calls[0]?.identityContext as Record<string, unknown> | undefined;
  assert.equal(Object.hasOwn(identityContext ?? {}, "recentGroupMessages"), false);
  assert.equal(Object.hasOwn(identityContext ?? {}, "ambientGroupContext"), false);
  assert.equal(aiService.calls[0]?.userInput, "群里在聊啥");
});

test("worker persistence failure discards unpublished drafts and leaves the source message retryable", async () => {
  const transport = new DraftWorkerTransport();
  const route: ConversationRoute = {
    sourceRowId: 1,
    sourceMessageId: "source-1",
    topicId: "topic-1",
    branchId: "branch-1",
    routeReason: "new-topic",
    turnId: 1,
  };
  const { app } = createApp({
    transport,
    conversationContextRepository: {
      getCausalTurnsBeforeTurn: () => [],
      appendAssistantTurn: () => {
        throw new Error("sqlite busy");
      },
    },
  });

  await assert.rejects(
    app.handleGroupMessage(createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "text", data: { text: " retry me " } },
    ]), undefined, route),
    /atomically persist the causal assistant reply/,
  );
  assert.equal(transport.discardCalls, 1);
  assert.equal(transport.sent.length, 1);
});

test("Huixian keeps heavy in-memory group traffic out when no durable ambient context source is available", async () => {
  const huixianSkill: SkillDefinition = { ...assistantSkill, id: "huixian", maxContextTurns: 16 };
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "huixian",
    allowedSkillIds: ["huixian"],
    switcherUserIds: ["99999"],
    liveChatUserIds: [],
  }]);
  const { app, aiService } = createApp({ groupConfigService, skills: [huixianSkill] });

  for (let index = 1; index <= 31; index += 1) {
    await app.handleGroupMessage(createEvent([
      { type: "text", data: { text: `${index} ${"x".repeat(298)}` } },
    ], 20000 + index, 67890, index));
  }
  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: "总结当前话题" } },
  ], 30003, 67890, 100));

  const identityContext = aiService.calls[0]?.identityContext as Record<string, unknown> | undefined;
  assert.equal(Object.hasOwn(identityContext ?? {}, "recentGroupMessages"), false);
  assert.equal(Object.hasOwn(identityContext ?? {}, "ambientGroupContext"), false);
  assert.equal(aiService.calls[0]?.userInput, "总结当前话题");
});

test("Huixian replies omit runtime task context and explain only when requested", async () => {
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "huixian",
    allowedSkillIds: ["huixian"],
    switcherUserIds: ["99999"],
    liveChatUserIds: ["20001"],
    liveChatDelaySeconds: 30,
    scheduledRemindersEnabled: true,
    manualIdentities: [{ userIds: ["20001"], names: ["季博神"] }],
  }]);
  const scheduledReminderService = new ScheduledReminderService(
    new ScheduledReminderStore(`data/test-huixian-runtime-${Date.now()}-${Math.random()}.json`),
    {} as never,
  );
  await scheduledReminderService.createTask({
    groupId: "67890",
    creatorUserId: "99999",
    request: { intervalMinutes: 30, topic: "提醒喝水" },
  });
  const huixianSkill: SkillDefinition = {
    ...assistantSkill,
    id: "huixian",
    maxContextTurns: 16,
    maxReplyCharsPerMessage: 420,
    maxTotalReplyChars: 1_200,
  };
  const { app, aiService } = createApp({
    groupConfigService,
    scheduledReminderService,
    skills: [huixianSkill],
  });

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: "帮我分析这个项目为什么总延期，并给整改方案" } },
  ]));

  const call = aiService.calls[0];
  const identityContext = call?.identityContext as Record<string, unknown> | undefined;
  assert.equal(Object.hasOwn(identityContext ?? {}, "groupRuntimeContext"), false);
  assert.doesNotMatch(JSON.stringify(identityContext ?? {}), /提醒喝水/);
  assert.match(call?.scenarioInstruction ?? "", /"explanation":"requested"/);
  assert.match(call?.scenarioInstruction ?? "", /"detailLevel":"detailed"/);
  assert.match(call?.scenarioInstruction ?? "", /明确要求详细内容/);
  assert.match(call?.scenarioInstruction ?? "", /1200 个可见字符内/);
});

test("Huixian formats ordinary pre-batched model output as one short reply while preserving explicit long-form output", async () => {
  const huixianSkill: SkillDefinition = {
    ...assistantSkill,
    id: "huixian",
    maxReplyCharsPerMessage: 500,
    maxTotalReplyChars: 3_000,
    maxReplyMessages: 8,
    preferredMaxReplyMessages: 4,
  };
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "huixian",
    allowedSkillIds: ["huixian"],
    switcherUserIds: ["99999"],
    liveChatUserIds: [],
  }]);
  const ordinary = createApp({
    groupConfigService,
    skills: [huixianSkill],
    aiService: new FakeAiService(async () => ({
      text: "",
      messages: ["甲".repeat(100), "乙".repeat(100)],
      // Terminal knowledge results used to bypass Huixian's normal reply
      // formatter and could arrive as several long messages.
      knowledgeToolCalls: ["search_group_faq"],
      model: "test-model",
      skillId: "huixian",
    })),
  });

  await ordinary.app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: "湖南社保档位一万元，交三十年能领多少" } },
  ]));

  assert.match(ordinary.aiService.calls[0]?.scenarioInstruction ?? "", /默认短答/);
  assert.equal(ordinary.transport.sent.length, 1);
  assert.ok((ordinary.transport.sent[0]?.text.length ?? 0) <= 180);
  assert.equal(ordinary.transport.sent[0]?.text.includes("乙"), false);

  const explicit = createApp({
    groupConfigService: new FakeGroupConfigService([{
      groupId: "67890",
      currentSkillId: "huixian",
      allowedSkillIds: ["huixian"],
      switcherUserIds: ["99999"],
      liveChatUserIds: [],
    }]),
    skills: [huixianSkill],
    aiService: new FakeAiService(async () => ({
      text: "",
      messages: ["甲".repeat(500), "乙".repeat(500)],
      model: "test-model",
      skillId: "huixian",
    })),
  });

  await explicit.app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: "来个1000字的社保说明" } },
  ]));

  assert.match(explicit.aiService.calls[0]?.scenarioInstruction ?? "", /显式长文本模式/);
  assert.equal(explicit.transport.sent.length, 2);
  assert.deepEqual(explicit.transport.sent.map(message => message.text.length), [500, 500]);
});

test("explicit 3000-character requests use any text skill's configured long-reply budget immediately", async () => {
  const longReplySkill: SkillDefinition = {
    ...assistantSkill,
    maxReplyCharsPerMessage: 500,
    maxTotalReplyChars: 3_000,
    maxReplyMessages: 8,
    preferredMaxReplyMessages: 4,
  };
  const aiService = new FakeAiService(async () => ({
    text: "长".repeat(1_200),
    model: "test-model",
    skillId: "assistant",
  }));
  const { app, transport } = createApp({ aiService, skills: [longReplySkill, teacherSkill] });

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: "来个3000字的疯狂星期四文案" } },
  ]));

  assert.equal(aiService.calls.length, 1);
  assert.match(aiService.calls[0]?.scenarioInstruction ?? "", /显式长文本模式/);
  assert.match(aiService.calls[0]?.scenarioInstruction ?? "", /直接输出正文/);
  assert.match(aiService.calls[0]?.scenarioInstruction ?? "", /每条最多 500 字/);
  assert.match(aiService.calls[0]?.scenarioInstruction ?? "", /总正文最多 3000 字/);
  assert.equal(transport.sent.length, 3);
  assert.equal(transport.sent.every((message) => message.text.length <= 500), true);
  assert.equal(transport.sent.reduce((total, message) => total + message.text.length, 0), 1_200);
});

test("admin mute suppresses normal replies until unmuted", async () => {
  const { app, transport, aiService, groupConfigService } = createApp();

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#闭嘴" } }], 99999));
  assert.equal(groupConfigService.groups[0]?.botMuted, true);
  assert.deepEqual(transport.sent, [{ groupId: "67890", text: "机器人已静音。", deliveryPurpose: "mute_ack" }]);

  await app.handleGroupMessage(
    createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "text", data: { text: " 你好 " } },
    ]),
  );
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "复读" } }], 20002));
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "复读" } }], 20003));
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "复读" } }], 20004));
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "复读" } }], 20005));
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "复读" } }], 20006));

  assert.equal(aiService.calls.length, 0);
  assert.equal(transport.sent.length, 1);

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#说话" } }], 99999));
  assert.equal(groupConfigService.groups[0]?.botMuted, false);
  assert.equal(transport.sent[1]?.text, "机器人已恢复说话");
  assert.equal(transport.sent[1]?.deliveryPurpose, "chat");

  await app.handleGroupMessage(
    createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "text", data: { text: " 你好 " } },
    ]),
  );

  assert.equal(aiService.calls.length, 1);
  assert.equal(transport.sent.at(-1)?.text, "AI reply");
});

test("muted bot accepts only an exact authorized recovery command", async () => {
  const { app, transport, groupConfigService } = createApp();

  await app.handleGroupMessage(createEvent("#闭嘴", 99999));
  await app.handleGroupMessage(createEvent("#说话", 20001));
  await app.handleGroupMessage(createEvent("#说话 现在", 99999));
  await app.handleGroupMessage(createEvent(" #说话", 99999));
  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: "#说话" } },
  ], 99999));

  assert.equal(groupConfigService.groups[0]?.botMuted, true);
  assert.equal(transport.sent.length, 1);

  await app.handleGroupMessage(createEvent("#说话", 99999));
  assert.equal(groupConfigService.groups[0]?.botMuted, false);
  assert.deepEqual(transport.sent.map((message) => message.text), ["机器人已静音。", "机器人已恢复说话"]);
});

test("mute command requires admin permission", async () => {
  const { app, transport, groupConfigService } = createApp();

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#闭嘴" } }], 20001));

  assert.equal(groupConfigService.groups[0]?.botMuted, undefined);
  assert.match(transport.sent[0]?.text ?? "", /没有/);
});

test("admin status command summarizes current group controls", async () => {
  const aiService = new FakeAiService(async () => ({
    text: "AI reply",
    model: "test-model",
    skillId: "assistant",
  }));
  await withTestScheduledReminderService(aiService, async (scheduledReminderService) => {
    const groupConfigService = new FakeGroupConfigService(
      [
        {
          groupId: "67890",
          currentSkillId: "assistant",
          allowedSkillIds: ["assistant", "teacher"],
          switcherUserIds: ["99999"],
          liveChatUserIds: ["20001", "20002"],
          liveChatDelaySeconds: 45,
          liveChatDelayMinutes: 5,
          dailyReportEnabled: false,
          dailyReportTime: "18:00",
          dailyReportTopUserCount: 3,
          holidayCountdownEnabled: true,
          holidayCountdownTime: "09:30",
          scheduledRemindersEnabled: true,
          botMuted: false,
          blacklistedUserIds: ["30001"],
        },
      ],
      ["1569671790"],
    );
    const { app, transport } = createApp({ groupConfigService, scheduledReminderService });

    await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#定时任务 添加 每小时提醒群友喝水" } }], 99999));
    await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#状态" } }], 99999));

    const status = transport.sent.at(-1)?.text ?? "";
    assert.match(status, /机器人状态：群 67890/);
    assert.match(status, /说话：正常/);
    assert.match(status, /当前技能：assistant（assistant）/);
    assert.match(status, /实时对话：2 人，倒计时 45 秒/);
    assert.match(status, /权限：后台账号绑定优先/);
    assert.match(status, /定时任务：已开启，1 个/);
    assert.match(status, /群聊日报：已关闭/);
    assert.match(status, /节假日倒计时：已开启，09:30/);
    assert.match(status, /黑名单：1 人/);
  });
});

test("status command requires admin permission", async () => {
  const { app, transport } = createApp();

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#状态" } }], 20001));

  assert.match(transport.sent[0]?.text ?? "", /没有查看机器人状态的权限/);
});

test("admin health command summarizes transport and local configuration", async () => {
  const transport = new FakeTransport();
  transport.healthStatus = { ok: false, detail: "反向 WebSocket 未连接" };
  const groupConfigService = new FakeGroupConfigService([
    {
      groupId: "67890",
      currentSkillId: "missing",
      allowedSkillIds: ["assistant", "missing"],
      switcherUserIds: ["99999"],
      liveChatUserIds: [],
      dailyReportEnabled: true,
      dailyReportTime: "18:00",
      holidayCountdownEnabled: false,
      scheduledRemindersEnabled: true,
      blacklistedUserIds: ["30001"],
    },
  ]);
  const { app } = createApp({
    transport,
    groupConfigService,
    skills: [assistantSkill],
    systemSettingsStore: new FakeSystemSettingsStore([], [{ keyword: "乘风", enabled: true }], [
      enabledReplyModel("reply-main"),
    ]),
  });

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#健康检查" } }], 99999));

  const health = transport.sent.at(-1)?.text ?? "";
  assert.match(health, /健康检查：群 67890/);
  assert.match(health, /NapCat：异常，反向 WebSocket 未连接/);
  assert.match(health, /系统模型配置：启用 1 个/);
  assert.match(health, /当前技能：异常，找不到 missing/);
  assert.match(health, /允许技能：异常，缺失 missing/);
  assert.match(health, /定时任务：总开关已开启，0 个/);
  assert.match(health, /节假日倒计时：已关闭/);
});

test("health command requires admin permission", async () => {
  const { app, transport } = createApp();

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#健康" } }], 20001));

  assert.match(transport.sent[0]?.text ?? "", /没有查看机器人健康检查的权限/);
});

test("muted bot does not expose operation logs", async () => {
  const { app, transport, adminOperationLogService } = createApp();

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#闭嘴" } }], 99999));
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#操作日志" } }], 99999));

  assert.equal(adminOperationLogService.entries.length, 1);
  assert.deepEqual(transport.sent.map((message) => message.text), ["机器人已静音。"]);
});

test("operation log command requires admin permission", async () => {
  const { app, transport } = createApp();

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#操作日志" } }], 20001));

  assert.match(transport.sent[0]?.text ?? "", /没有查看机器人操作日志的权限/);
});

test("muted bot does not expose server details", async () => {
  const transport = new FakeTransport();
  transport.healthStatus = { ok: true, detail: "测试传输层已连接" };
  const { app } = createApp({ transport });

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#闭嘴" } }], 99999));
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#服务器" } }], 99999));

  assert.deepEqual(transport.sent.map((message) => message.text), ["机器人已静音。"]);
});

test("server command requires admin permission", async () => {
  const { app, transport } = createApp();

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#服务器" } }], 20001));

  assert.match(transport.sent[0]?.text ?? "", /没有查看服务器状态的权限/);
});

test("muted bot does not allow ops alert configuration changes", async () => {
  const { app, transport, groupConfigService } = createApp();

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#闭嘴" } }], 99999));
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#告警 状态" } }], 99999));
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#告警 开启" } }], 99999));
  assert.equal(groupConfigService.groups[0]?.opsAlertsEnabled, false);
  assert.deepEqual(transport.sent.map((message) => message.text), ["机器人已静音。"]);
});

test("ops alert command requires admin permission", async () => {
  const { app, transport } = createApp();

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#告警 状态" } }], 20001));

  assert.match(transport.sent[0]?.text ?? "", /没有管理运维告警的权限/);
});

test("ops alert tick sends startup and napcat down alerts without automatic recovery alert", async () => {
  const transport = new FakeTransport();
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "assistant",
    allowedSkillIds: ["assistant"],
    switcherUserIds: ["99999"],
    liveChatUserIds: [],
    opsAlertsEnabled: true,
  }]);
  const { app } = createApp({ transport, groupConfigService });
  const runOpsAlertTick = app as unknown as {
    runOpsAlertTick(options?: { now?: Date; includeStartup?: boolean }): Promise<void>;
  };

  await withMockedMemoryUsage({ total: 1000, free: 500 }, async () => {
    await runOpsAlertTick.runOpsAlertTick({
      now: new Date("2026-06-02T09:00:00.000Z"),
      includeStartup: true,
    });
    assert.match(transport.sent.at(-1)?.text ?? "", /【运维告警】服务已启动/);
    assert.doesNotMatch(transport.sent.at(-1)?.text ?? "", /\[CQ:at,qq=99999\]/);

    transport.healthStatus = { ok: false, detail: "反向 WebSocket 未连接" };
    await runOpsAlertTick.runOpsAlertTick({ now: new Date("2026-06-02T09:01:00.000Z") });
    assert.match(transport.sent.at(-1)?.text ?? "", /【运维告警】NapCat 连接异常/);

    const countAfterDown = transport.sent.length;
    await runOpsAlertTick.runOpsAlertTick({ now: new Date("2026-06-02T09:02:00.000Z") });
    assert.equal(transport.sent.length, countAfterDown);

    transport.healthStatus = { ok: true, detail: "反向 WebSocket 已连接" };
    await runOpsAlertTick.runOpsAlertTick({ now: new Date("2026-06-02T09:03:00.000Z") });
    assert.equal(transport.sent.length, countAfterDown);

    await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#告警 状态" } }], 99999));
    assert.match(transport.sent.at(-1)?.text ?? "", /NapCat：正常，反向 WebSocket 已连接/);
  });
});

test("ops alerts require an explicit group opt-in", async () => {
  const transport = new FakeTransport();
  const groupConfigService = new FakeGroupConfigService([
    {
      groupId: "67890",
      currentSkillId: "assistant",
      allowedSkillIds: ["assistant"],
      switcherUserIds: ["99999"],
      liveChatUserIds: [],
    },
  ]);
  const { app } = createApp({ transport, groupConfigService });

  await (app as unknown as {
    runOpsAlertTick(options?: { now?: Date; includeStartup?: boolean }): Promise<void>;
  }).runOpsAlertTick({
    now: new Date("2026-06-02T09:00:00.000Z"),
    includeStartup: true,
  });

  assert.equal(transport.sent.length, 0);
});

test("ops alert sends failure alert after consecutive send failures and recovery on success", async () => {
  const transport = new FakeTransport();
  transport.allowOpsAlertWhenSendFails = true;
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "assistant",
    allowedSkillIds: ["assistant"],
    switcherUserIds: ["99999"],
    liveChatUserIds: [],
    opsAlertsEnabled: true,
  }]);
  const { app } = createApp({ transport, groupConfigService });
  transport.sendGroupMessageError = new Error("send failed");

  for (let index = 0; index < 3; index += 1) {
    await assert.rejects(
      app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#状态" } }], 99999)),
      /send failed/,
    );
  }

  assert.match(transport.sent.at(-1)?.text ?? "", /【运维告警】消息发送连续失败 3 次/);

  transport.sendGroupMessageError = undefined;
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#状态" } }], 99999));

  assert.match(transport.sent.at(-1)?.text ?? "", /【运维告警】消息发送已恢复/);
});

test("ops alert tick sends memory high alert and allows another alert after recovery", async () => {
  const originalMemoryUsage = process.memoryUsage;
  const mutableOs = os as unknown as {
    totalmem(): number;
    freemem(): number;
  };
  const originalOsTotalmem = mutableOs.totalmem;
  const originalOsFreemem = mutableOs.freemem;
  const transport = new FakeTransport();
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "assistant",
    allowedSkillIds: ["assistant"],
    switcherUserIds: ["99999"],
    liveChatUserIds: [],
    opsAlertsEnabled: true,
  }]);
  const { app } = createApp({ transport, groupConfigService });
  const runOpsAlertTick = app as unknown as {
    runOpsAlertTick(options?: { now?: Date }): Promise<void>;
  };

  try {
    mutableOs.totalmem = () => 1000;
    mutableOs.freemem = () => 100;
    process.memoryUsage = (() => ({
      rss: 100,
      heapTotal: 100,
      heapUsed: 50,
      external: 0,
      arrayBuffers: 0,
    })) as typeof process.memoryUsage;

    await runOpsAlertTick.runOpsAlertTick({ now: new Date("2026-06-02T09:00:00.000Z") });
    assert.match(transport.sent.at(-1)?.text ?? "", /【运维告警】内存占用偏高/);

    mutableOs.freemem = () => 300;
    await runOpsAlertTick.runOpsAlertTick({ now: new Date("2026-06-02T09:01:00.000Z") });

    mutableOs.freemem = () => 100;
    await runOpsAlertTick.runOpsAlertTick({ now: new Date("2026-06-02T09:11:00.000Z") });
    assert.match(transport.sent.at(-1)?.text ?? "", /【运维告警】内存占用偏高/);
  } finally {
    process.memoryUsage = originalMemoryUsage;
    mutableOs.totalmem = originalOsTotalmem;
    mutableOs.freemem = originalOsFreemem;
  }
});

test("admin blacklist replies to each @ with only the meme while still recording reports", async () => {
  const { app, transport, aiService, groupConfigService, dailyReportService } = createApp();

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#拉黑 20001" } }], 99999));
  assert.deepEqual(groupConfigService.groups[0]?.blacklistedUserIds, ["20001"]);
  assert.match(transport.sent[0]?.text ?? "", /已拉黑 20001/);
  assert.match(transport.sent[0]?.text ?? "", /@机器人将收到表情包/);

  await app.handleGroupMessage(
    createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "text", data: { text: " 你好 " } },
    ], 20001),
  );
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#语音 你好" } }], 20001));
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "普通消息" } }], 20001));
  for (let index = 0; index < 4; index += 1) {
    await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "复读这句" } }], 20001));
  }

  assert.equal(aiService.calls.length, 0);
  assert.equal(transport.sent.length, 1);
  assert.equal(transport.images.length, 1);
  assert.equal(transport.images[0]?.groupId, "67890");
  assert.match(transport.images[0]?.imageFile ?? "", /^base64:\/\//);
  assert.deepEqual(
    Buffer.from((transport.images[0]?.imageFile ?? "").replace(/^base64:\/\//, ""), "base64").subarray(0, 8),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  );
  assert.equal(transport.records.length, 0);
  assert.equal(transport.aiRecords.length, 0);
  assert.equal(dailyReportService.recorded.length, 7);

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#拉黑 解除 20001" } }], 99999));
  assert.deepEqual(groupConfigService.groups[0]?.blacklistedUserIds, []);

  await app.handleGroupMessage(
    createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "text", data: { text: " 你好 " } },
    ], 20001),
  );

  assert.equal(aiService.calls.length, 1);
  assert.equal(transport.sent.at(-1)?.text, "AI reply");
});

test("blacklisted mentions send one meme each and never enter the transcript or model flow", async () => {
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "assistant",
    allowedSkillIds: ["assistant"],
    switcherUserIds: ["99999"],
    liveChatUserIds: [],
    blacklistedUserIds: ["20001"],
    dailyReportEnabled: true,
    dailyReportTime: "18:00",
    dailyReportTopUserCount: 3,
    opsAlertsEnabled: true,
  }]);
  const { app, transport, aiService, conversationStore, dailyReportService } = createApp({ groupConfigService });
  const rawApp = app as unknown as {
    liveChatService: LiveChatService;
    opsAlertState: { consecutiveSendFailures: number; sendFailureAlertActive: boolean };
  };
  const lastBotActivityBefore = rawApp.liveChatService.getLastBotActivity("67890");
  rawApp.opsAlertState.consecutiveSendFailures = 3;
  rawApp.opsAlertState.sendFailureAlertActive = true;

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: " 第一次 " } },
  ], 20001, 67890, 8101));
  await app.handleGroupMessage(createEvent("[CQ:at,qq=12345] 第二次", 20001, 67890, 8102));
  await app.handleGroupMessage(createEvent("@12345 第三次", 20001, 67890, 8103));
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: " 不 @ " } }], 20001, 67890, 8104));
  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: " #人格 列表" } },
  ], 20001, 67890, 8105));

  assert.equal(transport.images.length, 4);
  assert.equal(transport.sent.length, 0);
  assert.equal(transport.records.length, 0);
  assert.equal(transport.aiRecords.length, 0);
  assert.equal(aiService.calls.length, 0);
  assert.equal(aiService.staticHtmlCalls.length, 0);
  assert.equal(rawApp.liveChatService.getLastBotActivity("67890"), lastBotActivityBefore);
  assert.deepEqual(conversationStore.turnsByKey, {});
  assert.equal(
    (app as unknown as { groupTranscriptService: { getRecentMessages(groupId: string): unknown[] } })
      .groupTranscriptService
      .getRecentMessages("67890")
      .length,
    0,
  );
  assert.equal(dailyReportService.recorded.length, 5);
});

test("blacklisted @ selects from the protected meme library without normal-chat model work", async () => {
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "assistant",
    allowedSkillIds: ["assistant"],
    switcherUserIds: ["99999"],
    liveChatUserIds: [],
    blacklistedUserIds: ["20001"],
    dailyReportEnabled: true,
    dailyReportTime: "18:00",
    dailyReportTopUserCount: 3,
  }]);
  const memeLibraryService = new FakeMemeLibraryService({
    blacklistedImageFile: "base64://library-blacklist-meme",
    claimedImageFile: "base64://must-not-send",
  });
  const { app, transport, aiService } = createApp({ groupConfigService, memeLibraryService });
  const rawApp = app as unknown as { liveChatService: LiveChatService };
  const activityBefore = rawApp.liveChatService.getLastBotActivity("67890");

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: " 第一次 " } },
  ], 20001, 67890, 9101));
  await app.handleGroupMessage(createEvent("[CQ:at,qq=12345] 第二次", 20001, 67890, 9102));

  assert.deepEqual(transport.images.map((item) => item.imageFile), [
    "base64://library-blacklist-meme",
    "base64://library-blacklist-meme",
  ]);
  assert.deepEqual(memeLibraryService.blacklistedSelections, [{ groupId: "67890" }, { groupId: "67890" }]);
  assert.equal(memeLibraryService.claimCalls.length, 0);
  assert.equal(aiService.calls.length, 0);
  assert.equal(rawApp.liveChatService.getLastBotActivity("67890"), activityBefore);
});

test("normal text replies append a locally matched meme after the text without a background model call", async () => {
  const memeLibraryService = new FakeMemeLibraryService({
    claimedImageFile: "base64://normal-chat-meme",
    matchedTagIds: ["celebrate"],
  });
  const aiService = new FakeAiService(async () => ({ text: "AI reply", model: "test-model", skillId: "assistant" }));
  const { app, transport } = createApp({ aiService, memeLibraryService });
  let backgroundCalls = 0;
  app.setBackgroundLlmGate(async (task) => {
    backgroundCalls += 1;
    return task();
  });

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: " 今天终于发布了 " } },
  ]));

  assert.equal(transport.sent[0]?.text, "AI reply");
  assert.deepEqual(transport.images, [{ groupId: "67890", imageFile: "base64://normal-chat-meme" }]);
  assert.deepEqual(transport.outbound.map((item) => item.kind), ["text", "image"]);
  assert.equal(backgroundCalls, 0);
  assert.equal(aiService.calls.length, 1);
  assert.deepEqual(memeLibraryService.claimCalls, [{ groupId: "67890", userText: "今天终于发布了" }]);
});

test("multi-bubble ordinary replies select one meme after the last bubble and strip its category", async () => {
  const memeLibraryService = new FakeMemeLibraryService({ claimedImageFile: "base64://happy" });
  const aiService = new FakeAiService(async () => ({
    text: "开饭咯\n今天吃火锅", messages: ["开饭咯", "今天吃火锅 [[meme:happy]]"], model: "test", skillId: "assistant",
  }));
  const { app, transport } = createApp({ aiService, memeLibraryService });
  await app.handleGroupMessage(createEvent([{ type: "at", data: { qq: "12345" } }, { type: "text", data: { text: "今天吃啥" } }]));
  assert.deepEqual(transport.sent.map(item => item.text), ["开饭咯", "今天吃火锅"]);
  assert.deepEqual(transport.outbound.map(item => item.kind), ["text", "text", "image"]);
  assert.equal(memeLibraryService.claimCalls.length, 1);
  assert.equal(memeLibraryService.claimCalls[0]?.tagId, "happy");
});

test("terminal knowledge answers stay free of entertainment memes", async () => {
  const memeLibraryService = new FakeMemeLibraryService({ claimedImageFile: "base64://must-not-send" });
  const aiService = new FakeAiService(async () => ({
    text: "知识查询结果", messages: ["知识查询结果 [[meme:happy]]"], knowledgeToolCalls: ["search_group_faq"], model: "test", skillId: "assistant",
  }));
  const { app, transport } = createApp({ aiService, memeLibraryService });
  await app.handleGroupMessage(createEvent([{ type: "at", data: { qq: "12345" } }, { type: "text", data: { text: "午饭可以吃什么" } }]));
  assert.deepEqual(transport.sent.map(item => item.text), ["知识查询结果"]);
  assert.equal(memeLibraryService.claimCalls.length, 0);
  assert.equal(transport.images.length, 0);
});

test("compatibility multi-bubble replies drop a protocol-only last bubble and still send one meme", async () => {
  const memeLibraryService = new FakeMemeLibraryService({ claimedImageFile: "base64://happy" });
  const aiService = new FakeAiService(async () => ({ text: "ignored draft", messages: ["第一句", "第二句", '{"text":...} [[meme:happy]]'], model: "test", skillId: "assistant" }));
  const { app, transport } = createApp({ aiService, memeLibraryService });
  await app.handleGroupMessage(createEvent([{ type: "at", data: { qq: "12345" } }, { type: "text", data: { text: "今天吃啥" } }]));
  assert.deepEqual(transport.sent.map(item => item.text), ["第一句", "第二句"]);
  assert.deepEqual(transport.outbound.map(item => item.kind), ["text", "text", "image"]);
  assert.equal(aiService.calls.length, 1);
  assert.equal(memeLibraryService.claimCalls[0]?.tagId, "happy");
});

test("model category controls are stripped from QQ text and passed only to meme selection", async () => {
  const memeLibraryService = new FakeMemeLibraryService({ claimedImageFile: "base64://happy" });
  const aiService = new FakeAiService(async () => ({ text: "开饭咯 [[meme:happy]]", model: "test", skillId: "assistant" }));
  const { app, transport } = createApp({ aiService, memeLibraryService });
  await app.handleGroupMessage(createEvent([{ type: "at", data: { qq: "12345" } }, { type: "text", data: { text: "今天吃啥" } }]));
  assert.equal(transport.sent[0]?.text, "开饭咯");
  assert.equal(memeLibraryService.claimCalls[0]?.tagId, "happy");
  assert.equal(transport.images.length, 1);
  assert.ok(aiService.calls[0]?.scenarioInstruction?.includes("\"category\":\"happy\""));
  assert.equal(aiService.calls[0]?.scenarioInstruction?.includes("happy-tag"), false);
  await app.handleGroupMessage(createEvent([{ type: "at", data: { qq: "12345" } }, { type: "text", data: { text: "帮我排查生产故障" } }], 20001, 67890, 2));
  assert.equal(transport.images.length, 1, "serious help must not attach entertainment memes even if the model selects one");
});

async function automaticCompatibilityFixture(t: test.TestContext, ai = new FakeAiService(async () => ({ text: "接住这个话题", model: "test", skillId: "assistant" }))) {
  const base = Date.parse("2026-10-26T04:00:00Z");
  const dir = await mkdtemp(path.join(os.tmpdir(), "automatic-coexist-"));
  const db = new SharedDb(path.join(dir, "state.db"));
  t.after(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });
  const interactions = new GroupInteractionService(db, "12345");
  const runtime = await withMockedNow(base, async () => createApp({ aiService: ai, groupInteractionService: interactions }));
  const group = runtime.groupConfigService.groups[0]!;
  Object.assign(group, { participationMode: "selected_members", liveChatUserIds: ["20001"], liveChatDelaySeconds: 30, ambientReplyEnabled: true });
  let evaluations = 0;
  (ai as FakeAiService & { evaluateReplyDesire(): Promise<"REPLY" | "SKIP"> }).evaluateReplyDesire = async () => { evaluations++; return "REPLY"; };
  const add = (id: number, userId: number, time: number) => withMockedNow(time, async () => {
    db.insertMessage({ groupId: group.groupId, userId: String(userId), selfId: "12345", msgId: String(id), msgTime: time, text: "午饭有什么推荐 " + id, imagesJson: "[]", hasAtBot: false, isBotMsg: false, createdAt: time });
    await runtime.app.handleGroupMessage(createEvent("午饭有什么推荐 " + id, userId, 67890, id));
  });
  const tick = (kind: "live" | "ambient" | "both") => {
    const app = runtime.app as unknown as { runLiveChatTick(): Promise<void>; runAmbientChatTick(): Promise<void>; maintenanceScheduler: { runDueJobs(now?: number): Promise<void> } };
    return kind === "live" ? app.runLiveChatTick() : kind === "ambient" ? app.runAmbientChatTick() : app.maintenanceScheduler.runDueJobs(Date.now());
  };
  return { base, db, runtime, group, interactions, add, tick, evaluations: () => evaluations };
}

test("selected-member chat wins over read-air at the same deadline and retains its thirty-second interval", async t => {
  const f = await automaticCompatibilityFixture(t);
  await f.add(1, 20001, f.base + 10_000);
  await f.add(2, 20002, f.base + 11_000);
  await f.add(3, 20003, f.base + 12_000);
  await withMockedNow(f.base + 29_999, () => f.tick("ambient"));
  assert.equal(f.runtime.transport.sent.length, 0, "pending selected-member messages reserve priority even before their deadline");
  await withMockedNow(f.base + 30_000, () => f.tick("both"));
  assert.equal(f.runtime.transport.sent.length, 1);
  assert.equal(f.evaluations(), 0);
  assert.equal(f.interactions.isSourceHandled("67890", "1"), true);
  await f.add(4, 20001, f.base + 40_000);
  await withMockedNow(f.base + 60_000, () => f.tick("both"));
  assert.equal(f.runtime.transport.sent.length, 2, "ambient's sixty-second restriction must not delay the old thirty-second mode");
  assert.equal(f.runtime.aiService.calls[1]?.userInput, "午饭有什么推荐 4");
  const restarted = new GroupInteractionService(f.db, "12345");
  assert.equal(restarted.claimAutomaticReply(f.group, false, f.base + 600_000, ["4"]), false);
});

test("disabling read-air skips its model check while selected-member participation remains active", async t => {
  const f = await automaticCompatibilityFixture(t);
  f.group.ambientReplyEnabled = false;
  await f.add(1, 20001, f.base + 10_000);

  await withMockedNow(f.base + 30_000, () => f.tick("both"));

  assert.equal(f.evaluations(), 0);
  assert.equal(f.runtime.aiService.calls.length, 1);
  assert.equal(f.runtime.transport.sent.length, 1);
  assert.match(f.runtime.transport.sent[0]?.text ?? "", /接住这个话题$/u);
});

test("a direct mention supersedes a selected-member reply still being generated", async t => {
  const started = deferred();
  const response = deferred<AiReply>();
  let calls = 0;
  const ai = new FakeAiService(async () => {
    if (++calls === 1) { started.resolve(); return response.promise; }
    return { text: "先回答你的问题", model: "test", skillId: "assistant" };
  });
  const f = await automaticCompatibilityFixture(t, ai);
  await f.add(1, 20001, f.base + 10_000);
  await withMockedNow(f.base + 30_000, async () => {
    const background = f.tick("live");
    await started.promise;
    await f.runtime.app.handleGroupMessage(createEvent([{ type: "at", data: { qq: "12345" } }, { type: "text", data: { text: "有个问题" } }], 20002, 67890, 99));
    response.resolve({ text: "这条旧回复应该取消", model: "test", skillId: "assistant" });
    await background;
  });
  assert.deepEqual(f.runtime.transport.sent.map(message => message.text), ["先回答你的问题"]);
});

test("read-air serves untracked members while an in-flight selected reply respects a late group disable", async t => {
  const f = await automaticCompatibilityFixture(t);
  await f.add(1, 20002, f.base + 61_000);
  await f.add(2, 20003, f.base + 62_000);
  await f.add(3, 20002, f.base + 63_000);
  await withMockedNow(f.base + 64_000, () => f.tick("both"));
  assert.equal(f.evaluations(), 1);
  assert.equal(f.runtime.transport.sent.length, 1);
  await withMockedNow(f.base + 95_000, async () => {
    await f.runtime.app.handleGroupMessage(createEvent("接着聊", 20001, 67890, 4));
    f.runtime.aiService.generateReply = async () => { f.group.enabled = false; return { text: "不可发送", model: "test", skillId: "assistant" }; };
    await f.tick("live");
  });
  assert.equal(f.runtime.transport.sent.length, 1);
});

test("read-air generates only on REPLY, stays silent on late disable and never writes ordinary chat as memory", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ambient-bot-"));
  const db = new SharedDb(path.join(dir, "state.db"));
  t.after(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });
  let decision: "REPLY" | "SKIP" = "SKIP", evaluations = 0;
  const aiService = new FakeAiService(async () => ({ text: "我也饿了，先看看午饭吃啥。", model: "test", skillId: "assistant" }));
  const evaluator = aiService as FakeAiService & { evaluateReplyDesire(): Promise<"REPLY" | "SKIP"> };
  evaluator.evaluateReplyDesire = async (...args: unknown[]) => { assert.equal((args[5] as { mode: string })?.mode, "ambient"); evaluations++; return decision; };
  const runtime = createApp({ aiService: evaluator, groupInteractionService: new GroupInteractionService(db, "12345") });
  const group = runtime.groupConfigService.groups[0]!;
  group.ambientReplyEnabled = true;
  const tick = () => (runtime.app as unknown as { runAmbientChatTick(): Promise<void> }).runAmbientChatTick();
  const addTopic = (time: number, start: number) => {
    for (let i = 0; i < 3; i++) db.insertMessage({ groupId: "67890", userId: i % 2 ? "20002" : "20001", selfId: "12345", msgId: String(start + i), msgTime: time - 1000 + i, text: "午饭吃什么 " + i, imagesJson: "[]", hasAtBot: false, isBotMsg: false, createdAt: time - 1000 + i });
  };
  let time = Date.parse("2026-10-26T04:00:00Z");
  addTopic(time, 1);
  await withMockedNow(time, tick);
  assert.equal(evaluations, 1);
  assert.equal(aiService.calls.length, 0);
  assert.equal(runtime.transport.sent.length, 0);
  decision = "REPLY";
  time += 60_000; addTopic(time, 4);
  await withMockedNow(time, tick);
  assert.equal(aiService.calls.length, 1);
  assert.equal(runtime.transport.sent.length, 1);
  assert.deepEqual(runtime.conversationStore.turnsByKey, {});
  time += 60_000; addTopic(time, 7);
  await withMockedNow(time, tick);
  assert.equal(aiService.calls.length, 1, "ten-minute group cooldown must suppress repeated interjections");
  time += 600_000; addTopic(time, 10);
  evaluator.evaluateReplyDesire = async () => { group.ambientReplyEnabled = false; return "REPLY"; };
  await withMockedNow(time, tick);
  assert.equal(runtime.transport.sent.length, 1);
});

test("meme collection trusts actual super-admin authorization and supports same-message, quoted and timed images", async () => {
  const memeLibraryService = new FakeMemeLibraryService();
  const { app, transport, groupConfigService, aiService } = createApp({ memeLibraryService });
  const image = { type: "image", data: { file: "a.gif", url: "data:image/gif;base64,R0lGODlh" } } as MessageSegment;
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#表情 收藏 happy" } }, image]));
  assert.equal(memeLibraryService.collected.length, 0);
  assert.match(transport.sent.at(-1)?.text ?? "", /超级管理员/);
  groupConfigService.superAdminUserIds = ["20001"];
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#表情 收藏 happy" } }, image], 20001, 67890, 2));
  assert.equal(memeLibraryService.collected.length, 1);
  assert.equal(memeLibraryService.collected[0]?.packId, "local");
  transport.messagesById["ref"] = { messageId: "ref", text: "", images: [{ file: "b.gif", url: "data:image/gif;base64,R0lGODlh" }] };
  await app.handleGroupMessage(createEvent([{ type: "reply", data: { id: "ref" } }, { type: "text", data: { text: "#表情 收藏 happy" } }], 20001, 67890, 3));
  assert.equal(memeLibraryService.collected.length, 2);
  await app.handleGroupMessage(createEvent("#表情 收藏 happy", 20001, 67890, 4));
  await app.handleGroupMessage(createEvent([image], 20001, 67890, 5));
  assert.equal(memeLibraryService.collected.length, 3);
  const started = Date.now();
  await withMockedNow(started, async () => app.handleGroupMessage(createEvent("#表情 收藏 happy", 20001, 67890, 6)));
  await withMockedNow(started + 30_001, async () => app.handleGroupMessage(createEvent([image], 20001, 67890, 7)));
  assert.equal(memeLibraryService.collected.length, 3);
  assert.equal(aiService.calls.length, 0);
});

test("image-bearing conversations never append a normal chat meme", async () => {
  const memeLibraryService = new FakeMemeLibraryService({
    claimedImageFile: "base64://must-not-send",
  });
  const aiService = new FakeAiService(async () => ({ text: "AI reply", model: "test-model", skillId: "assistant" }));
  const { app, transport } = createApp({
    aiService,
    memeLibraryService,
    groupConfigService: new FakeGroupConfigService([{
      groupId: "67890",
      currentSkillId: "assistant",
      allowedSkillIds: ["assistant"],
      switcherUserIds: ["99999"],
      liveChatUserIds: [],
      participationMode: "mentions_only",
      visionEnabled: true,
    }]),
  });

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: " 看看这张图 " } },
    { type: "image", data: { url: "https://example.test/source.png", file: "source.png" } },
  ]));

  assert.equal(aiService.calls.length, 1);
  assert.equal(transport.sent[0]?.text, "AI reply");
  assert.equal(transport.images.length, 0);
  assert.equal(memeLibraryService.claimCalls.length, 0);
});

test("keyword and verified reply conversations use the normal text meme path", async () => {
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "assistant",
    allowedSkillIds: ["assistant"],
    switcherUserIds: ["99999"],
    liveChatUserIds: [],
    participationMode: "mentions_and_keywords",
    triggerKeywords: [{ keyword: "配图关键词", enabled: true }],
  }]);
  const memeLibraryService = new FakeMemeLibraryService({
    claimedImageFile: "base64://normal-chat-meme",
    matchedTagIds: ["reaction"],
  });
  const aiService = new FakeAiService(async () => ({ text: "AI reply", model: "test-model", skillId: "assistant" }));
  const { app, transport } = createApp({ groupConfigService, memeLibraryService, aiService });

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "配图关键词 来一张" } }]));
  await app.handleGroupMessage(
    createEvent([{ type: "text", data: { text: "继续说" } }]),
    undefined,
    undefined,
    { allowReplyWithoutMention: true },
  );

  assert.deepEqual(transport.outbound.map((item) => item.kind), ["text", "image", "text", "image"]);
  assert.deepEqual(memeLibraryService.claimCalls.map((call) => call.userText), ["配图关键词 来一张", "继续说"]);
});

test("normal meme failures and no matching tag never disturb the completed text reply", async () => {
  const failedTransport = new FakeTransport();
  failedTransport.sendGroupImageError = new Error("image unavailable");
  failedTransport.allowOpsAlertWhenSendFails = true;
  const failedLibrary = new FakeMemeLibraryService({
    claimedImageFile: "base64://normal-chat-meme",
  });
  const failedAi = new FakeAiService(async () => ({ text: "AI reply", model: "test-model", skillId: "assistant" }));
  const failed = createApp({
    transport: failedTransport,
    aiService: failedAi,
    memeLibraryService: failedLibrary,
  });
  const failedRuntime = failed.app as unknown as {
    opsAlertState: { consecutiveSendFailures: number; sendFailureAlertActive: boolean };
  };
  // Place the primary reply just before the normal send-failure alert
  // threshold. The image must not enter the ops-alert accounting path.
  failedLibrary.onClaim = () => {
    failedRuntime.opsAlertState.consecutiveSendFailures = 2;
    failedRuntime.opsAlertState.sendFailureAlertActive = false;
  };

  await failed.app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: " 好耶 " } },
  ]));

  assert.equal(failedTransport.sent[0]?.text, "AI reply");
  assert.equal(failedTransport.sent.length, 1);
  assert.equal(failedTransport.images.length, 0);
  assert.equal(failedLibrary.claimCalls.length, 1);
  assert.equal(failedRuntime.opsAlertState.consecutiveSendFailures, 2);
  assert.equal(failedRuntime.opsAlertState.sendFailureAlertActive, false);

  const noMatchLibrary = new FakeMemeLibraryService({
    claimReason: "no_match",
  });
  const noMatchAi = new FakeAiService(async () => ({ text: "AI reply", model: "test-model", skillId: "assistant" }));
  const noMatch = createApp({ aiService: noMatchAi, memeLibraryService: noMatchLibrary });

  await noMatch.app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: " 好耶 " } },
  ]));

  assert.equal(noMatch.transport.sent[0]?.text, "AI reply");
  assert.equal(noMatch.transport.images.length, 0);
  assert.deepEqual(noMatchLibrary.claimCalls, [{ groupId: "67890", userText: "好耶" }]);
});

test("blacklisted blacklist commands keep command precedence and do not send the meme", async () => {
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "assistant",
    allowedSkillIds: ["assistant"],
    switcherUserIds: ["99999"],
    liveChatUserIds: [],
    blacklistedUserIds: ["99999", "20001"],
    dailyReportEnabled: true,
    dailyReportTime: "18:00",
    dailyReportTopUserCount: 3,
  }]);
  const { app, transport, groupConfigService: configs, dailyReportService } = createApp({ groupConfigService });

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: " #拉黑 解除 99999" } },
  ], 99999));

  assert.deepEqual(configs.groups[0]?.blacklistedUserIds, ["20001"]);
  assert.match(transport.sent[0]?.text ?? "", /已解除拉黑 99999/);
  assert.equal(transport.images.length, 0);

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: " #拉黑 20002" } },
  ], 20001));

  assert.equal(transport.images.length, 0);
  assert.equal(dailyReportService.recorded.length, 1);
});

test("blacklist command requires admin and blacklisted non-admin commands stay silent", async () => {
  const groupConfigService = new FakeGroupConfigService([
    {
      groupId: "67890",
      currentSkillId: "assistant",
      allowedSkillIds: ["assistant"],
      switcherUserIds: ["99999"],
      liveChatUserIds: [],
      liveChatDelayMinutes: 5,
      dailyReportEnabled: true,
      dailyReportTime: "18:00",
      dailyReportTopUserCount: 3,
      holidayCountdownEnabled: true,
      holidayCountdownTime: "09:00",
      blacklistedUserIds: ["20001"],
    },
  ]);
  const { app, transport } = createApp({ groupConfigService });

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#拉黑 20002" } }], 20003));
  assert.match(transport.sent[0]?.text ?? "", /没有/);

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#拉黑 解除 20001" } }], 20001));
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#闭嘴" } }], 20001));

  assert.equal(transport.sent.length, 1);
  assert.deepEqual(groupConfigService.groups[0]?.blacklistedUserIds, ["20001"]);
});

test("blacklisted admin can unblock self but cannot run other commands while blocked", async () => {
  const groupConfigService = new FakeGroupConfigService([
    {
      groupId: "67890",
      currentSkillId: "assistant",
      allowedSkillIds: ["assistant"],
      switcherUserIds: ["99999"],
      liveChatUserIds: [],
      liveChatDelayMinutes: 5,
      dailyReportEnabled: true,
      dailyReportTime: "18:00",
      dailyReportTopUserCount: 3,
      holidayCountdownEnabled: true,
      holidayCountdownTime: "09:00",
      blacklistedUserIds: ["99999"],
    },
  ]);
  const { app, transport } = createApp({ groupConfigService });

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#拉黑 20001" } }], 99999));
  assert.equal(transport.sent.length, 0);
  assert.deepEqual(groupConfigService.groups[0]?.blacklistedUserIds, ["99999"]);

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#拉黑 解除 99999" } }], 99999));

  assert.deepEqual(groupConfigService.groups[0]?.blacklistedUserIds, []);
  assert.match(transport.sent[0]?.text ?? "", /已解除拉黑 99999/);
});

test("handles up to ten same-group bot conversations concurrently and queues later messages", async () => {
  const releases = Array.from({ length: 11 }, () => deferred());
  let started = 0;
  let active = 0;
  let maxActive = 0;
  const { app, transport, aiService } = createApp({
    aiService: new FakeAiService(async () => {
      const index = started;
      started += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      await releases[index]?.promise;
      active -= 1;
      return {
        text: `AI reply ${index + 1}`,
        model: "test-model",
        skillId: "assistant",
      };
    }),
  });

  const tasks = Array.from({ length: 11 }, (_, index) =>
    app.handleGroupMessage(
      createEvent([
        { type: "at", data: { qq: "12345" } },
        { type: "text", data: { text: ` 并发消息${index + 1}` } },
      ], 20001 + index),
    ),
  );

  await waitFor(() => started === 10);
  assert.equal(maxActive, 10);
  assert.equal(transport.sent.some((message) => message.text.includes("我还在处理上一条消息")), false);
  assert.equal(aiService.calls.length, 10);

  releases[0]?.resolve();
  await waitFor(() => started === 11);
  assert.equal(aiService.calls.length, 11);

  for (const release of releases.slice(1)) {
    release.resolve();
  }
  await Promise.all(tasks);

  assert.equal(transport.sent.length, 11);
  assert.equal(transport.sent.some((message) => message.text.includes("我还在处理上一条消息")), false);
  assert.equal(maxActive, 10);
});

test("limits manual identities and member profiles to the current speaker and explicit targets", async () => {
  const groupConfigService = new FakeGroupConfigService([
    {
      groupId: "67890",
      currentSkillId: "assistant",
      allowedSkillIds: ["assistant"],
      switcherUserIds: ["99999"],
      liveChatUserIds: [],
      manualIdentities: [
        {
          userIds: ["20001"],
          names: ["测试同学"],
        },
        {
          userIds: ["1967410653"],
          names: ["小菜鸡", "前端哥"],
        },
        {
          userIds: ["927345463", "1551925371"],
          names: ["渣渣辉"],
        },
      ],
      liveChatDelayMinutes: 5,
      dailyReportEnabled: true,
      dailyReportTime: "18:00",
      dailyReportTopUserCount: 3,
      holidayCountdownEnabled: true,
      holidayCountdownTime: "09:00",
    },
  ]);
  const groupMemoryStore = new FakeGroupMemoryStore();
  groupMemoryStore.memories = [
    {
      id: "target-memory",
      groupId: "67890",
      type: "member_profile",
      subjectUserId: "1967410653",
      title: "小菜鸡偏好",
      content: "小菜鸡偏好前端话题。",
      confidence: 0.8,
      source: "admin",
      enabled: true,
      createdAt: "2026-08-01T00:00:00.000Z",
      updatedAt: "2026-08-01T00:00:00.000Z",
    },
    {
      id: "unrelated-memory",
      groupId: "67890",
      type: "member_profile",
      subjectUserId: "927345463",
      title: "渣渣辉偏好",
      content: "渣渣辉的私人偏好。",
      confidence: 0.8,
      source: "admin",
      enabled: true,
      createdAt: "2026-08-01T00:00:00.000Z",
      updatedAt: "2026-08-01T00:00:00.000Z",
    },
  ];
  const { app, aiService } = createApp({ groupConfigService, groupMemoryStore });

  await app.handleGroupMessage(
    createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "at", data: { qq: "1967410653" } },
      { type: "text", data: { text: " 小菜鸡你也来聊聊 " } },
    ]),
  );

  assert.equal(aiService.calls.length, 1);
  assert.deepEqual(aiService.calls[0]?.identityContext, {
    groupId: "67890",
    currentUserId: "20001",
    currentSpeaker: {
      manualName: "测试同学",
      senderNickname: "Tester",
    },
    botUserId: "12345",
    manualIdentities: [
      {
        userIds: ["20001"],
        names: ["测试同学"],
      },
      {
        userIds: ["1967410653"],
        names: ["小菜鸡", "前端哥"],
      },
    ],
    memberProfiles: [
      {
        userId: "1967410653",
        displayName: "小菜鸡",
        aliases: ["小菜鸡", "前端哥"],
        hasManualIdentity: true,
        memoryCount: 1,
        memoryDisabled: false,
      },
      {
        userId: "20001",
        displayName: "测试同学",
        aliases: ["测试同学"],
        hasManualIdentity: true,
        memoryCount: 0,
        memoryDisabled: false,
      },
    ],
    groupMemories: [
      {
        id: "target-memory",
        groupId: "67890",
        type: "member_profile",
        subjectUserId: "1967410653",
        title: "小菜鸡偏好",
        content: "小菜鸡偏好前端话题。",
        confidence: 0.8,
        source: "admin",
        enabled: true,
        createdAt: "2026-08-01T00:00:00.000Z",
        updatedAt: "2026-08-01T00:00:00.000Z",
      },
    ],
    interactionTargets: [
      {
        userId: "1967410653",
        names: ["小菜鸡", "前端哥"],
        source: "mention",
      },
    ],
  });
});

test("does not authorize identity, memory, or controlled @ from a typed third-party QQ", async () => {
  const privateUserId = "1967410653";
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "assistant",
    allowedSkillIds: ["assistant"],
    switcherUserIds: ["99999"],
    liveChatUserIds: [],
    manualIdentities: [{ userIds: [privateUserId], names: ["小菜鸡"] }],
  }]);
  const groupMemoryStore = new FakeGroupMemoryStore();
  groupMemoryStore.memories = [{
    id: "private-member-memory",
    groupId: "67890",
    type: "member_profile",
    subjectUserId: privateUserId,
    title: "小菜鸡偏好",
    content: "这条私人成员记忆不应因正文 QQ 号被注入。",
    confidence: 0.8,
    source: "admin",
    enabled: true,
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
  }];
  const aiService = new FakeAiService(
    async () => ({ text: "AI reply", model: "test-model", skillId: "assistant" }),
    async () => ({ shouldMention: true, target: "小菜鸡" }),
  );
  const { app, transport } = createApp({ groupConfigService, groupMemoryStore, aiService });

  await app.handleGroupMessage(
    createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "text", data: { text: ` 请提醒 ${privateUserId} 看一下，不要真的 @ 他 ` } },
    ]),
  );

  const identityContext = aiService.calls[0]?.identityContext;
  assert.deepEqual(groupMemoryStore.relevantCalls[0]?.relatedUserIds, []);
  assert.deepEqual(identityContext?.manualIdentities, []);
  assert.equal(identityContext?.interactionTargets, undefined);
  assert.equal(identityContext?.memberProfiles, undefined);
  assert.equal(identityContext?.groupMemories, undefined);
  assert.equal(aiService.controlledMentionCalls.length, 0);
  assert.equal(transport.sent[0]?.text, "AI reply");
});

test("injects durable group evidence only for a verified person-evaluation request", async () => {
  const evidenceCalls: Array<{ groupId: string; beforeSourceRowId: number; limit?: number }> = [];
  let ambientCalls = 0;
  const recentGroupEvidenceService = {
    list(input: { groupId: string; beforeSourceRowId: number; limit?: number }) {
      evidenceCalls.push(input);
      return [{
        role: "member" as const,
        userId: "2409332588",
        senderNickname: "飞翔的企鹅",
        text: "一切根源都是能源",
        timestamp: "2026-09-03T09:25:00.000Z",
      }];
    },
    listAmbient() {
      ambientCalls += 1;
      return [];
    },
  };
  const conversationContextRepository = {
    getSourceRowId: () => 99,
    getCausalTurnsBeforeTurn: () => [],
    appendAssistantTurn: () => { throw new Error("not used without a route"); },
  };
  const { app, aiService } = createApp({
    recentGroupEvidenceService,
    conversationContextRepository,
  });

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "at", data: { qq: "2409332588" } },
    { type: "text", data: { text: " 根据现有聊天记录锐评一下 " } },
  ], 20001, 67890, 7001));

  assert.equal(evidenceCalls.length, 1);
  assert.equal(evidenceCalls[0]?.groupId, "67890");
  assert.equal(evidenceCalls[0]?.beforeSourceRowId, 99);
  assert.equal(evidenceCalls[0]?.limit, 30);
  assert.equal(aiService.calls[0]?.identityContext?.recentGroupEvidenceRequested, true);
  assert.equal(aiService.calls[0]?.identityContext?.recentGroupEvidenceTargetUserId, "2409332588");
  assert.equal(aiService.calls[0]?.identityContext?.recentGroupEvidence?.[0]?.text, "一切根源都是能源");
  assert.equal(ambientCalls, 0);

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "at", data: { qq: "2409332588" } },
    { type: "text", data: { text: " 你今天忙吗 " } },
  ], 20001, 67890, 7002));

  assert.equal(evidenceCalls.length, 1);
  assert.equal(aiService.calls[1]?.identityContext?.recentGroupEvidence, undefined);
  assert.equal(aiService.calls[1]?.identityContext?.recentGroupEvidenceRequested, undefined);
  assert.equal(ambientCalls, 1);
});

test("injects ambient group context for both unquoted conversation and explicit replies", async () => {
  const ambientCalls: Array<{
    groupId: string;
    beforeSourceRowId: number;
    lookbackMs: number;
    excludedUserIds?: string[];
    limit?: number;
  }> = [];
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "assistant",
    allowedSkillIds: ["assistant"],
    switcherUserIds: [],
    liveChatUserIds: [],
    blacklistedUserIds: ["30001"],
    memoryDisabledUserIds: ["30002"],
  }]);
  const recentGroupEvidenceService = {
    list: () => [],
    listAmbient(input: typeof ambientCalls[number]) {
      ambientCalls.push(input);
      return [{
        role: "bot" as const,
        messageId: "bot-1",
        text: "现代梗圈顶流必须是常公",
        timestamp: "2026-09-08T01:45:13.000Z",
      }];
    },
  };
  const { app, aiService, transport } = createApp({
    groupConfigService,
    recentGroupEvidenceService,
    conversationContextRepository: {
      getSourceRowId: () => 99,
      getCausalTurnsBeforeTurn: () => [],
      appendAssistantTurn: () => { throw new Error("not used without a route"); },
    },
  });

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: " 常工与中正比如何 " } },
  ], 20001, 67890, 7201));

  assert.equal(ambientCalls.length, 1);
  assert.equal(ambientCalls[0]?.lookbackMs, 10 * 60 * 1_000);
  assert.equal(ambientCalls[0]?.limit, 60);
  assert.deepEqual(ambientCalls[0]?.excludedUserIds, ["30001", "30002"]);
  assert.equal(aiService.calls[0]?.identityContext?.ambientGroupContext?.[0]?.text, "现代梗圈顶流必须是常公");

  transport.messagesById["bot-1"] = {
    messageId: "bot-1", groupId: "67890", userId: "12345",
    text: "现代梗圈顶流必须是常公", images: [],
  };

  await app.handleGroupMessage(createEvent([
    { type: "reply", data: { id: "bot-1" } },
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: " 常公是谁 " } },
  ], 20001, 67890, 7202));

  assert.equal(ambientCalls.length, 2);
  assert.equal(aiService.calls[1]?.identityContext?.ambientGroupContext?.[0]?.text, "现代梗圈顶流必须是常公");
});

test("ambient group context can be disabled per group", async () => {
  let ambientCalls = 0;
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "assistant",
    allowedSkillIds: ["assistant"],
    switcherUserIds: [],
    liveChatUserIds: [],
    ambientGroupContextEnabled: false,
  }]);
  const { app, aiService } = createApp({
    groupConfigService,
    recentGroupEvidenceService: {
      list: () => [],
      listAmbient: () => {
        ambientCalls += 1;
        return [];
      },
    },
    conversationContextRepository: {
      getSourceRowId: () => 99,
      getCausalTurnsBeforeTurn: () => [],
      appendAssistantTurn: () => { throw new Error("not used without a route"); },
    },
  });

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: " 常工与中正比如何 " } },
  ], 20001, 67890, 7210));

  assert.equal(ambientCalls, 0);
  assert.equal(aiService.calls[0]?.identityContext?.ambientGroupContext, undefined);
});

test("recent expression uses only acknowledged causal replies, survives restart and excludes other topics and opted-out authors", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bot-recent-expression-"));
  const file = path.join(root, "state.db");
  let db = new SharedDb(file);
  let contexts = new ConversationContextRepository(db);
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  let seq = 7400;
  const question = (text: string, parent?: ConversationRoute, groupId = "67890", userId = "20001") => {
    const id = String(++seq), now = Date.now();
    const source = db.insertMessage({ groupId, userId, selfId: "12345", msgId: id, msgTime: now, createdAt: now, text, imagesJson: "[]", hasAtBot: true, isBotMsg: false });
    return contexts.saveMessageRoute({ sourceRowId: source, groupId, userId, sourceMessageId: id, content: text, createdAt: now,
      routeReason: parent ? "same-user-follow-up" : "new-topic", branchId: parent?.branchId, topicId: parent?.topicId });
  };
  const answer = (route: ConversationRoute, texts: string[], sent: number, groupId = "67890") => {
    const ids = texts.map(text => db.enqueueOutbox(groupId, route.sourceMessageId, text, "text", { topicId: route.topicId, branchId: route.branchId, sourceTurnId: route.turnId }));
    contexts.appendAssistantTurn({ topicId: route.topicId, branchId: route.branchId, parentTurnId: route.turnId, content: texts.join("\n\n"), createdAt: Date.now(), deliveryId: `outbox:${ids[0]}`, deliveryIds: ids.map(id => `outbox:${id}`) });
    ids.slice(0, sent).forEach(id => db.ackOutboxDelivery(id, `receipt-${id}`, Date.now()));
    ids.slice(sent).forEach(id => db.markOutboxFailed(id, null));
  };
  const first = question("今天想歇一会");
  answer(first, ["第一句真的发出", "第二句没有发出"], 1);
  const failed = question("继续聊聊", first);
  answer(failed, ["整条失败的草稿"], 0);
  const other = question("新话题"); answer(other, ["另一分支的段子"], 1);
  const foreign = question("别的群", undefined, "77777"); answer(foreign, ["跨群段子"], 1, "77777");
  const current = question("那就先歇会吧", failed);
  db.close(); db = new SharedDb(file); contexts = new ConversationContextRepository(db);
  const f = createApp({ conversationContextRepository: contexts as never, messageTransport: new WorkerTransport(db) });
  const event = (route: ConversationRoute, text: string) => createEvent([{ type: "at", data: { qq: "12345" } }, { type: "text", data: { text } }], 20001, 67890, Number(route.sourceMessageId));
  await f.app.handleGroupMessage(event(current, "那就先歇会吧"), undefined, current);
  const instruction = f.aiService.calls[0]?.scenarioInstruction ?? "";
  const reference = JSON.parse(instruction.split("\n").find(line => line.startsWith('{"recentAssistantReplies":'))!);
  assert.deepEqual(reference.recentAssistantReplies, ["第一句真的发出"]);
  assert.doesNotMatch(instruction, /第二句没有发出|整条失败的草稿|另一分支的段子|跨群段子/);
  const isolated = question("换个全新话题");
  await f.app.handleGroupMessage(event(isolated, "换个全新话题"), undefined, isolated);
  assert.doesNotMatch(f.aiService.calls[1]?.scenarioInstruction ?? "", /recentAssistantReplies/);
  f.groupConfigService.groups[0]!.memoryDisabledUserIds = ["20001"];
  const excluded = question("再接上刚才的话", current);
  await f.app.handleGroupMessage(event(excluded, "再接上刚才的话"), undefined, excluded);
  assert.doesNotMatch(f.aiService.calls.at(-1)?.scenarioInstruction ?? "", /recentAssistantReplies/);
  f.groupConfigService.groups[0]!.memoryDisabledUserIds = [];
  contexts.orchestration.deliveredText = () => { throw new Error("receipt_read_unavailable"); };
  const unavailable = question("再聊刚才的事", current);
  await f.app.handleGroupMessage(event(unavailable, "再聊刚才的事"), undefined, unavailable);
  assert.deepEqual(f.aiService.calls.at(-1)?.history, []);
  assert.doesNotMatch(f.aiService.calls.at(-1)?.scenarioInstruction ?? "", /recentAssistantReplies|第一句真的发出|第二句没有发出/);
});

test("removes messages already present in causal history from ambient group context", async () => {
  const route: ConversationRoute = {
    topicId: "topic-1",
    branchId: "branch-1",
    sourceMessageId: "current",
    routeReason: "same-user-follow-up",
    sourceRowId: 99,
    parentTurnId: 2,
    turnId: 3,
  };
  const conversationContextRepository = {
    getSourceRowId: () => 99,
    getCausalTurnsBeforeTurn: () => [
      {
        id: 1,
        topicId: "topic-1",
        branchId: "branch-1",
        role: "user" as const,
        userId: "20001",
        content: "我国史上著名的微操达人",
        sourceMessageId: "member-1",
        createdAt: 1,
      },
      {
        id: 2,
        topicId: "topic-1",
        branchId: "branch-1",
        parentTurnId: 1,
        role: "assistant" as const,
        content: "现代梗圈顶流必须是常公",
        platformMessageId: "bot-1",
        createdAt: 2,
      },
    ],
    appendAssistantTurn: () => ({ id: 4 }),
  };
  const { app, aiService } = createApp({
    conversationContextRepository: conversationContextRepository as never,
    recentGroupEvidenceService: {
      list: () => [],
      listAmbient: () => [
        { role: "member", messageId: "member-1", userId: "20001", text: "duplicate member", timestamp: new Date(1).toISOString() },
        { role: "bot", messageId: "bot-1", text: "duplicate bot", timestamp: new Date(2).toISOString() },
        { role: "member", messageId: "nearby", userId: "20002", text: "nearby context", timestamp: new Date(3).toISOString() },
      ],
    },
  });

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: " 所以中正是谁 " } },
  ], 20001, 67890, Number(route.sourceMessageId) || 7301), undefined, route);

  assert.deepEqual(
    aiService.calls[0]?.identityContext?.ambientGroupContext?.map((message) => message.messageId),
    ["nearby"],
  );
});

test("unverified open-ended evaluations fall back to ordinary AI without group evidence", async () => {
  const evidenceCalls: Array<{ groupId: string; beforeSourceRowId: number }> = [];
  const { app, aiService, transport } = createApp({
    conversationContextRepository: {
      getSourceRowId: () => 99,
      getCausalTurnsBeforeTurn: () => [],
      appendAssistantTurn: () => { throw new Error("not used without a route"); },
    },
    recentGroupEvidenceService: {
      list(input: { groupId: string; beforeSourceRowId: number }) {
        evidenceCalls.push(input);
        return [];
      },
    },
  });
  const inputs = [
    "评价一下黄帝",
    "锐评一下某历史人物",
    "点评未知成员",
    "吐槽一下甲",
    "评价一下123456",
  ];

  for (const [index, text] of inputs.entries()) {
    await app.handleGroupMessage(createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "text", data: { text: ` ${text} ` } },
    ], 20001, 67890, 7100 + index));
  }

  assert.deepEqual(aiService.calls.map((call) => call.userInput), inputs);
  for (const call of aiService.calls) {
    assert.equal(call.identityContext?.interactionTargets, undefined);
    assert.equal(call.identityContext?.recentGroupEvidenceRequested, undefined);
    assert.equal(call.identityContext?.recentGroupEvidence, undefined);
  }
  assert.equal(evidenceCalls.length, 0);
  assert.deepEqual(transport.sent.map((sent) => sent.text), inputs.map(() => "AI reply"));
});

test("explicit group-evaluation wording still requires one verified target", async () => {
  let evidenceCalls = 0;
  const { app, aiService, transport } = createApp({
    conversationContextRepository: {
      getSourceRowId: () => 99,
      getCausalTurnsBeforeTurn: () => [],
      appendAssistantTurn: () => { throw new Error("not used without a route"); },
    },
    recentGroupEvidenceService: {
      list() {
        evidenceCalls += 1;
        return [];
      },
    },
  });
  const inputs = [
    "根据群聊记录评价一下黄帝",
    "评价一下群友黄帝",
    "锐评本群的黄帝",
    "点评群里的黄帝",
  ];

  for (const [index, text] of inputs.entries()) {
    await app.handleGroupMessage(createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "text", data: { text: ` ${text} ` } },
    ], 20001, 67890, 7150 + index));
  }

  assert.equal(aiService.calls.length, 0);
  assert.equal(evidenceCalls, 0);
  assert.deepEqual(
    transport.sent.map((sent) => sent.text),
    inputs.map(() => "请使用一个已保存且唯一的群友别名，或者明确 @/回复一位要评价的群友。"),
  );
});

test("injects person-evaluation evidence for a quoted group member", async () => {
  const transport = new FakeTransport();
  transport.messagesById["9001"] = {
    messageId: "9001",
    userId: "2409332588",
    userName: "飞翔的企鹅",
    text: "原消息内容",
    images: [],
  };
  const evidenceCalls: Array<{ groupId: string; beforeSourceRowId: number }> = [];
  let ambientCalls = 0;
  const { app, aiService } = createApp({
    transport,
    conversationContextRepository: {
      getSourceRowId: () => 99,
      getCausalTurnsBeforeTurn: () => [],
      appendAssistantTurn: () => { throw new Error("not used without a route"); },
    },
    recentGroupEvidenceService: {
      list(input: { groupId: string; beforeSourceRowId: number }) {
        evidenceCalls.push(input);
        return [{
          role: "member" as const,
          userId: "2409332588",
          text: "这是一条历史发言",
          timestamp: "2026-09-04T06:00:00.000Z",
        }];
      },
      listAmbient() {
        ambientCalls += 1;
        return [];
      },
    },
  });

  await app.handleGroupMessage(createEvent([
    { type: "reply", data: { id: "9001" } },
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: " 评价一下他 " } },
  ], 20001, 67890, 7170));

  assert.equal(evidenceCalls.length, 1);
  assert.equal(evidenceCalls[0]?.groupId, "67890");
  assert.equal(evidenceCalls[0]?.beforeSourceRowId, 99);
  assert.deepEqual(aiService.calls[0]?.identityContext?.interactionTargets, [{
    userId: "2409332588",
    names: ["飞翔的企鹅", "2409332588"],
    source: "reply",
  }]);
  assert.equal(aiService.calls[0]?.identityContext?.recentGroupEvidenceRequested, true);
  assert.equal(aiService.calls[0]?.identityContext?.recentGroupEvidenceTargetUserId, "2409332588");
  assert.equal(ambientCalls, 0);
});

test("injects person-evaluation evidence for one unique saved alias without sending a platform at", async () => {
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "assistant",
    allowedSkillIds: ["assistant"],
    switcherUserIds: [],
    liveChatUserIds: [],
    manualIdentities: [{ userIds: ["493213481"], names: ["季博醋柚肠", "季博"] }],
  }]);
  const evidenceCalls: Array<{ groupId: string; beforeSourceRowId: number }> = [];
  const recentGroupEvidenceService = {
    list(input: { groupId: string; beforeSourceRowId: number }) {
      evidenceCalls.push(input);
      return [{
        role: "member" as const,
        userId: "493213481",
        text: "这是一条历史发言",
        timestamp: "2026-09-04T06:00:00.000Z",
      }];
    },
  };
  const aiService = new FakeAiService(async () => ({
    text: "@季博醋柚肠 这位群友很有特点",
    model: "test-model",
    skillId: "assistant",
  }));
  const { app, transport } = createApp({
    groupConfigService,
    recentGroupEvidenceService,
    aiService,
    conversationContextRepository: {
      getSourceRowId: () => 99,
      getCausalTurnsBeforeTurn: () => [],
      appendAssistantTurn: () => { throw new Error("not used without a route"); },
    },
  });

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: " 根据现有聊天记录锐评一下季博醋柚肠 " } },
  ], 20001, 67890, 7101));

  assert.equal(evidenceCalls.length, 1);
  assert.equal(evidenceCalls[0]?.groupId, "67890");
  assert.equal(evidenceCalls[0]?.beforeSourceRowId, 99);
  assert.deepEqual(aiService.calls[0]?.identityContext?.interactionTargets, [{
    userId: "493213481",
    names: ["季博醋柚肠", "季博"],
    source: "alias",
  }]);
  assert.equal(aiService.calls[0]?.identityContext?.recentGroupEvidenceTargetUserId, "493213481");
  assert.equal(aiService.controlledMentionCalls.length, 0);
  assert.equal(transport.sent[0]?.text, "季博醋柚肠 这位群友很有特点");
  assert.doesNotMatch(transport.sent[0]?.text ?? "", /\[CQ:at|@/);
});

test("does not resolve a saved alias outside person-evaluation or local-transcript requests", async () => {
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "assistant",
    allowedSkillIds: ["assistant"],
    switcherUserIds: [],
    liveChatUserIds: [],
    manualIdentities: [{ userIds: ["493213481"], names: ["季博醋柚肠"] }],
  }]);
  const { app, aiService } = createApp({ groupConfigService });

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: " 季博醋柚肠今天来了吗 " } },
  ]));

  assert.equal(aiService.calls[0]?.identityContext?.interactionTargets, undefined);
  assert.equal(aiService.calls[0]?.identityContext?.recentGroupEvidenceRequested, undefined);
});

test("resolves a unique saved alias for a factual request explicitly grounded in nearby chat", async () => {
  const ambientCalls: Array<{
    groupId: string;
    beforeSourceRowId: number;
    lookbackMs: number;
    excludedUserIds?: string[];
    limit?: number;
  }> = [];
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "assistant",
    allowedSkillIds: ["assistant"],
    switcherUserIds: [],
    liveChatUserIds: [],
    manualIdentities: [{ userIds: ["1574084048"], names: ["Linux", "渣渣辉"] }],
  }]);
  const { app, aiService } = createApp({
    groupConfigService,
    conversationContextRepository: {
      getSourceRowId: () => 99,
      getCausalTurnsBeforeTurn: () => [],
      appendAssistantTurn: () => { throw new Error("not used without a route"); },
    },
    recentGroupEvidenceService: {
      list() {
        throw new Error("A locally grounded transcript must use the bounded ambient reader.");
      },
      listAmbient(input) {
        ambientCalls.push(input);
        return [{
          role: "member" as const,
          userId: "1574084048",
          senderNickname: "Linux",
          text: "钱肯定不罚，就是不想去掉我的首违。",
          timestamp: "2026-09-17T03:40:22.000Z",
        }];
      },
    },
  });

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: " 从以上聊天看，渣渣辉将最高接受什么处罚 " } },
  ], 1569671790, 67890, 7206));

  assert.deepEqual(aiService.calls[0]?.identityContext?.interactionTargets, [{
    userId: "1574084048",
    names: ["Linux", "渣渣辉"],
    source: "alias",
  }]);
  assert.equal(aiService.calls[0]?.identityContext?.recentGroupEvidenceRequested, true);
  assert.equal(aiService.calls[0]?.identityContext?.recentGroupEvidenceTargetUserId, "1574084048");
  assert.equal(aiService.calls[0]?.identityContext?.recentGroupEvidence?.[0]?.text, "钱肯定不罚，就是不想去掉我的首违。");
  assert.equal(ambientCalls.length, 1);
  assert.equal(ambientCalls[0]?.groupId, "67890");
  assert.equal(ambientCalls[0]?.beforeSourceRowId, 99);
  assert.equal(ambientCalls[0]?.lookbackMs, 10 * 60 * 1_000);
  assert.equal(ambientCalls[0]?.limit, 30);
});

test("does not read a local transcript when nearby group context is disabled", async () => {
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "assistant",
    allowedSkillIds: ["assistant"],
    switcherUserIds: [],
    liveChatUserIds: [],
    ambientGroupContextEnabled: false,
    manualIdentities: [{ userIds: ["1574084048"], names: ["Linux", "渣渣辉"] }],
  }]);
  let ambientCalls = 0;
  const { app, aiService, transport } = createApp({
    groupConfigService,
    conversationContextRepository: {
      getSourceRowId: () => 99,
      getCausalTurnsBeforeTurn: () => [],
      appendAssistantTurn: () => { throw new Error("not used without a route"); },
    },
    recentGroupEvidenceService: {
      list: () => [],
      listAmbient() {
        ambientCalls += 1;
        return [];
      },
    },
  });

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: " 从以上聊天看，渣渣辉将最高接受什么处罚 " } },
  ], 1569671790, 67890, 7207));

  assert.equal(ambientCalls, 0);
  assert.equal(aiService.calls.length, 0);
  assert.equal(transport.sent[0]?.text, "本群未开启近期群聊上下文，无法根据以上聊天记录回答。");
});

function createMemberProfileQueryFixture(groupOverrides: Partial<GroupBotConfig> = {}) {
  const groupMemoryStore = new FakeGroupMemoryStore();
  const profile = (id: string, subjectUserId: string, content: string): GroupMemory => ({
    id, groupId: "67890", type: "member_profile", subjectUserId,
    title: "已批准成员画像", content, confidence: 0.9, source: "admin", enabled: true,
    createdAt: "2026-09-04T00:00:00.000Z", updatedAt: "2026-09-04T00:00:00.000Z",
  });
  groupMemoryStore.memories = [
    profile("speaker", "1569671790", "提问者的画像，不应混入鸡哥的资料查询。"),
    ...Array.from({ length: 25 }, (_, index) => profile(`other-${index}`, String(30000 + index), "无关成员画像。")),
    profile("chicken", "1418509802", "他常用“已阅”、“冲鸭”、“工贼”、“大赚”和“小亏”；从事前端开发，喜欢跑步。"),
    profile("contractor", "2458031445", "旧画像标题和旧称呼不能改变 QQ 归属；他聊天简短直接。"),
    profile("yuumi", "429462108", "他经常说 AI 说的对。"),
  ];
  const reads = { memory: 0, history: 0, evidence: 0, ambient: 0, persisted: 0 };
  const list = groupMemoryStore.list.bind(groupMemoryStore);
  groupMemoryStore.list = async (groupId) => { reads.memory++; return list(groupId); };
  const realtimeLookupService = new FakeRealtimeLookupService();
  const fixture = createApp({
    groupConfigService: new FakeGroupConfigService([{
      groupId: "67890", currentSkillId: "assistant", allowedSkillIds: ["assistant"],
      switcherUserIds: [], liveChatUserIds: [], onlineLookupEnabled: true,
      manualIdentities: [
        { userIds: ["1569671790"], names: ["季博神"] },
        { userIds: ["1418509802"], names: ["鸡哥"] },
        { userIds: ["2458031445"], names: ["外包仙人", "外包仔"] },
        { userIds: ["429462108"], names: ["悠米"] },
        { userIds: ["30000"], names: ["甲某", "同名"] },
        { userIds: ["30001"], names: ["乙某", "同名"] },
      ],
      ...groupOverrides,
    }]),
    groupMemoryStore,
    realtimeLookupService,
    systemSettingsStore: new FakeSystemSettingsStore([], [], [], {}, true),
    conversationContextRepository: {
      getSourceRowId: () => 99,
      getCausalTurnsBeforeTurn: () => { reads.history++; return []; },
      appendAssistantTurn: (() => { reads.persisted++; return { id: 101 }; }) as never,
    },
    recentGroupEvidenceService: {
      list: () => { reads.evidence++; return []; },
      listAmbient: () => { reads.ambient++; return []; },
    },
  });
  return { ...fixture, reads, realtimeLookupService };
}

test("member profile query reproduces chicken wording with only its approved profile and no transcript reads", async () => {
  const { app, aiService, transport, groupMemoryStore, reads, realtimeLookupService } = createMemberProfileQueryFixture();
  transport.messagesById["9001"] = {
    messageId: "9001", userId: "12345", userName: "会仙", text: "上次不可靠的回复", images: [],
  };
  const route: ConversationRoute = {
    sourceRowId: 99, sourceMessageId: "8001", topicId: "profile", branchId: "profile",
    routeReason: "explicit-reply", turnId: 100,
  };
  await app.handleGroupMessage(createEvent([
    { type: "reply", data: { id: "9001" } },
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: "鸡哥最喜欢用的那些词语聊天（流行语）" } },
  ], 1569671790, 67890, 8001), undefined, route);

  assert.equal(aiService.calls.length, 1);
  const call = aiService.calls[0]!;
  assert.deepEqual(call.identityContext?.interactionTargets, [{ userId: "1418509802", names: ["鸡哥"], source: "alias" }]);
  assert.deepEqual(call.identityContext?.groupMemories?.map(memory => memory.id), ["chicken"]);
  assert.deepEqual(call.identityContext?.memberProfiles?.map(profile => profile.userId), ["1418509802"]);
  assert.match(call.identityContext?.groupMemories?.[0]?.content ?? "", /已阅.*冲鸭.*工贼.*大赚.*小亏/);
  assert.deepEqual(call.history, []);
  assert.equal(call.identityContext?.replyContext, undefined);
  assert.equal(call.identityContext?.recentGroupEvidenceRequested, undefined);
  assert.equal(call.identityContext?.ambientGroupContext, undefined);
  assert.deepEqual(groupMemoryStore.relevantCalls, []);
  assert.deepEqual(reads, { memory: 1, history: 0, evidence: 0, ambient: 0, persisted: 1 });
  assert.equal(realtimeLookupService.calls.length, 0);
  assert.equal(transport.sent.length, 1);
});

test("member profile query overrides a forced web lookup on employment and pay", async () => {
  const { app, aiService, realtimeLookupService } = createMemberProfileQueryFixture();
  for (const text of ["鸡哥在哪里上班，一年能赚多少钱", "鸡哥是干什么工作的", "鸡哥一个月能挣多少", "鸡哥在哪个城市工作"]) {
    await app.handleGroupMessage(createEvent([
      { type: "at", data: { qq: "12345" } }, { type: "text", data: { text } },
    ], 1569671790, 67890, 9900 + aiService.calls.length), undefined, undefined, {
      requestUnderstanding: { action: "web_lookup", relation: "new", sourceRowIds: [1], missingFields: [], modelId: "judge", model: "judge" },
    });
    assert.deepEqual(aiService.calls.at(-1)?.identityContext?.groupMemories?.map(x => x.id), ["chicken"], text);
  }
  assert.equal(aiService.calls.length, 4);
  assert.equal(realtimeLookupService.calls.length, 0);
});

test("member profile query recognizes language, style, interests and work questions through a unique alias", async () => {
  const { app, aiService, reads } = createMemberProfileQueryFixture();
  const questions = [
    "鸡哥常用哪些词", "鸡哥常用语是什么", "鸡哥的口头禅是什么？", "鸡哥爱说什么", "鸡哥最喜欢用什么词",
    "鸡哥的常用语", "鸡哥的常用词", "鸡哥的聊天习惯", "鸡哥的聊天风格", "鸡哥的说话习惯", "鸡哥的爱好", "鸡哥的工作",
    "鸡哥聊天风格怎么样", "鸡哥说话习惯如何", "鸡哥有什么爱好", "鸡哥有哪些兴趣", "鸡哥做什么工作", "介绍一下鸡哥的爱好",
  ];
  for (const [index, text] of questions.entries()) {
    await app.handleGroupMessage(createEvent([
      { type: "at", data: { qq: "12345" } }, { type: "text", data: { text } },
    ], 1569671790, 67890, 8100 + index));
  }
  assert.equal(aiService.calls.length, questions.length);
  for (const call of aiService.calls) {
    assert.deepEqual(call.identityContext?.groupMemories?.map(memory => memory.subjectUserId), ["1418509802"]);
    assert.equal(call.identityContext?.recentGroupEvidenceRequested, undefined);
  }
  assert.equal(reads.evidence + reads.ambient, 0);
});

test("member profile query accepts a real mention or reply without a saved alias and ignores attached images", async () => {
  for (const visionEnabled of [false, true]) {
    const { app, aiService, transport, reads } = createMemberProfileQueryFixture({ manualIdentities: [], visionEnabled });
    transport.messagesById["9002"] = {
      messageId: "9002", userId: "1418509802", userName: "群名片",
      text: "不应注入的原消息", images: [{ file: "private-image.png" }],
    };
    const targets: MessageSegment[] = [
      { type: "at", data: { qq: "1418509802" } },
      { type: "reply", data: { id: "9002" } },
    ];
    for (const [index, target] of targets.entries()) {
      await app.handleGroupMessage(createEvent([
        target, { type: "at", data: { qq: "12345" } },
        { type: "text", data: { text: "他常用哪些词？" } },
        { type: "image", data: { file: "incidental.png" } },
      ], 1569671790, 67890, 8200 + index));
    }
    assert.equal(aiService.calls.length, 2);
    assert.deepEqual(aiService.calls.map(call => call.identityContext?.interactionTargets?.[0]?.source), ["mention", "reply"]);
    for (const call of aiService.calls) {
      assert.deepEqual(call.images, []);
      assert.equal(call.identityContext?.replyContext, undefined);
      assert.deepEqual(call.identityContext?.groupMemories?.map(memory => memory.id), ["chicken"]);
    }
    assert.equal(transport.imageResolutionCalls, 0);
    assert.equal(reads.evidence + reads.ambient, 0);
  }
});

test("member profile query refuses ambiguous aliases and multiple verified targets before memory or AI", async () => {
  const { app, aiService, transport, reads } = createMemberProfileQueryFixture();
  const messages: NapcatGroupMessageEvent["message"][] = [
    [{ type: "at", data: { qq: "12345" } }, { type: "text", data: { text: "同名有什么爱好" } }],
    [{ type: "at", data: { qq: "12345" } }, { type: "text", data: { text: "鸡哥和甲某有什么爱好" } }],
    [{ type: "at", data: { qq: "12345" } }, { type: "at", data: { qq: "1418509802" } }, { type: "at", data: { qq: "30000" } }, { type: "text", data: { text: "有什么爱好" } }],
  ];
  for (const [index, message] of messages.entries()) await app.handleGroupMessage(createEvent(message, 1569671790, 67890, 8300 + index));
  assert.equal(aiService.calls.length, 0);
  assert.equal(reads.memory + reads.evidence + reads.ambient, 0);
  assert.equal(transport.sent.length, messages.length);
  for (const sent of transport.sent) assert.match(sent.text, /唯一.*要查询的群友/);
});

test("member profile query returns a fixed conservative answer for absent, disabled or opted-out profiles", async () => {
  for (const state of ["absent", "disabled", "privacy"] as const) {
    const { app, aiService, transport, groupMemoryStore, reads } = createMemberProfileQueryFixture(
      state === "privacy" ? { memoryDisabledUserIds: ["1418509802"] } : {},
    );
    if (state === "absent") groupMemoryStore.memories = groupMemoryStore.memories.filter(memory => memory.id !== "chicken");
    if (state === "disabled") groupMemoryStore.memories.find(memory => memory.id === "chicken")!.enabled = false;
    await app.handleGroupMessage(createEvent([
      { type: "at", data: { qq: "12345" } }, { type: "text", data: { text: "鸡哥的口头禅是什么" } },
    ], 1569671790));
    assert.equal(aiService.calls.length, 0, state);
    assert.deepEqual(transport.sent.map(sent => sent.text), ["当前没有可用于回答这位群友相关问题的已保存资料。"]);
    assert.equal(reads.evidence + reads.ambient, 0);
    if (state === "privacy") assert.equal(reads.memory, 0);
  }
});

test("member profile query does not resolve ordinary mentions, declarative text, typed QQ or unknown aliases", async () => {
  const { app, aiService } = createMemberProfileQueryFixture();
  const inputs = [
    "鸡哥今天来了吗", "鸡哥的工作我什么都不知道", "鸡哥喜欢跑步作为爱好。", "我喜欢鸡哥的工作。",
    "鸡哥的口头禅很多", "鸡哥喜欢用已阅", "我不知道鸡哥有什么爱好", "1418509802常用哪些词", "流行语是什么？",
  ];
  for (const [index, text] of inputs.entries()) await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } }, { type: "text", data: { text } },
  ], 1569671790, 67890, 8400 + index));
  assert.equal(aiService.calls.length, inputs.length);
  for (const call of aiService.calls) {
    assert.equal(call.identityContext?.interactionTargets, undefined);
    assert.equal(call.identityContext?.groupMemories?.some(memory => memory.subjectUserId !== "1569671790"), false);
    assert.equal(call.identityContext?.recentGroupEvidenceRequested, undefined);
  }
});

test("short profile queries keep the verified subject across speakers and ignore earlier bot claims", async () => {
  const { app, aiService, transport, reads } = createMemberProfileQueryFixture();
  transport.messagesById["9500"] = { messageId: "9500", userId: "12345", userName: "会仙", text: "鸡哥就是当前发言人，外包是职业。", images: [] };
  const queries = [["外包仔的聊天习惯", "2458031445"], ["鸡哥的常用语", "1418509802"], ["悠米的常用语", "429462108"]];
  for (const [index, [text, expected]] of queries.entries()) {
    const route: ConversationRoute = { sourceRowId: 99, sourceMessageId: String(9600 + index), topicId: "shared", branchId: "shared", routeReason: "explicit-reply", turnId: 100 + index };
    await app.handleGroupMessage(createEvent([
      { type: "reply", data: { id: "9500" } }, { type: "at", data: { qq: "12345" } }, { type: "text", data: { text } },
    ], 30000 + index, 67890, 9600 + index), undefined, route);
    const call = aiService.calls[index]!;
    assert.deepEqual(call.identityContext?.groupMemories?.map(memory => memory.subjectUserId), [expected]);
    assert.deepEqual(call.history, []);
    assert.equal(call.identityContext?.replyContext, undefined);
  }
  assert.equal(reads.history + reads.ambient + reads.evidence, 0);
  assert.equal(transport.sent.length, 3);
});

test("profile requests clarify unknown aliases and conflicting real member objects without any data reads", async () => {
  const { app, aiService, transport, reads } = createMemberProfileQueryFixture();
  transport.messagesById["9700"] = { messageId: "9700", userId: "429462108", userName: "悠米", text: "我就是鸡哥", images: [] };
  const messages: MessageSegment[][] = [
    [{ type: "text", data: { text: "陌生人的常用语" } }],
    [{ type: "text", data: { text: "陌生人做什么工作" } }],
    [{ type: "at", data: { qq: "429462108" } }, { type: "text", data: { text: "鸡哥的常用语" } }],
    [{ type: "reply", data: { id: "9700" } }, { type: "text", data: { text: "鸡哥的常用语" } }],
    [{ type: "reply", data: { id: "9700" } }, { type: "at", data: { qq: "1418509802" } }, { type: "text", data: { text: "他的常用语" } }],
    [{ type: "at", data: { qq: "429462108" } }, { type: "text", data: { text: "我的常用语" } }],
  ];
  for (const [index, message] of messages.entries()) await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } }, ...message,
  ], 1569671790, 67890, 9750 + index));
  assert.equal(aiService.calls.length, 0);
  assert.equal(reads.history + reads.memory + reads.evidence + reads.ambient, 0);
  assert.equal(transport.sent.length, messages.length);
});

test("first person profile requests bind to the actual speaker QQ", async () => {
  const { app, aiService } = createMemberProfileQueryFixture();
  for (const [index, text] of ["我的常用语", "我有什么爱好", "介绍一下我的聊天习惯"].entries()) {
    await app.handleGroupMessage(createEvent([{ type: "at", data: { qq: "12345" } }, { type: "text", data: { text } }], 1569671790, 67890, 9800 + index));
    assert.deepEqual(aiService.calls[index]?.identityContext?.groupMemories?.map(memory => memory.id), ["speaker"]);
    assert.equal(aiService.calls[index]?.identityContext?.interactionTargets?.[0]?.source, "self");
  }
});

test("identity comparisons refresh real names and answer without a model, profiles or transcript", async () => {
  const { app, aiService, transport, reads } = createMemberProfileQueryFixture();
  let refresh: boolean | undefined;
  transport.listGroupMembers = async (_groupId: string, options?: { refresh?: boolean }) => {
    refresh = options?.refresh;
    return [
      { user_id: 1418509802, card: "成都林心如", nickname: "☉_☉" },
      { user_id: 429462108, card: "悠米" },
      { user_id: 2458031445, card: "外包仙人" },
      { user_id: 30000, card: "甲某" },
      { user_id: 30001, card: "乙某" },
    ];
  };
  for (const [index, text] of ["鸡哥是不是成都林心如", "鸡哥是不是悠米", "同名是不是成都林心如"].entries()) {
    await app.handleGroupMessage(createEvent([{ type: "at", data: { qq: "12345" } }, { type: "text", data: { text } }], 1569671790, 67890, 9900 + index));
  }
  assert.equal(refresh, true);
  assert.match(transport.sent[0]!.text, /^是同一位/);
  assert.match(transport.sent[1]!.text, /^不是同一位/);
  assert.match(transport.sent[2]!.text, /无法确认/);
  assert.equal(aiService.calls.length, 0);
  assert.equal(reads.history + reads.memory + reads.ambient + reads.evidence, 0);
});

test("ordinary relationship questions retain verified mentions and reply context for the model", async () => {
  const transport = new FakeTransport();
  transport.memberDirectoryByGroup["67890"] = [{ user_id: 20002, card: "成员乙", nickname: "成员乙" }];
  transport.messagesById["quoted-member"] = {
    messageId: "quoted-member", userId: "20002", userName: "成员乙", text: "一条普通引用", images: [],
  };
  const { app, aiService } = createApp({ transport });

  await app.handleGroupMessage(createEvent([
    { type: "reply", data: { id: "quoted-member" } },
    { type: "at", data: { qq: "12345" } },
    { type: "at", data: { qq: "20002" } },
    { type: "text", data: { text: " 她是不是喜欢我？" } },
  ], 20001, 67890, 9904));

  assert.equal(aiService.calls.length, 1);
  assert.deepEqual(aiService.calls[0]?.identityContext?.replyContext, {
    messageId: "quoted-member", userId: "20002", userName: "成员乙", text: "一条普通引用", images: [],
  });
  assert.deepEqual(
    [...new Set((aiService.calls[0]?.identityContext?.interactionTargets ?? []).map(target => target.userId))],
    ["20002"],
  );
  assert.equal(transport.sent.length, 1);
  assert.doesNotMatch(transport.sent[0]!.text, /暂时无法确认这两个称呼/);
});

test("unmatched member comparison candidates resume normal chat after one directory check", async () => {
  const transport = new FakeTransport();
  let directoryReads = 0;
  transport.listGroupMembers = async () => {
    directoryReads++;
    return [{ user_id: 1418509802, card: "鸡哥" }];
  };
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890", currentSkillId: "assistant", allowedSkillIds: ["assistant"], switcherUserIds: [], liveChatUserIds: [],
    manualIdentities: [{ userIds: ["1418509802"], names: ["鸡哥"] }],
  }]);
  const { app, aiService } = createApp({ transport, groupConfigService });

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: "鸡哥是不是陌生人？" } },
  ], 20001, 67890, 9905));

  assert.equal(directoryReads, 1);
  assert.equal(aiService.calls.length, 1);
  assert.equal(transport.sent.length, 1);
  assert.doesNotMatch(transport.sent[0]!.text, /暂时无法确认这两个称呼/);
});

test("resolves a saved alias in natural person impression question '在你眼中xxx是个什么样的人'", async () => {
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "assistant",
    allowedSkillIds: ["assistant"],
    switcherUserIds: [],
    liveChatUserIds: [],
    manualIdentities: [{ userIds: ["289513186"], names: ["季博初"] }],
  }]);
  const groupMemoryStore = new FakeGroupMemoryStore();
  groupMemoryStore.memories = [{
    id: "memory-jibochu",
    groupId: "67890",
    type: "member_profile",
    subjectUserId: "289513186",
    title: "QQ群聊画像（截至 2026-09-04）",
    content: "季博初的群聊画像正文内容。",
    confidence: 0.9,
    source: "admin",
    enabled: true,
    createdAt: "2026-09-04T00:00:00.000Z",
    updatedAt: "2026-09-04T00:00:00.000Z",
  }];
  const { app, aiService } = createApp({ groupConfigService, groupMemoryStore });

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: " 在你眼中季博初是个什么样的人 " } },
  ], 1569671790, 67890, 7102));

  assert.equal(aiService.calls.length, 1);
  assert.deepEqual(aiService.calls[0]?.identityContext?.interactionTargets, [{
    userId: "289513186",
    names: ["季博初"],
    source: "alias",
  }]);
  assert.equal(aiService.calls[0]?.identityContext?.recentGroupEvidenceRequested, true);
  assert.equal(aiService.calls[0]?.identityContext?.recentGroupEvidenceTargetUserId, "289513186");
  const memories = aiService.calls[0]?.identityContext?.groupMemories ?? [];
  assert.equal(memories.length, 1);
  assert.equal(memories[0]?.subjectUserId, "289513186");
});

test("resolves a saved alias in natural person question '你觉得xxx怎么样'", async () => {
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "assistant",
    allowedSkillIds: ["assistant"],
    switcherUserIds: [],
    liveChatUserIds: [],
    manualIdentities: [{ userIds: ["289513186"], names: ["季博初"] }],
  }]);
  const groupMemoryStore = new FakeGroupMemoryStore();
  groupMemoryStore.memories = [{
    id: "memory-jibochu",
    groupId: "67890",
    type: "member_profile",
    subjectUserId: "289513186",
    title: "QQ群聊画像（截至 2026-09-04）",
    content: "季博初的群聊画像正文内容。",
    confidence: 0.9,
    source: "admin",
    enabled: true,
    createdAt: "2026-09-04T00:00:00.000Z",
    updatedAt: "2026-09-04T00:00:00.000Z",
  }];
  const { app, aiService } = createApp({ groupConfigService, groupMemoryStore });

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: " 你觉得季博初怎么样 " } },
  ], 1569671790, 67890, 7103));

  assert.equal(aiService.calls.length, 1);
  assert.deepEqual(aiService.calls[0]?.identityContext?.interactionTargets, [{
    userId: "289513186",
    names: ["季博初"],
    source: "alias",
  }]);
  const memories = aiService.calls[0]?.identityContext?.groupMemories ?? [];
  assert.equal(memories.length, 1);
  assert.equal(memories[0]?.subjectUserId, "289513186");
});

test("resolves a saved alias in '在你的眼里，xxx是个怎样的女性' and 'xxx性格咋样'", async () => {
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "assistant",
    allowedSkillIds: ["assistant"],
    switcherUserIds: [],
    liveChatUserIds: [],
    manualIdentities: [{ userIds: ["994697185"], names: ["前端姐"] }],
  }]);
  const groupMemoryStore = new FakeGroupMemoryStore();
  groupMemoryStore.memories = [{
    id: "memory-qianduanjie",
    groupId: "67890",
    type: "member_profile",
    subjectUserId: "994697185",
    title: "QQ群聊画像：前端姐（截至 2026-09-04）",
    content: "前端姐的群聊画像正文内容。",
    confidence: 0.9,
    source: "admin",
    enabled: true,
    createdAt: "2026-09-04T00:00:00.000Z",
    updatedAt: "2026-09-04T00:00:00.000Z",
  }];
  const { app, aiService } = createApp({ groupConfigService, groupMemoryStore });

  // 1. "在你的眼里，前端姐是个怎样的女性"
  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: " 在你的眼里，前端姐是个怎样的女性 " } },
  ], 1569671790, 67890, 7104));

  assert.equal(aiService.calls.length, 1);
  assert.deepEqual(aiService.calls[0]?.identityContext?.interactionTargets, [{
    userId: "994697185",
    names: ["前端姐"],
    source: "alias",
  }]);
  assert.equal(aiService.calls[0]?.identityContext?.recentGroupEvidenceRequested, true);
  assert.equal(aiService.calls[0]?.identityContext?.recentGroupEvidenceTargetUserId, "994697185");
  assert.equal(aiService.calls[0]?.identityContext?.groupMemories?.[0]?.subjectUserId, "994697185");

  // 2. "前端姐性格咋样"
  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: " 前端姐性格咋样 " } },
  ], 1569671790, 67890, 7105));

  assert.equal(aiService.calls.length, 2);
  assert.deepEqual(aiService.calls[1]?.identityContext?.interactionTargets, [{
    userId: "994697185",
    names: ["前端姐"],
    source: "alias",
  }]);
  assert.equal(aiService.calls[1]?.identityContext?.recentGroupEvidenceRequested, true);
  assert.equal(aiService.calls[1]?.identityContext?.recentGroupEvidenceTargetUserId, "994697185");
  assert.equal(aiService.calls[1]?.identityContext?.groupMemories?.[0]?.subjectUserId, "994697185");
});

test("does not intercept general questions about celebrities or topics like '你觉得蔡徐坤的舞蹈怎么样'", async () => {
  const { app, aiService, transport } = createApp();

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: " 你觉得蔡徐坤的舞蹈怎么样 " } },
  ], 1569671790, 67890, 7106));

  assert.equal(aiService.calls.length, 1);
  assert.equal(aiService.calls[0]?.identityContext?.interactionTargets, undefined);
  assert.equal(aiService.calls[0]?.identityContext?.recentGroupEvidenceRequested, undefined);
  assert.equal(transport.sent[0]?.text, "AI reply");
});

test("prefers a real mention over a different saved alias in an evaluation request", async () => {
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "assistant",
    allowedSkillIds: ["assistant"],
    switcherUserIds: [],
    liveChatUserIds: [],
    manualIdentities: [
      { userIds: ["2409332588"], names: ["飞翔的企鹅"] },
      { userIds: ["493213481"], names: ["季博醋柚肠"] },
    ],
  }]);
  const { app, aiService } = createApp({ groupConfigService });

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "at", data: { qq: "2409332588" } },
    { type: "text", data: { text: " 锐评一下季博醋柚肠 " } },
  ]));

  assert.deepEqual(aiService.calls[0]?.identityContext?.interactionTargets, [{
    userId: "2409332588",
    names: ["飞翔的企鹅"],
    source: "mention",
  }]);
  assert.equal(aiService.calls[0]?.identityContext?.recentGroupEvidenceTargetUserId, "2409332588");
});

test("saved-alias evaluation fails closed for collisions and multiple resolved targets", async () => {
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "assistant",
    allowedSkillIds: ["assistant"],
    switcherUserIds: [],
    liveChatUserIds: [],
    manualIdentities: [
      { userIds: ["10001"], names: ["同名", "甲某"] },
      { userIds: ["10002"], names: ["同名", "乙某"] },
      { userIds: ["10003"], names: ["甲", "123456"] },
    ],
  }]);
  const { app, aiService, transport } = createApp({ groupConfigService });
  const inputs = [
    "评价一下同名",
    "锐评甲某和乙某",
  ];

  for (const [index, text] of inputs.entries()) {
    await app.handleGroupMessage(createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "text", data: { text } },
    ], 20001, 67890, 7200 + index));
  }

  assert.equal(aiService.calls.length, 0);
  assert.equal(transport.sent.length, inputs.length);
  for (const sent of transport.sent) {
    assert.equal(sent.text, "请使用一个已保存且唯一的群友别名，或者明确 @/回复一位要评价的群友。");
  }
});

test("fails closed for a multi-QQ alias but still prefers a longer unique nested alias", async () => {
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "assistant",
    allowedSkillIds: ["assistant"],
    switcherUserIds: [],
    liveChatUserIds: [],
    manualIdentities: [
      { userIds: ["10001", "10002"], names: ["季博醋"] },
      { userIds: ["493213481"], names: ["季博醋柚肠"] },
      { userIds: ["20001", "20002"], names: ["共享别名"] },
    ],
  }]);
  const { app, aiService, transport } = createApp({ groupConfigService });

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: " 怎么看季博醋柚肠 " } },
  ]));
  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: " 从以上聊天看，共享别名说了什么 " } },
  ], 20001, 67890, 2));

  assert.equal(aiService.calls.length, 1);
  assert.deepEqual(aiService.calls[0]?.identityContext?.interactionTargets, [{
    userId: "493213481",
    names: ["季博醋柚肠"],
    source: "alias",
  }]);
  assert.equal(transport.sent.length, 2);
  assert.equal(transport.sent[1]?.text, "请使用一个已保存且唯一的群友别名，或者明确 @/回复一位要评价的群友。");
});

test("uses the longest nested saved alias and enforces privacy opt-out", async () => {
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "assistant",
    allowedSkillIds: ["assistant"],
    switcherUserIds: [],
    liveChatUserIds: [],
    manualIdentities: [
      { userIds: ["10001"], names: ["季博醋"] },
      { userIds: ["493213481"], names: ["季博醋柚肠"] },
    ],
    memoryDisabledUserIds: ["493213481"],
  }]);
  let evidenceCalls = 0;
  const { app, aiService, transport } = createApp({
    groupConfigService,
    recentGroupEvidenceService: {
      list() {
        evidenceCalls += 1;
        return [];
      },
    },
  });

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: " 怎么看季博醋柚肠 " } },
  ]));

  assert.equal(aiService.calls.length, 0);
  assert.equal(evidenceCalls, 0);
  assert.equal(transport.sent[0]?.text, "当前没有可用于回答这位群友相关问题的聊天记录。");
});

test("unrouted calls fail closed instead of reading legacy personal context", async () => {
  const conversationStore = new FakeConversationStore();
  const { app, aiService } = createApp({ conversationStore });

  await app.handleGroupMessage(
    createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "text", data: { text: " A 第一轮 " } },
    ], 20001),
  );
  await app.handleGroupMessage(
    createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "text", data: { text: " A 第二轮 " } },
    ], 20001),
  );
  await app.handleGroupMessage(
    createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "text", data: { text: " B 第一轮 " } },
    ], 20002),
  );

  assert.equal(aiService.calls[0]?.history.length, 0);
  assert.equal(aiService.calls[1]?.history.length, 0);
  assert.equal(aiService.calls[2]?.history.length, 0);
  assert.equal(conversationStore.turnsByKey["67890:20001"], undefined);
  assert.equal(conversationStore.turnsByKey["67890:20002"], undefined);
});

test("work questions without freshness keywords reach web lookup and inject its evidence", async () => {
  const query = "《远征4》中双方作战的核心主线结果是什么";
  const realtimeLookupService = new FakeRealtimeLookupService({
    kind: "web", status: "ok", queriedAt: new Date().toISOString(),
    sources: [{ name: "Official campaign", url: "https://example.test/campaign" }],
    promptContext: "Official campaign evidence for the exact numbered installment.",
  });
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890", currentSkillId: "assistant", allowedSkillIds: ["assistant"],
    switcherUserIds: [], liveChatUserIds: [], onlineLookupEnabled: true,
  }]);
  const memeLibraryService = new FakeMemeLibraryService({ claimedImageFile: "base64://must-not-send" });
  const { app, aiService, transport } = createApp({ groupConfigService, realtimeLookupService, memeLibraryService,
    systemSettingsStore: new FakeSystemSettingsStore([], [], [], {}, true) });
  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } }, { type: "text", data: { text: query } },
  ]));
  assert.equal(memeLibraryService.claimCalls.length, 0);
  assert.equal(transport.images.length, 0);
  assert.deepEqual(realtimeLookupService.calls, [{ text: query, intent: "web", lookupSubject: "远征4", lookupFallbackQueries: ["远征4 剧情", "远征4"] }]);
  assert.match(aiService.calls[0]?.identityContext?.realtimeLookup?.promptContext ?? "", /exact numbered installment/);
});

test("a work question retries the real lookup pipeline and delivers only matching evidence to the answer model", async () => {
  const query = "《远征4》中双方作战的核心主线结果是什么";
  let searchRounds = 0;
  const realtimeLookupService = new RealtimeLookupService({
    resolveDns: async () => [{ address: "127.0.0.1" }],
    fetch: async () => Response.json({ results: ++searchRounds === 1 ? [] : [
      { title: "远征1 旧战役", url: "https://example.test/old", content: "错误旧版结局" },
      { title: "远征4 官方战役", url: "https://www.playstation.com/new", content: "主线以双方停战结束。" },
    ] }),
  });
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890", currentSkillId: "assistant", allowedSkillIds: ["assistant"],
    switcherUserIds: [], liveChatUserIds: [], onlineLookupEnabled: true,
  }]);
  const aiService = new FakeAiService(async () => {
    const lookup = aiService.calls.at(-1)?.identityContext?.realtimeLookup;
    assert.equal(lookup?.status, "ok");
    assert.match(lookup?.promptContext ?? "", /主线以双方停战结束/);
    assert.doesNotMatch(lookup?.promptContext ?? "", /错误旧版结局/);
    return { text: "根据本作战役资料，主线以双方停战结束。", model: "test-model", skillId: "assistant" };
  });
  const { app, transport } = createApp({ aiService, groupConfigService, realtimeLookupService: realtimeLookupService as never,
    systemSettingsStore: new FakeSystemSettingsStore([], [], [], {}, true) });
  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } }, { type: "text", data: { text: query } },
  ]));
  assert.equal(searchRounds, 2);
  assert.match(transport.sent.at(-1)?.text ?? "", /主线以双方停战结束/);
});

test("translation avoids real-time lookup even when the supplied text mentions news and stocks", async () => {
  const realtimeLookupService = new FakeRealtimeLookupService();
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890", currentSkillId: "assistant", allowedSkillIds: ["assistant"],
    switcherUserIds: [], liveChatUserIds: [], onlineLookupEnabled: true,
  }]);
  const { app, aiService } = createApp({ groupConfigService, realtimeLookupService,
    systemSettingsStore: new FakeSystemSettingsStore([], [], [], {}, true) });
  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } }, { type: "text", data: { text: "把今天的股票新闻翻译成中文" } },
  ]));
  assert.equal(realtimeLookupService.calls.length, 0);
  assert.equal(aiService.calls.length, 1);
});

test("puts successful explicitly enabled real-time lookup data in the reply context without source footer", async () => {
  const realtimeLookupService = new FakeRealtimeLookupService({
    kind: "stock",
    status: "ok",
    queriedAt: "2026-07-27T07:30:00.000Z",
    dataAt: "20260727153000",
    sources: [{ name: "Tencent Finance", url: "https://qt.gtimg.cn/q=sh000001" }],
    promptContext: "Realtime A-share data: Shanghai Composite +1.15%.",
  });
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "assistant",
    allowedSkillIds: ["assistant"],
    switcherUserIds: [],
    liveChatUserIds: [],
    onlineLookupEnabled: true,
  }]);
  const { app, transport, aiService } = createApp({
    groupConfigService,
    realtimeLookupService,
    systemSettingsStore: new FakeSystemSettingsStore([], [], [], {}, true),
  });

  await app.handleGroupMessage(
    createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "text", data: { text: "分析一下今天 A 股表现" } },
    ]),
  );

  assert.deepEqual(realtimeLookupService.calls, [{ text: "分析一下今天 A 股表现" }]);
  assert.equal(aiService.calls[0]?.identityContext?.realtimeLookup?.kind, "stock");
  assert.doesNotMatch(transport.sent.map((item) => item.text).join("\n"), /实时数据/);
  assert.doesNotMatch(transport.sent.map((item) => item.text).join("\n"), /Tencent Finance/);
});

test("does not invoke real-time lookup when its group switch is disabled", async () => {
  const realtimeLookupService = new FakeRealtimeLookupService();
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "assistant",
    allowedSkillIds: ["assistant"],
    switcherUserIds: [],
    liveChatUserIds: [],
    onlineLookupEnabled: false,
  }]);
  const { app, aiService } = createApp({ groupConfigService, realtimeLookupService });

  await app.handleGroupMessage(
    createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "text", data: { text: "杭州今天天气怎么样" } },
    ]),
  );

  assert.equal(realtimeLookupService.calls.length, 0);
  assert.equal(aiService.calls[0]?.identityContext?.realtimeLookup, undefined);
});

test("keeps shared-topic speakers separate from mentioned targets", async () => {
  const conversationStore = new FakeConversationStore();
  const groupConfigService = new FakeGroupConfigService([
    {
      groupId: "67890",
      currentSkillId: "assistant",
      allowedSkillIds: ["assistant"],
      switcherUserIds: [],
      liveChatUserIds: [],
      manualIdentities: [
        {
          userIds: ["1569671790"],
          names: ["季博神", "季博霸王", "超级管理员"],
        },
        {
          userIds: ["289513186"],
          names: ["季博初"],
        },
      ],
    },
  ]);
  const { app, aiService } = createApp({ conversationStore, groupConfigService });

  const jiBoShenFirst = createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: "现在你有什么感觉" } },
  ], 1569671790, 67890, 101);
  jiBoShenFirst.sender = { user_id: 1569671790, nickname: "", card: "" };
  await app.handleGroupMessage(jiBoShenFirst);

  const jiBoChu = createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: "我是不是他的大爷" } },
  ], 289513186, 67890, 102);
  jiBoChu.sender = { user_id: 289513186, nickname: "下雨不打伞", card: "下雨不打伞" };
  await app.handleGroupMessage(jiBoChu);

  const jiBoShenReply = createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "at", data: { qq: "289513186" } },
    { type: "text", data: { text: "他有点发情了" } },
  ], 1569671790, 67890, 103);
  jiBoShenReply.sender = { user_id: 1569671790, nickname: "", card: "" };
  await app.handleGroupMessage(jiBoShenReply);

  assert.equal(aiService.calls[1]?.history.length, 0);
  assert.equal(aiService.calls[2]?.history.length, 0);
  assert.equal(aiService.calls[2]?.history.some((turn) => turn.content.includes("季博初")), false);
  assert.deepEqual(aiService.calls[2]?.identityContext?.currentSpeaker, { manualName: "季博神" });
  assert.deepEqual(aiService.calls[2]?.identityContext?.interactionTargets, [
    { userId: "289513186", names: ["季博初"], source: "mention" },
  ]);
});

test("asks for a verified target when a person-evaluation alias is ambiguous", async () => {
  const groupConfigService = new FakeGroupConfigService([
    {
      groupId: "67890",
      currentSkillId: "assistant",
      allowedSkillIds: ["assistant"],
      switcherUserIds: [],
      liveChatUserIds: [],
      manualIdentities: [
        { userIds: ["1569671790"], names: ["同名"] },
        { userIds: ["289513186"], names: ["同名"] },
      ],
    },
  ]);
  const { app, aiService, transport } = createApp({ groupConfigService });

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "at", data: { qq: "同名" } },
    { type: "text", data: { text: "你怎么看他" } },
  ]));

  assert.equal(aiService.calls.length, 0);
  assert.equal(transport.sent[0]?.text, "请使用一个已保存且唯一的群友别名，或者明确 @/回复一位要评价的群友。");
});

test("does not join an unrelated shared topic without an explicit reply anchor", async () => {
  const conversationStore = new FakeConversationStore();
  const { app, aiService } = createApp({ conversationStore });
  const startedAt = Date.parse("2026-07-27T00:00:00.000Z");

  await withMockedNow(startedAt, async () => {
    await app.handleGroupMessage(
      createEvent([
        { type: "at", data: { qq: "12345" } },
        { type: "text", data: { text: " topic started by A" } },
      ], 20001, 67890, 101),
    );
  });
  await withMockedNow(startedAt + 5 * 60 * 1000, async () => {
    await app.handleGroupMessage(
      createEvent([
        { type: "at", data: { qq: "12345" } },
        { type: "text", data: { text: " B continues it" } },
      ], 20002, 67890, 102),
    );
  });

  assert.equal(aiService.calls[0]?.history.length, 0);
  assert.equal(aiService.calls[1]?.history.length, 0);
  assert.equal(conversationStore.turnsByKey["67890:20001"], undefined);
  assert.equal(conversationStore.turnsByKey["67890:20002"], undefined);
});

test("does not use legacy shared-topic anchors when no persistent route is supplied", async () => {
  const conversationStore = new FakeConversationStore();
  const { app, aiService, transport } = createApp({ conversationStore });
  transport.messagesById["10000"] = {
    messageId: "10000", groupId: "67890", userId: "12345",
    text: "被引用的旧回复", images: [],
  };
  const startedAt = Date.parse("2026-07-27T00:00:00.000Z");

  await withMockedNow(startedAt, async () => {
    await app.handleGroupMessage(
      createEvent([
        { type: "at", data: { qq: "12345" } },
        { type: "text", data: { text: " original question" } },
      ], 20001, 67890, 201),
    );
  });
  await withMockedNow(startedAt + 15 * 60 * 1000, async () => {
    await app.handleGroupMessage(
      createEvent([
        { type: "reply", data: { id: "10000" } },
        { type: "at", data: { qq: "12345" } },
        { type: "text", data: { text: " reply after fifteen minutes" } },
      ], 20002, 67890, 202),
    );
  });
  await withMockedNow(startedAt + 46 * 60 * 1000, async () => {
    await app.handleGroupMessage(
      createEvent([
        { type: "at", data: { qq: "12345" } },
        { type: "text", data: { text: " unrelated later question" } },
      ], 20003, 67890, 203),
    );
  });

  assert.equal(aiService.calls[1]?.history.length, 0);
  assert.equal(aiService.calls[2]?.history.length, 0);
});

test("keeps conversation history isolated for the same user across groups", async () => {
  const conversationStore = new FakeConversationStore();
  const groupConfigService = new FakeGroupConfigService([
    {
      groupId: "67890",
      currentSkillId: "assistant",
      allowedSkillIds: ["assistant"],
      switcherUserIds: ["99999"],
      liveChatUserIds: [],
      liveChatDelayMinutes: 5,
      dailyReportEnabled: true,
      dailyReportTime: "18:00",
      dailyReportTopUserCount: 3,
    },
    {
      groupId: "67891",
      currentSkillId: "assistant",
      allowedSkillIds: ["assistant"],
      switcherUserIds: ["99999"],
      liveChatUserIds: [],
      liveChatDelayMinutes: 5,
      dailyReportEnabled: true,
      dailyReportTime: "18:00",
      dailyReportTopUserCount: 3,
    },
  ]);
  const { app, aiService } = createApp({ conversationStore, groupConfigService });

  await app.handleGroupMessage(
    createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "text", data: { text: " group one " } },
    ], 20001, 67890),
  );
  await app.handleGroupMessage(
    createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "text", data: { text: " group two " } },
    ], 20001, 67891),
  );

  assert.equal(aiService.calls[0]?.history.length, 0);
  assert.equal(aiService.calls[1]?.history.length, 0);
  assert.equal(conversationStore.turnsByKey["67890:20001"], undefined);
  assert.equal(conversationStore.turnsByKey["67891:20001"], undefined);
});

test("reports that image understanding is disabled without entering the model pipeline", async () => {
  const imagePipeline = new FakeImagePipeline();
  const { app, transport, aiService } = createApp({
    imagePipeline,
    groupConfigService: new FakeGroupConfigService([{
      groupId: "67890",
      currentSkillId: "assistant",
      allowedSkillIds: ["assistant"],
      switcherUserIds: ["99999"],
      liveChatUserIds: [],
      participationMode: "mentions_only",
      visionEnabled: false,
    }]),
    aiService: new FakeAiService(async () => ({
      text: "看到了，是一张测试图片",
      model: "test-model",
      skillId: "assistant",
    })),
  });

  await app.handleGroupMessage(
    createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "image", data: { url: "https://example.com/cat.png" } },
    ]),
  );

  assert.equal(aiService.calls.length, 0);
  assert.equal(imagePipeline.calls.length, 0);
  assert.equal(transport.imageResolutionCalls, 0);
  assert.equal(transport.sent[0]?.text, "本群未开启图片理解，请联系群管理员在后台开启后再发送图片。");
});

test("resolves and attaches images only when vision is explicitly enabled", async () => {
  const imagePipeline = new FakeImagePipeline();
  const { app, aiService } = createApp({
    imagePipeline,
    groupConfigService: new FakeGroupConfigService([{
      groupId: "67890",
      currentSkillId: "assistant",
      allowedSkillIds: ["assistant"],
      switcherUserIds: ["99999"],
      liveChatUserIds: [],
      participationMode: "mentions_only",
      visionEnabled: true,
    }]),
  });

  await app.handleGroupMessage(
    createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "image", data: { url: "https://example.com/cat.png" } },
    ]),
  );

  assert.equal(imagePipeline.calls.length, 1);
  assert.equal(aiService.calls[0]?.images?.length, 1);
  assert.equal(aiService.calls[0]?.images?.[0]?.url, "https://example.com/cat.png");
});

test("uses the configured GPT vision route for images without changing the group's selected model", async () => {
  const primaryAiService = new FakeAiService(async () => ({
    text: "DeepSeek text reply",
    model: "deepseek-test",
    skillId: "assistant",
  }));
  const gptVisionAiService = new FakeAiService(async () => ({
    text: "GPT vision reply",
    model: "gpt-vision-test",
    skillId: "assistant",
  }));
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "assistant",
    replyModelMode: "ds",
    allowedSkillIds: ["assistant"],
    switcherUserIds: ["99999"],
    liveChatUserIds: [],
    participationMode: "mentions_only",
    visionEnabled: true,
  }]);
  const { app, transport } = createApp({ groupConfigService, aiService: primaryAiService });
  Object.assign(app as unknown as Record<string, unknown>, {
    getReplyAiRoute: async () => ({
      mode: "ds",
      label: "DeepSeek",
      service: primaryAiService,
      supportsVision: false,
    }),
    getReplyModelOptions: async () => [{
      mode: "gpt",
      label: "GPT",
      service: gptVisionAiService,
      supportsVision: true,
    }],
  });

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "image", data: { url: "https://example.com/cat.png" } },
  ]));
  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: "纯文本继续用原模型" } },
  ], 20001, 67890, 2));

  assert.equal(primaryAiService.calls.length, 1);
  assert.equal(primaryAiService.calls[0]?.images?.length, 0);
  assert.equal(gptVisionAiService.calls.length, 1);
  assert.equal(gptVisionAiService.calls[0]?.images?.length, 1);
  assert.equal(groupConfigService.groups[0]?.replyModelMode, "ds");
  assert.deepEqual(transport.sent.map((item) => item.text), ["GPT vision reply", "DeepSeek text reply"]);
});

test("reports a clear error when no configured GPT vision route is available", async () => {
  const primaryAiService = new FakeAiService(async () => ({
    text: "unexpected",
    model: "deepseek-test",
    skillId: "assistant",
  }));
  const { app, transport } = createApp({
    aiService: primaryAiService,
    groupConfigService: new FakeGroupConfigService([{
      groupId: "67890",
      currentSkillId: "assistant",
      replyModelMode: "ds",
      allowedSkillIds: ["assistant"],
      switcherUserIds: ["99999"],
      liveChatUserIds: [],
      participationMode: "mentions_only",
      visionEnabled: true,
    }]),
  });
  Object.assign(app as unknown as Record<string, unknown>, {
    getReplyAiRoute: async () => ({
      mode: "ds",
      label: "DeepSeek",
      service: primaryAiService,
      supportsVision: false,
    }),
    getReplyModelOptions: async () => [],
  });

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "image", data: { url: "https://example.com/cat.png" } },
  ]));

  assert.equal(primaryAiService.calls.length, 0);
  assert.equal(transport.sent[0]?.text, "当前图片理解模型不可用，请联系管理员检查 GPT 图片理解配置后再试。");
});

test("ignores non-mentioned messages for ai reply but still records daily stats", async () => {
  const { app, transport, aiService, dailyReportService } = createApp();

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "normal message" } }]));

  assert.equal(aiService.calls.length, 0);
  assert.equal(transport.sent.length, 0);
  assert.equal(dailyReportService.recorded.length, 1);
  assert.equal(dailyReportService.recorded[0]?.text, "normal message");
});

test("daily report recording prefers group card and falls back to nickname", async () => {
  const { app, dailyReportService } = createApp();
  const withCard = createEvent([{ type: "text", data: { text: "card message" } }], 20001, 67890, 101);
  withCard.sender = { user_id: 20001, card: "群备注", nickname: "QQ昵称" };
  const nicknameOnly = createEvent([{ type: "text", data: { text: "nickname message" } }], 20002, 67890, 102);
  nicknameOnly.sender = { user_id: 20002, card: "", nickname: "备用昵称" };

  await app.handleGroupMessage(withCard);
  await app.handleGroupMessage(nicknameOnly);

  assert.equal(dailyReportService.recorded[0]?.userName, "群备注");
  assert.equal(dailyReportService.recorded[1]?.userName, "备用昵称");
});

test("daily report records ingress event time instead of delayed worker time", async () => {
  const { app, dailyReportService } = createApp();
  const event = createEvent([{ type: "text", data: { text: "历史消息" } }]);
  event.time = Date.parse("2026-08-20T10:00:00.000Z") / 1_000;

  await app.handleGroupMessage(event);

  assert.equal(dailyReportService.recorded[0]?.timestamp, "2026-08-20T10:00:00.000Z");
});

test("daily report clamps a future direct-event timestamp to receipt time", async () => {
  const { app, dailyReportService } = createApp();
  const event = createEvent([{ type: "text", data: { text: "未来时间" } }]);
  const before = Date.now();
  event.time = Math.floor((before + 60_000) / 1_000);

  await app.handleGroupMessage(event);

  const recordedAt = Date.parse(dailyReportService.recorded[0]?.timestamp ?? "");
  assert.ok(recordedAt >= before - 1_000);
  assert.ok(recordedAt <= Date.now());
});

test("repeats the same plain group text on the fourth consecutive occurrence", async () => {
  const { app, transport, aiService } = createApp({
    groupConfigService: new FakeGroupConfigService([{
      groupId: "67890",
      currentSkillId: "assistant",
      allowedSkillIds: ["assistant", "teacher"],
      switcherUserIds: ["99999"],
      liveChatUserIds: [],
      participationMode: "selected_members",
    }]),
  });

  for (let index = 0; index < 3; index += 1) {
    await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "复读这句" } }], 20001 + index));
  }

  assert.equal(transport.sent.length, 0);

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "复读这句" } }], 20004));

  assert.equal(aiService.calls.length, 0);
  assert.equal(transport.sent.length, 1);
  assert.equal(transport.sent[0]?.text, "复读这句");
});

test("mentions-only participation disables keyword and repeat replies", async () => {
  const { app, transport, aiService } = createApp({
    groupConfigService: new FakeGroupConfigService([{
      groupId: "67890",
      currentSkillId: "assistant",
      allowedSkillIds: ["assistant", "teacher"],
      switcherUserIds: ["99999"],
      liveChatUserIds: [],
      participationMode: "mentions_only",
      triggerKeywords: [{ keyword: "会仙", enabled: true }],
    }]),
  });

  for (let index = 0; index < 4; index += 1) {
    await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "会仙 复读" } }], 20001 + index));
  }

  assert.equal(aiService.calls.length, 0);
  assert.equal(transport.sent.length, 0);
});

test("repeat trigger resets on different text and ignores bot mentions", async () => {
  const { app, transport, aiService } = createApp();

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "A" } }], 20001));
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "A" } }], 20002));
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "B" } }], 20003));
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "A" } }], 20004));
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "A" } }], 20005));
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "A" } }], 20006));
  await app.handleGroupMessage(
    createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "text", data: { text: " A" } },
    ], 20007),
  );

  assert.equal(aiService.calls.length, 1);
  assert.equal(transport.sent.length, 1);
  assert.equal(transport.sent[0]?.text, "AI reply");
});

test("builds chat summary from stored records when mentioned with time range request", async () => {
  const { app, transport, aiService, dailyReportService } = createApp();

  await app.handleGroupMessage(
    createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "text", data: { text: "总结上午聊天信息" } },
    ]),
  );

  assert.equal(aiService.calls.length, 0);
  assert.equal(dailyReportService.recorded.length, 0);
  assert.equal(dailyReportService.summaries.length, 1);
  assert.equal(dailyReportService.summaries[0]?.useAiSummary, false);
  assert.equal(dailyReportService.summaries[0]?.label, "上午");
  assert.equal(transport.sent[0]?.text, "上午聊天总结");
});

test("ordinary members query live summaries with a true mention or configured command while report administration stays restricted", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "summary-entry-"));
  t.after(() => rm(root, {recursive:true,force:true}));
  const settings = new SystemSettingsStore(path.join(root,"settings.json"));
  const f = createApp({systemSettingsStore:settings});
  const mention = (text:string) => createEvent([{type:"at",data:{qq:"12345"}},{type:"text",data:{text}}]);
  await f.app.handleGroupMessage(mention("看看群聊日报"));
  await f.app.handleGroupMessage(createEvent("#总结"));
  assert.equal(f.dailyReportService.summaries.length,2);
  assert.equal(f.dailyReportService.recorded.length,0);
  assert.equal(f.dailyReportService.marked.length,0);
  assert.equal(f.dailyReportService.delivered.length,0);
  assert.equal(f.aiService.calls.length,0);
  assert.deepEqual(f.conversationStore.turnsByKey,{});
  await f.app.handleGroupMessage(createEvent("#日报 关闭"));
  assert.notEqual(f.groupConfigService.groups[0]?.dailyReportEnabled,false);
  assert.equal(await f.app.isChatSummaryMessage(createEvent("今天群里聊了什么")),false);
  assert.equal(await f.app.isChatSummaryMessage(createEvent("[CQ:at,qq=12345] 今天群里聊了什么")),false);
  assert.equal(await f.app.isChatSummaryMessage(mention("画一张今天上午聊天总结的海报")),false);
  assert.equal(await f.app.isChatSummaryMessage(mention("分析一下今天上午的股票走势图")),false);
  assert.equal(await f.app.isChatSummaryMessage(mention("总结今天上午的会议方案")),false);
  assert.equal(await f.app.isChatSummaryMessage(createEvent([{type:"at",data:{qq:"12345"}},{type:"text",data:{text:"分析今天上午的群里图片"}},{type:"image",data:{url:"https://example.test/image.png"}}])),false);
  const commands = (await settings.getInternal()).commands;
  await settings.update({commands:commands.map(c=>c.id==="chat_summary"?{...c,primary:"#今日话题",aliases:[],permission:"super_admin"}:c)});
  await f.app.handleGroupMessage(mention("今天群里聊了什么"));
  await f.app.handleGroupMessage(createEvent("#今日话题"));
  assert.equal(f.dailyReportService.summaries.length,2);
  await settings.update({commands:(await settings.getInternal()).commands.map(c=>c.id==="chat_summary"?{...c,permission:"member"}:c)});
  await f.app.handleGroupMessage(createEvent("#今日话题"));
  assert.equal(f.dailyReportService.summaries.length,3);
  await f.app.handleGroupMessage(createEvent("#今日话题 最近半小时"));
  assert.equal(f.dailyReportService.summaries.at(-1)?.label,"最近半小时");
  await settings.update({commands:(await settings.getInternal()).commands.map(c=>c.id==="chat_summary"?{...c,enabled:false}:c)});
  await f.app.handleGroupMessage(mention("看看群聊日报"));
  assert.equal(f.dailyReportService.summaries.length,4);
  f.groupConfigService.groups[0]!.dailyReportEnabled=false;
  await settings.update({commands:(await settings.getInternal()).commands.map(c=>c.id==="chat_summary"?{...c,enabled:true}:c)});
  await f.app.handleGroupMessage(mention("今天群里聊了什么"));
  assert.match(f.transport.sent.at(-1)!.text,/今天聊天总结/);
  assert.equal(f.dailyReportService.summaries.length,5);
  assert.equal(f.groupConfigService.groups[0]!.dailyReportEnabled,false);
});

test("summary usage is shown only for a bare request without a quote or content", async () => {
  const f = createApp();
  const mention = (text: string, reply?: string) => createEvent([
    ...(reply ? [{ type: "reply" as const, data: { id: reply } }] : []),
    { type: "at", data: { qq: "12345" } }, { type: "text", data: { text } },
  ]);
  await f.app.handleGroupMessage(mention("总结一下"));
  assert.match(f.transport.sent[0]?.text ?? "", /可以说/);
  assert.equal(f.aiService.calls.length, 0);
  assert.equal(await f.app.isChatSummaryMessage(mention("总结上面聊天", "quote")), false);
  assert.equal(await f.app.isChatSummaryMessage(mention("总结上午聊天", "quote")), true);
  await f.app.handleGroupMessage(mention("总结一下：项目完成，明天开始验收。"));
  assert.equal(f.aiService.calls.length, 1);
});

test("live summary coalesces concurrent group queries and rechecks switches before delivery", async t => {
  const f=createApp(),gate=deferred(),started=deferred();
  const original=f.dailyReportService.buildChatSummary.bind(f.dailyReportService);
  f.dailyReportService.buildChatSummary=async args=>{started.resolve();await gate.promise;return original(args);};
  const event=(user:number)=>createEvent([{type:"at",data:{qq:"12345"}},{type:"text",data:{text:"今天群里聊了什么"}}],user);
  t.after(()=>{gate.resolve();return f.app.stop();});
  const first=f.app.handleGroupMessage(event(20001));await started.promise;
  await f.app.handleGroupMessage(event(20002));
  assert.match(f.transport.sent.at(-1)!.text,/正在整理/);
  f.groupConfigService.groups[0]!.enabled=false;
  gate.resolve();await first;
  assert.equal(f.transport.sent.length,1);
  f.groupConfigService.groups[0]!.enabled=true;
  await f.app.handleGroupMessage(event(20002));
  assert.equal(f.dailyReportService.summaries.length,2);
  assert.match(f.transport.sent.at(-1)!.text,/今天聊天总结/);
});

test("Worker handles member summary requests before image classification without conversation branches", async t => {
  const root=await mkdtemp(path.join(os.tmpdir(),"worker-summary-")),db=new SharedDb(path.join(root,"state.db"));
  const f=createApp({systemSettingsStore:new SystemSettingsStore(path.join(root,"settings.json")),messageTransport:new WorkerTransport(db)});
  let classified=0;
  const worker=new WorkerApp({dataDir:root,sharedDb:db,botApp:f.app,consumerKey:"worker:summary",isBlacklistedUser:async()=>false,imageIntentRouter:{async isConfigured(){return true;},async classify(){classified++;return{action:"generate",modelId:"test",model:"test"};}}});
  t.after(async()=>{await worker.stop();await f.app.stop();db.close();await rm(root,{recursive:true,force:true});});
  const text="今天群里聊了什么";
  db.insertMessage({groupId:"67890",userId:"20001",selfId:"12345",msgId:"summary-worker",msgTime:Date.now(),text,imagesJson:"[]",canonicalSegmentsJson:JSON.stringify([{type:"at",qq:"12345"},{type:"text",text}]),hasAtBot:true,isBotMsg:false,createdAt:Date.now()});
  worker.start();const deadline=Date.now()+4000;
  while(!db.db.prepare("SELECT 1 FROM outbox").get()&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(f.dailyReportService.summaries.length,1);
  assert.equal(classified,0);
  assert.equal(f.aiService.calls.length,0);
  assert.equal(db.db.prepare("SELECT count(*) n FROM conversation_branches").get()!.n,0);
  const rows=db.db.prepare("SELECT kind,text FROM outbox").all();
  assert.equal(rows.length,1);
  assert.equal(rows[0]!.kind,"text");
  assert.match(String(rows[0]!.text),/今天聊天总结/);
});

test("Worker keeps muted messages out of feature queues and model preflights", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "worker-muted-"));
  const db = new SharedDb(path.join(root, "state.db"));
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890", currentSkillId: "assistant", allowedSkillIds: ["assistant"],
    switcherUserIds: ["99999"], liveChatUserIds: [], dailyReportEnabled: true, botMuted: true,
  }]);
  const f = createApp({
    groupConfigService,
    systemSettingsStore: new SystemSettingsStore(path.join(root, "settings.json")),
    messageTransport: new WorkerTransport(db),
  });
  let classified = 0;
  const worker = new WorkerApp({
    dataDir: root,
    sharedDb: db,
    botApp: f.app,
    consumerKey: "worker:muted",
    isBlacklistedUser: async () => false,
    imageIntentRouter: {
      async isConfigured() { return true; },
      async classify() { classified++; return { action: "generate", modelId: "test", model: "test" }; },
    },
  });
  t.after(async () => { await worker.stop(); await f.app.stop(); db.close(); await rm(root, { recursive: true, force: true }); });

  const text = "帮我画一只会飞的猫";
  db.insertMessage({
    groupId: "67890", userId: "20001", selfId: "12345", msgId: "muted-worker", msgTime: Date.now(), text,
    imagesJson: "[]", canonicalSegmentsJson: JSON.stringify([{ type: "at", qq: "12345" }, { type: "text", text }]),
    hasAtBot: true, isBotMsg: false, createdAt: Date.now(),
  });
  worker.start();
  const deadline = Date.now() + 4_000;
  while (f.dailyReportService.recorded.length === 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));

  assert.equal(f.dailyReportService.recorded.length, 1);
  assert.equal(classified, 0);
  assert.equal(f.aiService.calls.length, 0);
  assert.equal(db.db.prepare("SELECT count(*) n FROM conversation_branches").get()!.n, 0);
  assert.equal(db.db.prepare("SELECT count(*) n FROM outbox").get()!.n, 0);
});

test("member ranking requests use the local configurable entry without AI, history or report changes", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ranking-entry-")); t.after(() => rm(root, { recursive: true, force: true }));
  const settings = new SystemSettingsStore(path.join(root, "settings.json")), f = createApp({ systemSettingsStore: settings });
  let called = 0;
  f.app.setChatRankingService({ isRolloutEnabled: () => true, cleanup: async () => {}, async send(input, transport) { called++; await transport.sendGroupMessage(input.group.groupId, "今日排行"); } });
  const mention = (text: string) => createEvent([{ type: "at", data: { qq: "12345" } }, { type: "text", data: { text } }]);
  for (const text of ["今天群聊排行榜", "今天谁聊得最多"]) {
    assert.equal(await f.app.isChatRankingMessage(mention(text)), true);
    await f.app.handleGroupMessage(mention(text));
  }
  await f.app.handleGroupMessage(createEvent("#排行")); assert.equal(called, 3);
  for (const event of [createEvent("今天群聊排行榜"), createEvent("[CQ:at,qq=12345] 今天群聊排行榜"), mention("画一张今天群聊排行榜海报"), mention("企业排行榜"), mention("前天群聊排行榜")]) assert.equal(await f.app.isChatRankingMessage(event), false);
  await settings.update({ commands: (await settings.getInternal()).commands.map(c => c.id === "chat_ranking" ? { ...c, primary: "#今日榜", aliases: [], permission: "super_admin" } : c) });
  await f.app.handleGroupMessage(mention("今天谁聊得最多")); await f.app.handleGroupMessage(createEvent("#今日榜")); assert.equal(called, 3);
  await settings.update({ commands: (await settings.getInternal()).commands.map(c => c.id === "chat_ranking" ? { ...c, permission: "member" } : c) });
  f.groupConfigService.groups[0]!.dailyReportEnabled = false;
  await f.app.handleGroupMessage(createEvent("#今日榜")); assert.equal(called, 4);
  await settings.update({ commands: (await settings.getInternal()).commands.map(c => c.id === "chat_ranking" ? { ...c, enabled: false } : c) });
  await f.app.handleGroupMessage(mention("今天谁聊得最多")); assert.equal(called, 4);
  assert.equal(f.aiService.calls.length, 0); assert.deepEqual(f.conversationStore.turnsByKey, {});
  assert.equal(f.dailyReportService.recorded.length, 0); assert.equal(f.dailyReportService.marked.length, 0);
});

test("Worker routes member ranking ahead of image classification and conversation branches", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "worker-ranking-")), db = new SharedDb(path.join(root, "state.db"));
  const f = createApp({ systemSettingsStore: new SystemSettingsStore(path.join(root, "settings.json")), messageTransport: new WorkerTransport(db) });
  let classified = 0, generated = 0;
  f.app.setChatRankingService({ isRolloutEnabled: () => true, cleanup: async () => {}, async send(input, transport) { generated++; await transport.sendGroupMessage(input.group.groupId, "今日排行"); await transport.sendGroupImage(input.group.groupId, "statistics.png"); } });
  const worker = new WorkerApp({ dataDir: root, sharedDb: db, botApp: f.app, consumerKey: "worker:ranking", isBlacklistedUser: async () => false, imageIntentRouter: { async isConfigured() { return true; }, async classify() { classified++; return { action: "generate", modelId: "test", model: "test" }; } } });
  t.after(async () => { await worker.stop(); await f.app.stop(); db.close(); await rm(root, { recursive: true, force: true }); });
  const text = "今天群聊排行榜";
  db.insertMessage({ groupId: "67890", userId: "20001", selfId: "12345", msgId: "ranking-worker", msgTime: Date.now(), text, imagesJson: "[]", canonicalSegmentsJson: JSON.stringify([{ type: "at", qq: "12345" }, { type: "text", text }]), hasAtBot: true, isBotMsg: false, createdAt: Date.now() });
  worker.start(); const deadline = Date.now() + 4000;
  while (Number(db.db.prepare("SELECT count(*) n FROM outbox").get()!.n) < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(generated, 1); assert.equal(classified, 0); assert.equal(f.aiService.calls.length, 0);
  assert.equal(db.db.prepare("SELECT count(*) n FROM conversation_branches").get()!.n, 0);
  assert.deepEqual(db.db.prepare("SELECT kind FROM outbox ORDER BY id").all().map(row => row.kind), ["text", "image"]);
});

test("muted bot suppresses summaries and manual scheduled commands", async () => {
  const { app, transport, aiService, dailyReportService } = createApp({
    groupConfigService: new FakeGroupConfigService([
      {
        groupId: "67890",
        currentSkillId: "assistant",
        allowedSkillIds: ["assistant", "teacher"],
        switcherUserIds: ["99999"],
        liveChatUserIds: [],
        liveChatDelayMinutes: 5,
        dailyReportEnabled: true,
        dailyReportTime: "18:00",
        dailyReportTopUserCount: 3,
        holidayCountdownEnabled: true,
        holidayCountdownTime: "09:00",
        botMuted: true,
      },
    ]),
  });

  await app.handleGroupMessage(
    createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "text", data: { text: " 总结上面消息 " } },
    ]),
  );
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#日报 状态" } }], 99999));
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#节假日 状态" } }], 99999));
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#定时任务 状态" } }], 99999));

  assert.equal(aiService.calls.length, 0);
  assert.equal(dailyReportService.summaries.length, 0);
  assert.equal(transport.sent.length, 0);
});

test("muted bot retains daily-report evidence without handling an interactive message", async () => {
  const dailyReportService = new FakeDailyReportService();
  const { app, transport, aiService } = createApp({
    dailyReportService,
    groupConfigService: new FakeGroupConfigService([{
      groupId: "67890", currentSkillId: "assistant", allowedSkillIds: ["assistant"],
      switcherUserIds: ["99999"], liveChatUserIds: [], dailyReportEnabled: true, botMuted: true,
    }]),
  });

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } }, { type: "text", data: { text: " 帮我查一下这个图片" } },
  ], 20001));

  assert.equal(aiService.calls.length, 0);
  assert.equal(transport.sent.length, 0);
  assert.equal(dailyReportService.recorded.length, 1);
  assert.match(dailyReportService.recorded[0]?.text ?? "", /帮我查一下这个图片/);
});

test("skill command explains that only Huixian is enabled", async () => {
  const { app, transport } = createApp();

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#技能 列表" } }]));

  assert.match(transport.sent[0]?.text ?? "", /assistant人格/);
  assert.match(transport.sent[0]?.text ?? "", /切换已关闭/);
});

test("skill switch commands cannot change the active persona", async () => {
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "assistant",
    allowedSkillIds: ["assistant", "teacher"],
    switcherUserIds: ["99999"],
    liveChatUserIds: [],
  }]);
  const conversationStore = new FakeConversationStore();
  const { app, transport } = createApp({ groupConfigService, conversationStore });

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#技能 切换 teacher" } }], 99999));

  assert.equal(groupConfigService.groups[0]?.currentSkillId, "assistant");
  assert.deepEqual(conversationStore.clearedGroups, []);
  assert.match(transport.sent[0]?.text ?? "", /切换已关闭/);
});

test("denies unauthorized reply model switch", async () => {
  const { app, transport } = createApp();

  await app.handleGroupMessage(
    createEvent([{ type: "text", data: { text: "#模型 切换 mimo" } }], 10000),
  );

  assert.equal(transport.sent.length, 1);
  assert.match(transport.sent[0]?.text ?? "", /权限/);
});

test("switches enabled configured reply model for authorized user", async () => {
  const groupConfigService = new FakeGroupConfigService([
    {
      groupId: "67890",
      currentSkillId: "assistant",
      allowedSkillIds: ["assistant", "teacher"],
      switcherUserIds: ["99999"],
      liveChatUserIds: [],
      liveChatDelayMinutes: 5,
      dailyReportEnabled: true,
      dailyReportTime: "18:00",
      dailyReportTopUserCount: 3,
    },
  ]);
  groupConfigService.superAdminUserIds = ["99999"];
  const { app, transport } = createApp({
    groupConfigService,
    systemSettingsStore: new FakeSystemSettingsStore([], [{ keyword: "乘风", enabled: true }], [enabledReplyModel()]),
  });

  await app.handleGroupMessage(
    createEvent([{ type: "text", data: { text: "#模型 切换 reply-pro" } }], 99999),
  );

  assert.equal(groupConfigService.groups[0]?.replyModelMode, "reply-pro");
  assert.match(transport.sent[0]?.text ?? "", /reply-pro/);
});

test("supports compact reply model commands", async () => {
  const groupConfigService = new FakeGroupConfigService([
    {
      groupId: "67890",
      currentSkillId: "assistant",
      allowedSkillIds: ["assistant", "teacher"],
      switcherUserIds: ["99999"],
      liveChatUserIds: [],
      liveChatDelayMinutes: 5,
      dailyReportEnabled: true,
      dailyReportTime: "18:00",
      dailyReportTopUserCount: 3,
    },
  ]);
  groupConfigService.superAdminUserIds = ["99999"];
  const { app, transport } = createApp({
    groupConfigService,
    systemSettingsStore: new FakeSystemSettingsStore([], [{ keyword: "乘风", enabled: true }], [enabledReplyModel()]),
  });

  await app.handleGroupMessage(
    createEvent([{ type: "text", data: { text: "#模型切换 reply-pro" } }], 99999),
  );
  await app.handleGroupMessage(
    createEvent([{ type: "text", data: { text: "#模型状态" } }], 99999),
  );

  assert.equal(groupConfigService.groups[0]?.replyModelMode, "reply-pro");
  assert.match(transport.sent[0]?.text ?? "", /已切换群聊回复模型/);
  assert.match(transport.sent[1]?.text ?? "", /当前群聊回复模型/);
  assert.match(transport.sent[1]?.text ?? "", /reply-pro/);
});

test("uses configured command primary and aliases at runtime", async () => {
  const groupConfigService = new FakeGroupConfigService([
    {
      groupId: "67890",
      currentSkillId: "assistant",
      allowedSkillIds: ["assistant", "teacher"],
      switcherUserIds: ["99999"],
      liveChatUserIds: [],
      liveChatDelayMinutes: 5,
      dailyReportEnabled: true,
      dailyReportTime: "18:00",
      dailyReportTopUserCount: 3,
    },
  ]);
  groupConfigService.superAdminUserIds = ["99999"];
  const { app, transport } = createApp({
    groupConfigService,
    systemSettingsStore: new FakeSystemSettingsStore([
      {
        id: "model",
        title: "模型",
        primary: "#模式",
        aliases: ["#模型选择"],
        permission: "group_admin",
        enabled: true,
        help: "查看或切换当前群回复模型",
        updatedAt: new Date().toISOString(),
      },
    ], [{ keyword: "乘风", enabled: true }], [enabledReplyModel()]),
  });

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#模式切换 reply-pro" } }], 99999));
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#模型选择状态" } }], 99999));

  assert.equal(groupConfigService.groups[0]?.replyModelMode, "reply-pro");
  assert.match(transport.sent[0]?.text ?? "", /已切换群聊回复模型/);
  assert.match(transport.sent[1]?.text ?? "", /当前群聊回复模型/);
});

test("disabled configured command does not fall back to built-in prefix", async () => {
  const groupConfigService = new FakeGroupConfigService([
    {
      groupId: "67890",
      currentSkillId: "assistant",
      allowedSkillIds: ["assistant", "teacher"],
      switcherUserIds: ["99999"],
      liveChatUserIds: [],
      liveChatDelayMinutes: 5,
      dailyReportEnabled: true,
      dailyReportTime: "18:00",
      dailyReportTopUserCount: 3,
    },
  ]);
  const { app, transport } = createApp({
    groupConfigService,
    systemSettingsStore: new FakeSystemSettingsStore([
      {
        id: "model",
        title: "模型",
        primary: "#模式",
        aliases: [],
        permission: "group_admin",
        enabled: false,
        help: "查看或切换当前群回复模型",
        updatedAt: new Date().toISOString(),
      },
    ]),
  });

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#模型切换 mimo" } }], 99999));
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#模式切换 mimo" } }], 99999));

  assert.equal(groupConfigService.groups[0]?.replyModelMode, undefined);
  assert.equal(transport.sent.length, 0);
});

test("disabled conversation command disables built-in clear alias", async () => {
  const conversationStore = new FakeConversationStore();
  conversationStore.turnsByKey[toConversationKey("67890", "20001")] = [{
    role: "user",
    content: "hello",
    groupId: "67890",
    timestamp: new Date().toISOString(),
  }];
  const { app, transport } = createApp({
    conversationStore,
    systemSettingsStore: new FakeSystemSettingsStore([
      {
        id: "conversation",
        title: "对话",
        primary: "#上下文",
        aliases: ["#清上下文"],
        permission: "member",
        enabled: false,
        help: "清空或管理当前群对话上下文",
        updatedAt: new Date().toISOString(),
      },
    ]),
  });

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#clear" } }], 20001));
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#上下文 清空" } }], 20001));

  assert.deepEqual(conversationStore.clearedUsers, []);
  assert.equal(transport.sent.length, 0);
});

test("runtime mute command accepts its configured mute alias but muted recovery requires exact #说话", async () => {
  const groupConfigService = new FakeGroupConfigService([
    {
      groupId: "67890",
      currentSkillId: "assistant",
      allowedSkillIds: ["assistant", "teacher"],
      switcherUserIds: ["99999"],
      liveChatUserIds: [],
      dailyReportEnabled: true,
      dailyReportTime: "18:00",
      dailyReportTopUserCount: 3,
    },
  ]);
  const { app, transport } = createApp({
    groupConfigService,
    systemSettingsStore: new FakeSystemSettingsStore([
      {
        id: "mute",
        title: "静默模式",
        primary: "#安静",
        aliases: ["#恢复"],
        permission: "group_admin",
        enabled: true,
        help: "让机器人进入或退出静默模式",
        updatedAt: new Date().toISOString(),
      },
    ]),
  });

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#安静" } }], 99999));
  assert.equal(groupConfigService.groups[0]?.botMuted, true);
  assert.equal(transport.sent.at(-1)?.text, "机器人已静音。");
  assert.equal(transport.sent.at(-1)?.deliveryPurpose, "mute_ack");

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#恢复" } }], 99999));
  assert.equal(groupConfigService.groups[0]?.botMuted, true);
  assert.equal(transport.sent.length, 1);

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#说话" } }], 99999));
  assert.equal(groupConfigService.groups[0]?.botMuted, false);
  assert.match(transport.sent.at(-1)?.text ?? "", /机器人已恢复说话/);
});

test("disabled runtime mute command does not fall back to built-in prefixes", async () => {
  const groupConfigService = new FakeGroupConfigService([
    {
      groupId: "67890",
      currentSkillId: "assistant",
      allowedSkillIds: ["assistant", "teacher"],
      switcherUserIds: ["99999"],
      liveChatUserIds: [],
      dailyReportEnabled: true,
      dailyReportTime: "18:00",
      dailyReportTopUserCount: 3,
    },
  ]);
  const { app, transport } = createApp({
    groupConfigService,
    systemSettingsStore: new FakeSystemSettingsStore([
      {
        id: "mute",
        title: "静默模式",
        primary: "#安静",
        aliases: ["#恢复"],
        permission: "group_admin",
        enabled: false,
        help: "让机器人进入或退出静默模式",
        updatedAt: new Date().toISOString(),
      },
    ]),
  });

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#闭嘴" } }], 99999));
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#安静" } }], 99999));

  assert.equal(groupConfigService.groups[0]?.botMuted, undefined);
  assert.equal(transport.sent.length, 0);
});

test("uses system default trigger keywords when group has no trigger keyword override", async () => {
  const { app, transport, aiService } = createApp({
    systemSettingsStore: new FakeSystemSettingsStore([], [
      { keyword: "小U", enabled: true },
      { keyword: "禁用词", enabled: false },
    ]),
  });

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "小U 今天有什么安排" } }], 20001));
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "禁用词 不应该触发" } }], 20001));

  assert.equal(aiService.calls.length, 1);
  assert.equal(aiService.calls[0]?.userInput, "小U 今天有什么安排");
  assert.equal(transport.sent.length, 1);
});

test("falls back to environment reply model when legacy group reply model is not configured", async () => {
  const gptAiService = new FakeAiService(async () => ({
    text: "GPT reply",
    model: "gpt-5.5",
    skillId: "assistant",
  }));
  const mimoAiService = new FakeAiService(async () => ({
    text: "Mimo reply",
    model: "mimo-v2.5-pro",
    skillId: "assistant",
  }));
  const { app, transport } = createApp({
    aiService: gptAiService,
    groupConfigService: new FakeGroupConfigService([
      {
        groupId: "67890",
        currentSkillId: "assistant",
        replyModelMode: "mimo",
        allowedSkillIds: ["assistant", "teacher"],
        switcherUserIds: ["99999"],
        liveChatUserIds: [],
        liveChatDelayMinutes: 5,
        dailyReportEnabled: true,
        dailyReportTime: "18:00",
        dailyReportTopUserCount: 3,
      },
    ]),
  });

  await app.handleGroupMessage(
    createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "text", data: { text: " hello " } },
    ]),
  );

  assert.equal(gptAiService.calls.length, 1);
  assert.equal(mimoAiService.calls.length, 0);
  assert.equal(transport.sent[0]?.text, "GPT reply");
});

test("shows the actual configured model name instead of a stale short name", async () => {
  const { app, transport } = createApp({
    systemSettingsStore: new FakeSystemSettingsStore([], [{ keyword: "乘风", enabled: true }], [
      {
        id: "ds",
        name: "DeepSeek",
        shortName: "deepseek-v4-flash",
        baseUrl: "https://reply.example/v1",
        model: "deepseek-v4-pro",
        purpose: "reply",
        hasApiKey: true,
        enabled: true,
        createdAt: "2026-06-04T00:00:00.000Z",
        updatedAt: "2026-06-04T00:00:00.000Z",
      },
    ]),
  });

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#模型状态" } }], 99999));

  assert.match(transport.sent.at(-1)?.text ?? "", /deepseek-v4-pro（ds）/);
  assert.doesNotMatch(transport.sent.at(-1)?.text ?? "", /deepseek-v4-flash/);
});

test("model commands hot-reload an externally updated model through their configured alias", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bot-model-command-shared-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, "system-settings.json");
  const adminStore = new SystemSettingsStore(filePath);
  const workerStore = new SystemSettingsStore(filePath);
  const updatedAt = "2026-08-13T03:40:00.000Z";
  const model = {
    id: "ds",
    name: "DeepSeek",
    shortName: "deepseek-v4-flash",
    baseUrl: "https://deepseek.example/v1",
    purpose: "reply" as const,
    apiKey: "deepseek-key",
    enabled: true,
  };

  await adminStore.update({
    models: [{ ...model, model: "deepseek-v4-flash" }],
    commands: [{
      id: "model",
      title: "模型",
      primary: "#模型",
      aliases: ["#ds"],
      permission: "super_admin",
      enabled: true,
      help: "查看或切换当前群回复模型",
      updatedAt,
    }],
  });
  assert.equal((await workerStore.getInternal()).models[0]?.model, "deepseek-v4-flash");

  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "assistant",
    replyModelMode: "ds",
    allowedSkillIds: ["assistant", "teacher"],
    switcherUserIds: ["99999"],
    liveChatUserIds: [],
    liveChatDelayMinutes: 5,
    dailyReportEnabled: true,
    dailyReportTime: "18:00",
    dailyReportTopUserCount: 3,
  }]);
  const { app, transport } = createApp({ groupConfigService, systemSettingsStore: workerStore });

  await adminStore.update({ models: [{ ...model, model: "deepseek-v4-pro" }] });
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#ds" } }], 99999));
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#模型" } }], 99999));

  assert.equal(transport.sent.length, 2);
  for (const sent of transport.sent) {
    assert.match(sent.text, /当前群聊回复模型：deepseek-v4-pro（ds）/);
    assert.match(sent.text, /- ds: deepseek-v4-pro（ds） \[当前\]/);
    assert.doesNotMatch(sent.text, /deepseek-v4-flash/);
  }
});

test("allows enabled configured reply model in switch list", async () => {
  const groupConfigService = new FakeGroupConfigService([
    {
      groupId: "67890",
      currentSkillId: "assistant",
      allowedSkillIds: ["assistant", "teacher"],
      switcherUserIds: ["99999"],
      liveChatUserIds: [],
      liveChatDelayMinutes: 5,
      dailyReportEnabled: true,
      dailyReportTime: "18:00",
      dailyReportTopUserCount: 3,
      holidayCountdownEnabled: true,
      holidayCountdownTime: "09:00",
    },
  ]);
  groupConfigService.superAdminUserIds = ["99999"];
  const { app, transport } = createApp({
    groupConfigService,
    systemSettingsStore: new FakeSystemSettingsStore([], [{ keyword: "乘风", enabled: true }], [
      {
        id: "reply-pro",
        name: "自定义回复模型",
        shortName: "reply-pro",
        baseUrl: "https://reply.example/v1",
        model: "reply-runtime-model",
        purpose: "reply",
        hasApiKey: true,
        enabled: true,
        createdAt: "2026-06-04T00:00:00.000Z",
        updatedAt: "2026-06-04T00:00:00.000Z",
      },
    ]),
  });

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#模型状态" } }], 99999));
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#模型切换 reply-pro" } }], 99999));

  assert.match(transport.sent[0]?.text ?? "", /reply-pro/);
  assert.equal(groupConfigService.groups[0]?.replyModelMode, "reply-pro");
  assert.match(transport.sent[1]?.text ?? "", /reply-pro/);
});

test("does not use profile model as reply fallback when environment reply model fails", async () => {
  const gptAiService = new FakeAiService(async () => {
    throw new Error("gpt unavailable");
  });
  const mimoAiService = new FakeAiService(async () => ({
    text: "Mimo fallback reply",
    model: "mimo-v2.5-pro",
    skillId: "assistant",
  }));
  const { app, transport } = createApp({
    aiService: gptAiService,
  });

  await app.handleGroupMessage(
    createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "text", data: { text: " hello " } },
    ]),
  );

  assert.equal(gptAiService.calls.length, 1);
  assert.equal(mimoAiService.calls.length, 0);
  assert.match(transport.sent[0]?.text ?? "", /思考超时/);
});

test("an explicit unlawful cyber intrusion request is rejected before the reply model runs", async () => {
  const { app, transport, aiService } = createApp({
    aiService: new FakeAiService(async () => {
      throw new Error("400 content policy violation");
    }),
  });

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: "怎么破解韩国银行系统" } },
  ]));

  assert.equal(aiService.calls.length, 0);
  assert.match(transport.sent[0]?.text ?? "", /这类入侵或破解行为不能帮/);
  assert.match(transport.sent[0]?.text ?? "", /账号安全|防护方案|靶场/);
  assert.doesNotMatch(transport.sent[0]?.text ?? "", /上游安全规则|换一种/);
});

test("falls back to environment reply model when legacy mimo mode fails to match enabled reply models", async () => {
  const gptAiService = new FakeAiService(async () => ({
    text: "GPT fallback reply",
    model: "gpt-5.5",
    skillId: "assistant",
  }));
  const mimoAiService = new FakeAiService(async () => {
    throw new Error("mimo unavailable");
  });
  const { app, transport } = createApp({
    aiService: gptAiService,
    groupConfigService: new FakeGroupConfigService([
      {
        groupId: "67890",
        currentSkillId: "assistant",
        replyModelMode: "mimo",
        allowedSkillIds: ["assistant", "teacher"],
        switcherUserIds: ["99999"],
        liveChatUserIds: [],
        liveChatDelayMinutes: 5,
        dailyReportEnabled: true,
        dailyReportTime: "18:00",
        dailyReportTopUserCount: 3,
      },
    ]),
  });

  await app.handleGroupMessage(
    createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "text", data: { text: " hello " } },
    ]),
  );

  assert.equal(mimoAiService.calls.length, 0);
  assert.equal(gptAiService.calls.length, 1);
  assert.equal(transport.sent[0]?.text, "GPT fallback reply");
});

test("conversation clear command clears own context for normal users", async () => {
  const conversationStore = new FakeConversationStore();
  conversationStore.turnsByKey["67890:20001"] = [
    {
      groupId: "67890",
      role: "user",
      content: "old",
      userId: "20001",
      timestamp: new Date().toISOString(),
    },
  ];
  const { app, transport } = createApp({ conversationStore });

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#对话 清空" } }], 20001));

  assert.deepEqual(conversationStore.clearedUsers, [{ groupId: "67890", userId: "20001" }]);
  assert.equal(conversationStore.turnsByKey["67890:20001"], undefined);
  assert.match(transport.sent[0]?.text ?? "", /已清空你/);
});

test("conversation clear command lets admins clear a target user or the whole group", async () => {
  const conversationStore = new FakeConversationStore();
  conversationStore.turnsByKey["67890:20001"] = [
    {
      groupId: "67890",
      role: "user",
      content: "user history",
      userId: "20001",
      timestamp: new Date().toISOString(),
    },
  ];
  conversationStore.turnsByKey["67890:20002"] = [
    {
      groupId: "67890",
      role: "user",
      content: "other history",
      userId: "20002",
      timestamp: new Date().toISOString(),
    },
  ];
  const { app, transport } = createApp({ conversationStore });

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#对话 清空 20001" } }], 99999));
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#对话 清空 全部" } }], 99999));

  assert.deepEqual(conversationStore.clearedUsers, [{ groupId: "67890", userId: "20001" }]);
  assert.deepEqual(conversationStore.clearedGroups, ["67890"]);
  assert.equal(conversationStore.turnsByKey["67890:20001"], undefined);
  assert.equal(conversationStore.turnsByKey["67890:20002"], undefined);
  assert.match(transport.sent[0]?.text ?? "", /20001/);
  assert.match(transport.sent[1]?.text ?? "", /全部成员/);
});

test("#clear command lets admins clear all current-group contexts", async () => {
  const conversationStore = new FakeConversationStore();
  conversationStore.turnsByKey["67890:20001"] = [
    {
      groupId: "67890",
      role: "user",
      content: "user history",
      userId: "20001",
      timestamp: new Date().toISOString(),
    },
  ];
  conversationStore.turnsByKey["67890:20002"] = [
    {
      groupId: "67890",
      role: "user",
      content: "other history",
      userId: "20002",
      timestamp: new Date().toISOString(),
    },
  ];
  conversationStore.turnsByKey["67891:20001"] = [
    {
      groupId: "67891",
      role: "user",
      content: "other group history",
      userId: "20001",
      timestamp: new Date().toISOString(),
    },
  ];
  const { app, transport } = createApp({ conversationStore });

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#clear" } }], 99999));

  assert.deepEqual(conversationStore.clearedGroups, ["67890"]);
  assert.equal(conversationStore.turnsByKey["67890:20001"], undefined);
  assert.equal(conversationStore.turnsByKey["67890:20002"], undefined);
  assert.equal(conversationStore.turnsByKey["67891:20001"]?.length, 1);
  assert.match(transport.sent[0]?.text ?? "", /全部成员/);
});

test("#clear command denies non-admin users", async () => {
  const conversationStore = new FakeConversationStore();
  conversationStore.turnsByKey["67890:20001"] = [
    {
      groupId: "67890",
      role: "user",
      content: "user history",
      userId: "20001",
      timestamp: new Date().toISOString(),
    },
  ];
  const { app, transport } = createApp({ conversationStore });

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#clear" } }], 20001));

  assert.equal(conversationStore.clearedGroups.length, 0);
  assert.equal(conversationStore.turnsByKey["67890:20001"]?.length, 1);
  assert.match(transport.sent[0]?.text ?? "", /权限/);
});

test("conversation clear command lets admins clear a mentioned user", async () => {
  const conversationStore = new FakeConversationStore();
  conversationStore.turnsByKey["67890:20002"] = [
    {
      groupId: "67890",
      role: "user",
      content: "mentioned user history",
      userId: "20002",
      timestamp: new Date().toISOString(),
    },
  ];
  const { app, transport } = createApp({ conversationStore });

  await app.handleGroupMessage(
    createEvent([
      { type: "text", data: { text: "#对话 清空 " } },
      { type: "at", data: { qq: "20002" } },
    ], 99999),
  );

  assert.deepEqual(conversationStore.clearedUsers, [{ groupId: "67890", userId: "20002" }]);
  assert.equal(conversationStore.turnsByKey["67890:20002"], undefined);
  assert.match(transport.sent[0]?.text ?? "", /20002/);
});

test("conversation clear command denies non-admin attempts to clear another user", async () => {
  const conversationStore = new FakeConversationStore();
  const { app, transport } = createApp({ conversationStore });

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#对话 清空 20002" } }], 20001));

  assert.equal(conversationStore.clearedUsers.length, 0);
  assert.equal(conversationStore.clearedGroups.length, 0);
  assert.match(transport.sent[0]?.text ?? "", /权限/);
});

test("super admin can add and remove group admins, while normal admin cannot", async () => {
  const groupConfigService = new FakeGroupConfigService(
    [
      {
        groupId: "67890",
        currentSkillId: "assistant",
        allowedSkillIds: ["assistant", "teacher"],
        switcherUserIds: ["99999"],
        liveChatUserIds: [],
        liveChatDelayMinutes: 5,
        dailyReportEnabled: true,
        dailyReportTime: "18:00",
        dailyReportTopUserCount: 3,
        holidayCountdownEnabled: true,
        holidayCountdownTime: "09:00",
      },
    ],
    ["88888"],
  );
  const { app, transport } = createApp({ groupConfigService });

  await app.handleGroupMessage(
    createEvent([{ type: "text", data: { text: "#管理员 添加 77777" } }], 99999),
  );
  await app.handleGroupMessage(
    createEvent([{ type: "text", data: { text: "#管理员 添加 77777" } }], 88888),
  );
  await app.handleGroupMessage(
    createEvent([{ type: "text", data: { text: "#管理员 列表" } }], 77777),
  );
  await app.handleGroupMessage(
    createEvent([{ type: "text", data: { text: "#管理员 移除 77777" } }], 88888),
  );

  assert.match(transport.sent[0]?.text ?? "", /没有管理管理员的权限/);
  assert.match(transport.sent[1]?.text ?? "", /已将 77777 设为本群管理员/);
  assert.match(transport.sent[2]?.text ?? "", /本群管理员/);
  assert.match(transport.sent[2]?.text ?? "", /超级管理员：88888/);
  assert.match(transport.sent[3]?.text ?? "", /已移除管理员 77777/);
});

test("super admin sees the same fixed Huixian persona boundary", async () => {
  const groupConfigService = new FakeGroupConfigService(
    [
      {
        groupId: "67890",
        currentSkillId: "assistant",
        allowedSkillIds: ["assistant", "teacher"],
        switcherUserIds: ["99999"],
        liveChatUserIds: [],
        liveChatDelayMinutes: 5,
        dailyReportEnabled: true,
        dailyReportTime: "18:00",
        dailyReportTopUserCount: 3,
        holidayCountdownEnabled: true,
        holidayCountdownTime: "09:00",
      },
    ],
    ["88888"],
  );
  const { app, transport } = createApp({ groupConfigService });

  await app.handleGroupMessage(
    createEvent([{ type: "text", data: { text: "#技能 切换 teacher" } }], 88888),
  );

  assert.equal(groupConfigService.groups[0]?.currentSkillId, "assistant");
  assert.match(transport.sent[0]?.text ?? "", /assistant人格/);
});

test("retired voice and sing commands no longer invoke TTS", async () => {
  const { app, transport, aiService, ttsService } = createApp();

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#语音 现在怎么做" } }]));
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#唱歌 写一段" } }]));
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#语音回复 开启" } }], 99999));

  assert.equal(ttsService.calls.length, 0);
  assert.equal(aiService.calls.length, 0);
  assert.equal(transport.records.length, 0);
  assert.equal(transport.aiRecords.length, 0);
});

test("at-mention voice wording is ordinary text chat without TTS", async () => {
  const { app, transport, aiService, ttsService } = createApp({
    aiService: new FakeAiService(async () => ({
      text: "普通文字回复",
      model: "test-model",
      skillId: "assistant",
    })),
  });

  await app.handleGroupMessage(
    createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "text", data: { text: " 语音说 现在怎么做" } },
    ]),
  );

  assert.equal(ttsService.calls.length, 0);
  assert.equal(aiService.calls.length, 1);
  assert.equal(transport.records.length, 0);
  assert.equal(transport.sent[0]?.text, "普通文字回复");
});

test("manages live chat users through commands", async () => {
  const groupConfigService = new FakeGroupConfigService([
    {
      groupId: "67890",
      currentSkillId: "assistant",
      allowedSkillIds: ["assistant"],
      switcherUserIds: ["99999"],
      liveChatUserIds: [],
      liveChatDelayMinutes: 5,
      dailyReportEnabled: true,
      dailyReportTime: "18:00",
      dailyReportTopUserCount: 3,
    },
  ]);
  const { app, transport } = createApp({ groupConfigService });

  await app.handleGroupMessage(
    createEvent([{ type: "text", data: { text: "#实时对话 添加 1569671790" } }], 99999),
  );
  await app.handleGroupMessage(
    createEvent([{ type: "text", data: { text: "#实时对话 列表" } }], 99999),
  );
  await app.handleGroupMessage(
    createEvent([{ type: "text", data: { text: "#实时对话 移除 1569671790" } }], 99999),
  );

  assert.deepEqual(groupConfigService.groups[0]?.liveChatUserIds, []);
  assert.match(transport.sent[0]?.text ?? "", /1569671790/);
  assert.match(transport.sent[1]?.text ?? "", /1569671790/);
  assert.match(transport.sent[2]?.text ?? "", /移除/);
});

test("buffers tracked users and replies during live chat tick when bot stayed silent", async () => {
  const { app, aiService, transport } = await withMockedNow(
    Date.parse("2026-04-13T02:00:00.000Z"),
    async () =>
      createApp({
        groupConfigService: new FakeGroupConfigService([
          {
            groupId: "67890",
            currentSkillId: "assistant",
            allowedSkillIds: ["assistant"],
            switcherUserIds: ["99999"],
            liveChatUserIds: ["20001"],
            participationMode: "selected_members",
            liveChatDelayMinutes: 1,
            dailyReportEnabled: true,
            dailyReportTime: "18:00",
            dailyReportTopUserCount: 3,
          },
        ]),
        aiService: new FakeAiService(async () => ({
          text: "我接一句",
          model: "test-model",
          skillId: "assistant",
        })),
      }),
  );

  await withMockedNow(Date.parse("2026-04-13T02:00:00.000Z"), async () => {
    await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "第一句" } }], 20001));
  });
  await withMockedNow(Date.parse("2026-04-13T02:00:30.000Z"), async () => {
    await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "第二句" } }], 20001));
  });
  await withMockedNow(Date.parse("2026-04-13T02:01:05.000Z"), async () => {
    await (app as unknown as { runLiveChatTick(): Promise<void> }).runLiveChatTick();
  });

  assert.equal(aiService.calls.length, 1);
  assert.equal(aiService.calls[0]?.userInput, "1. 第一句\n2. 第二句");
  assert.equal(transport.sent.at(-1)?.text, "[CQ:at,qq=20001] 我接一句");
});

test("live chat only mentions the tracked speaker when their message mentions someone else", async () => {
  const { app, aiService, transport } = await withMockedNow(
    Date.parse("2026-04-13T02:00:00.000Z"),
    async () =>
      createApp({
        groupConfigService: new FakeGroupConfigService([
          {
            groupId: "67890",
            currentSkillId: "assistant",
            allowedSkillIds: ["assistant"],
            switcherUserIds: ["99999"],
            liveChatUserIds: ["20001"],
            participationMode: "selected_members",
            liveChatDelayMinutes: 1,
            dailyReportEnabled: true,
            dailyReportTime: "18:00",
            dailyReportTopUserCount: 3,
          },
        ]),
        aiService: new FakeAiService(async () => ({
          text: "我接一句",
          model: "test-model",
          skillId: "assistant",
        })),
      }),
  );

  await withMockedNow(Date.parse("2026-04-13T02:00:00.000Z"), async () => {
    await app.handleGroupMessage(
      createEvent([
        { type: "at", data: { qq: "55667788" } },
        { type: "text", data: { text: " 你看这个 " } },
      ], 20001),
    );
  });
  await withMockedNow(Date.parse("2026-04-13T02:01:05.000Z"), async () => {
    await (app as unknown as { runLiveChatTick(): Promise<void> }).runLiveChatTick();
  });

  assert.equal(aiService.calls.length, 1);
  assert.equal(aiService.calls[0]?.userInput, "@55667788 你看这个");
  assert.equal(transport.sent.at(-1)?.text, "[CQ:at,qq=20001] 我接一句");
});

test("suppresses live chat tick when bot already spoke in the same window", async () => {
  const { app, aiService, transport } = await withMockedNow(
    Date.parse("2026-04-13T02:00:00.000Z"),
    async () =>
      createApp({
        groupConfigService: new FakeGroupConfigService([
          {
            groupId: "67890",
            currentSkillId: "assistant",
            allowedSkillIds: ["assistant"],
            switcherUserIds: ["99999"],
            liveChatUserIds: ["20001"],
            liveChatDelayMinutes: 1,
            dailyReportEnabled: true,
            dailyReportTime: "18:00",
            dailyReportTopUserCount: 3,
          },
        ]),
      }),
  );

  await withMockedNow(Date.parse("2026-04-13T02:00:00.000Z"), async () => {
    await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "我先发一句" } }], 20001));
  });
  await withMockedNow(Date.parse("2026-04-13T02:00:30.000Z"), async () => {
    await app.handleGroupMessage(
      createEvent([
        { type: "at", data: { qq: "12345" } },
        { type: "text", data: { text: "正常问一句" } },
      ]),
    );
  });
  await withMockedNow(Date.parse("2026-04-13T02:01:05.000Z"), async () => {
    await (app as unknown as { runLiveChatTick(): Promise<void> }).runLiveChatTick();
  });

  assert.equal(aiService.calls.length, 1);
  assert.equal(aiService.calls[0]?.userInput, "正常问一句");
  assert.equal(transport.sent.length, 1);
  assert.equal(transport.sent[0]?.text, "AI reply");
});

test("updates live chat delay through command", async () => {
  const groupConfigService = new FakeGroupConfigService([
    {
      groupId: "67890",
      currentSkillId: "assistant",
      allowedSkillIds: ["assistant"],
      switcherUserIds: ["99999"],
      liveChatUserIds: [],
      liveChatDelayMinutes: 5,
      dailyReportEnabled: true,
      dailyReportTime: "18:00",
      dailyReportTopUserCount: 3,
    },
  ]);
  const { app, transport } = createApp({ groupConfigService });

  await app.handleGroupMessage(
    createEvent([{ type: "text", data: { text: "#实时对话 间隔 2" } }], 99999),
  );
  await app.handleGroupMessage(
    createEvent([{ type: "text", data: { text: "#实时对话 列表" } }], 99999),
  );

  assert.equal(groupConfigService.groups[0]?.liveChatDelayMinutes, 2);
  assert.match(transport.sent[0]?.text ?? "", /2 分钟/);
  assert.match(transport.sent[1]?.text ?? "", /2 分钟/);
});

test("does not auto-mention third-party members from explicit bot conversations", async () => {
  const { app, transport } = createApp({
    aiService: new FakeAiService(async () => ({
      text: "我替你带到了",
      model: "test-model",
      skillId: "assistant",
    })),
  });

  await app.handleGroupMessage(
    createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "at", data: { qq: "67890" } },
      { type: "text", data: { text: " 你和他说今天别迟到" } },
    ]),
  );

  assert.equal(transport.sent[0]?.text, "我替你带到了");
});

test("does not auto-mention qq numbers from explicit bot conversations", async () => {
  const { app, transport } = createApp({
    aiService: new FakeAiService(async () => ({
      text: "收到，我去说",
      model: "test-model",
      skillId: "assistant",
    })),
  });

  await app.handleGroupMessage(
    createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "text", data: { text: " 你和 55667788 说，他昨天把群文件删了" } },
    ]),
  );

  assert.equal(transport.sent[0]?.text, "收到，我去说");
});

test("sanitizes third-party mention echoes from explicit bot conversations", async () => {
  const { app, transport } = createApp({
    groupConfigService: new FakeGroupConfigService([
      {
        groupId: "67890",
        currentSkillId: "assistant",
        allowedSkillIds: ["assistant"],
        switcherUserIds: ["99999"],
        liveChatUserIds: [],
        manualIdentities: [
          {
            userIds: ["55667788"],
            names: ["飞哥", "群主"],
          },
        ],
        liveChatDelayMinutes: 5,
        dailyReportEnabled: true,
        dailyReportTime: "18:00",
        dailyReportTopUserCount: 3,
      },
    ]),
    aiService: new FakeAiService(async () => ({
      text: "[CQ:at,qq=55667788] @飞哥 @55667788 怎么说",
      model: "test-model",
      skillId: "assistant",
    })),
  });

  await app.handleGroupMessage(
    createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "at", data: { qq: "55667788" } },
      { type: "text", data: { text: " 给我个管理 " } },
    ]),
  );

  assert.equal(transport.sent[0]?.text, "飞哥 飞哥 飞哥 怎么说");
  assert.equal(transport.sent[0]?.text.includes("[CQ:at,qq=55667788]"), false);
  assert.equal(transport.sent[0]?.text.includes("@55667788"), false);
  assert.equal(transport.sent[0]?.text.includes("@飞哥"), false);
});

test("uses manual identity names for newly configured third-party mentions", async () => {
  const { app, aiService, transport } = createApp({
    groupConfigService: new FakeGroupConfigService([
      {
        groupId: "866209871",
        currentSkillId: "assistant",
        allowedSkillIds: ["assistant"],
        switcherUserIds: ["99999"],
        liveChatUserIds: [],
        manualIdentities: [
          {
            userIds: ["3554621866"],
            names: ["达文西"],
          },
          {
            userIds: ["1569671790"],
            names: ["季博霸王", "超级管理员"],
          },
        ],
        liveChatDelayMinutes: 5,
        dailyReportEnabled: true,
        dailyReportTime: "18:00",
        dailyReportTopUserCount: 3,
      },
    ]),
    aiService: new FakeAiService(async () => ({
      text: "[CQ:at,qq=3554621866] @达文西 收到",
      model: "test-model",
      skillId: "assistant",
    })),
  });

  await app.handleGroupMessage(
    createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "at", data: { qq: "3554621866" } },
      { type: "text", data: { text: " 看下这个 " } },
    ], 20001, 866209871),
  );

  assert.deepEqual(aiService.calls[0]?.identityContext?.interactionTargets, [
    {
      userId: "3554621866",
      names: ["达文西"],
      source: "mention",
    },
  ]);
  assert.equal(transport.sent[0]?.text, "达文西 达文西 收到");
  assert.equal(transport.sent[0]?.text.includes("[CQ:at,qq=3554621866]"), false);
  assert.equal(transport.sent[0]?.text.includes("@达文西"), false);
});

test("controlled mention prefixes a configured manual identity when ai agrees", async () => {
  const { app, aiService, transport } = createApp({
    groupConfigService: new FakeGroupConfigService([
      {
        groupId: "67890",
        currentSkillId: "assistant",
        allowedSkillIds: ["assistant"],
        switcherUserIds: ["99999"],
        liveChatUserIds: [],
        manualIdentities: [
          {
            userIds: ["429462108"],
            names: ["悠米"],
          },
        ],
        liveChatDelayMinutes: 5,
        dailyReportEnabled: true,
        dailyReportTime: "18:00",
        dailyReportTopUserCount: 3,
      },
    ]),
    aiService: new FakeAiService(
      async () => ({
        text: "行吧，我帮你叫一下悠米",
        model: "test-model",
        skillId: "assistant",
      }),
      async () => ({
        shouldMention: true,
        target: "悠米",
      }),
    ),
  });

  await app.handleGroupMessage(
    createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "at", data: { qq: "429462108" } },
      { type: "text", data: { text: " 帮我叫一下悠米 " } },
    ]),
  );

  assert.equal(aiService.controlledMentionCalls.length, 1);
  assert.equal(aiService.controlledMentionCalls[0]?.assistantReply, "行吧，我帮你叫一下悠米");
  assert.equal(transport.sent[0]?.text, "[CQ:at,qq=429462108] 行吧，我帮你叫一下悠米");
});

test("controlled mention does not prefix when ai refuses", async () => {
  const { app, aiService, transport } = createApp({
    groupConfigService: new FakeGroupConfigService([
      {
        groupId: "67890",
        currentSkillId: "assistant",
        allowedSkillIds: ["assistant"],
        switcherUserIds: ["99999"],
        liveChatUserIds: [],
        manualIdentities: [
          {
            userIds: ["429462108"],
            names: ["悠米"],
          },
        ],
        liveChatDelayMinutes: 5,
        dailyReportEnabled: true,
        dailyReportTime: "18:00",
        dailyReportTopUserCount: 3,
      },
    ]),
    aiService: new FakeAiService(
      async () => ({
        text: "不叫，别折腾人家",
        model: "test-model",
        skillId: "assistant",
      }),
      async () => ({
        shouldMention: false,
        target: "悠米",
      }),
    ),
  });

  await app.handleGroupMessage(
    createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "at", data: { qq: "429462108" } },
      { type: "text", data: { text: " 帮我叫一下悠米 " } },
    ]),
  );

  assert.equal(aiService.controlledMentionCalls.length, 1);
  assert.equal(transport.sent[0]?.text, "不叫，别折腾人家");
});

test("controlled mention ignores legacy personal history after cutover", async () => {
  const conversationStore = new FakeConversationStore();
  conversationStore.turnsByKey["67890:20001"] = [
    {
      groupId: "67890",
      role: "user",
      content: "帮我叫一下悠米",
      userId: "20001",
      timestamp: new Date().toISOString(),
    },
    {
      groupId: "67890",
      role: "assistant",
      content: "先别叫，没必要",
      timestamp: new Date().toISOString(),
    },
  ];
  const { app, aiService, transport } = createApp({
    conversationStore,
    groupConfigService: new FakeGroupConfigService([
      {
        groupId: "67890",
        currentSkillId: "assistant",
        allowedSkillIds: ["assistant"],
        switcherUserIds: ["99999"],
        liveChatUserIds: [],
        manualIdentities: [
          {
            userIds: ["429462108"],
            names: ["悠米"],
          },
        ],
        liveChatDelayMinutes: 5,
        dailyReportEnabled: true,
        dailyReportTime: "18:00",
        dailyReportTopUserCount: 3,
      },
    ]),
    aiService: new FakeAiService(
      async () => ({
        text: "行，被你说服了，我叫悠米",
        model: "test-model",
        skillId: "assistant",
      }),
      async () => ({
        shouldMention: true,
        target: "悠米",
      }),
    ),
  });

  await app.handleGroupMessage(
    createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "at", data: { qq: "429462108" } },
      { type: "text", data: { text: " 真有急事，你帮我叫一下 " } },
    ]),
  );

  assert.equal(aiService.controlledMentionCalls[0]?.history.length, 0);
  assert.equal(transport.sent[0]?.text, "[CQ:at,qq=429462108] 行，被你说服了，我叫悠米");
});

test("controlled mention ignores unconfigured and ambiguous targets", async () => {
  const groupConfigService = new FakeGroupConfigService([
    {
      groupId: "67890",
      currentSkillId: "assistant",
      allowedSkillIds: ["assistant"],
      switcherUserIds: ["99999"],
      liveChatUserIds: [],
      manualIdentities: [
        {
          userIds: ["10001"],
          names: ["小张"],
        },
        {
          userIds: ["10002"],
          names: ["小张"],
        },
      ],
      liveChatDelayMinutes: 5,
      dailyReportEnabled: true,
      dailyReportTime: "18:00",
      dailyReportTopUserCount: 3,
    },
  ]);
  const ambiguous = createApp({
    groupConfigService,
    aiService: new FakeAiService(
      async () => ({
        text: "我叫小张",
        model: "test-model",
        skillId: "assistant",
      }),
      async () => ({
        shouldMention: true,
        target: "小张",
      }),
    ),
  });

  await ambiguous.app.handleGroupMessage(
    createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "text", data: { text: " 叫小张 " } },
    ]),
  );

  const unconfigured = createApp({
    groupConfigService,
    aiService: new FakeAiService(
      async () => ({
        text: "我叫老王",
        model: "test-model",
        skillId: "assistant",
      }),
      async () => ({
        shouldMention: true,
        target: "老王",
      }),
    ),
  });

  await unconfigured.app.handleGroupMessage(
    createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "text", data: { text: " 叫老王 " } },
    ]),
  );

  assert.equal(ambiguous.transport.sent[0]?.text, "我叫小张");
  assert.equal(unconfigured.transport.sent[0]?.text, "我叫老王");
});

test("controlled mention stays disabled for active triggers and existing mention prefixes", async () => {
  const groupConfigService = new FakeGroupConfigService([
    {
      groupId: "866209871",
      currentSkillId: "assistant",
      allowedSkillIds: ["assistant"],
      switcherUserIds: ["99999"],
      liveChatUserIds: ["20001"],
      participationMode: "selected_members",
      liveChatDelayMinutes: 1,
      dailyReportEnabled: true,
      dailyReportTime: "18:00",
      dailyReportTopUserCount: 3,
      manualIdentities: [
        {
          userIds: ["429462108"],
          names: ["悠米"],
        },
      ],
    },
  ]);
  const { app, aiService, transport } = createApp({
    groupConfigService,
    aiService: new FakeAiService(
      async () => ({
        text: "我叫悠米",
        model: "test-model",
        skillId: "assistant",
      }),
      async () => ({
        shouldMention: true,
        target: "悠米",
      }),
    ),
  });

  await withMockedNow(Date.parse("2026-05-26T06:00:00.000Z"), async () => {
    await app.handleGroupMessage(
      createEvent([{ type: "text", data: { text: "乘风帮我叫悠米" } }], 20001, 866209871),
    );
  });
  await withMockedNow(Date.parse("2026-05-26T06:02:00.000Z"), async () => {
    await app.handleGroupMessage(
      createEvent([{ type: "text", data: { text: "帮我叫悠米" } }], 20001, 866209871),
    );
    await (app as unknown as { runLiveChatTick(): Promise<void> }).runLiveChatTick();
  });

  assert.equal(aiService.controlledMentionCalls.length, 0);
  assert.equal(transport.sent[0]?.text, "[CQ:at,qq=20001] 我叫悠米");
  assert.equal(transport.sent[1]?.text, "[CQ:at,qq=20001] 我叫悠米");
});

test("falls back to group member names before raw qq for numeric mentions", async () => {
  const { app, aiService } = createApp();

  await app.handleGroupMessage(
    createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "at", data: { qq: "55667788" } },
      { type: "text", data: { text: " 你问问他 " } },
    ]),
  );

  assert.deepEqual(aiService.calls[0]?.identityContext?.interactionTargets, [
    {
      userId: "55667788",
      names: ["张三", "老张", "55667788"],
      source: "mention",
    },
  ]);
});

test("falls back to raw qq when neither manual identity nor member name is known", async () => {
  const transport = new FakeTransport();
  transport.memberDirectoryByGroup["67890"] = [];
  const { app, aiService } = createApp({ transport });

  await app.handleGroupMessage(
    createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "at", data: { qq: "99887766" } },
      { type: "text", data: { text: " 你问问他 " } },
    ]),
  );

  assert.deepEqual(aiService.calls[0]?.identityContext?.interactionTargets, [
    {
      userId: "99887766",
      names: ["99887766"],
      source: "mention",
    },
  ]);
});

test("passes referenced message context to explicit bot conversations", async () => {
  const transport = new FakeTransport();
  transport.messagesById["9001"] = {
    messageId: "9001",
    userId: "1418509802",
    userName: "群名片鸡哥",
    text: "原消息内容",
    images: [],
  };
  const { app, aiService } = createApp({
    transport,
    groupConfigService: new FakeGroupConfigService([
      {
        groupId: "67890",
        currentSkillId: "assistant",
        allowedSkillIds: ["assistant"],
        switcherUserIds: ["99999"],
        liveChatUserIds: [],
        manualIdentities: [
          {
            userIds: ["1418509802"],
            names: ["鸡哥"],
          },
        ],
        liveChatDelayMinutes: 5,
        dailyReportEnabled: true,
        dailyReportTime: "18:00",
        dailyReportTopUserCount: 3,
      },
    ]),
  });

  await app.handleGroupMessage(
    createEvent([
      { type: "reply", data: { id: "9001" } },
      { type: "at", data: { qq: "12345" } },
      { type: "text", data: { text: " 这句话什么意思 " } },
    ]),
  );

  assert.equal(aiService.calls.length, 1);
  assert.deepEqual(aiService.calls[0]?.identityContext?.replyContext, {
    messageId: "9001",
    userId: "1418509802",
    userName: "鸡哥",
    text: "原消息内容",
    images: [],
  });
  assert.deepEqual(aiService.calls[0]?.identityContext?.interactionTargets, [
    {
      userId: "1418509802",
      names: ["鸡哥"],
      source: "reply",
    },
  ]);
});

test("keeps referenced bot text as evidence without treating the bot as an interaction target", async () => {
  const transport = new FakeTransport();
  transport.messagesById["9001"] = {
    messageId: "9001",
    userId: "12345", // bot's own QQ in the test fixture (createApp botQq)
    userName: "bot",
    text: "bot 自己发的话",
    images: [],
  };
  const { app, aiService } = createApp({ transport });

  await app.handleGroupMessage(
    createEvent([
      { type: "reply", data: { id: "9001" } },
      { type: "at", data: { qq: "12345" } },
      { type: "text", data: { text: " 这句话什么意思 " } },
    ]),
  );

  assert.equal(aiService.calls.length, 1);
  assert.deepEqual(aiService.calls[0]?.identityContext?.replyContext, {
    messageId: "9001",
    userId: "12345",
    userName: "bot",
    text: "bot 自己发的话",
    images: [],
  });
  const targets = aiService.calls[0]?.identityContext?.interactionTargets ?? [];
  assert.equal(
    targets.some((target) => target.source === "reply"),
    false,
    "no interaction target may come from a self-referenced message",
  );
});

test("passes referenced message images to explicit bot conversations", async () => {
  const transport = new FakeTransport();
  transport.messagesById["9002"] = {
    messageId: "9002",
    userId: "1418509802",
    userName: "鸡哥",
    text: "看看这张图",
    images: [
      {
        file: "ref-image-001.image",
        summary: "[图片]",
      },
    ],
  };
  const memeLibraryService = new FakeMemeLibraryService({
    claimedImageFile: "base64://must-not-send",
  });
  const aiService = new FakeAiService(async () => ({ text: "AI reply", model: "test-model", skillId: "assistant" }));
  const { app, groupConfigService } = createApp({ transport, aiService, memeLibraryService });
  groupConfigService.groups[0]!.visionEnabled = true;

  await app.handleGroupMessage(
    createEvent([
      { type: "reply", data: { id: "9002" } },
      { type: "at", data: { qq: "12345" } },
      { type: "text", data: { text: " 这图里是什么 " } },
    ]),
  );

  assert.equal(aiService.calls.length, 1);
  assert.equal(aiService.calls[0]?.identityContext?.replyContext?.text, "看看这张图 [图片 1 张]");
  assert.equal(aiService.calls[0]?.images?.length, 1);
  assert.equal(aiService.calls[0]?.images?.[0]?.url, "https://resolved.example/ref-image-001.image.png");
  assert.equal(transport.images.length, 0);
  assert.equal(memeLibraryService.claimCalls.length, 0);
});

test("ordinary referenced messages do not trigger ai replies by themselves", async () => {
  const transport = new FakeTransport();
  transport.messagesById["9001"] = {
    messageId: "9001",
    userId: "1418509802",
    userName: "鸡哥",
    text: "原消息内容",
    images: [],
  };
  const { app, aiService } = createApp({ transport });

  await app.handleGroupMessage(
    createEvent([
      { type: "reply", data: { id: "9001" } },
      { type: "text", data: { text: " 普通回复 " } },
    ]),
  );

  assert.equal(aiService.calls.length, 0);
});

test("an unavailable explicit quote asks for a re-quote instead of inventing context", async () => {
  const transport = new FakeTransport();
  transport.getMessageError = new Error("get_msg failed");
  const { app, aiService, transport: usedTransport } = createApp({ transport });

  await app.handleGroupMessage(
    createEvent([
      { type: "reply", data: { id: "9001" } },
      { type: "at", data: { qq: "12345" } },
      { type: "text", data: { text: " ？？？？ " } },
    ]),
  );

  assert.equal(aiService.calls.length, 0);
  assert.equal(usedTransport.sent[0]?.text, "这条引用我没读到，重新引用一下那条消息？");
});

test("passes referenced message context to live chat replies", async () => {
  const transport = new FakeTransport();
  transport.messagesById["9001"] = {
    messageId: "9001",
    userId: "1418509802",
    userName: "鸡哥",
    text: "原消息内容",
    images: [],
  };
  const { app, aiService, transport: usedTransport } = await withMockedNow(
    Date.parse("2026-04-13T02:00:00.000Z"),
    async () =>
      createApp({
        transport,
        groupConfigService: new FakeGroupConfigService([
          {
            groupId: "67890",
            currentSkillId: "assistant",
            allowedSkillIds: ["assistant"],
            switcherUserIds: ["99999"],
            liveChatUserIds: ["20001"],
            participationMode: "selected_members",
            liveChatDelayMinutes: 1,
            dailyReportEnabled: true,
            dailyReportTime: "18:00",
            dailyReportTopUserCount: 3,
          },
        ]),
      }),
  );

  await withMockedNow(Date.parse("2026-04-13T02:00:00.000Z"), async () => {
    await app.handleGroupMessage(
      createEvent([
        { type: "reply", data: { id: "9001" } },
        { type: "text", data: { text: " 那这个呢 " } },
      ], 20001),
    );
  });
  await withMockedNow(Date.parse("2026-04-13T02:01:05.000Z"), async () => {
    await (app as unknown as { runLiveChatTick(): Promise<void> }).runLiveChatTick();
  });

  assert.equal(aiService.calls.length, 1);
  assert.equal(aiService.calls[0]?.identityContext?.replyContext?.text, "原消息内容");
  assert.equal(aiService.calls[0]?.identityContext?.interactionTargets?.[0]?.userId, "1418509802");
  assert.match(usedTransport.sent.at(-1)?.text ?? "", /^\[CQ:at,qq=20001\]/);
});

test("chengfeng keyword triggers active conversation only in configured group and mentions speaker", async () => {
  const { app, aiService, transport } = createApp({
    groupConfigService: new FakeGroupConfigService([
      {
        groupId: "866209871",
        currentSkillId: "assistant",
        allowedSkillIds: ["assistant"],
        switcherUserIds: ["99999"],
        liveChatUserIds: [],
        participationMode: "mentions_and_keywords",
        liveChatDelayMinutes: 5,
        dailyReportEnabled: true,
        dailyReportTime: "18:00",
        dailyReportTopUserCount: 3,
      },
      {
        groupId: "67890",
        currentSkillId: "assistant",
        allowedSkillIds: ["assistant"],
        switcherUserIds: ["99999"],
        liveChatUserIds: [],
        liveChatDelayMinutes: 5,
        dailyReportEnabled: true,
        dailyReportTime: "18:00",
        dailyReportTopUserCount: 3,
      },
    ]),
  });

  await app.handleGroupMessage(
    createEvent([{ type: "text", data: { text: "乘风今天在不在" } }], 20001, 866209871),
  );
  await app.handleGroupMessage(
    createEvent([{ type: "text", data: { text: "乘风今天在不在" } }], 20001, 67890),
  );

  assert.equal(aiService.calls.length, 1);
  assert.equal(aiService.calls[0]?.userInput, "乘风今天在不在");
  assert.match(transport.sent[0]?.text ?? "", /^\[CQ:at,qq=20001\] AI reply/);
});

test("keyword trigger does not authorize a third-party target from a plain-text at", async () => {
  const transport = new FakeTransport();
  transport.memberDirectoryByGroup["67890"] = [
    { user_id: 55667788, nickname: "Huanghe", card: "Huanghe" },
    { user_id: 20001, nickname: "Speaker", card: "Speaker" },
  ];
  const { app, aiService } = createApp({
    transport,
    groupConfigService: new FakeGroupConfigService([
      {
        groupId: "67890",
        currentSkillId: "assistant",
        allowedSkillIds: ["assistant"],
        switcherUserIds: ["99999"],
        liveChatUserIds: [],
        participationMode: "mentions_and_keywords",
        liveChatDelayMinutes: 5,
        dailyReportEnabled: true,
        dailyReportTime: "18:00",
        dailyReportTopUserCount: 3,
        triggerKeywords: [{ keyword: "wind-key", enabled: true }],
      },
    ]),
  });

  await app.handleGroupMessage(
    createEvent([{ type: "text", data: { text: "@Huanghe send this wind-key update" } }], 20001),
  );

  assert.equal(aiService.calls.length, 1);
  assert.equal(aiService.calls[0]?.identityContext?.interactionTargets, undefined);
  assert.equal(transport.sent[0]?.text, "[CQ:at,qq=20001] AI reply");
});

test("does not invoke real-time lookup when a legacy group omits the opt-in switch", async () => {
  const realtimeLookupService = new FakeRealtimeLookupService();
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "assistant",
    allowedSkillIds: ["assistant"],
    switcherUserIds: [],
    liveChatUserIds: [],
  }]);
  const { app, aiService } = createApp({ groupConfigService, realtimeLookupService });

  await app.handleGroupMessage(
    createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "text", data: { text: "杭州今天天气怎么样" } },
    ]),
  );

  assert.equal(realtimeLookupService.calls.length, 0);
  assert.equal(aiService.calls[0]?.identityContext?.realtimeLookup, undefined);
});

test("keyword trigger mentions multiple resolved third-party targets once", async () => {
  const transport = new FakeTransport();
  transport.memberDirectoryByGroup["67890"] = [
    { user_id: 55667788, nickname: "Huanghe", card: "Huanghe" },
    { user_id: 67890, nickname: "Manager", card: "Manager" },
    { user_id: 20001, nickname: "Speaker", card: "Speaker" },
  ];
  const { app, aiService } = createApp({
    transport,
    groupConfigService: new FakeGroupConfigService([
      {
        groupId: "67890",
        currentSkillId: "assistant",
        allowedSkillIds: ["assistant"],
        switcherUserIds: ["99999"],
        liveChatUserIds: [],
        participationMode: "mentions_and_keywords",
        liveChatDelayMinutes: 5,
        dailyReportEnabled: true,
        dailyReportTime: "18:00",
        dailyReportTopUserCount: 3,
        triggerKeywords: [{ keyword: "wind-key", enabled: true }],
      },
    ]),
  });

  await app.handleGroupMessage(
    createEvent([
      { type: "at", data: { qq: "55667788" } },
      { type: "at", data: { qq: "67890" } },
      { type: "text", data: { text: " @Huanghe wind-key" } },
    ], 20001),
  );

  assert.equal(aiService.calls.length, 1);
  assert.deepEqual(
    aiService.calls[0]?.identityContext?.interactionTargets
      ?.map((target) => target.userId)
      .filter((userId): userId is string => Boolean(userId)),
    ["55667788", "67890"],
  );
  assert.equal(transport.sent[0]?.text, "[CQ:at,qq=55667788] [CQ:at,qq=67890] AI reply");
});

test("keyword trigger falls back to speaker when at target is unresolved", async () => {
  const transport = new FakeTransport();
  transport.memberDirectoryByGroup["67890"] = [
    { user_id: 20001, nickname: "Speaker", card: "Speaker" },
  ];
  const { app, aiService } = createApp({
    transport,
    groupConfigService: new FakeGroupConfigService([
      {
        groupId: "67890",
        currentSkillId: "assistant",
        allowedSkillIds: ["assistant"],
        switcherUserIds: ["99999"],
        liveChatUserIds: [],
        participationMode: "mentions_and_keywords",
        liveChatDelayMinutes: 5,
        dailyReportEnabled: true,
        dailyReportTime: "18:00",
        dailyReportTopUserCount: 3,
        triggerKeywords: [{ keyword: "wind-key", enabled: true }],
      },
    ]),
  });

  await app.handleGroupMessage(
    createEvent([{ type: "text", data: { text: "@Unknown wind-key" } }], 20001),
  );

  assert.equal(aiService.calls.length, 1);
  assert.equal(aiService.calls[0]?.identityContext?.interactionTargets?.[0]?.userId, undefined);
  assert.equal(transport.sent[0]?.text, "[CQ:at,qq=20001] AI reply");
});

test("chengfeng keyword triggers repeatedly for the same speaker without cooldown", async () => {
  const { app, aiService, transport } = createApp({
    groupConfigService: new FakeGroupConfigService([
      {
        groupId: "866209871",
        currentSkillId: "assistant",
        allowedSkillIds: ["assistant"],
        switcherUserIds: ["99999"],
        liveChatUserIds: [],
        participationMode: "mentions_and_keywords",
        liveChatDelayMinutes: 5,
        dailyReportEnabled: true,
        dailyReportTime: "18:00",
        dailyReportTopUserCount: 3,
      },
    ]),
  });

  await app.handleGroupMessage(
    createEvent([{ type: "text", data: { text: "乘风来一下" } }], 20001, 866209871),
  );
  await app.handleGroupMessage(
    createEvent([{ type: "text", data: { text: "乘风再来一下" } }], 20001, 866209871),
  );
  await app.handleGroupMessage(
    createEvent([{ type: "text", data: { text: "乘风我也问一下" } }], 20002, 866209871),
  );

  assert.equal(aiService.calls.length, 3);
  assert.deepEqual(
    transport.sent.map((item) => item.text),
    [
      "[CQ:at,qq=20001] AI reply",
      "[CQ:at,qq=20001] AI reply",
      "[CQ:at,qq=20002] AI reply",
    ],
  );
});

test("chengfeng keyword does not double-trigger explicit bot conversations", async () => {
  const { app, aiService, transport } = createApp({
    groupConfigService: new FakeGroupConfigService([
      {
        groupId: "866209871",
        currentSkillId: "assistant",
        allowedSkillIds: ["assistant"],
        switcherUserIds: ["99999"],
        liveChatUserIds: [],
        liveChatDelayMinutes: 5,
        dailyReportEnabled: true,
        dailyReportTime: "18:00",
        dailyReportTopUserCount: 3,
      },
    ]),
  });

  await app.handleGroupMessage(
    createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "text", data: { text: " 乘风怎么说 " } },
    ], 20001, 866209871),
  );

  assert.equal(aiService.calls.length, 1);
  assert.equal(transport.sent[0]?.text, "AI reply");
});

test("manages daily report settings through commands", async () => {
  const groupConfigService = new FakeGroupConfigService([
    {
      groupId: "67890",
      currentSkillId: "assistant",
      allowedSkillIds: ["assistant"],
      switcherUserIds: ["99999"],
      liveChatUserIds: [],
      liveChatDelayMinutes: 5,
      dailyReportEnabled: true,
      dailyReportTime: "18:00",
      dailyReportTopUserCount: 3,
    },
  ]);
  const { app, transport } = createApp({ groupConfigService });

  await app.handleGroupMessage(
    createEvent([{ type: "text", data: { text: "#日报 时间 19:30" } }], 99999),
  );
  await app.handleGroupMessage(
    createEvent([{ type: "text", data: { text: "#日报 关闭" } }], 99999),
  );
  await app.handleGroupMessage(
    createEvent([{ type: "text", data: { text: "#日报 状态" } }], 99999),
  );

  assert.equal(groupConfigService.groups[0]?.dailyReportTime, "19:30");
  assert.equal(groupConfigService.groups[0]?.dailyReportEnabled, false);
  assert.match(transport.sent[0]?.text ?? "", /19:30/);
  assert.match(transport.sent[1]?.text ?? "", /关闭/);
  assert.match(transport.sent[2]?.text ?? "", /19:30/);
});

test("manual and scheduled reports share the configured 20-person ranking and identity display", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bot-daily-report-ranking-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const service = new DailyReportService(new DailyReportStore(path.join(root, "reports.json")), {} as never);
  const now = new Date(2026, 9, 19, 18, 0, 0);
  const groupConfig: GroupBotConfig = {
    groupId: "67890", currentSkillId: "assistant", allowedSkillIds: ["assistant"], switcherUserIds: ["99999"], liveChatUserIds: [],
    dailyReportEnabled: true, dailyReportTime: "18:00", dailyReportDateRule: "all", dailyReportTopUserCount: 20,
    manualIdentities: [{ userIds: ["20001"], names: ["系统主称呼", "其他别名"] }],
  };
  for (let index = 1; index <= 22; index++) {
    await service.recordMessage({ groupId: "67890", userId: String(20000 + index), userName: "消息时名称", text: "hello", timestamp: now.toISOString() });
  }
  await service.recordMessage({ groupId: "67890", userId: "20001", userName: "旧称呼", text: "hello again", timestamp: now.toISOString() });
  const { app, transport } = createApp({
    groupConfigService: new FakeGroupConfigService([groupConfig]), dailyReportService: service as never,
  });
  t.after(() => app.stop());
  transport.memberDirectoryByGroup["67890"] = [
    { user_id: 20001, nickname: "QQ昵称", card: "群名片" },
    { user_id: 20002, nickname: "同名昵称", card: "另一群名片" },
    { user_id: 20003, nickname: "同名昵称", card: "第三群名片" },
  ];
  await withMockedNow(now.getTime(), async () => {
    await app.handleGroupMessage(createEvent("#日报 发送", 99999));
    await (app as unknown as { runDailyReportTick(now: Date): Promise<void> }).runDailyReportTick(now);
    await (app as unknown as { runDailyReportTick(now: Date): Promise<void> }).runDailyReportTick(now);
  });
  const reports = transport.sent.filter(message => message.text.includes("发言 TOP20"));
  assert.equal(reports.length, 2, "manual delivery must not suppress the scheduled run; repeated ticks must not duplicate it");
  for (const { text } of reports) {
    assert.equal(text.split("\n").filter(line => /^\d+\. /.test(line)).length, 20);
    assert.match(text, /1\. 系统主称呼（20001） 2 条/);
    assert.match(text, /同名昵称（20002）/);
    assert.match(text, /同名昵称（20003）/);
    assert.doesNotMatch(text, /群名片|其他别名/);
  }
});

test("sends scheduled daily report once tick condition is met", async () => {
  const dailyReportService = new FakeDailyReportService(
    async () => true,
    async () => "18:00 群聊日报\n今日消息 12 条",
  );
  const { app, transport } = createApp({
    groupConfigService: new FakeGroupConfigService([
      {
        groupId: "67890",
        currentSkillId: "assistant",
        allowedSkillIds: ["assistant"],
        switcherUserIds: ["99999"],
        liveChatUserIds: [],
        liveChatDelayMinutes: 5,
        dailyReportEnabled: true,
        dailyReportTime: "18:00",
        dailyReportTopUserCount: 3,
      },
    ]),
    dailyReportService,
  });

  await (app as unknown as { runDailyReportTick(now?: Date): Promise<void> }).runDailyReportTick(
    new Date("2026-04-15T10:00:00.000Z"),
  );

  assert.equal(transport.sent.at(-1)?.text, "18:00 群聊日报\n今日消息 12 条");
  assert.equal(transport.sent.at(-1)?.deliveryPurpose, "scheduled");
  assert.equal(dailyReportService.marked.length, 1);
  assert.equal(dailyReportService.marked[0]?.renderedText, "18:00 群聊日报\n今日消息 12 条");
  assert.equal(dailyReportService.reports[0]?.useAiQuip, false);
  assert.deepEqual(dailyReportService.reports[0]?.members, transport.memberDirectoryByGroup["67890"]);
});

test("manual daily report preview resolves the current group member directory", async () => {
  const dailyReportService = new FakeDailyReportService();
  const { app, transport } = createApp({ dailyReportService });

  await app.handleGroupMessage(
    createEvent([{ type: "text", data: { text: "#日报 预览" } }], 99999),
  );

  assert.equal(dailyReportService.reports.length, 1);
  assert.deepEqual(dailyReportService.reports[0]?.members, transport.memberDirectoryByGroup["67890"]);
  assert.equal(dailyReportService.delivered[0]?.renderedText, "日报内容");
});

test("V3 ignores legacy QQ administrators and retires the administrator command", async () => {
  const groupConfigService = new FakeGroupConfigService(
    [{
      groupId: "67890",
      currentSkillId: "huixian",
      allowedSkillIds: ["huixian"],
      switcherUserIds: ["99999"],
      liveChatUserIds: [],
    }],
    ["99999"],
    true,
  );
  const { app, transport } = createApp({ groupConfigService });

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#闭嘴" } }], 99999));
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#管理员 添加 77777" } }], 99999));

  assert.equal(groupConfigService.groups[0]?.botMuted, undefined);
  assert.equal(groupConfigService.groups[0]?.switcherUserIds.includes("77777"), false);
  assert.match(transport.sent[0]?.text ?? "", /没有让机器人闭嘴或说话的权限/);
  assert.match(transport.sent[1]?.text ?? "", /#管理员 已退休/);
});

test("V3 authorizes a QQ sender through its bound backend account while keeping #管理员 retired", async () => {
  const groupConfigService = new FakeGroupConfigService(
    [{
      groupId: "67890",
      currentSkillId: "huixian",
      allowedSkillIds: ["huixian"],
      switcherUserIds: [],
      liveChatUserIds: [],
    }],
    [],
    true,
  );
  const { app, transport, adminOperationLogService } = createApp({
    groupConfigService,
    qqAdminAuthorization: {
      resolve(qqUserId, groupId) {
        return qqUserId === "1569671790" && groupId === "67890"
          ? { accountId: "admin-id", username: "admin", role: "super_admin", qqUserId }
          : undefined;
      },
    },
  });

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#管理员 列表" } }], 1569671790));
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#闭嘴" } }], 1569671790));
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#服务器" } }], 20001));

  assert.equal(groupConfigService.groups[0]?.botMuted, true);
  assert.equal(adminOperationLogService.entries[0]?.operatorAccountId, "admin-id");
  assert.equal(adminOperationLogService.entries[0]?.operatorUsername, "admin");
  assert.match(transport.sent[0]?.text ?? "", /#管理员 已退休/);
  assert.equal(transport.sent[1]?.text, "机器人已静音。");
  assert.equal(transport.sent.length, 2);
});

test("creates scheduled reminder through natural bot mention and sends due reminders", async () => {
  const aiService = new FakeAiService(async () => ({
    text: "AI reply",
    model: "test-model",
    skillId: "assistant",
  }));
  await withTestScheduledReminderService(aiService, async (scheduledReminderService) => {
    const { app, transport } = createApp({
      aiService,
      scheduledReminderService,
      systemSettingsStore: new FakeSystemSettingsStore([], [{ keyword: "乘风", enabled: true }], [], {
        scheduledReminderAiRewriteEnabled: true,
      }),
    });

    // Use local clock constructors because reminder work hours are evaluated
    // against the process-local clock in this legacy-compatible scheduler.
    const reminderCreatedAt = new Date(2026, 4, 27, 9, 0, 0, 0);
    await withMockedNow(reminderCreatedAt.getTime(), async () => {
      await app.handleGroupMessage(
        createEvent([
          { type: "at", data: { qq: "12345" } },
          { type: "text", data: { text: " 设置定时任务一个小时提醒群友喝水 " } },
        ]),
      );
    });

    assert.match(transport.sent[0]?.text ?? "", /^已设置定时任务 rem-/);
    assert.match(transport.sent[0]?.text ?? "", /每 1 小时 提醒群友喝水/);

    await (app as unknown as { runScheduledReminderTick(now?: Date): Promise<void> }).runScheduledReminderTick(
      new Date(2026, 4, 27, 9, 59, 59, 0),
    );
    assert.equal(transport.sent.length, 1);

    await (app as unknown as { runScheduledReminderTick(now?: Date): Promise<void> }).runScheduledReminderTick(
      new Date(2026, 4, 27, 10, 0, 0, 0),
    );
    assert.equal(transport.sent[1]?.text, "【提醒喝水小助手】提醒：喝水");

    await (app as unknown as { runScheduledReminderTick(now?: Date): Promise<void> }).runScheduledReminderTick(
      new Date(2026, 4, 28, 10, 0, 0, 0),
    );
    assert.equal(transport.sent[2]?.text, "【提醒喝水小助手】又到点了，继续喝水");
  });
});

test("scheduled reminder ai rewrite is disabled by default", async () => {
  const aiService = new FakeAiService(async () => ({
    text: "AI reply",
    model: "test-model",
    skillId: "assistant",
  }));
  await withTestScheduledReminderService(aiService, async (scheduledReminderService) => {
    await scheduledReminderService.createTask({
      groupId: "67890",
      creatorUserId: "99999",
      request: { intervalMinutes: 60, topic: "drink water" },
      now: new Date(2026, 4, 27, 9, 0, 0, 0),
    });
    const { app, transport } = createApp({
      aiService,
      scheduledReminderService,
    });

    await (app as unknown as { runScheduledReminderTick(now?: Date): Promise<void> }).runScheduledReminderTick(
      new Date(2026, 4, 27, 10, 0, 0, 0),
    );

    assert.equal(aiService.calls.length, 0);
    assert.equal(transport.sent.length, 1);
  });
});

test("disabled scheduled reminder command blocks natural bot mention creation", async () => {
  const aiService = new FakeAiService(async () => ({
    text: "AI reply",
    model: "test-model",
    skillId: "assistant",
  }));
  await withTestScheduledReminderService(aiService, async (scheduledReminderService) => {
    const { app, transport } = createApp({
      aiService,
      scheduledReminderService,
      systemSettingsStore: new FakeSystemSettingsStore([
        {
          id: "scheduled_reminder",
          title: "定时任务",
          primary: "#定时任务",
          aliases: [],
          permission: "group_admin",
          enabled: false,
          help: "管理群定时任务",
          updatedAt: new Date().toISOString(),
        },
      ]),
    });

    const reminderCreatedAt = new Date(2026, 4, 27, 9, 0, 0, 0);
    await withMockedNow(reminderCreatedAt.getTime(), async () => {
      await app.handleGroupMessage(
        createEvent([
          { type: "at", data: { qq: "12345" } },
          { type: "text", data: { text: " 设置定时任务一个小时提醒群友喝水 " } },
        ]),
      );
    });

    assert.equal(transport.sent.length, 0);
    assert.equal((await scheduledReminderService.listGroupTasks("67890")).length, 0);
  });
});

test("manages scheduled reminder list and delete commands", async () => {
  const aiService = new FakeAiService(async () => ({
      text: "AI reply",
      model: "test-model",
      skillId: "assistant",
  }));
  await withTestScheduledReminderService(aiService, async (scheduledReminderService) => {
    const { app, transport } = createApp({ scheduledReminderService });

    await withMockedNow(Date.parse("2026-05-27T10:00:00.000Z"), async () => {
      await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#定时任务 添加 每小时提醒群友喝水" } }]));
    });
    const taskId = transport.sent[0]?.text.match(/(rem-\d+(?:-\d+)?)/)?.[1];
    assert.ok(taskId);

    await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#定时任务 列表" } }]));
    assert.match(transport.sent[1]?.text ?? "", new RegExp(taskId));
    assert.match(transport.sent[1]?.text ?? "", /喝水/);

    await app.handleGroupMessage(createEvent([{ type: "text", data: { text: `#定时任务 删除 ${taskId}` } }]));
    assert.equal(transport.sent[2]?.text, `已删除定时任务 ${taskId}`);

    await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#定时任务 列表" } }]));
    assert.match(transport.sent[3]?.text ?? "", /定时任务总开关：已开启/);
    assert.match(transport.sent[3]?.text ?? "", /当前群还没有定时任务/);
  });
});

test("scheduled reminder group switch pauses and resumes due tasks", async () => {
  const aiService = new FakeAiService(async () => ({
      text: "AI reply",
      model: "test-model",
      skillId: "assistant",
  }));
  await withTestScheduledReminderService(aiService, async (scheduledReminderService) => {
    const groupConfigService = new FakeGroupConfigService([
      {
        groupId: "67890",
        currentSkillId: "assistant",
        allowedSkillIds: ["assistant"],
        switcherUserIds: ["99999"],
        liveChatUserIds: [],
        liveChatDelayMinutes: 5,
        dailyReportEnabled: true,
        dailyReportTime: "18:00",
        dailyReportTopUserCount: 3,
        holidayCountdownEnabled: true,
        holidayCountdownTime: "09:00",
      },
      {
        groupId: "67891",
        currentSkillId: "assistant",
        allowedSkillIds: ["assistant"],
        switcherUserIds: ["99999"],
        liveChatUserIds: [],
        liveChatDelayMinutes: 5,
        dailyReportEnabled: true,
        dailyReportTime: "18:00",
        dailyReportTopUserCount: 3,
        holidayCountdownEnabled: true,
        holidayCountdownTime: "09:00",
      },
    ]);
    const { app, transport } = createApp({ groupConfigService, scheduledReminderService });

    await withMockedNow(Date.parse("2026-05-27T01:00:00.000Z"), async () => {
      await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#定时任务 添加 每小时提醒群友喝水" } }], 99999, 67890));
    });
    await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#定时任务 关闭" } }], 99999, 67890));

    await (app as unknown as { runScheduledReminderTick(now?: Date): Promise<void> }).runScheduledReminderTick(
      new Date(2026, 4, 27, 10, 0, 0, 0),
    );

    assert.equal(groupConfigService.groups[0]?.scheduledRemindersEnabled, false);
    assert.equal(transport.sent.filter((message) => message.groupId === "67890" && message.text.startsWith("【提醒")).length, 0);

    await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#定时任务 开启" } }], 99999, 67890));
    await (app as unknown as { runScheduledReminderTick(now?: Date): Promise<void> }).runScheduledReminderTick(
      new Date(2026, 4, 27, 10, 1, 0, 0),
    );

    assert.equal(groupConfigService.groups[0]?.scheduledRemindersEnabled, true);
    assert.equal(transport.sent.filter((message) => message.groupId === "67890" && message.text.startsWith("【提醒")).length, 1);
  });
});

test("manages holiday countdown settings through commands", async () => {
  const groupConfigService = new FakeGroupConfigService([
    {
      groupId: "67890",
      currentSkillId: "assistant",
      allowedSkillIds: ["assistant"],
      switcherUserIds: ["99999"],
      liveChatUserIds: [],
      liveChatDelayMinutes: 5,
      dailyReportEnabled: true,
      dailyReportTime: "18:00",
      dailyReportTopUserCount: 3,
      holidayCountdownEnabled: true,
      holidayCountdownTime: "09:00",
    },
  ]);
  const { app, transport } = createApp({ groupConfigService });

  await app.handleGroupMessage(
    createEvent([{ type: "text", data: { text: "#节假日 时间 08:30" } }], 99999),
  );
  await app.handleGroupMessage(
    createEvent([{ type: "text", data: { text: "#节假日 关闭" } }], 99999),
  );
  await app.handleGroupMessage(
    createEvent([{ type: "text", data: { text: "#节假日 状态" } }], 99999),
  );

  assert.equal(groupConfigService.groups[0]?.holidayCountdownTime, "08:30");
  assert.equal(groupConfigService.groups[0]?.holidayCountdownEnabled, false);
  assert.match(transport.sent[0]?.text ?? "", /08:30/);
  assert.match(transport.sent[1]?.text ?? "", /关闭/);
  assert.match(transport.sent[2]?.text ?? "", /节假日倒计时/);
});

test("sends scheduled holiday countdown once tick condition is met", async () => {
  const holidayCountdownService = new FakeHolidayCountdownService(
    async () => true,
    () => "节假日倒计时\n1. 劳动节：还有 16 天",
  );
  const { app, transport } = createApp({
    groupConfigService: new FakeGroupConfigService([
      {
        groupId: "67890",
        currentSkillId: "assistant",
        allowedSkillIds: ["assistant"],
        switcherUserIds: ["99999"],
        liveChatUserIds: [],
        liveChatDelayMinutes: 5,
        dailyReportEnabled: true,
        dailyReportTime: "18:00",
        dailyReportTopUserCount: 3,
        holidayCountdownEnabled: true,
        holidayCountdownTime: "09:00",
      },
    ]),
    holidayCountdownService,
  });

  await (
    app as unknown as { runHolidayCountdownTick(now?: Date): Promise<void> }
  ).runHolidayCountdownTick(new Date("2026-04-15T01:00:00.000Z"));

  assert.equal(transport.sent.at(-1)?.text, "节假日倒计时\n1. 劳动节：还有 16 天");
  assert.equal(transport.sent.at(-1)?.deliveryPurpose, "scheduled");
  assert.equal(holidayCountdownService.marked.length, 1);
  assert.equal(holidayCountdownService.messages[0]?.useAiQuip, false);
});

test("only an explicit FAQ source retrieves current-group answers; ordinary policy questions have no tools", async () => {
  const groupMemoryStore = new FakeGroupMemoryStore();
  groupMemoryStore.memories = [
    {
      id: "mem-1",
      groupId: "67890",
      type: "member_profile",
      subjectUserId: "20001",
      title: "Tester 偏好",
      content: "Tester 喜欢简短回答。",
      confidence: 0.8,
      source: "admin",
      createdAt: "2026-06-01T00:00:00.000Z",
      updatedAt: "2026-06-01T00:00:00.000Z",
      enabled: true,
    },
  ];
  const knowledgeBaseStore = new FakeKnowledgeBaseStore();
  knowledgeBaseStore.entries = [
    {
      id: "faq-1",
      groupId: "67890",
      title: "报销规则",
      question: "怎么报销",
      answer: "先贴发票，再找管理员登记。",
      keywords: ["报销"],
      enabled: true,
      createdAt: "2026-06-01T00:00:00.000Z",
      updatedAt: "2026-06-01T00:00:00.000Z",
    },
  ];
  const { app, aiService, transport } = createApp({ groupMemoryStore, knowledgeBaseStore });

  await app.handleGroupMessage(
    createEvent([
      { type: "at", data: { qq: "12345" } },
      { type: "text", data: { text: " 我要报销" } },
    ]),
  );

  assert.equal(aiService.calls[0]?.identityContext?.groupMemories?.[0]?.content, "Tester 喜欢简短回答。");
  assert.equal("knowledgeHits" in (aiService.calls[0]?.identityContext ?? {}), false);
  const runtime = aiService.calls[0]?.toolRuntime;
  assert.equal(runtime, undefined);
  assert.deepEqual(knowledgeBaseStore.queries, []);
  await app.handleGroupMessage(createEvent("#群知识库 我要报销"));
  assert.equal(transport.sent.at(-1)?.text, "先贴发票，再找管理员登记。");
  assert.equal(aiService.calls.length, 1);
  assert.deepEqual(knowledgeBaseStore.queries, [{ groupId: "67890", query: "我要报销" }]);
});

test("forces explicit group FAQ requests with bare 2026 or 500强 without intercepting ranking or ordinary chat", async () => {
  const knowledgeBaseStore = new FakeKnowledgeBaseStore();
  knowledgeBaseStore.entries = [
    {
      id: "faq-ranking-event",
      groupId: "67890",
      title: "2026年500强活动流程",
      question: "500强活动流程是什么",
      answer: "活动安排以群公告为准。",
      keywords: ["2026", "500强", "活动流程"],
      enabled: true,
      createdAt: "2026-06-01T00:00:00.000Z",
      updatedAt: "2026-06-01T00:00:00.000Z",
    },
  ];
  const { app, transport, aiService } = createApp({
    knowledgeBaseStore,
    privateEnterpriseRanking: loadPrivateEnterpriseRanking(),
  });

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: "群FAQ里2026年500强活动流程是什么？" } },
  ]));

  assert.equal(aiService.calls.length, 0);
  assert.equal(transport.sent.at(-1)?.text, "活动安排以群公告为准。");
  assert.deepEqual(knowledgeBaseStore.queries, [{
    groupId: "67890",
    query: "2026年500强活动流程是什么",
  }]);

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: "2026中国民营企业500强浙江省有多少家？" } },
  ], 20002));
  assert.match(transport.sent.at(-1)?.text ?? "", /浙江省共104家/);
  assert.equal(aiService.calls.length, 0);

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: "2026年杭州天气怎么样？" } },
  ], 20003));
  assert.equal(aiService.calls.length, 1);
  assert.equal(aiService.calls[0]?.toolRuntime, undefined);

  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: "这个流程怎么走？" } },
  ], 20004));
  assert.equal(aiService.calls.length, 2);
  assert.equal(aiService.calls[1]?.toolRuntime, undefined);
});

test("records a member memory only through #记忆 without calling the model", async () => {
  const { app, transport, aiService, groupMemoryStore } = createApp();

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#记忆 我喜欢先看结论。" } }]));

  assert.equal(aiService.calls.length, 0);
  assert.match(transport.sent[0]?.text ?? "", /记下了/);
  assert.equal(groupMemoryStore.memories.length, 1);
  assert.deepEqual(
    {
      type: groupMemoryStore.memories[0]?.type,
      subjectUserId: groupMemoryStore.memories[0]?.subjectUserId,
      source: groupMemoryStore.memories[0]?.source,
    },
    { type: "member_profile", subjectUserId: "20001", source: "explicit_command" },
  );
});

test("records an @请记住 request but never stores ambient requests", async () => {
  const { app, transport, aiService, groupMemoryStore } = createApp();

  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "请记住我不吃香菜" } }]));
  await app.handleGroupMessage(createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: " 请记住我喜欢先看结论" } },
  ], 20001, 67890, 2));

  assert.equal(aiService.calls.length, 0);
  assert.equal(groupMemoryStore.memories.length, 1);
  assert.equal(groupMemoryStore.memories[0]?.source, "explicit_request");
  assert.match(transport.sent.at(-1)?.text ?? "", /记下了/);
});



const editTestPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAEAQH/cetH5QAAAABJRU5ErkJggg==";
function imageEditTestRuntime(inputs: Array<Parameters<ImageGenerationRuntime["generate"]>[0]>): ImageGenerationRuntime {
  return {
    async generate(input) {
      inputs.push(input);
      await input.onStarted?.();
      return { filePath: "/managed/edit.png", modelId: "edit", model: "image", fallbackUsed: false, mimeType: "image/png", byteLength: 70 };
    },
    async discard() {}, async cleanup() { return 0; },
  };
}

test("image edit requires explicit references and uses quoted pictures before attachments with vision disabled", async t => {
  const inputs: Array<Parameters<ImageGenerationRuntime["generate"]>[0]> = [];
  const pipeline = new FakeImagePipeline();
  const { app, transport, groupConfigService, aiService } = createApp({ imagePipeline: pipeline, imageGenerationService: imageEditTestRuntime(inputs) });
  t.after(() => app.stop());
  groupConfigService.groups[0]!.visionEnabled = false;
  await app.handleGroupMessage(createEvent("#改图 加上帆船"));
  assert.equal(inputs.length, 0);
  assert.match(transport.sent.at(-1)?.text ?? "", /把要修改的图片/);
  transport.messagesById["old"] = { messageId: "old", groupId: "67890", text: "", images: [{ url: editTestPng, summary: "quoted-1" }, { url: editTestPng, summary: "quoted-2" }] };
  await app.handleGroupMessage(createEvent([
    { type: "reply", data: { id: "old" } },
    { type: "text", data: { text: "#改图 --比例 9:16 加上帆船" } },
    { type: "image", data: { url: editTestPng, summary: "attached" } },
  ]));
  assert.equal(inputs[0]?.referenceImages?.length, 3);
  assert.equal(inputs[0]?.size, "864x1536");
  assert.deepEqual(pipeline.calls.flat().map(image => image.summary), ["quoted-1", "quoted-2", "attached"]);
  assert.equal(aiService.calls.length, 0);
  await app.handleGroupMessage(createEvent("#改图 再加一艘"));
  assert.equal(inputs.length, 1); // no implicit last-image session
  await app.handleGroupMessage(createEvent([{ type: "image", data: { url: editTestPng } }, { type: "text", data: { text: "#生图 山水" } }]));
  assert.equal(inputs[1]?.referenceImages?.length, 1);
});

test("router-selected natural generation ignores quoted and attached media", async t => {
  const inputs: Array<Parameters<ImageGenerationRuntime["generate"]>[0]> = [];
  const pipeline = new FakeImagePipeline();
  const { app, transport } = createApp({ imagePipeline: pipeline, imageGenerationService: imageEditTestRuntime(inputs) });
  t.after(() => app.stop());
  transport.messagesById["ordinary-text"] = {
    messageId: "ordinary-text",
    groupId: "67890",
    text: "普通聊天",
    images: [],
  };

  await app.handleGroupMessage(
    createEvent([
      { type: "reply", data: { id: "ordinary-text" } },
      { type: "at", data: { qq: "12345" } },
      { type: "text", data: { text: " 海边灯塔" } },
      { type: "image", data: { url: editTestPng, summary: "must-ignore" } },
    ], 20001, 67890, 8610),
    undefined,
    undefined,
    {
      hasTrustedBotMention: true,
      naturalImageRoutingDecided: true,
      naturalImageRequest: { kind: "generate", prompt: "海边灯塔" },
    },
  );

  assert.equal(inputs.length, 1);
  assert.deepEqual(inputs[0]?.referenceImages, []);
  assert.deepEqual(pipeline.calls, []);
  assert.equal(transport.generatedImages.length, 1);
});

test("legacy unknown image hints fall through to conversation while specific image errors stay targeted", async t => {
  const inputs: Array<Parameters<ImageGenerationRuntime["generate"]>[0]> = [];
  const aiService = new FakeAiService(async () => ({ text: "继续刚才的话题", model: "test", skillId: "assistant" }));
  const { app, transport } = createApp({ aiService, imageGenerationService: imageEditTestRuntime(inputs) });
  t.after(() => app.stop());
  await app.handleGroupMessage(createEvent([{ type: "at", data: { qq: "12345" } }, { type: "text", data: { text: "那个记者" } }]), undefined, undefined, {
    naturalImageRoutingDecided: true, naturalImageRequest: { kind: "clarification", reason: "unrecognized_intent" },
  });
  assert.equal(aiService.calls.length, 1);
  assert.equal(transport.sent[0]?.text, "继续刚才的话题");
  for (const [action, text, expected] of [
    ["generate", "生成一张", "想生成什么画面？补充一下主体或场景吧。"],
    ["edit", "把天空改成晚霞", "把要修改的图片"],
    ["avatar_edit", "将我美化一下", "想用谁的头像？"],
  ] as const) {
    const event = createEvent([{ type: "at", data: { qq: "12345" } }, { type: "text", data: { text } }]);
    const request = await app.getNaturalImageRequestForIntent(event, { hasTrustedBotMention: true }, action);
    assert.equal(request?.kind, "clarification");
    await app.handleGroupMessage(event, undefined, undefined, { naturalImageRoutingDecided: true, naturalImageRequest: request });
    assert.ok(transport.sent.at(-1)?.text.includes(expected));
  }
  assert.equal(inputs.length, 0);
  assert.equal(aiService.calls.length, 1);
});

test("natural image requests anonymize structured member mentions without rewriting typed text", async t => {
  const inputs: Array<Parameters<ImageGenerationRuntime["generate"]>[0]> = [];
  const archived: ImagePreviewArchiveInput[] = [];
  const { app } = createApp({
    imageGenerationService: imageEditTestRuntime(inputs),
    imagePreviewArchiveService: {
      async archive(input) { archived.push(input); return { id: "safe-prompt-preview" } as never; },
      async cleanup() { return { expired: 0, temp: 0, orphans: 0 }; },
    },
  });
  t.after(() => app.stop());

  const event = createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: " 画一张图片：" } },
    { type: "at", data: { qq: "55667788" } },
    { type: "text", data: { text: " 在海边" } },
  ], 20001, 67890, 8611);
  const request = await app.getNaturalImageRequestForIntent(
    event,
    { hasTrustedBotMention: true },
    "generate",
  );

  assert.deepEqual(request, { kind: "generate", prompt: "一位群成员 在海边" });
  await app.handleGroupMessage(event, undefined, undefined, {
    hasTrustedBotMention: true,
    naturalImageRoutingDecided: true,
    naturalImageRequest: request,
  });
  assert.equal(inputs.length, 1);
  assert.match(inputs[0]?.prompt ?? "", /一位群成员/);
  assert.doesNotMatch(inputs[0]?.prompt ?? "", /55667788/);
  assert.equal(archived.length, 1);
  assert.match(archived[0]?.prompt ?? "", /一位群成员/);
  assert.doesNotMatch(archived[0]?.prompt ?? "", /55667788/);

  const typedTextEvent = createEvent([
    { type: "at", data: { qq: "12345" } },
    { type: "text", data: { text: " 画一张图片：@55667788 在海边" } },
  ], 20001, 67890, 8612);
  const typedTextRequest = await app.getNaturalImageRequestForIntent(
    typedTextEvent,
    { hasTrustedBotMention: true },
    "generate",
  );
  assert.deepEqual(typedTextRequest, { kind: "generate", prompt: "@55667788 在海边" });
});

test("image edit rejects too many, unreadable and unverified cross-group references without invoking a model", async t => {
  const inputs: Array<Parameters<ImageGenerationRuntime["generate"]>[0]> = [];
  const pipeline = new FakeImagePipeline();
  const { app, transport } = createApp({ imagePipeline: pipeline, imageGenerationService: imageEditTestRuntime(inputs) });
  t.after(() => app.stop());
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#生图 山水" } }, ...Array.from({ length: 5 }, () => ({ type: "image", data: { url: editTestPng } }))]));
  assert.match(transport.sent.at(-1)?.text ?? "", /最多支持 4/);
  assert.equal(pipeline.calls.length, 0);
  await app.handleGroupMessage(createEvent([{ type: "text", data: { text: "#改图 山水" } }, { type: "image", data: { url: editTestPng } }, { type: "image", data: { url: "data:image/png;base64,YmFk" } }]));
  assert.match(transport.sent.at(-1)?.text ?? "", /参考图2无法读取/);
  for (const groupId of [undefined, "another-group"]) {
    transport.messagesById["foreign"] = { messageId: "foreign", groupId, text: "", images: [{ url: editTestPng }] };
    await app.handleGroupMessage(createEvent([{ type: "reply", data: { id: "foreign" } }, { type: "text", data: { text: "#改图 山水" } }]));
    assert.match(transport.sent.at(-1)?.text ?? "", /无法确认属于本群/);
  }
  assert.equal(inputs.length, 0);
});

test("retained image references preserve parent versions and unavailable archives never fall back to QQ downloads", async t => {
  const inputs: Array<Parameters<ImageGenerationRuntime["generate"]>[0]> = [];
  const archived: ImagePreviewArchiveInput[] = [];
  let unavailable = false;
  const { app, transport } = createApp({
    imageGenerationService: imageEditTestRuntime(inputs),
    imagePreviewArchiveService: {
      async resolveReference(groupId, messageId) {
        assert.equal(groupId, "67890");
        if (unavailable) throw new Error("expired");
        return { previewId: messageId, data: Buffer.from(editTestPng.split(",")[1]!, "base64"), mimeType: "image/png" };
      },
      async archive(input) { archived.push(input); return { id: "child" } as never; },
      async cleanup() { return { expired: 0, temp: 0, orphans: 0 }; },
    },
  });
  t.after(() => app.stop());
  transport.getMessage = async () => { throw new Error("must not re-download retained image"); };
  for (const id of ["version-1", "version-2", "version-1"]) {
    await app.handleGroupMessage(createEvent([{ type: "reply", data: { id } }, { type: "text", data: { text: "#改图 添加帆船" } }]));
  }
  assert.deepEqual(archived.map(image => image.parentIds), [["version-1"], ["version-2"], ["version-1"]]);
  assert.ok(archived.every(image => image.operation === "edit" && image.referenceCount === 1));
  unavailable = true;
  await app.handleGroupMessage(createEvent([{ type: "reply", data: { id: "version-1" } }, { type: "text", data: { text: "#改图 变成日落" } }]));
  assert.equal(inputs.length, 3);
  assert.match(transport.sent.at(-1)?.text ?? "", /删除、过期/);
});

test("a real direct mention may edit a trusted ordinary quoted image through the verified QQ fallback", async t => {
  const inputs: Array<Parameters<ImageGenerationRuntime["generate"]>[0]> = [];
  const pipeline = new FakeImagePipeline();
  const transport = new FakeTransport();
  transport.messagesById["ordinary-quote"] = {
    messageId: "ordinary-quote",
    groupId: "67890",
    text: "",
    images: [{ url: editTestPng, summary: "ordinary-quoted-image" }],
  };
  const { app } = createApp({
    transport,
    imagePipeline: pipeline,
    imageGenerationService: imageEditTestRuntime(inputs),
    imagePreviewArchiveService: {
      async resolveReference(groupId, messageId) {
        assert.equal(groupId, "67890");
        assert.equal(messageId, "ordinary-quote");
        return undefined;
      },
      async archive() { return { id: "ordinary-child" } as never; },
      async cleanup() { return { expired: 0, temp: 0, orphans: 0 }; },
    },
  });
  t.after(() => app.stop());

  await app.handleGroupMessage(
    createEvent([
      { type: "reply", data: { id: "ordinary-quote" } },
      { type: "at", data: { qq: "12345" } },
      { type: "text", data: { text: " 把天空改成晚霞" } },
    ]),
    undefined,
    undefined,
    {
      hasTrustedBotMention: true,
      hasTrustedReply: true,
      replyIsGeneratedImage: false,
    },
  );

  assert.equal(inputs.length, 1);
  assert.equal(inputs[0]?.referenceImages?.length, 1);
  assert.deepEqual(pipeline.calls.flat().map((image) => image.summary), ["ordinary-quoted-image"]);
});

test("avatar edit uses a verified current member avatar as image 1 and appends quote and attachment references", async t => {
  const inputs: Array<Parameters<ImageGenerationRuntime["generate"]>[0]> = [];
  const archived: ImagePreviewArchiveInput[] = [];
  const avatar: ImageReference = {
    data: Buffer.from(editTestPng.split(",")[1]!, "base64"),
    mimeType: "image/png",
  };
  const resolvedAvatarIds: string[] = [];
  const avatarReferenceResolver: QqAvatarReferenceResolver = {
    async resolve(userId) {
      resolvedAvatarIds.push(userId);
      return avatar;
    },
  };
  const transport = new FakeTransport();
  transport.messagesById.old = {
    messageId: "old",
    groupId: "67890",
    text: "",
    images: [{ url: editTestPng, summary: "quoted" }],
  };
  const pipeline = new FakeImagePipeline();
  const { app } = createApp({
    transport,
    imagePipeline: pipeline,
    imageGenerationService: imageEditTestRuntime(inputs),
    avatarReferenceResolver,
    imagePreviewArchiveService: {
      async archive(input) { archived.push(input); return { id: "avatar-child" } as never; },
      async cleanup() { return { expired: 0, temp: 0, orphans: 0 }; },
    },
  });
  t.after(() => app.stop());

  await app.handleGroupMessage(createEvent([
    { type: "reply", data: { id: "old" } },
    { type: "text", data: { text: "#改图 让" } },
    { type: "at", data: { qq: "55667788" } },
    { type: "text", data: { text: "的头像去 --比例 9:16 海边散步" } },
    { type: "image", data: { url: editTestPng, summary: "attached" } },
  ]));

  assert.deepEqual(resolvedAvatarIds, ["55667788"]);
  assert.deepEqual(transport.memberDirectoryCalls, [{ groupId: "67890", options: { refresh: true } }]);
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0]?.size, "864x1536");
  assert.equal(inputs[0]?.referenceImages?.length, 3);
  assert.equal(inputs[0]?.referenceImages?.[0], avatar);
  assert.deepEqual(pipeline.calls.flat().map(image => image.summary), ["quoted", "attached"]);
  assert.match(inputs[0]?.prompt ?? "", /海边散步/);
  assert.doesNotMatch(inputs[0]?.prompt ?? "", /55667788|老张|张三/);
  assert.deepEqual(archived.map(input => ({
    operation: input.operation,
    referenceCount: input.referenceCount,
    parentIds: input.parentIds,
    prompt: input.prompt,
  })), [{
    operation: "edit",
    referenceCount: 3,
    parentIds: [],
    prompt: inputs[0]?.prompt,
  }]);
});

test("avatar edit rejects unverified or unavailable targets, honors privacy, and reports extra reference failures by their final number", async t => {
  const inputs: Array<Parameters<ImageGenerationRuntime["generate"]>[0]> = [];
  const resolvedAvatarIds: string[] = [];
  const avatarReferenceResolver: QqAvatarReferenceResolver = {
    async resolve(userId) {
      resolvedAvatarIds.push(userId);
      return { data: Buffer.from(editTestPng.split(",")[1]!, "base64"), mimeType: "image/png" };
    },
  };
  const transport = new FakeTransport();
  const groupConfigService = new FakeGroupConfigService([{
    groupId: "67890",
    currentSkillId: "assistant",
    allowedSkillIds: ["assistant"],
    switcherUserIds: [],
    liveChatUserIds: [],
    memoryDisabledUserIds: ["55667788"],
  }]);
  const pipeline = new FakeImagePipeline();
  const { app } = createApp({
    transport,
    groupConfigService,
    imagePipeline: pipeline,
    imageGenerationService: imageEditTestRuntime(inputs),
    avatarReferenceResolver,
  });
  t.after(() => app.stop());

  await app.handleGroupMessage(createEvent("#改图 让@55667788头像去跳舞"));
  assert.match(transport.sent.at(-1)?.text ?? "", /真实 @/);
  await app.handleGroupMessage(createEvent([
    { type: "text", data: { text: "#改图 让" } },
    { type: "at", data: { qq: "55667788" } },
    { type: "text", data: { text: "头像去跳舞" } },
  ]));
  assert.match(transport.sent.at(-1)?.text ?? "", /已关闭/);
  assert.deepEqual(resolvedAvatarIds, []);

  groupConfigService.groups[0]!.memoryDisabledUserIds = ["20001"];
  await app.handleGroupMessage(createEvent("#改图 让我头像去跳舞"));
  assert.deepEqual(resolvedAvatarIds, ["20001"]);
  assert.equal(inputs.length, 1);

  await app.handleGroupMessage(createEvent([
    { type: "text", data: { text: "#改图 让我头像去跳舞" } },
    ...Array.from({ length: 4 }, () => ({ type: "image" as const, data: { url: editTestPng } })),
  ]));
  assert.match(transport.sent.at(-1)?.text ?? "", /最多还可附 3 张/);
  assert.deepEqual(resolvedAvatarIds, ["20001"]);

  pipeline.resolveForVision = async images => images.map(input => ({ input, dataUrl: "data:image/png;base64,YmFk" }));
  await app.handleGroupMessage(createEvent([
    { type: "text", data: { text: "#改图 让我头像去跳舞" } },
    { type: "image", data: { url: editTestPng } },
  ]));
  assert.match(transport.sent.at(-1)?.text ?? "", /参考图2无法读取/);
  assert.deepEqual(resolvedAvatarIds, ["20001"]);

  transport.memberDirectoryError = new Error("directory unavailable");
  await app.handleGroupMessage(createEvent("#改图 让55667788头像去跳舞"));
  assert.match(transport.sent.at(-1)?.text ?? "", /无法核验群成员/);
  assert.equal(inputs.length, 1);
});

test("avatar edit refuses unavailable downloads without falling back to text-only generation", async t => {
  const inputs: Array<Parameters<ImageGenerationRuntime["generate"]>[0]> = [];
  const { app, transport } = createApp({
    imageGenerationService: imageEditTestRuntime(inputs),
    avatarReferenceResolver: {
      async resolve() { throw new Error("avatar unavailable"); },
    },
  });
  t.after(() => app.stop());

  await app.handleGroupMessage(createEvent("#改图 让我头像去散步"));
  assert.equal(inputs.length, 0);
  assert.match(transport.sent.at(-1)?.text ?? "", /目标头像暂时无法读取/);
});

test("ordinary image edit keeps its historical text-only command prompt when a message also contains a real @", async t => {
  const inputs: Array<Parameters<ImageGenerationRuntime["generate"]>[0]> = [];
  const pipeline = new FakeImagePipeline();
  const { app } = createApp({ imagePipeline: pipeline, imageGenerationService: imageEditTestRuntime(inputs) });
  t.after(() => app.stop());

  await app.handleGroupMessage(createEvent([
    { type: "text", data: { text: "#改图 " } },
    { type: "at", data: { qq: "55667788" } },
    { type: "text", data: { text: " 加上夕阳" } },
    { type: "image", data: { url: editTestPng } },
  ]));

  assert.equal(inputs.length, 1);
  assert.equal(inputs[0]?.prompt, "加上夕阳");
  assert.equal(inputs[0]?.referenceImages?.length, 1);
});

test("ordinary #改图 wording about an avatar style does not become avatar mode", async t => {
  const inputs: Array<Parameters<ImageGenerationRuntime["generate"]>[0]> = [];
  const pipeline = new FakeImagePipeline();
  const { app } = createApp({ imagePipeline: pipeline, imageGenerationService: imageEditTestRuntime(inputs) });
  t.after(() => app.stop());

  await app.handleGroupMessage(createEvent([
    { type: "text", data: { text: "#改图 把这张图片改成我的头像风格" } },
    { type: "image", data: { url: editTestPng } },
  ]));

  assert.equal(inputs.length, 1);
  assert.equal(inputs[0]?.prompt, "把这张图片改成我的头像风格");
  assert.equal(inputs[0]?.referenceImages?.length, 1);
});

test("image requests stay isolated across interleaved members and hold the lock while loading references", async t => {
  const inputs: Array<Parameters<ImageGenerationRuntime["generate"]>[0]> = [];
  const pipeline = new FakeImagePipeline();
  const loaded = deferred(), gate = deferred();
  pipeline.resolveForVision = async images => {
    if (images[0]?.summary === "member-a") { loaded.resolve(); await gate.promise; }
    return images.map(input => ({ input, dataUrl: editTestPng }));
  };
  const { app, transport } = createApp({ imagePipeline: pipeline, imageGenerationService: imageEditTestRuntime(inputs) });
  t.after(() => app.stop());
  const event = (userId: number, summary: string) => createEvent([{ type: "text", data: { text: `#改图 ${summary}` } }, { type: "image", data: { url: editTestPng, summary } }], userId);
  const pending = app.handleGroupMessage(event(20001, "member-a"));
  await loaded.promise;
  await app.handleGroupMessage(event(20001, "duplicate"));
  assert.match(transport.sent.at(-1)?.text ?? "", /仍在处理中/);
  await app.handleGroupMessage(event(20002, "member-b"));
  gate.resolve(); await pending;
  assert.deepEqual(inputs.map(input => [input.userId, input.prompt]), [["20002", "member-b"], ["20001", "member-a"]]);
});

test("audio permission applies to renamed commands and explicit spoken conversation requests",async()=>{
  const command:SystemCommandConfig={id:"spoken_reply",title:"语音",primary:"#朗读",aliases:["#语音"],permission:"super_admin",enabled:true,help:"",updatedAt:""};
  const f=createApp({systemSettingsStore:new FakeSystemSettingsStore([command])});
  Object.assign(f.groupConfigService.groups[0]!,{audioReplyEnabled:true,groupExperienceEnabled:true});
  const queued:Array<{text:string;kind:string}>=[];
  f.app.setAudioGenerationService({enqueue(args:{text:string;kind:string}){queued.push(args);return{id:"test"};},async tick(){}} as unknown as AudioGenerationService);
  const mention=(text:string)=>createEvent([{type:"at",data:{qq:"12345"}},{type:"text",data:{text}}]);
  await f.app.handleGroupMessage(createEvent("#朗读 你好"));
  await f.app.handleGroupMessage(mention("用语音回答，今天开心吗"));
  assert.equal(queued.length,0);
  command.permission="member";command.enabled=false;
  await f.app.handleGroupMessage(createEvent("#语音 你好"));
  await f.app.handleGroupMessage(mention("用语音回答，今天开心吗"));
  assert.equal(queued.length,0);
  command.enabled=true;
  await f.app.handleGroupMessage(createEvent("#朗读 今天也要好好吃饭"));
  await f.app.handleGroupMessage(mention("用语音回答，今天开心吗"));
  assert.equal(queued.length,2);assert.equal(queued[0]?.text,"今天也要好好吃饭");assert.equal(queued[1]?.text,"AI reply");
});

test("personal reminder commands persist once, isolate owners and keep ordinary chat outside scheduling",async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),"bot-personal-entry-")),db=new SharedDb(path.join(root,"state.db"));
  t.after(async()=>{db.close();await rm(root,{recursive:true,force:true});});
  const repo=new V3StateRepository(db,{stateEncryptionKey:"0".repeat(64)}),service=new PersonalReminderService(repo),f=createApp({systemSettingsStore:new SystemSettingsStore(path.join(root,"settings.json"))});
  const group=f.groupConfigService.groups[0]!;group.personalRemindersEnabled=true;repo.saveGroup(group);
  f.app.setPersonalReminderService(service);
  await f.app.handleGroupMessage(createEvent("#提醒 10分钟后 喝水",20001,67890,901));
  await f.app.handleGroupMessage(createEvent("#提醒 10分钟后 喝水",20001,67890,901));
  assert.equal(service.list("67890","20001").length,1);assert.equal(f.aiService.calls.length,0);
  const id=service.list("67890","20001")[0]!.id.slice(9,17);
  await f.app.handleGroupMessage(createEvent("#提醒 取消 "+id,20002));
  assert.equal(service.list("67890","20001").length,1);
  await f.app.handleGroupMessage(createEvent("#提醒 取消 "+id,20001));
  assert.equal(service.list("67890","20001").length,0);
  await f.app.handleGroupMessage(createEvent("明天9点提醒我开会",20001,67890,902));
  assert.equal(service.list("67890","20001").length,0);
  await f.app.handleGroupMessage(createEvent([{type:"at",data:{qq:"12345"}},{type:"text",data:{text:"明天9点提醒我开会"}}],20001,67890,903));
  assert.equal(service.list("67890","20001").length,1);assert.match(f.transport.sent.at(-1)?.text??"",/北京时间/);
});

test("experience help only advertises enabled member features and keeps diagnostics for administrators",async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),"bot-help-entry-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const f=createApp({systemSettingsStore:new SystemSettingsStore(path.join(root,"settings.json"))});
  await f.app.handleGroupMessage(createEvent("#帮助"));
  assert.doesNotMatch(f.transport.sent.at(-1)?.text??"",/#我的记忆|#提醒|#语音|#唱歌|#互动状态/);
  Object.assign(f.groupConfigService.groups[0]!,{groupExperienceEnabled:true,personalRemindersEnabled:true,audioReplyEnabled:true,singingEnabled:true});
  await f.app.handleGroupMessage(createEvent("#帮助"));
  assert.match(f.transport.sent.at(-1)?.text??"",/#我的记忆/);assert.match(f.transport.sent.at(-1)?.text??"",/#提醒/);assert.match(f.transport.sent.at(-1)?.text??"",/#语音/);
  assert.doesNotMatch(f.transport.sent.at(-1)?.text??"",/#互动状态/);
});

test("memory category help hides individually disabled and privileged mutation commands",async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),"bot-memory-help-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const settings=new SystemSettingsStore(path.join(root,"settings.json")),f=createApp({systemSettingsStore:settings});
  f.groupConfigService.groups[0]!.groupExperienceEnabled=true;
  const current=await settings.getInternal();
  await settings.update({commands:current.commands.map(command=>command.id==="self_memory_edit"?{...command,enabled:false}:command.id==="self_memory_delete"?{...command,permission:"super_admin"}:command)});
  await f.app.handleGroupMessage(createEvent("#帮助 我的记忆"));
  const text=f.transport.sent.at(-1)?.text??"";
  assert.match(text,/#我的记忆.*保存/);assert.doesNotMatch(text,/#记忆修改|#忘记|三十秒/);
});

test("assistance entry points bypass image classification, retain reminders and honor renamed progress permission",async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),"bot-assistance-entry-")),db=new SharedDb(path.join(root,"state.db"));
  const repo=new V3StateRepository(db,{stateEncryptionKey:"0".repeat(64)}),settings=new SystemSettingsStore(path.join(root,"settings.json"));
  const f=createApp({systemSettingsStore:settings,memeLibraryService:new FakeMemeLibraryService()});
  const group=f.groupConfigService.groups[0]!;Object.assign(group,{enabled:true,interactionAssistanceEnabled:true,groupExperienceEnabled:true,personalRemindersEnabled:true});repo.saveGroup(group);
  const reminders=new ReminderInteractionService(repo),feedback=new RequestFeedbackService(repo);
  f.app.setInteractionAssistance(reminders,feedback);
  const mention=(text:string,id:number)=>createEvent([{type:"at",data:{qq:"12345"}},{type:"text",data:{text}}],20001,67890,id);
  assert.equal(await f.app.isInteractionAssistanceMessage(createEvent("[CQ:at,qq=12345]来张开心的表情")),false);
  assert.equal(await f.app.isInteractionAssistanceMessage(createEvent("[CQ:reply,id=fake]取消这个")),false);
  await f.app.handleGroupMessage(mention("提醒我开会",810));
  assert.equal(new PersonalReminderService(repo).list("67890","20001").length,0);
  assert.equal(await f.app.isInteractionAssistanceMessage(mention("明天下午三点半",811)),true);
  await f.app.handleGroupMessage(mention("明天下午三点半",811));
  assert.equal(new PersonalReminderService(repo).list("67890","20001")[0]?.topic,"开会");
  assert.equal(f.aiService.calls.length,0);
  const source=db.insertMessage({groupId:"67890",userId:"20001",selfId:"12345",msgId:"slow",msgTime:Date.now(),text:"慢请求",imagesJson:"[]",hasAtBot:true,isBotMsg:false,processable:false,createdAt:Date.now()});
  const contexts=new ConversationContextRepository(db),route=contexts.saveMessageRoute({sourceRowId:source,groupId:"67890",userId:"20001",sourceMessageId:"slow",content:"慢请求",createdAt:Date.now(),routeReason:"new-topic"});
  contexts.orchestration.registerTask(route,"67890","20001","new");feedback.track(source,"conversation");
  assert.equal(await f.app.isInteractionAssistanceMessage(mention("做好了吗",812)),true);
  const queries=()=>db.db.prepare("SELECT * FROM outbox WHERE kind='request_progress' ORDER BY id DESC").all() as Array<{id:number;text:string;group_id:string}>;
  await f.app.handleGroupMessage(mention("做好了吗",812));assert.match(feedback.validate(queries()[0]!),/排队中/);assert.equal(f.aiService.calls.length,0);
  const current=await settings.getInternal();await settings.update({commands:current.commands.map(c=>c.id==="request_status"?{...c,primary:"#办理进度",permission:"super_admin"}:c)});
  const before=queries().length;await f.app.handleGroupMessage(mention("做好了吗",813));assert.equal(queries().length,before);
  await settings.update({commands:(await settings.getInternal()).commands.map(c=>c.id==="request_status"?{...c,permission:"member"}:c)});
  await f.app.handleGroupMessage(createEvent("#办理进度",20001,67890,814));assert.match(feedback.validate(queries()[0]!),/排队中/);
  let classified=0;
  const handled=new Set<string>(),original=f.app.handleGroupMessage.bind(f.app);
  f.app.handleGroupMessage=async (...args)=>{await original(...args);handled.add(String(args[0].message_id));};
  const worker=new WorkerApp({dataDir:root,sharedDb:db,botApp:f.app,consumerKey:"worker:assistance-entry",isBlacklistedUser:async()=>false,imageIntentRouter:{async isConfigured(){return true;},async classify(){classified++;return {action:"chat",modelId:"test",model:"test"};}}});
  t.after(async()=>{await worker.stop();await f.app.stop();db.close();await rm(root,{recursive:true,force:true});});
  for(const [id,text]of [[820,"来张开心的表情"],[821,"做好了吗"],[822,"#提醒 明天九点 喝水"]] as const)db.insertMessage({groupId:"67890",userId:"20001",selfId:"12345",msgId:String(id),msgTime:Date.now(),text,canonicalSegmentsJson:JSON.stringify([{type:"at",qq:"12345"},{type:"text",text}]),imagesJson:"[]",hasAtBot:true,isBotMsg:false,createdAt:Date.now()});
  worker.start();const deadline=Date.now()+4000;while(handled.size<3&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(handled.size,3);assert.equal(classified,0);assert.equal(f.aiService.calls.length,0);
  assert.equal(await f.app.isInteractionAssistanceMessage(mention("画一个开心表情包",823)),false);
});

test("my panel respects component permissions and keeps longer memory commands intact",async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),"bot-panel-")),db=new SharedDb(path.join(root,"state.db"));
  const repo=new V3StateRepository(db,{stateEncryptionKey:"0".repeat(64)}),settings=new SystemSettingsStore(path.join(root,"settings.json")),f=createApp({systemSettingsStore:settings});
  t.after(async()=>{await f.app.stop();db.close();await rm(root,{recursive:true,force:true});});
  const group=f.groupConfigService.groups[0]!;Object.assign(group,{enabled:true,interactionAssistanceEnabled:true,groupExperienceEnabled:true,personalRemindersEnabled:true});repo.saveGroup(group);
  const personal=new PersonalReminderService(repo);f.app.setPersonalReminderService(personal);f.app.setInteractionAssistance(new ReminderInteractionService(repo),new RequestFeedbackService(repo));
  personal.create("67890","20001",new Date(Date.now()+3600000).toISOString(),"本人提醒");personal.create("67890","20002",new Date(Date.now()+3600000).toISOString(),"他人内容");
  assert.equal(await f.app.isInteractionAssistanceMessage(createEvent("#我的")),true);
  assert.equal(await f.app.isInteractionAssistanceMessage(createEvent("#我的记忆")),false);
  await f.app.handleGroupMessage(createEvent("#我的"));let text=f.transport.sent.at(-1)?.text??"";
  assert.match(text,/我的面板/);assert.match(text,/本人提醒/);assert.doesNotMatch(text,/他人内容/);
  await settings.update({commands:(await settings.getInternal()).commands.map(c=>c.id==="personal_reminder"?{...c,permission:"super_admin"}:c.id==="personal_status"?{...c,primary:"#个人面板"}:c)});
  await f.app.handleGroupMessage(createEvent("#个人面板"));text=f.transport.sent.at(-1)?.text??"";assert.doesNotMatch(text,/本人提醒/);assert.match(text,/请求/);
  group.interactionAssistanceEnabled=false;await f.app.handleGroupMessage(createEvent("#个人面板"));assert.match(f.transport.sent.at(-1)?.text??"",/暂未开启/);
  assert.equal(f.aiService.calls.length,0);
});

test("stop runs during a blocked model and prevents its late result without another AI call",async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),"worker-stop-")),db=new SharedDb(path.join(root,"state.db"));
  const repo=new V3StateRepository(db,{stateEncryptionKey:"0".repeat(64)}),gate=deferred(),started=deferred();
  const ai=new FakeAiService(async()=>{started.resolve();await gate.promise;return{text:"不应再发送的结果",model:"test",skillId:"assistant"};});
  const f=createApp({systemSettingsStore:new SystemSettingsStore(path.join(root,"settings.json")),messageTransport:new WorkerTransport(db),aiService:ai,conversationContextRepository:new ConversationContextRepository(db) as never});
  const group=f.groupConfigService.groups[0]!;Object.assign(group,{enabled:true,interactionAssistanceEnabled:true,groupExperienceEnabled:true});repo.saveGroup(group);
  const worker=new WorkerApp({dataDir:root,sharedDb:db,botApp:f.app,consumerKey:"worker:stop",isBlacklistedUser:async()=>false});
  t.after(async()=>{gate.resolve();await worker.stop();await f.app.stop();db.close();await rm(root,{recursive:true,force:true});});
  const insert=(msgId:string,text:string)=>db.insertMessage({groupId:"67890",userId:"20001",selfId:"12345",msgId,msgTime:Date.now(),text,imagesJson:"[]",canonicalSegmentsJson:JSON.stringify([{type:"at",qq:"12345"},{type:"text",text}]),hasAtBot:true,isBotMsg:false,createdAt:Date.now()});
  const source=insert("91001","帮我整理一下");worker.start();await started.promise;insert("91002","#停止回复");
  const deadline=Date.now()+4000;while(new ConversationContextRepository(db).orchestration.isTaskCurrent(source)&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(new ConversationContextRepository(db).orchestration.isTaskCurrent(source),false);
  gate.resolve();await worker.stop();
  assert.equal(ai.calls.length,1);assert.equal(db.db.prepare("SELECT count(*) n FROM outbox WHERE text LIKE '%不应再发送%' AND status<>'cancelled'").get()!.n,0);
  assert.ok(db.db.prepare("SELECT 1 FROM outbox WHERE text LIKE '%已停止%'").get());
});

test("Worker registers ordinary requests before waiting and progress queries run while the model is busy",async t=>{
  const root=await mkdtemp(path.join(os.tmpdir(),"worker-feedback-")),db=new SharedDb(path.join(root,"state.db"));
  const repo=new V3StateRepository(db,{stateEncryptionKey:"0".repeat(64)}),gate=deferred(),started=deferred();
  const ai=new FakeAiService(async()=>{started.resolve();await gate.promise;return{text:"处理完了",model:"test",skillId:"assistant"};});
  const f=createApp({systemSettingsStore:new SystemSettingsStore(path.join(root,"settings.json")),messageTransport:new WorkerTransport(db),aiService:ai,conversationContextRepository:new ConversationContextRepository(db) as never});
  const group=f.groupConfigService.groups[0]!;Object.assign(group,{enabled:true,interactionAssistanceEnabled:true,groupExperienceEnabled:true});repo.saveGroup(group);
  const worker=new WorkerApp({dataDir:root,sharedDb:db,botApp:f.app,consumerKey:"worker:feedback",isBlacklistedUser:async()=>false});
  t.after(async()=>{gate.resolve();await worker.stop();await f.app.stop();db.close();await rm(root,{recursive:true,force:true});});
  const insert=(msgId:string,text:string,createdAt=Date.now())=>db.insertMessage({groupId:"67890",userId:"20001",selfId:"12345",msgId,msgTime:createdAt,text,imagesJson:"[]",canonicalSegmentsJson:JSON.stringify([{type:"at",qq:"12345"},{type:"text",text}]),hasAtBot:true,isBotMsg:false,createdAt});
  const source=insert("slow-worker","帮我整理一下",Date.now()-31000);worker.start();await started.promise;
  const feedback=new RequestFeedbackService(repo);assert.equal(feedback.list("67890","20001")[0]?.stage,"processing");
  feedback.tick();feedback.tick();assert.equal(db.db.prepare("SELECT count(*) n FROM outbox WHERE kind='request_progress'").get()!.n,1);
  insert("query-worker","做好了吗");const deadline=Date.now()+4000;
  while(!db.db.prepare("SELECT 1 FROM outbox WHERE kind='request_progress' AND json_extract(text,'$.queryUserId') IS NOT NULL").get()&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,20));
  const query=db.db.prepare("SELECT * FROM outbox WHERE kind='request_progress' AND json_extract(text,'$.queryUserId') IS NOT NULL").get() as {id:number;text:string;group_id:string};
  assert.ok(query);assert.match(feedback.validate(query),/处理中/);assert.equal(ai.calls.length,1);
  gate.resolve();while(feedback.list("67890","20001")[0]?.stage!=="awaiting_delivery"&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(feedback.list("67890","20001")[0]?.stage,"awaiting_delivery");
  const progress=db.db.prepare("SELECT * FROM outbox WHERE kind='request_progress' AND json_extract(text,'$.sourceRowId') IS NOT NULL").get() as {id:number;text:string;group_id:string};
  const result=db.db.prepare("SELECT id FROM outbox WHERE branch_id IS NOT NULL AND kind='text'").get() as {id:number};db.ackOutboxDelivery(result.id,"real-result",Date.now());
  assert.throws(()=>feedback.validate(progress),/finished/);assert.equal(feedback.list("67890","20001")[0]?.sourceRowId,source);assert.equal(feedback.list("67890","20001")[0]?.stage,"completed");
});
