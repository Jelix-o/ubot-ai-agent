import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { AiHealthStatus, AiReply, SkillDefinition, SystemModelConfig } from "../types.js";
import { AiService as OpenAiService, ImageIntentClassificationError } from "./ai-service.js";
import { ConfiguredAiService, ConfiguredModelUnavailableError, type RuntimeAiService } from "./configured-ai-service.js";
import { ImageIntentRouterError, type ImageIntentRouterInput } from "./image-intent-router-plugin.js";
import { SystemSettingsStore } from "./system-settings-store.js";
import { X_POST_TRANSLATION_MODEL_ID } from "./x-post-relay.js";

class FakeRuntimeAiService implements RuntimeAiService {
  healthCalls = 0;
  replyCalls = 0;
  summaryCalls = 0;
  staticHtmlCalls = 0;
  imageIntentCalls = 0;
  translationCalls = 0;

  constructor(
    private readonly health: AiHealthStatus,
    private readonly reply?: AiReply,
  ) {}

  async checkHealth(): Promise<AiHealthStatus> {
    this.healthCalls += 1;
    return this.health;
  }

  async generateReply(): ReturnType<RuntimeAiService["generateReply"]> {
    this.replyCalls += 1;
    if (!this.reply) throw new Error("not implemented");
    return this.reply;
  }

  async generateStaticHtml(): ReturnType<RuntimeAiService["generateStaticHtml"]> {
    this.staticHtmlCalls += 1;
    return {
      text: '{"title":"Demo","html":"<!doctype html><title>Demo</title>"}',
      model: this.health.model,
    };
  }

  async evaluateReplyDesire(): ReturnType<RuntimeAiService["evaluateReplyDesire"]> {
    throw new Error("not implemented");
  }

  async evaluateControlledMention(): ReturnType<RuntimeAiService["evaluateControlledMention"]> {
    throw new Error("not implemented");
  }

  async generateDailyReportInsights(): ReturnType<RuntimeAiService["generateDailyReportInsights"]> {
    throw new Error("not implemented");
  }

  async generateBroadcastQuip(): ReturnType<RuntimeAiService["generateBroadcastQuip"]> {
    throw new Error("not implemented");
  }

  async generateScheduledReminderText(): ReturnType<RuntimeAiService["generateScheduledReminderText"]> {
    throw new Error("not implemented");
  }

  async generateChatPeriodSummary(): ReturnType<RuntimeAiService["generateChatPeriodSummary"]> {
    this.summaryCalls += 1;
    return "summary";
  }

  async translatePublicPost(): Promise<string> {
    this.translationCalls += 1;
    return "译文";
  }

  async classifyImageIntent(_input: ImageIntentRouterInput) {
    this.imageIntentCalls += 1;
    return { action: "chat" as const, model: this.health.model };
  }
}

test("history analysis honors configured budget and maps xhigh to DS max only for synthesis", async () => {
  const requests: any[] = [];
  const service = new OpenAiService("https://example.test", "test", "deepseek-flash", {
    async create(body: any) {
      requests.push(body);
      return { choices: [{ message: { content: "ok" } }] };
    },
  } as never, { maxCompletionTokens: 65536, reasoningEffort: "xhigh" });
  for (const mode of ["history_final", "history_scan", "quote_selection"]) {
    await service.answerChatHistory(JSON.stringify({mode, lines: []}), new AbortController().signal);
  }
  assert.deepEqual(requests.map(r => [r.max_tokens, r.reasoning_effort, r.thinking.type]), [
    [65536, "max", "enabled"], [512, undefined, "disabled"], [512, undefined, "disabled"],
  ]);
});

test("explicit history: only DS receives evidence with high thinking, no retries or fallback", async t => {
  const store = await createSettingsStore(t);
  const fallback = new FakeRuntimeAiService(makeHealth("fallback", "https://fallback.example/v1"));
  const models = ["default", "ds"].map(id => model({ id, model: id }));
  await store.update({ models, selectedModelIds: { reply: "default" } });
  const calls: string[] = [];
  const service = new ConfiguredAiService(fallback, store, "reply", selected =>
    new OpenAiService(selected.baseUrl, "test", selected.model, {
      async create(body: any, options: any) {
        calls.push(body.model);
        assert.equal(body.messages[1].content, "evidence");
        assert.deepEqual(body.thinking, { type: "enabled" });
        assert.equal(body.reasoning_effort, "high");
        assert.equal(options.timeout, 90000);
        assert.equal(options.maxRetries, 0);
        assert.equal(body.tools, undefined);
        return { choices: [{ message: { content: "答案" } }] };
      },
    } as never), "ds", undefined, true);
  const call = () => service.answerChatHistory("evidence", new AbortController().signal);
  assert.equal(await call(), "答案");
  await store.update({ models: [models[0]!] });
  await assert.rejects(call, ConfiguredModelUnavailableError);
  assert.deepEqual(calls, ["ds"]);
  assert.equal((await store.get()).selectedModelIds.reply, "default");
  assert.equal(fallback.replyCalls, 0);
});

test("ConfiguredAiService uses the selected reply model", async (t) => {
  const store = await createSettingsStore(t);
  const fallback = new FakeRuntimeAiService(makeHealth("fallback", "https://fallback.example/v1"));
  const created: string[] = [];

  await store.update({
    models: [
      model({
        id: "reply-a",
        model: "reply-a-model",
      }),
      model({
        id: "reply-b",
        model: "reply-b-model",
      }),
    ],
    selectedModelIds: { reply: "reply-b" },
  });

  const service = new ConfiguredAiService(fallback, store, "reply", (configured) => {
    created.push(configured.model);
    return new FakeRuntimeAiService(makeHealth(configured.model, configured.baseUrl), {
      text: "configured reply",
      model: configured.model,
      skillId: "huixian",
    });
  });

  const reply = await service.generateReply({
    skill: testSkill,
    history: [],
    userInput: "hello",
  });

  assert.equal(reply.model, "reply-b-model");
  assert.deepEqual(created, ["reply-b-model"]);
  assert.equal(fallback.replyCalls, 0);
});

test("ConfiguredAiService binds image routing to the selected tool-capable image_intent model", async (t) => {
  const store = await createSettingsStore(t);
  const fallback = new FakeRuntimeAiService(makeHealth("fallback", "https://fallback.example/v1"));
  const created: string[] = [];
  await store.update({
    models: [
      model({ id: "reply", model: "reply-model" }),
      {
        ...model({ id: "intent", model: "dafeiyu-small", purpose: "image_intent" }),
        capabilities: { toolCalling: true },
      },
    ],
    selectedModelIds: { image_intent: "intent" },
  });

  const service = new ConfiguredAiService(fallback, store, "reply", (configured) => {
    created.push(`${configured.purpose}:${configured.model}`);
    return new FakeRuntimeAiService(makeHealth(configured.model, configured.baseUrl));
  });
  assert.equal(await service.isImageIntentConfigured(), true);
  assert.deepEqual(await service.classifyImageIntent({
    sanitizedText: "帮我画一张海报",
    facts: { hasTrustedBotMention: true, hasTrustedReply: false, replyIsGeneratedImage: false, attachmentCount: 0 },
  }), {
    action: "chat",
    modelId: "intent",
    model: "dafeiyu-small",
  });
  assert.deepEqual(created, ["image_intent:dafeiyu-small"]);
  assert.equal(fallback.imageIntentCalls, 0);
});

test("ConfiguredAiService does not fall back to a reply model for an unavailable image router", async (t) => {
  const store = await createSettingsStore(t);
  const fallback = new FakeRuntimeAiService(makeHealth("fallback", "https://fallback.example/v1"));
  await store.update({
    models: [model({ id: "reply", model: "reply-model" })],
    selectedModelIds: { image_intent: "" },
  });
  const service = new ConfiguredAiService(fallback, store, "reply");

  assert.equal(await service.isImageIntentConfigured(), false);
  await assert.rejects(
    service.classifyImageIntent({
      sanitizedText: "生成一张海报",
      facts: { hasTrustedBotMention: true, hasTrustedReply: false, replyIsGeneratedImage: false, attachmentCount: 0 },
    }),
    (error: unknown) => error instanceof ImageIntentRouterError && error.code === "unavailable",
  );
  assert.equal(fallback.imageIntentCalls, 0);
});

test("ConfiguredAiService retains selected router model metadata for a safe classifier failure", async (t) => {
  const store = await createSettingsStore(t);
  const fallback = new FakeRuntimeAiService(makeHealth("fallback", "https://fallback.example/v1"));
  await store.update({
    models: [{
      ...model({ id: "intent", model: "dafeiyu-small", purpose: "image_intent" }),
      capabilities: { toolCalling: true },
    }],
    selectedModelIds: { image_intent: "intent" },
  });
  const failingService = new FakeRuntimeAiService(makeHealth("dafeiyu-small", "https://intent.example/v1"));
  failingService.classifyImageIntent = async () => {
    throw new ImageIntentClassificationError("invalid_response");
  };
  const service = new ConfiguredAiService(fallback, store, "reply", () => failingService);

  await assert.rejects(
    service.classifyImageIntent({
      sanitizedText: "将我头像美化一下",
      facts: { hasTrustedBotMention: true, hasTrustedReply: false, replyIsGeneratedImage: false, attachmentCount: 0 },
    }),
    (error: unknown) => error instanceof ImageIntentRouterError &&
      error.code === "invalid_response" &&
      error.modelId === "intent" &&
      error.model === "dafeiyu-small",
  );
});

test("ConfiguredAiService falls back when no usable selected model remains", async (t) => {
  const store = await createSettingsStore(t);
  const fallback = new FakeRuntimeAiService(makeHealth("fallback", "https://fallback.example/v1"), {
    text: "fallback",
    model: "fallback",
    skillId: "huixian",
  });
  let factoryCalls = 0;

  await store.update({
    models: [model({
      id: "reply-disabled",
      model: "disabled-model",
      enabled: false,
    })],

  });

  const service = new ConfiguredAiService(fallback, store, "reply", () => {
    factoryCalls += 1;
    return fallback;
  });
  const reply = await service.generateReply({
    skill: testSkill,
    history: [],
    userInput: "hello",
  });

  assert.equal(reply.model, "fallback");
  assert.equal(factoryCalls, 0);
  assert.equal(fallback.replyCalls, 1);
});

test("explicitly unconfigured summary never falls back to a reply or environment model", async (t) => {
  const store = await createSettingsStore(t);
  await store.update({ models: [model({ id: "reply", model: "reply-model" })], selectedModelIds: { summary: "" } });
  const fallback = new FakeRuntimeAiService(makeHealth("fallback", "https://fallback.example/v1"));
  let factoryCalls = 0;
  const service = new ConfiguredAiService(fallback, store, "summary", () => { factoryCalls++; return fallback; });
  await assert.rejects(service.checkHealth(), /model_not_configured/);
  assert.equal(factoryCalls, 0);
  assert.equal(fallback.healthCalls, 0);
});

test("ConfiguredAiService reuses a provider until its persisted model changes", async (t) => {
  const store = await createSettingsStore(t);
  const fallback = new FakeRuntimeAiService(makeHealth("fallback", "https://fallback.example/v1"));
  let factoryCalls = 0;

  await store.update({
    models: [model({
      id: "reply",
      model: "reply-v1",
    })],
  });
  const service = new ConfiguredAiService(fallback, store, "reply", (configured) => {
    factoryCalls += 1;
    return new FakeRuntimeAiService(makeHealth(configured.model, configured.baseUrl));
  });

  assert.equal((await service.checkHealth()).model, "reply-v1");
  assert.equal((await service.checkHealth()).model, "reply-v1");
  assert.equal(factoryCalls, 1);

  await store.update({
    models: [model({
      id: "reply",
      model: "reply-v2",
    })],
  });

  assert.equal((await service.checkHealth()).model, "reply-v2");
  assert.equal(factoryCalls, 2);
});

test("ConfiguredAiService routes retained report summaries to the summary provider", async (t) => {
  const store = await createSettingsStore(t);
  const fallback = new FakeRuntimeAiService(makeHealth("fallback", "https://fallback.example/v1"));
  const created: string[] = [];

  await store.update({
    models: [
      model({
        id: "reply",
        model: "reply-model",
      }),
      model({
        id: "summary",
        model: "summary-model",
        purpose: "summary",
      }),
    ],
  });

  const service = new ConfiguredAiService(fallback, store, "reply", (configured) => {
    created.push(`${configured.purpose}:${configured.model}`);
    return new FakeRuntimeAiService(makeHealth(configured.model, configured.baseUrl));
  });
  const summary = await service.generateChatPeriodSummary({
    dateLabel: "2026-06-04",
    periodLabel: "全天",
    rangeLabel: "00:00-23:59",
    totalMessages: 0,
    participantCount: 0,
    topUsers: [],
    sampleMessages: [],
  });

  assert.equal(summary, "summary");
  assert.deepEqual(created, ["summary:summary-model"]);
});

test("ConfiguredAiService routes static HTML generation to the selected reply model", async (t) => {
  const store = await createSettingsStore(t);
  const fallback = new FakeRuntimeAiService(makeHealth("fallback", "https://fallback.example/v1"));
  const created: string[] = [];

  await store.update({
    models: [
      model({ id: "reply", model: "reply-model" }),
      model({ id: "summary", model: "summary-model", purpose: "summary" }),
    ],
    selectedModelIds: { reply: "reply", summary: "summary" },
  });

  const service = new ConfiguredAiService(fallback, store, "reply", (configured) => {
    created.push(`${configured.purpose}:${configured.model}`);
    return new FakeRuntimeAiService(makeHealth(configured.model, configured.baseUrl));
  });

  const generated = await service.generateStaticHtml({ request: "做一个待办清单" });

  assert.equal(generated.model, "reply-model");
  assert.match(generated.text, /\"html\"/);
  assert.deepEqual(created, ["reply:reply-model"]);
});

test("strict selected model binding never falls back to another reply model", async (t) => {
  const store = await createSettingsStore(t);
  const fallback = new FakeRuntimeAiService(makeHealth("fallback", "https://fallback.example/v1"));
  await store.update({
    models: [model({ id: "reply", model: "reply-model" })],
    selectedModelIds: { reply: "reply" },
  });
  const service = new ConfiguredAiService(fallback, store, "reply", undefined, "ds", undefined, true);

  await assert.rejects(
    service.generateStaticHtml({ request: "做一个待办清单" }),
    (error: unknown) => error instanceof ConfiguredModelUnavailableError && error.message === "configured_model_unavailable:ds",
  );
  assert.equal(fallback.staticHtmlCalls, 0);
});

test("strict X post translation uses DS even when other reply and summary models are selected", async (t) => {
  const store = await createSettingsStore(t);
  const fallback = new FakeRuntimeAiService(makeHealth("fallback", "https://fallback.example/v1"));
  const created: string[] = [];
  await store.update({
    models: [
      model({ id: "reply", model: "reply-model" }),
      model({ id: "summary", model: "summary-model", purpose: "summary" }),
      model({ id: X_POST_TRANSLATION_MODEL_ID, model: "deepseek-flash" }),
    ],
    selectedModelIds: { reply: "reply", summary: "summary" },
  });
  const service = new ConfiguredAiService(fallback, store, "reply", configured => {
    created.push(`${configured.id}:${configured.purpose}:${configured.model}`);
    return new FakeRuntimeAiService(makeHealth(configured.model, configured.baseUrl));
  }, X_POST_TRANSLATION_MODEL_ID, undefined, true);

  assert.equal(await service.translatePublicPost("仅翻译公开帖正文", "Hello", AbortSignal.timeout(1_000)), "译文");
  assert.deepEqual(created, ["ds:reply:deepseek-flash"]);
  assert.equal(fallback.translationCalls, 0);
});

test("strict X post translation does not fall back when DS is unavailable", async (t) => {
  const store = await createSettingsStore(t);
  const fallback = new FakeRuntimeAiService(makeHealth("fallback", "https://fallback.example/v1"));
  let factoryCalls = 0;
  await store.update({
    models: [
      model({ id: "reply", model: "reply-model" }),
      model({ id: "summary", model: "summary-model", purpose: "summary" }),
    ],
    selectedModelIds: { reply: "reply", summary: "summary" },
  });
  const service = new ConfiguredAiService(fallback, store, "reply", () => {
    factoryCalls += 1;
    return fallback;
  }, X_POST_TRANSLATION_MODEL_ID, undefined, true);

  await assert.rejects(
    service.translatePublicPost("仅翻译公开帖正文", "Hello", AbortSignal.timeout(1_000)),
    (error: unknown) => error instanceof ConfiguredModelUnavailableError && error.message === "configured_model_unavailable:ds",
  );
  assert.equal(factoryCalls, 0);
  assert.equal(fallback.translationCalls, 0);
});

test("strict X post translation does not fall back when the DS provider cannot be constructed", async (t) => {
  const store = await createSettingsStore(t);
  const fallback = new FakeRuntimeAiService(makeHealth("fallback", "https://fallback.example/v1"));
  await store.update({
    models: [
      model({ id: X_POST_TRANSLATION_MODEL_ID, model: "deepseek-flash" }),
      model({ id: "reply", model: "reply-model" }),
    ],
    selectedModelIds: { reply: "reply" },
  });
  const service = new ConfiguredAiService(fallback, store, "reply", () => {
    throw new Error("ds_provider_unavailable");
  }, X_POST_TRANSLATION_MODEL_ID, undefined, true);

  await assert.rejects(
    service.translatePublicPost("仅翻译公开帖正文", "Hello", AbortSignal.timeout(1_000)),
    /ds_provider_unavailable/,
  );
  assert.equal(fallback.translationCalls, 0);
});

test("image intent may bind an existing reply model with independent request settings and no fallback", async t => {
  const store = await createSettingsStore(t);
  await store.update({
    models: [{ ...model({ id: "ds", model: "deepseek-flash" }), capabilities: { toolCalling: true }, maxCompletionTokens: 8192 }],
    selectedModelIds: { reply: "ds", image_intent: "ds" },
    imageIntentRouting: { enabled: true, requestProfile: "deepseek", timeoutMs: 5000, maxCompletionTokens: 128 },
  });
  const fake = new FakeRuntimeAiService(makeHealth("deepseek-flash", "https://configured.example/v1"));
  let received: unknown;
  const service = new ConfiguredAiService(fake, store, "image_intent", (config, _policy, routing) => {
    assert.equal(config.maxCompletionTokens, 8192);
    received = routing;
    return fake;
  });
  assert.equal(await service.isImageIntentConfigured(), true);
  assert.deepEqual(received, { enabled: true, requestProfile: "deepseek", timeoutMs: 5000, maxCompletionTokens: 128, fallbackModelIds: ["gpt"], totalTimeoutMs: 8000 });
  assert.equal((await store.get()).selectedModelIds.image_intent, "ds");
  await store.update({ imageIntentRouting: { enabled: false, requestProfile: "deepseek", timeoutMs: 5000, maxCompletionTokens: 128 } });
  assert.equal(await service.isImageIntentConfigured(), false);
});

test("request intent uses DS then GPT with independent small budgets and never changes reply settings", async t => {
  const store = await createSettingsStore(t);
  await store.update({ models: ["ds", "gpt"].map(id => ({ ...model({ id, model: id }), capabilities: { toolCalling: true }, maxCompletionTokens: 8192 })), selectedModelIds: { reply: "gpt" } });
  await store.ensureRequestIntentDefaults();
  const settings = await store.get();
  assert.equal(settings.selectedModelIds.image_intent, "ds");
  assert.deepEqual(settings.imageIntentRouting?.fallbackModelIds, ["gpt"]);
  const attempts: string[] = [];
  const fallback = new FakeRuntimeAiService(makeHealth("fallback", "https://fallback.example/v1"));
  const service = new ConfiguredAiService(fallback, store, "image_intent", (configured, _policy, routing) => Object.assign(new FakeRuntimeAiService(makeHealth(configured.model, configured.baseUrl)), {
    async classifyRequest(input: import("./request-understanding.js").RequestUnderstandingInput, signal?: AbortSignal) {
      attempts.push(configured.id);
      assert.equal(configured.maxCompletionTokens, 8192);
      assert.equal(routing?.timeoutMs, 4000);
      assert.equal(routing?.maxCompletionTokens, 512);
      assert.ok(signal);
      assert.equal(routing?.requestProfile, configured.id === "ds" ? "deepseek" : "openai");
      if (configured.id === "ds") throw new Error("request_intent_invalid_response");
      return { action: "generate" as const, relation: "new" as const, sourceRowIds: [input.sourceRowId], missingFields: [], modelId: configured.id, model: configured.model };
    },
  }));
  const input = { sourceRowId: 1, candidates: [], sanitizedText: "画一只猫", facts: { hasTrustedBotMention: true, hasTrustedReply: false, replyIsGeneratedImage: false, attachmentCount: 0 } };
  assert.equal(await service.isRequestIntentConfigured(), true);
  assert.equal((await service.classifyRequest(input)).fallbackUsed, true);
  assert.deepEqual(attempts, ["ds", "gpt"]);
  assert.equal((await store.get()).selectedModelIds.reply, "gpt");
  await store.update({ imageIntentRouting: { ...settings.imageIntentRouting!, enabled: false } });
  await assert.rejects(service.classifyRequest(input), /disabled/);
  assert.equal(attempts.length, 2);
});

test("request intent falls back when a valid-looking answer omits an ambiguous opinion anchor", async t => {
  const store = await createSettingsStore(t);
  await store.update({ models: ["ds", "gpt"].map(id => ({ ...model({ id, model: id }), capabilities: { toolCalling: true } })) });
  await store.ensureRequestIntentDefaults();
  const attempts: string[] = [];
  const fallback = new FakeRuntimeAiService(makeHealth("chat", "https://fallback.example/v1"));
  const service = new ConfiguredAiService(fallback, store, "image_intent", (configured, _policy, routing) => new OpenAiService(
    configured.baseUrl, "test-key", configured.model, { async create() {
      attempts.push(configured.id);
      const decision = configured.id === "ds"
        ? { action: "chat", relation: "new", sourceRowIds: [5], missingFields: [] }
        : { action: "chat", relation: "follow_up", sourceRowIds: [3, 5], opinionAnchorRowId: 3, missingFields: [] };
      return { model: configured.model, choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: [{ type: "function", function: { name: "route_request", arguments: JSON.stringify(decision) } }] } }] };
    } } as never, { imageIntentRouting: routing, providerCapabilities: { toolCalling: true } },
  ));
  const result = await service.classifyRequest({
    sourceRowId: 5, sanitizedText: "我上面说的对吗",
    candidates: [{ id: 1, text: "第一个观点", attachmentCount: 0 }, { id: 3, text: "第二个观点", attachmentCount: 0 }],
    facts: { hasTrustedBotMention: true, hasTrustedReply: false, replyIsGeneratedImage: false, attachmentCount: 0 },
  });
  assert.deepEqual(attempts, ["ds", "gpt"]);
  assert.equal(result.fallbackUsed, true);
  assert.equal(result.opinionAnchorRowId, 3);
  assert.equal(result.action, "chat");
});

test("startup keeps an explicit judge selection and a disabled router", async t => {
  const store = await createSettingsStore(t);
  await store.update({ models: [{ ...model({ id: "custom", model: "custom" }), capabilities: { toolCalling: true } }], selectedModelIds: { image_intent: "custom" }, imageIntentRouting: { enabled: true, requestProfile: "openai", timeoutMs: 3000, maxCompletionTokens: 256, fallbackModelIds: [], totalTimeoutMs: 6000 } });
  const before = await store.get();
  await store.ensureRequestIntentDefaults();
  assert.deepEqual(await store.get(), before);
  await store.update({ selectedModelIds: {}, imageIntentRouting: { ...before.imageIntentRouting!, enabled: false } });
  await store.ensureRequestIntentDefaults();
  assert.equal((await store.get()).selectedModelIds.image_intent, undefined);
});

test("request judge exhaustion and caller cancellation never fall through to the chat model", async t => {
  const store = await createSettingsStore(t);
  await store.update({ models: ["ds", "gpt"].map(id => ({ ...model({ id, model: id }), capabilities: { toolCalling: true } })), selectedModelIds: { reply: "gpt" } });
  await store.ensureRequestIntentDefaults();
  const calls: string[] = [];
  const fallback = new FakeRuntimeAiService(makeHealth("chat", "https://fallback.example/v1"));
  const service = new ConfiguredAiService(fallback, store, "image_intent", configured => Object.assign(new FakeRuntimeAiService(makeHealth(configured.model, configured.baseUrl)), {
    async classifyRequest() { calls.push(configured.id); throw new Error("judge-unavailable"); },
  }));
  const input = { sourceRowId: 1, candidates: [], sanitizedText: "帮我查一下", facts: { hasTrustedBotMention: true, hasTrustedReply: false, replyIsGeneratedImage: false, attachmentCount: 0 } };
  await assert.rejects(service.classifyRequest(input), /judge-unavailable/);
  assert.deepEqual(calls, ["ds", "gpt"]);
  const controller = new AbortController(); controller.abort(new Error("caller-cancelled"));
  await assert.rejects(service.classifyRequest(input, controller.signal), /caller-cancelled/);
  assert.equal(calls.length, 2);
});

async function createSettingsStore(t: test.TestContext): Promise<SystemSettingsStore> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "configured-ai-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return new SystemSettingsStore(path.join(dir, "system-settings.json"));
}

function model(input: {
  id: string;
  model: string;
  purpose?: SystemModelConfig["purpose"];
  enabled?: boolean;
}): Partial<SystemModelConfig> & { apiKey?: string } {
  return {
    id: input.id,
    name: input.id,
    shortName: input.id,
    baseUrl: "https://configured.example/v1",
    model: input.model,
    purpose: input.purpose ?? "reply",
    enabled: input.enabled ?? true,
    apiKey: "configured-key",
  };
}

const testSkill: SkillDefinition = {
  id: "huixian",
  name: "会仙",
  systemPrompt: "You are Huixian.",
  styleRules: [],
  knowledge: [],
  temperature: 0.7,
  maxContextTurns: 12,
};

function makeHealth(model: string, baseUrl: string): AiHealthStatus {
  return {
    ok: true,
    detail: "ok",
    model,
    baseUrl,
    checkedAt: "2026-06-04T00:00:00.000Z",
    latencyMs: 1,
    cached: false,
  };
}
