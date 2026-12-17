import { ModelTelemetryStore, setModelTelemetryStore } from "./services/model-telemetry.js";
import path from "node:path";
import { loadConfig } from "./config.js";
import { logError, logInfo } from "./logger.js";
import { AdminHttpServer } from "./admin-http-server.js";
import { IngressReadApiClient } from "./ingress-read-api.js";
import { GroupConfigService } from "./services/group-config-service.js";
import { normalizeXHandle, processQueuedXPost, X_POST_TRANSLATION_INSTRUCTION, X_POST_TRANSLATION_MODEL_ID } from "./services/x-post-relay.js";
import { FxTwitterPostBackup } from "./services/x-post-fxtwitter.js";
import { GroupConfigSqliteShadowRepository } from "./services/group-config-sqlite-shadow-repository.js";
import { GroupMemoryStore } from "./services/group-memory-store.js";
import { KnowledgeBaseStore } from "./services/knowledge-base-store.js";
import { KnowledgeSourceBindingStore } from "./services/knowledge-source-binding-store.js";
import { loadPrivateEnterpriseRanking } from "./services/private-enterprise-ranking.js";
import { ScheduledReminderService } from "./services/scheduled-reminder-service.js";
import { ScheduledReminderStore } from "./services/scheduled-reminder-store.js";
import { CharacterProfileService } from "./services/character-profile-service.js";
import { SystemSettingsStore } from "./services/system-settings-store.js";
import { SystemSettingsSqliteShadowRepository } from "./services/system-settings-sqlite-shadow-repository.js";
import { AdminTaskStore } from "./services/admin-task-store.js";
import { ModelHealthHistoryStore } from "./services/model-health-history-store.js";
import { AdminOperationLogService } from "./services/admin-operation-log-service.js";
import { AiService } from "./services/ai-service.js";
import { ConfiguredAiService } from "./services/configured-ai-service.js";
import { buildDefaultSystemModels } from "./system-model-defaults.js";
import { openSharedDb } from "./shared/sqlite.js";
import { resolveV3RuntimeState } from "./services/v3-runtime-state.js";
import { V3CapabilityPolicyService } from "./services/capability-policy-service.js";
import { HtmlPreviewService } from "./services/html-preview-service.js";
import { ImagePreviewArchiveService } from "./services/image-preview-archive-service.js";
import { MemeLibraryService } from "./services/meme-library-service.js";
import { AudioGenerationService } from "./services/audio-generation-service.js";

/**
 * Admin process:
 *   - Runs the admin HTTP backend on its own, reading shared state from the
 *     SQLite DB and metrics dir (no direct dependency on the worker's
 *     BotApplication instance).
 *   - NapCat read APIs (members, groups) are proxied through the ingress
 *     read API instead of owning a WS connection.
 */
export async function main(): Promise<void> {
  const config = loadConfig();
  if (!config.adminHttpEnabled) {
    logInfo("Admin HTTP disabled; admin process exiting.");
    return;
  }
  if (!config.stateEncryptionKey) {
    throw new Error("UBOT_STATE_ENCRYPTION_KEY is required when ADMIN_HTTP_ENABLED=true.");
  }

  const readClient = new IngressReadApiClient(
    `http://127.0.0.1:${config.ingressReadApiPort}`,
    config.ingressReadApiToken,
  );
  const sharedDb = openSharedDb(config.dataDir);
  setModelTelemetryStore(new ModelTelemetryStore(sharedDb));
  const v3State = resolveV3RuntimeState(sharedDb, config.stateEncryptionKey);
  v3State?.retireRoastModeForExistingGroupsOnce();
  const capabilityPolicy = v3State ? new V3CapabilityPolicyService(v3State) : undefined;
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
  const knowledgeBaseStore = new KnowledgeBaseStore(config.knowledgeBasePath, v3State);
  const characterProfileService = v3State ? new CharacterProfileService(v3State) : undefined;
  if (characterProfileService && !await characterProfileService.getHuixianProfile()) {
    throw new Error("v3_huixian_profile_missing");
  }
  const backgroundAi = new ConfiguredAiService(
    new AiService(config.openAiBaseUrl, config.openAiApiKey, config.openAiModel),
    systemSettingsStore, "reply", undefined, undefined, capabilityPolicy,
  );
  // Keep X relay translation independent from the background reply/summary
  // selection. The strict selected binding makes a DS failure surface to the
  // relay, which then sends the sanitized source text instead of using a
  // different model.
  const xPostTranslationAi = new ConfiguredAiService(
    backgroundAi,
    systemSettingsStore,
    "reply",
    undefined,
    X_POST_TRANSLATION_MODEL_ID,
    capabilityPolicy,
    true,
  );
  const scheduledReminderService = new ScheduledReminderService(
    new ScheduledReminderStore(config.scheduledReminderStorePath, v3State), backgroundAi,
  );
  const adminTaskStore = new AdminTaskStore(config.adminTasksPath, v3State);
  const modelHealthHistoryStore = new ModelHealthHistoryStore(config.modelHealthHistoryPath, v3State);
  const adminOperationLogService = new AdminOperationLogService(config.adminOperationLogPath, v3State);
  const htmlPreviewService = new HtmlPreviewService({
    sharedDb,
    rootDir: config.htmlPreviewRoot,
    publicBaseUrl: config.htmlPreviewPublicBaseUrl,
  });
  const imagePreviewService = new ImagePreviewArchiveService({
    sharedDb,
    rootDir: path.join(config.dataDir, "generated-image-previews"),
    stagedRoot: path.join(config.dataDir, "generated-images"),
  });
  // The library is intentionally unavailable on a non-V3 rollback runtime.
  // This prevents an admin process from accepting image uploads that a worker
  // on the other side of a rolling upgrade cannot safely consume.
  const memeLibraryService = v3State ? new MemeLibraryService(config.dataDir, v3State) : undefined;
  await memeLibraryService?.initialize();
  const audioGenerationService = v3State ? new AudioGenerationService(v3State,path.join(config.dataDir,"audio-assets")) : undefined;

  const xPostAccount = normalizeXHandle(process.env.UBOT_X_POST_ACCOUNT);
  const xPostSecret = process.env.UBOT_TWITTERAPIS_WEBHOOK_SECRET?.trim();
  const fxBackupAccount = process.env.UBOT_X_POST_FXTWITTER_BACKUP === "true" ? xPostAccount : undefined;
  const server = new AdminHttpServer({
    host: config.adminHttpHost,
    port: config.adminHttpPort,
    publicBaseUrl: config.adminPublicBaseUrl,
    username: config.adminUsername,
    password: config.adminPassword,
    stateEncryptionKey: config.stateEncryptionKey,
    groupConfigService,
    groupMemoryStore,
    knowledgeBaseStore,
    knowledgeSourceBindingStore: new KnowledgeSourceBindingStore(v3State),
    privateEnterpriseRanking: loadPrivateEnterpriseRanking(),
    scheduledReminderService,
    characterProfileService,
    systemSettingsStore,
    adminTaskStore,
    modelHealthHistoryStore,
    htmlPreviewService,
    imagePreviewService,
    ...(memeLibraryService ? { memeLibraryService } : {}),
    audioGenerationService,
    adminOperationLogService,
    getTransportHealthStatus: () => readClient.getHealth(),
    listGroupMembers: (groupId) => readClient.listGroupMembersStrict(groupId),
    listGroups: () => readClient.listGroups(),
    sharedDb,
    xPostWebhook: v3State && xPostAccount && xPostSecret
      ? { account: xPostAccount, secret: xPostSecret }
      : undefined,
  });

  await server.start();
  const backup = v3State && xPostAccount ? new FxTwitterPostBackup(
    sharedDb, xPostAccount, fxBackupAccount
      ? v3State.updateDocument("x-post-fxtwitter", fxBackupAccount, Date.now(),
        value => Number.isSafeInteger(value) && value > 0 ? value : Date.now())
      : Date.now(),
    () => groupConfigService.getAll(),
  ) : undefined;
  let translationWork: Promise<void> | undefined;
  const translationTimer = v3State && xPostAccount && (xPostSecret || fxBackupAccount) ? setInterval(() => {
    if (translationWork) return;
    translationWork = processQueuedXPost(
      sharedDb, () => groupConfigService.getAll(),
      (text, signal) => xPostTranslationAi.translatePublicPost(X_POST_TRANSLATION_INSTRUCTION, text, signal),
      Date.now(), backup?.readRelated.bind(backup),
    ).then(() => undefined).catch(() => {
      logError("Could not process a queued X post.");
    }).finally(() => { translationWork = undefined; });
  }, 1000) : undefined;
  let fxBackupWork: Promise<void> | undefined;
  let fxBackupTimer: ReturnType<typeof setInterval> | undefined;
  if (backup && fxBackupAccount) {
    const poll = () => {
      if (fxBackupWork) return;
      fxBackupWork = backup.poll().then(result => {
        if (result.reads > 0) logInfo("FxTwitter backup checked for X posts.", result);
      }).catch(() => {
        logError("Could not check the FxTwitter backup.");
      }).finally(() => { fxBackupWork = undefined; });
    };
    poll();
    fxBackupTimer = setInterval(poll, 300_000);
  }
  logInfo("Admin HTTP server started.", {
    host: config.adminHttpHost,
    port: config.adminHttpPort,
  });

  const shutdown = async () => {
    logInfo("Admin shutting down...");
    server.close();
    clearInterval(translationTimer);
    clearInterval(fxBackupTimer);
    await Promise.all([translationWork, fxBackupWork]);
    await audioGenerationService?.stop();
    sharedDb.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (process.argv[1] && process.argv[1].endsWith("index-admin")) {
  void main().catch((error) => {
    logError("Admin startup failed.", {
      error: error instanceof Error ? error.message : String(error),
    });
    process.exitCode = 1;
  });
}
