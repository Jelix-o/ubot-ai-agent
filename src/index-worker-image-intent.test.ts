import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { BotApplication } from "./bot.js";
import { WorkerApp } from "./index-worker.js";
import {
  ImageIntentRouterError,
  type ImageIntentRouter,
  type ImageIntentRouterInput,
} from "./services/image-intent-router-plugin.js";
import { openSharedDb } from "./shared/sqlite.js";
import { parseNaturalImageRequestForIntent } from "./services/natural-image-request.js";
import { ImageIntentRouteRepository } from "./services/image-intent-route-repository.js";
import { resolveAvatarEditTarget } from "./services/avatar-edit-request.js";
import { RequestIntentRepository } from "./services/request-intent-repository.js";
import type { RequestUnderstandingRouter } from "./services/request-understanding.js";
import { parseGroupMessage } from "./utils/message-parser.js";
import type { NapcatGroupMessageEvent } from "./types.js";

const BOT_QQ = "12345";
const TARGET_QQ = "54321";
const GROUP_ID = "67890";

test("Worker classifies a trusted mention once and passes only the locally materialized image request", async (t) => {
  const fixture = createFixture("worker-image-intent-configured-");
  t.after(() => fixture.dispose());

  const classifierInputs: ImageIntentRouterInput[] = [];
  let classifyCalls = 0;
  let legacyNaturalCalls = 0;
  const materializedRequests: unknown[] = [];
  const handled: Array<{ messageId: string; options: Record<string, unknown> | undefined }> = [];

  const bot = {
    getBotQq: () => BOT_QQ,
    async isGroupMuted() { return false; },
    async getBtCommand() { return undefined; },
    async getHtmlPreviewRequest() { return undefined; },
    async isImageGenerationCommand() { return false; },
    async isSystemCommand() { return false; },
    async isNaturalImageRoutingEnabled() { return true; },
    async getNaturalImageRequest() {
      legacyNaturalCalls += 1;
      return { kind: "generate", prompt: "legacy parser must not run" };
    },
    async getNaturalImageRequestForIntent(
      event: NapcatGroupMessageEvent,
      facts: { hasTrustedBotMention: boolean; hasTrustedReply?: boolean; replyIsGeneratedImage?: boolean },
      action: string,
      details: unknown,
    ) {
      const request = parseNaturalImageRequestForIntent({
        message: parseGroupMessage(event.message, BOT_QQ),
        ...facts,
        hasTrustedReply: facts.hasTrustedReply === true,
        replyIsGeneratedImage: facts.replyIsGeneratedImage === true,
      }, action as "avatar_edit", details as never);
      materializedRequests.push(request);
      return request;
    },
    async getParticipationDecision() {
      return ignoredParticipation();
    },
    async handleGroupMessage(event: NapcatGroupMessageEvent, _signal?: AbortSignal, _route?: unknown, options?: unknown) {
      handled.push({
        messageId: String(event.message_id),
        options: asRecord(options),
      });
    },
  } as unknown as BotApplication;

  const router: ImageIntentRouter = {
    async isConfigured() { return true; },
    async classify(input) {
      classifyCalls += 1;
      classifierInputs.push(input);
      return {
        action: "avatar_edit",
        avatarTarget: "我",
        missingFields: [],
        modelId: "intent-small",
        model: "dafeiyu-small",
      };
    },
  };
  const worker = fixture.createWorker(bot, router);
  fixture.setWorker(worker);

  const sourceRowId = fixture.insert({
    msgId: "8101",
    text: "用我的头像做个太空人",
    canonicalSegmentsJson: botMentionSegments("用我的头像做个太空人"),
  });

  worker.start();
  await waitFor(() => handled.length === 1);

  assert.equal(classifyCalls, 1, "queue selection and handling must reuse the durable route");
  assert.equal(legacyNaturalCalls, 0, "a configured router must replace the legacy natural parser");
  // The staging lane, durable route readback, and final image lane each
  // locally materialize the request. That work is deterministic and
  // side-effect-free; only the router model itself must run once.
  assert.deepEqual(materializedRequests, Array.from({ length: 3 }, () => ({
    kind: "avatar_edit",
    prompt: "做个太空人",
    request: { targetText: "我", action: "做个太空人", hasExplicitAvatarWord: true },
  })));
  assert.equal(classifierInputs.length, 1);
  const classifierInput = classifierInputs[0]!;
  assert.deepEqual(classifierInput.facts, {
    hasTrustedBotMention: true,
    hasTrustedReply: false,
    replyIsGeneratedImage: false,
    attachmentCount: 0,
  });
  assert.match(classifierInput.sanitizedText, /用我的头像做个太空人/u);
  assert.equal(classifierInput.sanitizedText.includes(BOT_QQ), false, "the bot QQ must not reach the router");
  assert.equal(classifierInput.sanitizedText.includes(TARGET_QQ), false, "a real target mention must be opaque to the router");

  const options = handled[0]!.options;
  assert.equal(options?.imageRequestSourceRowId, sourceRowId);
  assert.equal(options?.naturalImageRoutingDecided, true);
  assert.deepEqual(options?.naturalImageRequest, {
    kind: "avatar_edit",
    prompt: "做个太空人",
    request: {
      targetText: "我",
      action: "做个太空人",
      hasExplicitAvatarWord: true,
    },
  });
  assert.deepEqual(readRoute(fixture.db, sourceRowId), {
    status: "classified",
    action: "avatar_edit",
    model_id: "intent-small",
    model: "dafeiyu-small",
    error_code: null,
  });
});

test("Worker recovers a verified member avatar after a conjunction when the request router omits it", async t => {
  const fixture = createFixture("worker-avatar-conjunction-");
  t.after(() => fixture.dispose());
  const handled: Array<{ messageId: string; options: Record<string, unknown> | undefined }> = [];
  const bot = createChatBot({ handled });
  let referenceCount = 0;
  bot.getNaturalImageRequestForIntent = async (event, facts, action, details) => {
    const message = parseGroupMessage(event.message, BOT_QQ);
    referenceCount = message.images.length;
    return parseNaturalImageRequestForIntent({
      message, ...facts,
      // Match BotApplication's display-safe prompt reconstruction.
      promptText: "把这张图和 一位群成员 的头像结合一下生成一个头像",
      hasTrustedReply: facts.hasTrustedReply === true,
      replyIsGeneratedImage: facts.replyIsGeneratedImage === true,
    }, action, details);
  };
  const worker = fixture.createWorker(bot, {
    async isConfigured() { return true; },
    async classify() { assert.fail("the unified route must not call the image classifier"); },
  }, undefined, undefined, {
    async isConfigured() { return true; },
    async classify(input) {
      const marker = input.sanitizedText.match(/\[MEMBER_MENTION_[^\]]+\]/u)?.[0];
      assert.ok(marker, "the real member @ must stay opaque to the classifier");
      return { action: "avatar_edit", relation: "new", sourceRowIds: [input.sourceRowId], missingFields: ["target"], modelId: "intent", model: "intent" };
    },
  });
  fixture.setWorker(worker);
  fixture.insert({
    msgId: "conjunction-avatar",
    text: "把这张图和群成员的头像结合一下生成一个头像",
    canonicalSegmentsJson: JSON.stringify([
      { type: "at", qq: BOT_QQ },
      { type: "text", text: " 把这张图和" },
      { type: "image", url: "https://example.invalid/reference.png" },
      { type: "text", text: "" },
      { type: "at", qq: TARGET_QQ },
      { type: "text", text: "的头像结合一下生成一个头像" },
    ]),
  });
  worker.start();
  await waitFor(() => handled.length === 1);

  const request = handled[0]?.options?.naturalImageRequest as {
    kind: string; prompt?: string; request?: { targetText: string };
  };
  assert.equal(request.kind, "avatar_edit");
  assert.equal(request.request?.targetText, `@${TARGET_QQ}`);
  assert.equal(referenceCount, 1);
  assert.doesNotMatch(request.prompt ?? "", new RegExp(TARGET_QQ, "u"));
  assert.doesNotMatch(request.prompt ?? "", /一位群成员/u);
});

test("Worker records an unconfigured router as chat and never invokes the legacy natural parser", async (t) => {
  const fixture = createFixture("worker-image-intent-unconfigured-");
  t.after(() => fixture.dispose());

  let configurationChecks = 0;
  let classifyCalls = 0;
  let legacyNaturalCalls = 0;
  let materializeCalls = 0;
  const handled: Array<{ messageId: string; options: Record<string, unknown> | undefined }> = [];
  const bot = createChatBot({
    handled,
    onLegacyNatural: () => { legacyNaturalCalls += 1; },
    onMaterialize: () => { materializeCalls += 1; },
  });
  const router: ImageIntentRouter = {
    async isConfigured() {
      configurationChecks += 1;
      return false;
    },
    async classify() {
      classifyCalls += 1;
      return { action: "generate", modelId: "unexpected", model: "unexpected" };
    },
  };
  const worker = fixture.createWorker(bot, router);
  fixture.setWorker(worker);
  const sourceRowId = fixture.insert({
    msgId: "8201",
    text: "生成一张海边灯塔",
    canonicalSegmentsJson: botMentionSegments("生成一张海边灯塔"),
  });

  worker.start();
  await waitFor(() => handled.length === 1);

  assert.equal(configurationChecks, 1, "terminal ledger state must avoid repeat configuration probes");
  assert.equal(classifyCalls, 0);
  assert.equal(legacyNaturalCalls, 0);
  assert.equal(materializeCalls, 0);
  assert.equal(handled[0]!.options?.naturalImageRoutingDecided, true);
  assert.equal(handled[0]!.options?.naturalImageRequest, undefined);
  assert.deepEqual(readRoute(fixture.db, sourceRowId), {
    status: "unavailable",
    action: null,
    model_id: null,
    model: null,
    error_code: "model_not_configured",
  });
});

test("Worker rejects a partial free-form avatar target even when it appears in the source text", async t => {
  const fixture = createFixture("worker-image-intent-target-span-");
  t.after(() => fixture.dispose());
  const handled: Array<{ messageId: string; options: Record<string, unknown> | undefined }> = [];
  const bot = createChatBot({ handled });
  bot.getNaturalImageRequestForIntent = async (event, facts, action, details) => parseNaturalImageRequestForIntent({
    message: parseGroupMessage(event.message, BOT_QQ),
    ...facts,
    hasTrustedReply: facts.hasTrustedReply === true,
    replyIsGeneratedImage: facts.replyIsGeneratedImage === true,
  }, action, details);
  const worker = fixture.createWorker(bot, {
    async isConfigured() { return true; },
    async classify() {
      return {
        action: "avatar_edit",
        // `甲` is a substring of the user-supplied name `成员甲`, not a
        // source-bounded avatar target in its own right.
        avatarTarget: "甲",
        missingFields: [],
        modelId: "intent-small",
        model: "dafeiyu-small",
      };
    },
  });
  fixture.setWorker(worker);
  fixture.insert({
    msgId: "partial-target",
    text: "给成员甲的头像加顶帽子",
    canonicalSegmentsJson: botMentionSegments("给成员甲的头像加顶帽子"),
  });

  worker.start();
  await waitFor(() => handled.length === 1);
  assert.deepEqual(handled[0]?.options?.naturalImageRequest, {
    kind: "clarification",
    reason: "missing_avatar_target",
  });
});

test("Worker persists classifier failure as a chat fallback so replay does not classify again", async (t) => {
  const fixture = createFixture("worker-image-intent-failure-");
  t.after(() => fixture.dispose());

  let classifyCalls = 0;
  let legacyNaturalCalls = 0;
  const handled: Array<{ messageId: string; options: Record<string, unknown> | undefined }> = [];
  const bot = createChatBot({
    handled,
    onLegacyNatural: () => { legacyNaturalCalls += 1; },
  });
  const router: ImageIntentRouter = {
    async isConfigured() { return true; },
    async classify() {
      classifyCalls += 1;
      throw new ImageIntentRouterError("invalid_response", {
        modelId: "intent-small",
        model: "dafeiyu-small",
      });
    },
  };
  const worker = fixture.createWorker(bot, router);
  fixture.setWorker(worker);
  const sourceRowId = fixture.insert({
    msgId: "8301",
    text: "请画一张雨后的街道",
    canonicalSegmentsJson: botMentionSegments("请画一张雨后的街道"),
  });

  worker.start();
  await waitFor(() => handled.length === 1);

  // A fresh consumer observes the same ingress row after a restart. Its only
  // permissible routing result is the terminal unavailable ledger row; it
  // must not submit a second classifier request.
  await worker.stop();
  const replayWorker = fixture.createWorker(bot, router, `${fixture.consumerKey}-replay`);
  fixture.setWorker(replayWorker);
  replayWorker.start();
  await waitFor(() => handled.length === 2);

  assert.equal(classifyCalls, 1, "a replay must use the persisted unavailable result instead of classifying again");
  assert.equal(legacyNaturalCalls, 0);
  assert.equal(handled[0]!.options?.naturalImageRoutingDecided, true);
  assert.deepEqual(readRoute(fixture.db, sourceRowId), {
    status: "unavailable",
    action: null,
    model_id: "intent-small",
    model: "dafeiyu-small",
    error_code: "invalid_response",
  });
});

test("Worker does not dispatch a classifier after its background wait loses the route lease", async (t) => {
  const fixture = createFixture("worker-image-intent-lease-");
  t.after(() => fixture.dispose());

  let classifyCalls = 0;
  const handled: Array<{ messageId: string; options: Record<string, unknown> | undefined }> = [];
  const bot = createChatBot({ handled });
  const router: ImageIntentRouter = {
    async isConfigured() { return true; },
    async classify() {
      classifyCalls += 1;
      return { action: "generate", modelId: "intent-small", model: "dafeiyu-small" };
    },
  };
  const worker = fixture.createWorker(bot, router, undefined, 1_000);
  fixture.setWorker(worker);
  const sourceRowId = fixture.insert({
    msgId: "8351",
    text: "请画一张雨后的街道",
    canonicalSegmentsJson: botMentionSegments("请画一张雨后的街道"),
  });

  let acquired = 0;
  const releases: Array<() => void> = [];
  const holders = Array.from({ length: 8 }, () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    releases.push(release);
    return worker.backgroundLlmGate(async () => {
      acquired += 1;
      await held;
    });
  });

  try {
    await waitFor(() => acquired === 8);
    worker.start();
    await waitFor(() => {
      const route = fixture.db.db.prepare(
        "SELECT status FROM image_intent_routes WHERE source_row_id = ?",
      ).get(sourceRowId) as { status?: string } | undefined;
      return route?.status === "classifying";
    });

    // The request has a one-second lease but remains behind all background
    // slots. Once admitted, it must terminalize the stale route instead of
    // issuing a late classifier request.
    await new Promise((resolve) => setTimeout(resolve, 1_100));
  } finally {
    for (const release of releases) release();
    await Promise.all(holders);
  }

  await waitFor(() => handled.length === 1);
  assert.equal(classifyCalls, 0);
  assert.deepEqual(readRoute(fixture.db, sourceRowId), {
    status: "unavailable",
    action: null,
    model_id: null,
    model: null,
    error_code: "result_unknown",
  });
});

test("Worker keeps explicit image commands ahead of the configured intent router", async (t) => {
  const fixture = createFixture("worker-image-intent-command-");
  t.after(() => fixture.dispose());

  let configurationChecks = 0;
  let classifyCalls = 0;
  let materializeCalls = 0;
  const handled: Array<{ messageId: string; options: Record<string, unknown> | undefined }> = [];
  const bot = {
    getBotQq: () => BOT_QQ,
    async isGroupMuted() { return false; },
    async getBtCommand() { return undefined; },
    async getHtmlPreviewRequest() { return undefined; },
    async isImageGenerationCommand(text: string) { return text.trim().startsWith("#生图"); },
    async isSystemCommand(text: string) { return text.trim().startsWith("#"); },
    async isNaturalImageRoutingEnabled() { return true; },
    async getNaturalImageRequestForIntent() {
      materializeCalls += 1;
      return { kind: "generate", prompt: "unexpected" };
    },
    async getParticipationDecision() { return ignoredParticipation(); },
    async handleGroupMessage(event: NapcatGroupMessageEvent, _signal?: AbortSignal, _route?: unknown, options?: unknown) {
      handled.push({ messageId: String(event.message_id), options: asRecord(options) });
    },
  } as unknown as BotApplication;
  const router: ImageIntentRouter = {
    async isConfigured() {
      configurationChecks += 1;
      return true;
    },
    async classify() {
      classifyCalls += 1;
      return { action: "generate", modelId: "unexpected", model: "unexpected" };
    },
  };
  const worker = fixture.createWorker(bot, router);
  fixture.setWorker(worker);
  const sourceRowId = fixture.insert({
    msgId: "8401",
    text: "#生图 一片山谷",
    canonicalSegmentsJson: botMentionSegments("#生图 一片山谷"),
  });

  worker.start();
  await waitFor(() => handled.length === 1);

  assert.equal(configurationChecks, 0);
  assert.equal(classifyCalls, 0);
  assert.equal(materializeCalls, 0);
  assert.equal(handled[0]!.options?.imageRequestSourceRowId, sourceRowId);
  assert.equal(handled[0]!.options?.naturalImageRoutingDecided, undefined);
  const count = fixture.db.db.prepare(
    "SELECT COUNT(*) AS count FROM image_intent_routes WHERE source_row_id = ?",
  ).get(sourceRowId) as { count: number };
  assert.equal(count.count, 0);
});

test("Worker stages slow natural routing without blocking or corrupting a newer explicit image command", async (t) => {
  const fixture = createFixture("worker-image-intent-staging-");
  let releaseClassifier!: () => void;
  const classifierReleased = new Promise<void>((resolve) => { releaseClassifier = resolve; });
  let releaseExplicitImage!: () => void;
  const explicitImageReleased = new Promise<void>((resolve) => { releaseExplicitImage = resolve; });
  let classifierStarted = false;
  let explicitImageStarted = false;
  let materializeCalls = 0;
  t.after(async () => {
    releaseClassifier();
    releaseExplicitImage();
    await fixture.dispose();
  });

  const handled: string[] = [];
  const bot = {
    getBotQq: () => BOT_QQ,
    async isGroupMuted() { return false; },
    async getBtCommand() { return undefined; },
    async getHtmlPreviewRequest() { return undefined; },
    async isImageGenerationCommand(text: string) { return text.trim().startsWith("#生图"); },
    async isSystemCommand(text: string) { return text.trim().startsWith("#"); },
    async isNaturalImageRoutingEnabled() { return true; },
    async getNaturalImageRequestForIntent(_event: NapcatGroupMessageEvent, _facts: unknown, action: string) {
      assert.equal(action, "generate");
      materializeCalls += 1;
      return { kind: "generate" as const, prompt: "一片山谷" };
    },
    async getParticipationDecision() { return ignoredParticipation(); },
    async handleGroupMessage(event: NapcatGroupMessageEvent) {
      const messageId = String(event.message_id);
      handled.push(messageId);
      if (messageId === "8462") {
        explicitImageStarted = true;
        await explicitImageReleased;
      }
    },
  } as unknown as BotApplication;
  const router: ImageIntentRouter = {
    async isConfigured() { return true; },
    async classify() {
      classifierStarted = true;
      await classifierReleased;
      return { action: "generate", modelId: "intent-small", model: "dafeiyu-small" };
    },
  };
  const worker = fixture.createWorker(bot, router);
  fixture.setWorker(worker);
  fixture.insert({
    msgId: "8461",
    text: "生成一张海边灯塔",
    canonicalSegmentsJson: botMentionSegments("生成一张海边灯塔"),
  });
  fixture.insert({
    msgId: "8462",
    text: "#生图 一片山谷",
    canonicalSegmentsJson: botMentionSegments("#生图 一片山谷"),
  });

  worker.start();
  await waitFor(() => classifierStarted);
  await waitFor(
    () => explicitImageStarted,
    1_000,
  );

  // The explicit command owns the image lane while the older natural request
  // resolves. Its active head must remain in place when the natural request
  // hands off into that same lane.
  releaseClassifier();
  await waitFor(() => materializeCalls >= 1);
  const runner = worker as unknown as {
    runner: { keys: Map<string, { queue: Array<{ msg_id: string }> }> };
  };
  await waitFor(() => runner.runner.keys.get(`${GROUP_ID}:image:20001`)?.queue.length === 2);
  assert.deepEqual(
    runner.runner.keys.get(`${GROUP_ID}:image:20001`)?.queue.map((message) => message.msg_id),
    ["8462", "8461"],
    "a handoff must queue behind an active image command",
  );

  releaseExplicitImage();
  await waitFor(() => handled.length === 2);
  await waitFor(() => fixture.db.pollMessages(fixture.consumerKey, 100).length === 0);
  assert.deepEqual(handled, ["8462", "8461"]);
});

test("Worker does not classify a recalled natural-image message", async (t) => {
  const fixture = createFixture("worker-image-intent-recalled-");
  t.after(() => fixture.dispose());

  let classifyCalls = 0;
  const handled: Array<{ messageId: string; options: Record<string, unknown> | undefined }> = [];
  const bot = createChatBot({ handled });
  const router: ImageIntentRouter = {
    async isConfigured() { return true; },
    async classify() {
      classifyCalls += 1;
      return { action: "generate", modelId: "unexpected", model: "unexpected" };
    },
  };
  const worker = fixture.createWorker(bot, router);
  fixture.setWorker(worker);
  const sourceRowId = fixture.insert({
    msgId: "8451",
    text: "生成一张不应分类的图片",
    canonicalSegmentsJson: botMentionSegments("生成一张不应分类的图片"),
  });
  fixture.db.markRetracted(GROUP_ID, "8451", Date.now());

  worker.start();
  await waitFor(() => (
    fixture.db.db.prepare("SELECT watermark_id FROM consumers WHERE key = ?").get(fixture.consumerKey) as { watermark_id?: number } | undefined
  )?.watermark_id === sourceRowId);

  assert.equal(classifyCalls, 0);
  assert.equal(handled.length, 0);
  const count = fixture.db.db.prepare(
    "SELECT COUNT(*) AS count FROM image_intent_routes WHERE source_row_id = ?",
  ).get(sourceRowId) as { count: number };
  assert.equal(count.count, 0);
});

test("Worker sends uncertainty to conversation without blocking the member image queue", async (t) => {
  const fixture = createFixture("worker-image-intent-clarification-");
  let releaseClarification!: () => void;
  const clarificationReleased = new Promise<void>((resolve) => { releaseClarification = resolve; });
  let markClarificationStarted!: () => void;
  const clarificationStarted = new Promise<void>((resolve) => { markClarificationStarted = resolve; });
  let markExplicitImageStarted!: () => void;
  const explicitImageStarted = new Promise<void>((resolve) => { markExplicitImageStarted = resolve; });
  t.after(async () => {
    releaseClarification();
    await fixture.dispose();
  });

  const handled: Array<{ messageId: string; options: Record<string, unknown> | undefined }> = [];
  const bot = {
    getBotQq: () => BOT_QQ,
    async isGroupMuted() { return false; },
    async getBtCommand() { return undefined; },
    async getHtmlPreviewRequest() { return undefined; },
    async isImageGenerationCommand(text: string) { return text.trim().startsWith("#生图"); },
    async isSystemCommand() { return false; },
    async isNaturalImageRoutingEnabled() { return true; },
    async getNaturalImageRequestForIntent() { assert.fail("uncertainty must not be materialized as an image request"); },
    async getParticipationDecision() { return { action: "reply", reason: "direct_mention", score: 1, policyVersion: "test", signals: {} }; },
    async handleGroupMessage(event: NapcatGroupMessageEvent, _signal?: AbortSignal, _route?: unknown, options?: unknown) {
      const messageId = String(event.message_id);
      handled.push({ messageId, options: asRecord(options) });
      if (messageId === "8501") {
        markClarificationStarted();
        await clarificationReleased;
      }
      if (messageId === "8502") {
        markExplicitImageStarted();
      }
    },
  } as unknown as BotApplication;
  const router: ImageIntentRouter = {
    async isConfigured() { return true; },
    async classify() { return { action: "clarification", modelId: "intent-small", model: "dafeiyu-small" }; },
  };
  const worker = fixture.createWorker(bot, router);
  fixture.setWorker(worker);
  fixture.insert({
    msgId: "8501",
    text: "我是不是可以让你画图",
    canonicalSegmentsJson: botMentionSegments("我是不是可以让你画图"),
  });

  worker.start();
  await clarificationStarted;
  fixture.insert({
    msgId: "8502",
    text: "#生图 一片山谷",
    canonicalSegmentsJson: botMentionSegments("#生图 一片山谷"),
  });
  await explicitImageStarted;

  const clarification = handled.find((entry) => entry.messageId === "8501")?.options;
  assert.ok(clarification);
  assert.equal(clarification.imageRequestSourceRowId, undefined);
  assert.equal(clarification.naturalImageRoutingDecided, true);
  assert.equal(clarification.naturalImageRequest, undefined);
  assert.equal(fixture.db.db.prepare("SELECT count(*) AS count FROM conversation_message_routes").get()?.count, 1);
  assert.equal(fixture.db.db.prepare("SELECT action FROM image_intent_routes").get()?.action, "clarification");
  assert.equal(
    handled.find((entry) => entry.messageId === "8502")?.options?.imageRequestSourceRowId !== undefined,
    true,
    "the explicit image command must run while the clarification is still blocked",
  );
  const imageRequestCount = fixture.db.db.prepare(
    "SELECT COUNT(*) AS count FROM image_requests WHERE source_message_id = ?",
  ).get("8501") as { count: number };
  assert.equal(imageRequestCount.count, 0);
});

test("an existing uncertain route falls back to chat without modifying or reclassifying its ledger", async t => {
  const fixture = createFixture("existing-uncertain-route-");
  t.after(() => fixture.dispose());
  const sourceRowId = fixture.insert({ msgId: "existing", text: "那个记者", canonicalSegmentsJson: botMentionSegments("那个记者") });
  const ledger = new ImageIntentRouteRepository(fixture.db);
  const claim = ledger.claim({ sourceRowId });
  assert.equal(claim.state, "claimed");
  if (claim.state !== "claimed") return;
  ledger.complete({ sourceRowId, leaseToken: claim.leaseToken, action: "clarification", modelId: "old-intent", model: "old-model" });
  const original = ledger.getBySourceRow(sourceRowId);
  const handled: Array<{ messageId: string; options: Record<string, unknown> | undefined }> = [];
  const worker = fixture.createWorker(createChatBot({ handled,
    onLegacyNatural() { assert.fail("legacy image rules"); }, onMaterialize() { assert.fail("image materialization"); },
  }), {
    async isConfigured() { assert.fail("existing route must not probe model configuration"); },
    async classify() { assert.fail("existing route must not be classified again"); },
  });
  fixture.setWorker(worker);
  worker.start();
  await waitFor(() => handled.length === 1);
  assert.equal(handled[0]?.options?.naturalImageRoutingDecided, true);
  assert.equal(handled[0]?.options?.naturalImageRequest, undefined);
  assert.deepEqual(ledger.getBySourceRow(sourceRowId), original);
});

test("a bare mention never invokes the configured image router", async t => {
  const fixture = createFixture("empty-image-intent-");
  t.after(() => fixture.dispose());
  const handled: Array<{ messageId: string; options: Record<string, unknown> | undefined }> = [];
  const worker = fixture.createWorker(createChatBot({ handled }), {
    async isConfigured() { assert.fail("empty message must not probe the router"); },
    async classify() { assert.fail("empty message must not be classified"); },
  });
  fixture.setWorker(worker);
  const id = fixture.insert({ msgId: "bare", text: "", canonicalSegmentsJson: botMentionSegments("") });
  worker.start();
  await waitFor(() => Number(fixture.db.db.prepare("SELECT watermark_id FROM consumers WHERE key = ?").get(fixture.consumerKey)?.watermark_id) === id);
  assert.deepEqual(handled, []);
  assert.equal(fixture.db.db.prepare("SELECT count(*) AS count FROM image_intent_routes").get()?.count, 0);
});

test("polite generation runs directly and old confirmation records cannot replay it", async t => {
  const fixture = createFixture("image-direct-generation-");
  t.after(() => fixture.dispose());
  const handled: Array<{ messageId: string; options: Record<string, unknown> | undefined }> = [];
  const bot = createChatBot({ handled });
  bot.getNaturalImageRequestForIntent = async (event, facts, action) => parseNaturalImageRequestForIntent({
    message: parseGroupMessage(event.message, BOT_QQ), ...facts,
    hasTrustedReply: facts.hasTrustedReply === true, replyIsGeneratedImage: facts.replyIsGeneratedImage === true,
  }, action);
  bot.getParticipationDecision = async () => ({
    action: "reply", reason: "direct_mention", score: 1, policyVersion: "test", signals: {},
  });
  let calls = 0;
  const router: ImageIntentRouter = { async isConfigured() { return true; }, async classify(input) {
    calls++;
    return input.sanitizedText.includes("确认生成")
      ? { action: "chat", modelId: "ds", model: "small" }
      : { action: "generate", modelId: "ds", model: "small" };
  } };
  let worker = fixture.createWorker(bot, router);
  fixture.setWorker(worker);
  const text = "你能生成一张蓝色鲸鱼图片吗";
  const questionRow = fixture.insert({ msgId: "question", text, canonicalSegmentsJson: botMentionSegments(text) });
  worker.start();
  await waitFor(() => handled.length === 1);
  assert.deepEqual(handled[0]?.options?.naturalImageRequest, { kind: "generate", prompt: text });
  assert.equal(handled[0]?.options?.imageRequestSourceRowId, questionRow);
  fixture.db.db.prepare(
    "INSERT INTO image_generation_confirmations (source_row_id, expires_at) VALUES (?, ?)",
  ).run(questionRow, Date.now() + 120_000);
  await worker.stop();
  fixture.insert({ msgId: "confirm", text: "确认生成", canonicalSegmentsJson: botMentionSegments("确认生成") });
  worker = fixture.createWorker(bot, router);
  fixture.setWorker(worker);
  worker.start();
  await waitFor(() => handled.length === 2);
  assert.equal(calls, 2);
  assert.equal(handled[1]?.options?.naturalImageRoutingDecided, true);
  assert.equal(handled[1]?.options?.naturalImageRequest, undefined);
  assert.equal(handled[1]?.options?.imageRequestSourceRowId, undefined);
});

test("a same-member natural avatar supplement consumes one durable pending request", async t => {
  const fixture = createFixture("image-pending-avatar-");
  t.after(() => fixture.dispose());
  const handled: Array<{ messageId: string; options: Record<string, unknown> | undefined }> = [];
  const classifierInputs: ImageIntentRouterInput[] = [];
  const bot = createChatBot({ handled });
  bot.getNaturalImageRequestForIntent = async (event, facts, action, details) => parseNaturalImageRequestForIntent({
    message: parseGroupMessage(event.message, BOT_QQ),
    ...facts,
    hasTrustedReply: facts.hasTrustedReply === true,
    replyIsGeneratedImage: facts.replyIsGeneratedImage === true,
  }, action, details);
  const router: ImageIntentRouter = {
    async isConfigured() { return true; },
    async classify(input) {
      classifierInputs.push(input);
      return input.pending
        ? {
            action: "avatar_edit",
            avatarTarget: "我",
            missingFields: [],
            continuesPending: true,
            modelId: "intent-small",
            model: "dafeiyu-small",
          }
        : {
            action: "avatar_edit",
            missingFields: ["target"],
            modelId: "intent-small",
            model: "dafeiyu-small",
          };
    },
  };
  let worker = fixture.createWorker(bot, router);
  fixture.setWorker(worker);
  const firstRow = fixture.insert({
    msgId: "pending-avatar",
    text: "把头像做成太空人",
    canonicalSegmentsJson: botMentionSegments("把头像做成太空人"),
  });

  worker.start();
  await waitFor(() => handled.length === 1);
  assert.deepEqual(handled[0]?.options?.naturalImageRequest, {
    kind: "clarification",
    reason: "missing_avatar_target",
  });
  const waiting = fixture.db.db.prepare(
    "SELECT latest_source_row_id, status FROM image_pending_requests WHERE source_row_id = ?",
  ).get(firstRow) as { latest_source_row_id: number; status: string } | undefined;
  assert.equal(waiting?.latest_source_row_id, firstRow);
  assert.equal(waiting?.status, "waiting");
  await worker.stop();
  worker = fixture.createWorker(bot, router);
  fixture.setWorker(worker);

  const supplementRow = fixture.insert({
    msgId: "pending-avatar-target",
    text: "我的",
    // The user normally answers the clarification with just the target,
    // without mentioning the bot again.  This must be a host-only recovery,
    // not another model classification that can retain stale target markers.
    canonicalSegmentsJson: JSON.stringify([{ type: "text", text: "我的" }]),
  });
  worker.start();
  await waitFor(() => handled.length === 2);

  assert.equal(classifierInputs.length, 1, "a target-only supplement must not depend on a second model route");
  assert.deepEqual(handled[1]?.options?.naturalImageRequest, {
    kind: "avatar_edit",
    prompt: "把头像做成太空人",
    request: { targetText: "我", action: "把头像做成太空人", hasExplicitAvatarWord: true },
  });
  assert.equal(handled[1]?.options?.imageRequestSourceRowId, supplementRow);
  const completed = fixture.db.db.prepare(
    "SELECT latest_source_row_id, status FROM image_pending_requests WHERE source_row_id = ?",
  ).get(firstRow) as { latest_source_row_id: number; status: string } | undefined;
  assert.equal(completed?.latest_source_row_id, supplementRow);
  assert.equal(completed?.status, "completed");
  assert.equal(fixture.db.db.prepare("SELECT count(*) AS count FROM image_pending_requests").get()?.count, 1);
});

test("pending avatar markers keep their original member and preserve conflicting real mentions", async t => {
  const fixture = createFixture("pending-avatar-target-provenance-");
  t.after(() => fixture.dispose());
  const handled: Array<{ messageId: string; options: Record<string, unknown> | undefined }> = [];
  let originalMarker = "";
  const bot = createChatBot({ handled });
  const materializedMentions: string[][] = [];
  bot.getNaturalImageRequestForIntent = async (event, facts, action, details) => {
    const message = parseGroupMessage(event.message, BOT_QQ);
    materializedMentions.push(message.verifiedMentionUserIds);
    return parseNaturalImageRequestForIntent({ message, ...facts,
      hasTrustedReply: facts.hasTrustedReply === true,
      replyIsGeneratedImage: facts.replyIsGeneratedImage === true,
    }, action, details);
  };
  const worker = fixture.createWorker(bot, {
    async isConfigured() { return true; },
    async classify(input) {
      const marker = input.sanitizedText.match(/\[MEMBER_MENTION_[^\]]+\]/u)?.[0];
      assert.ok(marker);
      if (!input.pending) originalMarker = marker;
      else assert.notEqual(marker, originalMarker);
      return { action: "avatar_edit", avatarTarget: originalMarker,
        missingFields: input.pending ? [] : ["instruction"],
        continuesPending: Boolean(input.pending), modelId: "intent", model: "intent" };
    },
  });
  fixture.setWorker(worker);
  fixture.insert({ msgId: "target-original", text: "用成员甲的头像", canonicalSegmentsJson: JSON.stringify([
    { type: "at", qq: BOT_QQ }, { type: "text", text: " 用" },
    { type: "at", qq: TARGET_QQ }, { type: "text", text: "的头像" },
  ]) });
  worker.start();
  await waitFor(() => handled.length === 1);
  fixture.insert({ msgId: "target-followup", text: "给成员乙的头像加顶帽子", canonicalSegmentsJson: JSON.stringify([
    { type: "at", qq: BOT_QQ }, { type: "text", text: " 给" },
    { type: "at", qq: "54322" }, { type: "text", text: "的头像加顶帽子" },
  ]) });
  await waitFor(() => handled.length === 2);
  const request = handled[1]?.options?.naturalImageRequest as { kind: string; request: { targetText: string; action: string; hasExplicitAvatarWord: boolean } };
  assert.equal(request.kind, "avatar_edit");
  assert.equal(request.request.targetText, `@${TARGET_QQ}`);
  assert.deepEqual(materializedMentions.at(-1), [TARGET_QQ, "54322"]);
  assert.deepEqual(resolveAvatarEditTarget({ request: request.request,
    requesterUserId: "20001", botUserId: BOT_QQ,
    verifiedMentionUserIds: materializedMentions.at(-1)!, members: [],
  }), { ok: false, code: "multiple_mentions" });
});

test("a bare real target-only mention completes a missing avatar target without model carryover", async t => {
  const fixture = createFixture("pending-avatar-real-mention-");
  t.after(() => fixture.dispose());
  const handled: Array<{ messageId: string; options: Record<string, unknown> | undefined }> = [];
  const bot = createChatBot({ handled });
  bot.getNaturalImageRequestForIntent = async (event, facts, action, details) => parseNaturalImageRequestForIntent({
    message: parseGroupMessage(event.message, BOT_QQ), ...facts,
    hasTrustedReply: facts.hasTrustedReply === true, replyIsGeneratedImage: facts.replyIsGeneratedImage === true,
  }, action, details);
  const worker = fixture.createWorker(bot, {
    async isConfigured() { return true; },
    async classify(input) {
      assert.equal(input.pending, undefined, "host recovery must bypass the model for the target-only follow-up");
      return { action: "avatar_edit", modelId: "intent", model: "intent",
        missingFields: ["target"] };
    },
  });
  fixture.setWorker(worker);
  fixture.insert({ msgId: "missing", text: "把头像做成太空人", canonicalSegmentsJson: botMentionSegments("把头像做成太空人") });
  worker.start();
  await waitFor(() => handled.length === 1);
  fixture.insert({ msgId: "target-only", text: `@${TARGET_QQ}`, canonicalSegmentsJson: JSON.stringify([
    { type: "at", qq: TARGET_QQ },
  ]) });
  await waitFor(() => handled.length === 2);
  const request = handled[1]?.options?.naturalImageRequest as { kind: string; request: { targetText: string } };
  assert.equal(request.kind, "avatar_edit");
  assert.equal(request.request.targetText, `@${TARGET_QQ}`);

  // Mentioning the bot again is allowed too, but must use the same host-only
  // narrow grammar rather than delegating the short reply to the classifier.
  fixture.insert({ msgId: "missing-again", text: "把头像做成飞行员", canonicalSegmentsJson: botMentionSegments("把头像做成飞行员") });
  await waitFor(() => handled.length === 3);
  fixture.insert({ msgId: "bot-and-target", text: `@${TARGET_QQ}`, canonicalSegmentsJson: JSON.stringify([
    { type: "at", qq: BOT_QQ }, { type: "at", qq: TARGET_QQ },
  ]) });
  await waitFor(() => handled.length === 4);
  const botAndTarget = handled[3]?.options?.naturalImageRequest as { kind: string; request: { targetText: string } };
  assert.equal(botAndTarget.kind, "avatar_edit");
  assert.equal(botAndTarget.request.targetText, `@${TARGET_QQ}`);
});

test("target-only avatar recovery accepts the clarification's concise self and member-avatar nouns", async t => {
  const fixture = createFixture("pending-avatar-natural-target-nouns-");
  t.after(() => fixture.dispose());
  const handled: Array<{ messageId: string; options: Record<string, unknown> | undefined }> = [];
  const bot = createChatBot({ handled });
  bot.getNaturalImageRequestForIntent = async (event, facts, action, details) => parseNaturalImageRequestForIntent({
    message: parseGroupMessage(event.message, BOT_QQ), ...facts,
    hasTrustedReply: facts.hasTrustedReply === true, replyIsGeneratedImage: facts.replyIsGeneratedImage === true,
  }, action, details);
  const worker = fixture.createWorker(bot, {
    async isConfigured() { return true; },
    async classify(input) {
      assert.equal(input.pending, undefined, "target-only recovery must not invoke the image classifier");
      return { action: "avatar_edit", missingFields: ["target"], modelId: "intent", model: "intent" };
    },
  });
  fixture.setWorker(worker);
  worker.start();

  fixture.insert({ msgId: "missing-self", text: "把头像做成太空人", canonicalSegmentsJson: botMentionSegments("把头像做成太空人") });
  await waitFor(() => handled.length === 1);
  fixture.insert({
    msgId: "self-avatar-noun",
    text: "自己的头像",
    canonicalSegmentsJson: JSON.stringify([{ type: "text", text: "自己的头像" }]),
  });
  await waitFor(() => handled.length === 2);
  const selfRequest = handled[1]?.options?.naturalImageRequest as { kind: string; request: { targetText: string } };
  assert.equal(selfRequest.kind, "avatar_edit");
  assert.equal(selfRequest.request.targetText, "我");

  fixture.insert({ msgId: "missing-member", text: "把头像做成飞行员", canonicalSegmentsJson: botMentionSegments("把头像做成飞行员") });
  await waitFor(() => handled.length === 3);
  fixture.insert({
    msgId: "member-avatar-noun",
    text: `@${TARGET_QQ}的头像`,
    canonicalSegmentsJson: JSON.stringify([{ type: "at", qq: TARGET_QQ }, { type: "text", text: "的头像" }]),
  });
  await waitFor(() => handled.length === 4);
  const memberRequest = handled[3]?.options?.naturalImageRequest as { kind: string; request: { targetText: string } };
  assert.equal(memberRequest.kind, "avatar_edit");
  assert.equal(memberRequest.request.targetText, `@${TARGET_QQ}`);
});

test("a target-only supplement keeps the image-only wait when the instruction is still missing", async t => {
  const fixture = createFixture("pending-avatar-image-only-instruction-");
  t.after(() => fixture.dispose());
  const handled: Array<{ messageId: string; options: Record<string, unknown> | undefined }> = [];
  const bot = createChatBot({ handled });
  bot.getNaturalImageRequestForIntent = async (event, facts, action, details) => parseNaturalImageRequestForIntent({
    message: parseGroupMessage(event.message, BOT_QQ),
    ...facts,
    hasTrustedReply: facts.hasTrustedReply === true,
    replyIsGeneratedImage: facts.replyIsGeneratedImage === true,
  }, action, details);
  const worker = fixture.createWorker(bot, {
    async isConfigured() { return true; },
    async classify(input) {
      assert.equal(input.pending, undefined, "the host target supplement must not call the image classifier");
      return { action: "avatar_edit", missingFields: ["target", "instruction"], modelId: "intent", model: "intent" };
    },
  });
  fixture.setWorker(worker);
  const first = fixture.insert({
    msgId: "missing-target-and-instruction",
    text: "把头像",
    canonicalSegmentsJson: botMentionSegments("把头像"),
  });
  worker.start();
  await waitFor(() => handled.length === 1);
  fixture.insert({
    msgId: "target-without-instruction",
    text: "自己的",
    canonicalSegmentsJson: JSON.stringify([{ type: "text", text: "自己的" }]),
  });
  await waitFor(() => handled.length === 2);
  assert.deepEqual(handled[1]?.options?.naturalImageRequest, {
    kind: "clarification",
    reason: "missing_edit_instruction",
  });
  const pending = fixture.db.db.prepare(
    "SELECT latest_source_row_id, status FROM image_pending_requests WHERE source_row_id = ?",
  ).get(first) as { latest_source_row_id: number; status: string } | undefined;
  assert.equal(pending?.status, "waiting");
  assert.equal(readRoute(fixture.db, pending!.latest_source_row_id).action, "avatar_edit");
});

test("target-only avatar recovery rejects foreign, expired, multiple, and prose-bearing supplements", async t => {
  const fixture = createFixture("pending-avatar-target-rejection-");
  t.after(() => fixture.dispose());
  const handled: Array<{ messageId: string; options: Record<string, unknown> | undefined }> = [];
  let classifierCalls = 0;
  const bot = createChatBot({ handled });
  bot.getNaturalImageRequestForIntent = async (event, facts, action, details) => parseNaturalImageRequestForIntent({
    message: parseGroupMessage(event.message, BOT_QQ), ...facts,
    hasTrustedReply: facts.hasTrustedReply === true,
    replyIsGeneratedImage: facts.replyIsGeneratedImage === true,
  }, action, details);
  const worker = fixture.createWorker(bot, {
    async isConfigured() { return true; },
    async classify() {
      classifierCalls += 1;
      return { action: "avatar_edit", missingFields: ["target"], modelId: "intent", model: "intent" };
    },
  });
  fixture.setWorker(worker);
  const original = fixture.insert({
    msgId: "missing-target",
    text: "把头像做成太空人",
    canonicalSegmentsJson: botMentionSegments("把头像做成太空人"),
  });
  worker.start();
  await waitFor(() => handled.length === 1);

  const rejectedRows = [
    fixture.insert({
      msgId: "extra-prose", text: `@${TARGET_QQ} 让它更可爱`,
      canonicalSegmentsJson: JSON.stringify([{ type: "at", qq: TARGET_QQ }, { type: "text", text: " 让它更可爱" }]),
    }),
    fixture.insert({
      msgId: "multiple-members", text: "两个成员",
      canonicalSegmentsJson: JSON.stringify([{ type: "at", qq: TARGET_QQ }, { type: "at", qq: "54322" }]),
    }),
    fixture.insert({
      msgId: "foreign-member", text: `@${TARGET_QQ}`, userId: "20002",
      canonicalSegmentsJson: JSON.stringify([{ type: "at", qq: TARGET_QQ }]),
    }),
  ];
  await waitFor(() => Number(fixture.db.db.prepare("SELECT watermark_id FROM consumers WHERE key = ?").get(fixture.consumerKey)?.watermark_id) >= rejectedRows.at(-1)!);
  for (const rowId of rejectedRows) {
    assert.equal(fixture.db.db.prepare("SELECT count(*) AS count FROM image_intent_routes WHERE source_row_id = ?").get(rowId)?.count, 0);
  }
  assert.equal(classifierCalls, 1, "rejected target-only fragments must not create another image route");

  fixture.db.db.prepare("UPDATE image_pending_requests SET expires_at = ? WHERE source_row_id = ?").run(Date.now() - 1, original);
  const expired = fixture.insert({
    msgId: "expired-target", text: `@${TARGET_QQ}`,
    canonicalSegmentsJson: JSON.stringify([{ type: "at", qq: TARGET_QQ }]),
  });
  await waitFor(() => Number(fixture.db.db.prepare("SELECT watermark_id FROM consumers WHERE key = ?").get(fixture.consumerKey)?.watermark_id) >= expired);
  assert.equal(fixture.db.db.prepare("SELECT count(*) AS count FROM image_intent_routes WHERE source_row_id = ?").get(expired)?.count, 0);
  assert.equal(classifierCalls, 1);
});

test("a target arriving during the clarification runs once and leaves no stale request wait", async t => {
  const fixture = createFixture("pending-avatar-request-intent-clear-");
  const handled: Array<{ messageId: string; options: Record<string, unknown> | undefined }> = [];
  const requestInputs: Array<{ pendingRequest?: { missingFields: string[] } }> = [];
  const bot = createChatBot({ handled });
  const clarificationMessageId = "8651";
  const targetMessageId = "8652";
  let finishClarification!: () => void;
  const clarificationGate = new Promise<void>(resolve => { finishClarification = resolve; });
  t.after(async () => {
    finishClarification();
    await fixture.dispose();
  });
  const handle = bot.handleGroupMessage.bind(bot);
  bot.handleGroupMessage = async (event, ...args) => {
    await handle(event, ...args);
    if (String(event.message_id) === clarificationMessageId) await clarificationGate;
  };
  bot.getNaturalImageRequestForIntent = async (event, facts, action, details) => parseNaturalImageRequestForIntent({
    message: parseGroupMessage(event.message, BOT_QQ),
    ...facts,
    hasTrustedReply: facts.hasTrustedReply === true,
    replyIsGeneratedImage: facts.replyIsGeneratedImage === true,
  }, action, details);
  const requestUnderstandingRouter: RequestUnderstandingRouter = {
    async isConfigured() { return true; },
    async classify(input) {
      requestInputs.push(input);
      return {
        action: "avatar_edit",
        relation: "new",
        sourceRowIds: [input.sourceRowId],
        missingFields: ["target"],
        modelId: "request-intent",
        model: "request-intent",
      };
    },
  };
  const worker = fixture.createWorker(bot, {
    async isConfigured() { return true; },
    async classify() { assert.fail("the host target continuation must avoid the image classifier"); },
  }, undefined, undefined, requestUnderstandingRouter);
  fixture.setWorker(worker);
  const initial = fixture.insert({
    msgId: clarificationMessageId,
    text: "把头像做成太空人",
    canonicalSegmentsJson: botMentionSegments("把头像做成太空人"),
  });
  worker.start();
  await waitFor(() => handled.length === 1);
  const requestIntents = new RequestIntentRepository(fixture.db);
  assert.equal(requestIntents.pending(GROUP_ID, "20001", Date.now())?.sourceRowId, initial);

  const target = fixture.insert({
    msgId: targetMessageId,
    text: `@${TARGET_QQ}`,
    canonicalSegmentsJson: JSON.stringify([{ type: "at", qq: TARGET_QQ }]),
  });
  const independent = fixture.insert({
    msgId: "independent-while-clarifying",
    groupId: "67891",
    text: "群里闲聊",
    canonicalSegmentsJson: JSON.stringify([{ type: "text", text: "群里闲聊" }]),
  });
  try {
    await waitFor(() => fixture.db.isConsumerMessageCompleted(fixture.consumerKey, independent));
    assert.equal(fixture.db.isConsumerMessageCompleted(fixture.consumerKey, initial), false);
    assert.equal(fixture.db.db.prepare("SELECT 1 FROM image_intent_routes WHERE source_row_id=?").get(target), undefined);
  } finally {
    finishClarification();
  }
  await waitFor(() => Number(fixture.db.db.prepare("SELECT watermark_id FROM consumers WHERE key = ?").get(fixture.consumerKey)?.watermark_id) >= target);
  const targetReplies = handled.filter(item => item.messageId === targetMessageId);
  assert.equal(targetReplies.length, 1);
  assert.equal(asRecord(targetReplies[0]?.options?.naturalImageRequest)?.kind, "avatar_edit");
  assert.equal(requestIntents.pending(GROUP_ID, "20001", Date.now()), undefined);

  const ordinary = fixture.insert({
    msgId: "ordinary-after-target",
    text: "随便聊聊",
    canonicalSegmentsJson: JSON.stringify([{ type: "text", text: "随便聊聊" }]),
  });
  await waitFor(() => Number(fixture.db.db.prepare("SELECT watermark_id FROM consumers WHERE key = ?").get(fixture.consumerKey)?.watermark_id) >= ordinary);
  assert.equal(requestInputs.length, 1, "a completed target must not revive the old request understanding wait");
});

test("host avatar-target completion advances a remaining instruction wait", async t => {
  const fixture = createFixture("pending-avatar-request-intent-advance-");
  t.after(() => fixture.dispose());
  const handled: Array<{ messageId: string; options: Record<string, unknown> | undefined }> = [];
  const requestInputs: Array<{ pendingRequest?: { missingFields: string[] } }> = [];
  const bot = createChatBot({ handled });
  bot.getNaturalImageRequestForIntent = async (event, facts, action, details) => parseNaturalImageRequestForIntent({
    message: parseGroupMessage(event.message, BOT_QQ),
    ...facts,
    hasTrustedReply: facts.hasTrustedReply === true,
    replyIsGeneratedImage: facts.replyIsGeneratedImage === true,
  }, action, details);
  const requestUnderstandingRouter: RequestUnderstandingRouter = {
    async isConfigured() { return true; },
    async classify(input) {
      requestInputs.push(input);
      const pending = input.pendingRequest;
      return {
        action: "avatar_edit",
        relation: pending ? "supplement" : "new",
        sourceRowIds: pending ? [...pending.sourceRowIds, input.sourceRowId] : [input.sourceRowId],
        missingFields: pending ? [] : ["target", "instruction"],
        ...(pending ? { continuesPending: true } : {}),
        modelId: "request-intent",
        model: "request-intent",
      };
    },
  };
  const worker = fixture.createWorker(bot, {
    async isConfigured() { return true; },
    async classify() { assert.fail("the host target continuation must not invoke the image classifier"); },
  }, undefined, undefined, requestUnderstandingRouter);
  fixture.setWorker(worker);
  const initial = fixture.insert({
    msgId: "request-intent-missing-target-and-instruction",
    text: "把头像做成太空人",
    canonicalSegmentsJson: botMentionSegments("把头像做成太空人"),
  });
  worker.start();
  await waitFor(() => handled.length === 1);
  const requestIntents = new RequestIntentRepository(fixture.db);
  assert.equal(requestIntents.pending(GROUP_ID, "20001", Date.now())?.sourceRowId, initial);

  const target = fixture.insert({
    msgId: "request-intent-self-target",
    text: "自己的",
    canonicalSegmentsJson: JSON.stringify([{ type: "text", text: "自己的" }]),
  });
  await waitFor(() => handled.length === 2);
  const advanced = requestIntents.pending(GROUP_ID, "20001", Date.now());
  assert.equal(advanced?.sourceRowId, target);
  assert.deepEqual(advanced?.result.missingFields, ["instruction"]);

  fixture.insert({
    msgId: "request-intent-instruction",
    text: "戴一顶帽子",
    canonicalSegmentsJson: JSON.stringify([{ type: "text", text: "戴一顶帽子" }]),
  });
  await waitFor(() => handled.length === 3);
  assert.equal(requestInputs.length, 2);
  assert.deepEqual(requestInputs[1]?.pendingRequest?.missingFields, ["instruction"]);
  assert.equal(requestIntents.pending(GROUP_ID, "20001", Date.now()), undefined);
});

test("image permission preflight prevents classifier and legacy rule fallback", async t => {
  const fixture = createFixture("intent-denied-");
  t.after(() => fixture.dispose());
  const handled: Array<{ messageId: string; options: Record<string, unknown> | undefined }> = [];
  const bot = createChatBot({ handled, onLegacyNatural() { assert.fail("legacy parser"); } });
  bot.canRouteNaturalImageRequest = async () => false;
  const worker = fixture.createWorker(bot, { async isConfigured() { assert.fail("configuration check"); }, async classify() { assert.fail("classifier"); } });
  fixture.setWorker(worker);
  fixture.insert({ msgId: "denied", text: "生成一张山景", canonicalSegmentsJson: botMentionSegments("生成一张山景") });
  worker.start();
  await waitFor(() => Number(fixture.db.db.prepare("SELECT watermark_id FROM consumers WHERE key = ?").get(fixture.consumerKey)?.watermark_id) > 0);
  assert.equal(fixture.db.db.prepare("SELECT count(*) AS count FROM image_intent_routes").get()?.count, 0);
});

function createFixture(prefix: string): {
  db: ReturnType<typeof openSharedDb>;
  createWorker: (
    bot: BotApplication,
    imageIntentRouter: ImageIntentRouter,
    consumerKeyOverride?: string,
    imageIntentRouteLeaseMs?: number,
    requestUnderstandingRouter?: RequestUnderstandingRouter,
  ) => WorkerApp;
  dispose: () => Promise<void>;
  insert: (input: {
    msgId: string;
    text: string;
    canonicalSegmentsJson: string;
    userId?: string;
    groupId?: string;
    createdAt?: number;
  }) => number;
  setWorker: (worker: WorkerApp) => void;
  consumerKey: string;
} {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), prefix));
  const db = openSharedDb(dataDir);
  const consumerKey = `${prefix}${Math.random().toString(36).slice(2)}`;
  let worker: WorkerApp | undefined;
  return {
    db,
    consumerKey,
    createWorker: (bot, imageIntentRouter, consumerKeyOverride, imageIntentRouteLeaseMs, requestUnderstandingRouter) => new WorkerApp({
      dataDir,
      sharedDb: db,
      botApp: bot,
      consumerKey: consumerKeyOverride ?? consumerKey,
      isBlacklistedUser: async () => false,
      imageIntentRouter,
      imageIntentRouteLeaseMs,
      requestUnderstandingRouter,
    }),
    setWorker: (value) => { worker = value; },
    dispose: async () => {
      await worker?.stop();
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
    insert: ({ msgId, text, canonicalSegmentsJson, userId = "20001", groupId = GROUP_ID, createdAt = Date.now() }) => db.insertMessage({
      groupId,
      userId,
      selfId: BOT_QQ,
      msgId,
      msgTime: createdAt,
      text,
      imagesJson: "[]",
      canonicalSegmentsJson,
      hasAtBot: true,
      isBotMsg: false,
      createdAt,
    }),
  };
}

function createChatBot(input: {
  handled: Array<{ messageId: string; options: Record<string, unknown> | undefined }>;
  onLegacyNatural?: () => void;
  onMaterialize?: () => void;
}): BotApplication {
  return {
    getBotQq: () => BOT_QQ,
    async isGroupMuted() { return false; },
    async getBtCommand() { return undefined; },
    async getHtmlPreviewRequest() { return undefined; },
    async isImageGenerationCommand() { return false; },
    async isSystemCommand() { return false; },
    async requestUnderstandingPolicy() { return { allowed: true, includeRecent: true, excludedUserIds: [] }; },
    async isNaturalImageRoutingEnabled() { return true; },
    async getNaturalImageRequest() {
      input.onLegacyNatural?.();
      return { kind: "generate", prompt: "legacy parser must not run" };
    },
    async getNaturalImageRequestForIntent() {
      input.onMaterialize?.();
      return { kind: "generate", prompt: "unexpected" };
    },
    async getParticipationDecision() {
      return ignoredParticipation();
    },
    async handleGroupMessage(event: NapcatGroupMessageEvent, _signal?: AbortSignal, _route?: unknown, options?: unknown) {
      input.handled.push({ messageId: String(event.message_id), options: asRecord(options) });
    },
  } as unknown as BotApplication;
}

function ignoredParticipation() {
  return { action: "ignore", reason: "no_trigger", score: 0, policyVersion: "test", signals: {} };
}

function botMentionSegments(text: string): string {
  return JSON.stringify([
    { type: "at", qq: BOT_QQ },
    { type: "text", text: ` ${text}` },
  ]);
}

function readRoute(db: ReturnType<typeof openSharedDb>, sourceRowId: number): {
  status: string;
  action: string | null;
  model_id: string | null;
  model: string | null;
  error_code: string | null;
} {
  const route = db.db.prepare(
    `SELECT status, action, model_id, model, error_code
       FROM image_intent_routes
      WHERE source_row_id = ?`,
  ).get(sourceRowId) as {
    status: string;
    action: string | null;
    model_id: string | null;
    model: string | null;
    error_code: string | null;
  } | undefined;
  assert.ok(route, "a trusted route must have a durable intent ledger row");
  return {
    status: route.status,
    action: route.action,
    model_id: route.model_id,
    model: route.model,
    error_code: route.error_code,
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail("condition was not met within timeout");
}
