export type MessageSegment =
  | {
      type: string;
      data?: Record<string, string>;
    }
  | string;

export interface NapcatSender {
  user_id?: number;
  nickname?: string;
  card?: string;
  role?: string;
}

export interface NapcatGroupMember {
  user_id: number;
  nickname?: string;
  card?: string;
  role?: string;
}

export interface NapcatGroupInfo {
  group_id: number;
  group_name?: string;
  member_count?: number;
  max_member_count?: number;
}

export interface NapcatGroupMessageEvent {
  post_type: "message";
  message_type: "group";
  sub_type?: string;
  self_id: number;
  group_id: number;
  user_id: number;
  message_id: number;
  /** OneBot 规范所有事件都带 Unix 秒时间戳；NapCat 在消息事件上提供。 */
  time?: number;
  raw_message: string;
  message: MessageSegment[] | string;
  sender?: NapcatSender;
}

export interface AiHealthStatus {
  ok: boolean;
  detail: string;
  model: string;
  baseUrl: string;
  checkedAt: string;
  latencyMs: number;
  cached: boolean;
  skipped?: boolean;
  probeType?: "chat" | "image" | "image_intent";
  upstreamStatusCode?: number;
  failureKind?: "auth" | "rate_limit" | "unavailable" | "timeout" | "network" | "format_error" | "unknown";
}

export type AdminTaskType =
  | "memory-dedup"
  | "model-check"
  | "bulk-review"
  | "bulk-operation"
  | "meme-pack-import";
export type AdminTaskStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";

export interface AdminTaskRecord {
  id: string;
  type: AdminTaskType;
  status: AdminTaskStatus;
  title: string;
  groupId?: string;
  subjectUserId?: string;
  operatorUserId: string;
  progress: number;
  detail?: string;
  error?: string;
  result?: unknown;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
}

export interface AdminTasksFile {
  tasks: AdminTaskRecord[];
}

/**
 * The one persistent assistant identity supported by V3.
 *
 * `SkillDefinition` remains an alias below solely so archived V1/V2 JSON can
 * be read during migration. Runtime code should refer to CharacterProfile.
 */
export interface CharacterProfile {
  id: string;
  name: string;
  systemPrompt: string;
  styleRules: string[];
  knowledge: string[];
  exampleExchanges?: Array<{
    user: string;
    assistant: string;
  }>;
  temperature: number;
  maxContextTurns: number;
  maxReplyCharsPerMessage?: number;
  maxTotalReplyChars?: number;
  maxReplyMessages?: number;
  preferredMaxReplyMessages?: number;
  stripAsterisks?: boolean;
  singleSentencePerMessage?: boolean;
  stripTerminalPunctuation?: boolean;
  respectLineBreaks?: boolean;
  allowBurstOnHighEmotion?: boolean;
  highEmotionKeywords?: string[];
}

/** @deprecated Use CharacterProfile. Retained for legacy JSON compatibility. */
export type SkillDefinition = CharacterProfile;

export interface MessageImageInput {
  url?: string;
  file?: string;
  summary?: string;
}

export interface ReferencedMessage {
  messageId: string;
  groupId?: string;
  userId?: string;
  userName?: string;
  text: string;
  images: MessageImageInput[];
}

export interface GroupManualIdentity {
  userIds: string[];
  names: string[];
  note?: string;
}

export type GroupMemoryType = "member_profile" | "group_fact";

export interface GroupMemoryEvidence {
  startAt: string;
  endAt: string;
  messageCount: number;
  speakers: Array<{
    userId: string;
    userName: string;
  }>;
  summary: string;
}

export interface GroupMemoryEvidencePreview {
  startAt: string;
  endAt: string;
  messageCount: number;
  speakerCount: number;
  summaryPreview: string;
  hasFullEvidence: boolean;
}

export interface GroupMemory {
  id: string;
  groupId: string;
  type: GroupMemoryType;
  subjectUserId?: string;
  title: string;
  content: string;
  confidence: number;
  source: string;
  createdAt: string;
  updatedAt: string;
  enabled: boolean;
  evidence?: GroupMemoryEvidence;
  /** 覆盖链：新事实到达时不删旧事实，打上 superseded_by 标记（计划 §3 L1）。 */
  supersededBy?: string;
}

export interface KnowledgeBaseEntry {
  id: string;
  groupId: string;
  title: string;
  question: string;
  answer: string;
  keywords: string[];
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

/**
 * The durable, per-group container for approved knowledge entries.  V3 keeps
 * one pack per group rather than treating a JSON file as the knowledge
 * authority; entries remain independently addressable within the pack.
 */
export interface KnowledgePack {
  groupId: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface GroupMemberIdentity {
  userId: string;
  names: string[];
}

export interface GroupMemberProfile {
  userId: string;
  displayName: string;
  card?: string;
  nickname?: string;
  role?: string;
  aliases: string[];
  note?: string;
  hasManualIdentity: boolean;
  memoryCount: number;
  /** @deprecated Candidate memory is no longer populated. */
  memoryDisabled?: boolean;
}

export interface AiInteractionTarget {
  userId?: string;
  names: string[];
  source: "mention" | "reply" | "alias" | "self";
}

export interface AiReplyContext {
  messageId: string;
  userId?: string;
  userName?: string;
  text: string;
  images?: MessageImageInput[];
}

export type RealtimeLookupKind = "weather" | "stock" | "web";
export type RealtimeLookupStatus = "ok" | "needs_location" | "unavailable";

export interface RealtimeLookupSource {
  publishedAt?: string;
  backend?: string;
  name: string;
  url: string;
}

export interface RealtimeLookupResult {
  kind: RealtimeLookupKind;
  status: RealtimeLookupStatus;
  queriedAt: string;
  dataAt?: string;
  sources: RealtimeLookupSource[];
  failureReason?: string;
  searchDiagnostics?: {
    backends?: string[];
    fallbackReason?: string;
    attempts: number;
    engineErrors: number;
    candidateCount: number;
    relevantCount: number;
    durationMs: number;
    endReason: string;
  };
  promptContext: string;
}

export interface RecentGroupMessage {
  messageId: string;
  userId: string;
  text: string;
  timestamp: string;
  senderCard?: string;
  senderNickname?: string;
}

export interface RecentGroupEvidenceMessage {
  role: "member" | "bot";
  text: string;
  timestamp: string;
  userId?: string;
  senderCard?: string;
  senderNickname?: string;
}

export interface AmbientGroupContextMessage extends RecentGroupEvidenceMessage {
  /** Real QQ message id when available; used only to avoid duplicating causal history. */
  messageId?: string;
}

export interface AiIdentityContext {
  groupId: string;
  currentUserId: string;
  currentSpeaker?: {
    manualName?: string;
    senderCard?: string;
    senderNickname?: string;
  };
  botUserId?: string;
  manualIdentities?: GroupManualIdentity[];
  memberProfiles?: GroupMemberProfile[];
  groupMemories?: GroupMemory[];
  interactionTargets?: AiInteractionTarget[];
  replyContext?: AiReplyContext;
  realtimeLookup?: RealtimeLookupResult;
  /** Explicitly requested, bounded group transcript evidence about one verified member. */
  recentGroupEvidence?: RecentGroupEvidenceMessage[];
  recentGroupEvidenceRequested?: boolean;
  recentGroupEvidenceSampledByDay?: boolean;
  recentGroupEvidenceTargetUserId?: string;
  /** Short-lived, untrusted nearby group conversation used only for local references. */
  ambientGroupContext?: AmbientGroupContextMessage[];
  conversationState?: import("./services/conversation-state.js").ConversationState;
  replyPlan?: import("./services/conversation-state.js").ReplyPlan;
  /** 脱敏后的群氛围摘要；不得包含聊天原文或成员身份。 */
  atmosphereSummary?: string;
}

export type ReplyModelMode = string;
export type ParticipationMode = "mentions_only" | "mentions_and_keywords" | "selected_members";
export type ScheduleDateRule = "all" | "workday" | "holiday" | "custom";

export interface GroupBotConfig {
  groupId: string;
  groupName?: string;
  enabled?: boolean;
  currentSkillId: string;
  replyModelMode?: ReplyModelMode;
  replyModelSource?: "global" | "override";
  participationMode?: ParticipationMode;
  allowedSkillIds: string[];
  switcherUserIds: string[];
  liveChatUserIds: string[];
  manualIdentities?: GroupManualIdentity[];
  liveChatDelaySeconds?: number;
  liveChatDelayMinutes?: number;
  dailyReportEnabled?: boolean;
  dailyReportTime?: string;
  dailyReportDateRule?: ScheduleDateRule;
  dailyReportWeekdays?: number[];
  dailyReportTopUserCount?: number;
  holidayCountdownEnabled?: boolean;
  holidayCountdownTime?: string;
  holidayCountdownDateRule?: ScheduleDateRule;
  holidayCountdownWeekdays?: number[];
  botMuted?: boolean;
  xPostSubscription?: string | null;
  xPostIncludeRepliesAndQuotes?: boolean;
  scheduledRemindersEnabled?: boolean;
  blacklistedUserIds?: string[];
  opsAlertsEnabled?: boolean;
  triggerKeywords?: Array<{
    keyword: string;
    enabled: boolean;
  }>;
  memoryDisabledUserIds?: string[];
  onlineLookupEnabled?: boolean;
  visionEnabled?: boolean;
  ambientGroupContextEnabled?: boolean;
  ambientReplyEnabled?: boolean;
  ambientReplyCooldownSeconds?: number;
  pokeReplyEnabled?: boolean;
  pokeReplyProbabilityPercent?: number;
  pokeReplyUserCooldownSeconds?: number;
  pokeReplyGroupCooldownSeconds?: number;
  /** Static HTML preview publishing is enabled for configured groups by default. */
  htmlPreviewEnabled?: boolean;
  /** Natural-language image requests are enabled for configured groups by default. */
  naturalImageRequestsEnabled?: boolean;
  /** Opt-in rollout of bounded follow-ups, manual memes and self-service memory. */
  groupExperienceEnabled?: boolean;
  interactionAssistanceEnabled?: boolean;
  personalRemindersEnabled?: boolean;
  audioReplyEnabled?: boolean;
  singingEnabled?: boolean;
  /** @deprecated Image generation is globally available and super-admin only. */
  imageGenerationEnabled?: boolean;
}

export interface GroupsConfigFile {
  superAdminUserIds?: string[];
  groups: GroupBotConfig[];
}

export interface ConversationTurn {
  groupId: string;
  role: "user" | "assistant";
  content: string;
  userId?: string;
  timestamp: string;
}

export interface SharedConversationTurn {
  role: "user" | "assistant";
  content: string;
  userId?: string;
  senderCard?: string;
  senderNickname?: string;
  timestamp: string;
}

export interface SharedConversationTopic {
  id: string;
  groupId: string;
  createdAt: string;
  updatedAt: string;
  turns: SharedConversationTurn[];
}

export interface ConversationsFile {
  conversations: Record<string, ConversationTurn[]>;
  sharedTopics?: Record<string, SharedConversationTopic>;
  sharedTopicMessageIndex?: Record<string, string>;
}

export interface AiReply {
  memeTagId?: string;
  text: string;
  model: string;
  skillId: string;
  /**
   * Terminal tool output may contain intentionally pre-batched messages.  The
   * transport sends these verbatim instead of asking a model to restyle facts.
   */
  messages?: string[];
  promptChars?: number;
  reasoningEffort?: ReasoningEffort;
  imageInspectionUsed?: boolean;
  knowledgeToolCalls?: string[];
  conversationUpdate?: unknown;
  replyCheck?: import("./services/conversation-state.js").ConversationReplyCheck;
}

export interface ControlledMentionDecision {
  shouldMention: boolean;
  target?: string;
  reason?: string;
}

export interface ScheduledModelCallRun {
  scheduledAt: string;
  startedAt: string;
  finishedAt?: string;
  status: "running" | "succeeded" | "failed" | "unknown" | "missed" | "skipped";
  modelId: string;
  model?: string;
  durationMs?: number;
  detail?: string;
}

export interface ScheduledReminderTask {
  kind?: "reminder" | "model_call" | "personal_reminder";
  personalResult?: "queued" | "missed" | "cancelled" | "skipped";
  personalOutboxId?: number;
  personalRevision?: number;
  confirmationOutboxId?: number;
  parentReminderId?: string;
  modelId?: string;
  timezone?: "Asia/Shanghai";
  lastRun?: ScheduledModelCallRun;

  id: string;
  groupId: string;
  creatorUserId: string;
  intervalMinutes: number;
  topic: string;
  executionStartTime?: string;
  executionEndTime?: string;
  executionIntervalMinutes?: number;
  scheduledTime?: string;
  advanceMinutes?: number;
  dateRule?: ScheduleDateRule;
  weekdays?: number[];
  createdAt: string;
  nextRunAt: string;
  enabled: boolean;
  recentMessages?: string[];
}

export interface ScheduledRemindersFile {
  tasks: Record<string, ScheduledReminderTask>;
}

export type AdminRole = "super_admin" | "group_admin";

export interface AdminSession {
  role: AdminRole;
  username: string;
  userId?: string;
  allowedGroupIds: string[];
  csrfToken: string;
  expiresAt: string;
}

export type SystemModelPurpose = "reply" | "summary" | "knowledge" | "image" | "image_intent" | "custom";
/**
 * Values accepted only while importing pre-V3 settings. They are never
 * selected by V3 runtime services.
 */
export type LegacySystemModelPurpose = "profile" | "memory" | "dedup";
export type ReasoningEffort = "high" | "xhigh";

export interface ModelProviderCapabilities {
  /** The configured model may accept image input for ordinary replies. */
  vision: boolean;
  /** V3's request/reply path is non-streaming even if an upstream can stream. */
  streaming: false;
  /** OpenAI-compatible reasoning effort is intentionally not sent to Anthropic. */
  reasoningEffort: boolean;
  /** The provider has an independently configurable request timeout. */
  requestTimeout: true;
  /** The provider exposes an OpenAI-compatible Images generation endpoint. */
  imageGeneration: boolean;
  imageEditing?: boolean;
  /** The configured model supports native function/tool calls. */
  toolCalling?: boolean;
}

export interface SystemModelConfig {
  id: string;
  name: string;
  shortName: string;
  baseUrl: string;
  model: string;
  purpose: SystemModelPurpose | LegacySystemModelPurpose;
  apiKey?: string;
  hasApiKey: boolean;
  enabled: boolean;
  apiProtocol?: "openai" | "anthropic";
  /** Persisted capability policy; omitted values use protocol-safe defaults. */
  capabilities?: Partial<ModelProviderCapabilities>;
  supportsVision?: boolean;
  reasoningEffort?: ReasoningEffort;
  maxCompletionTokens?: number;
  requestTimeoutMs?: number;
  createdAt: string;
  updatedAt: string;
}

export interface SystemCommandConfig {
  id: string;
  title: string;
  primary: string;
  aliases: string[];
  permission: "member" | "group_admin" | "super_admin";
  minimumPermission?: "member" | "group_admin" | "super_admin";
  enabled: boolean;
  help: string;
  updatedAt: string;
}

export interface TokenCostControlSettings {
  dailyReportAiQuipEnabled: boolean;
  chatSummaryAiEnabled: boolean;
  scheduledReminderAiRewriteEnabled: boolean;
  modelHealthAutoProbeEnabled: boolean;
}

export interface ReplyRoutingSettings {
  fallbackEnabled: boolean;
  fallbackModelIds: string[];
  chatAttemptTimeoutMs: number;
  chatTotalTimeoutMs: number;
  htmlAttemptTimeoutMs: number;
  htmlTotalTimeoutMs: number;
}

export interface ImageIntentRoutingSettings {
  enabled: boolean;
  requestProfile: "openai" | "deepseek";
  timeoutMs: number;
  maxCompletionTokens: number;
  /** Shared request-understanding budget; legacy image-only clients may omit these. */
  fallbackModelIds?: string[];
  totalTimeoutMs?: number;
}

export interface SystemSettings {
  imageIntentRouting?: ImageIntentRoutingSettings;
  replyRouting?: ReplyRoutingSettings;
  onlineLookupEnabled: boolean;
  tokenCostControl: TokenCostControlSettings;
  defaultTriggerKeywords: Array<{
    keyword: string;
    enabled: boolean;
  }>;
  models: SystemModelConfig[];
  removedDefaultModelIds?: string[];
  selectedModelIds: Partial<Record<SystemModelPurpose, string>>;
  commands: SystemCommandConfig[];
  updatedAt: string;
}

export interface AppConfig {
  napcatMode: "forward" | "reverse";
  napcatWsUrl: string;
  napcatAccessToken?: string;
  napcatReverseWsHost: string;
  napcatReverseWsPort: number;
  napcatReverseWsPath: string;
  ingressReadApiPort: number;
  /** Shared bearer token for the localhost ingress read API. */
  ingressReadApiToken: string;
  openAiBaseUrl: string;
  openAiApiKey: string;
  openAiModel: string;
  realtimeSearchUrl: string;
  serperApiKey?: string;
  dataDir: string;
  /** Public origin deliberately separate from the authenticated admin host. */
  htmlPreviewPublicBaseUrl: string;
  /** Persistent directory; never a release-owned path. */
  htmlPreviewRoot: string;
  botQq: string;
  groupsConfigPath: string;
  skillsDir: string;
  conversationsPath: string;
  dailyReportStorePath: string;
  holidayCountdownStorePath: string;
  scheduledReminderStorePath: string;
  adminOperationLogPath: string;
  groupMemoryPath: string;
  knowledgeBasePath: string;
  systemSettingsPath: string;
  adminTasksPath: string;
  modelHealthHistoryPath: string;
  adminHttpEnabled: boolean;
  adminHttpHost: string;
  adminHttpPort: number;
  adminPublicBaseUrl: string;
  adminUsername?: string;
  adminPassword?: string;
  /** 32-byte base64/base64url/hex key shared by all V3 state protectors. */
  stateEncryptionKey?: string;
}
