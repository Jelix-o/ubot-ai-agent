import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SharedDb, type OutboxRow } from "../shared/sqlite.js";
import { deliverOutboxRow, markOutboxDeliveryFailed } from "../index-ingress.js";
import { V3StateRepository } from "./v3-state-repository.js";
import { ReminderInteractionService } from "./reminder-interaction-service.js";
import { PersonalReminderService } from "./personal-reminder-service.js";
import { parseReminderDraft } from "./reminder-draft.js";
import { RequestFeedbackService } from "./request-feedback-service.js";
import { ConversationContextRepository } from "./conversation-context-repository.js";
import { ImageRequestRepository } from "./image-request-repository.js";
import { naturalMemeSelector } from "./meme-request-intent.js";
import { suggestMemeCategories } from "./meme-variety.js";
function fixture(t: test.TestContext) {
    const root = mkdtempSync(path.join(os.tmpdir(), "ubot-assistance-")), db = new SharedDb(path.join(root, "state.db")), repo = new V3StateRepository(db, { stateEncryptionKey: "0".repeat(64) }), base = Date.now();
    repo.markCutover();
    repo.saveCapabilityPolicy({ version: 1, enabledCapabilities: ["conversation", "image_generation", "scheduled_reminders"], updatedAt: new Date().toISOString() });
    for (const groupId of ["10001", "10002"])
        repo.saveGroup({ groupId, enabled: true, currentSkillId: "huixian", allowedSkillIds: ["huixian"], switcherUserIds: [], liveChatUserIds: [], groupExperienceEnabled: true, interactionAssistanceEnabled: true, personalRemindersEnabled: true });
    t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
    const controls = () => db.db.prepare("SELECT * FROM outbox WHERE kind='reminder_control' ORDER BY id").all() as unknown as OutboxRow[];
    const last = () => controls().at(-1)!;
    const ack = (row: OutboxRow, id = "qq-" + row.id) => { db.ackOutboxDelivery(row.id, id, base); return id; };
    return { root, db, repo, base, controls, last, ack };
}

test("stop fences late replies, preserves claimed sends and isolates owners, groups and replays", t => {
    const f = fixture(t), contexts = new ConversationContextRepository(f.db), feedback = new RequestFeedbackService(f.repo);
    const insert = (msgId: string, userId="20001", groupId="10001") => f.db.insertMessage({ groupId,userId,selfId:"99999",msgId,msgTime:f.base,text:"请求",imagesJson:"[]",hasAtBot:true,isBotMsg:false,createdAt:f.base });
    const begin = (msgId: string) => {
        const source = insert(msgId), route = contexts.saveMessageRoute({sourceRowId:source,groupId:"10001",userId:"20001",sourceMessageId:msgId,content:"整理",createdAt:f.base,routeReason:"new-topic"});
        contexts.orchestration.registerTask(route,"10001","20001","new");feedback.track(source,"conversation");
        return {source,route};
    };
    const first=begin("first");feedback.tick(f.base+30000);
    const queued=f.db.enqueueOutbox("10001",null,"结果","text",{topicId:first.route.topicId,branchId:first.route.branchId,sourceTurnId:first.route.turnId,turnId:1});
    insert("wrong-owner","20002");assert.match(feedback.stopConversation("10001","20002","wrong-owner"),/没有可停止/);
    insert("wrong-group","20001","10002");feedback.stopConversation("10002","20001","wrong-group");
    assert.equal(contexts.orchestration.isTaskCurrent(first.source),true);
    assert.match(feedback.stopConversation("10001","20001","forged"),/无法停止/);
    insert("stop");const stopped=feedback.stopConversation("10001","20001","stop");assert.match(stopped,/已停止/);
    assert.equal(contexts.orchestration.isTaskCurrent(first.source),false);
    assert.equal(f.db.db.prepare("SELECT status FROM outbox WHERE id=?").get(queued)!.status,"cancelled");
    assert.equal(feedback.list("10001","20001")[0]?.stage,"stopped");assert.equal(feedback.hasActive("10001","20001"),false);
    const next=begin("next");assert.equal(new RequestFeedbackService(f.repo).stopConversation("10001","20001","stop"),stopped);
    assert.equal(contexts.orchestration.isTaskCurrent(next.source),true);
    const claimed=f.db.enqueueOutbox("10001",null,"进入发送","text",{topicId:next.route.topicId,branchId:next.route.branchId,sourceTurnId:next.route.turnId,turnId:2});
    f.db.db.prepare("UPDATE outbox SET status='sending' WHERE id=?").run(claimed);
    insert("stop-next");assert.match(feedback.stopConversation("10001","20001","stop-next"),/仍可能送达/);
    assert.equal(f.db.db.prepare("SELECT status FROM outbox WHERE id=?").get(claimed)!.status,"sending");
    const last=begin("disabled");insert("stop-disabled");f.repo.saveGroup({...f.repo.getGroup("10001")!,interactionAssistanceEnabled:false});
    assert.match(feedback.stopConversation("10001","20001","stop-disabled"),/无法停止/);assert.equal(contexts.orchestration.isTaskCurrent(last.source),true);
});
test("Chinese reminder times preserve content and partial fields, including across Beijing midnight", () => {
    const now = Date.parse("2026-10-30T03:00:00Z");
    for (const [text, minutes] of [["十分钟后 喝三杯水", 10], ["半小时后 喝水", 30], ["一个半小时后 喝水", 90]] as const) {
        const p = parseReminderDraft(text, now);
        assert.equal(p.complete?.dueAt, new Date(now + minutes * 60000).toISOString());
        assert.match(p.complete!.topic, /喝/);
    }
    const start = parseReminderDraft("提醒我开会", now);
    assert.equal(start.fields.topic, "开会");
    assert.deepEqual(parseReminderDraft("明天下午三点半", now + 1000, start.fields).complete, { dueAt: "2026-10-31T07:30:00.000Z", topic: "开会" });
    const beforeMidnight = Date.parse("2026-10-30T15:59:30Z"), partial = parseReminderDraft("明天 开会", beforeMidnight);
    assert.equal(parseReminderDraft("九点", beforeMidnight + 60000, partial.fields).complete?.dueAt, "2026-10-31T01:00:00.000Z");
    const bad = parseReminderDraft("明天二十五点开会", now);
    assert.ok(bad.question);
    assert.equal(bad.fields.topic, "开会");
    assert.equal(parseReminderDraft("九点", now, bad.fields).complete?.topic, "开会");
});
test("reminder caps repeated missing time across restart and accepts a later valid time", t => {
    const f = fixture(t);
    const send = (text: string, n: number) => new ReminderInteractionService(f.repo).handle({
        groupId: "10001", userId: "20001", messageId: "repeat-" + n, text,
        explicit: n === 0, hasAtBot: true, receivedAt: f.base + n * 1000,
    }, f.base + n * 1000);
    send("明天提醒我开会", 0);
    send("开会啊", 1);
    send("开会啊", 2);
    assert.equal(f.controls().length, 2);
    assert.match(JSON.parse(f.last().text).text, /已记下/);
    send("上午九点", 3);
    const tasks = new PersonalReminderService(f.repo).list("10001", "20001");
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0]?.topic, "开会");
});

test("reminder clarification survives restart, binds actual sent prompts, and creates once", t => {
    const f = fixture(t), service = new ReminderInteractionService(f.repo);
    const first = { groupId: "10001", userId: "20001", messageId: "m1", text: "提醒我开会", explicit: true, hasAtBot: false, receivedAt: f.base };
    service.handle(first, f.base);
    assert.equal(new PersonalReminderService(f.repo).list("10001", "20001").length, 0);
    const prompt = f.last(), quote = f.ack(prompt);
    const follow = { ...first, messageId: "m2", text: "明天下午三点半", explicit: false, replyTo: quote, receivedAt: f.base + 1000 };
    const restarted = new ReminderInteractionService(f.repo);
    assert.equal(restarted.canHandle(follow, f.base + 1000), true);
    restarted.handle(follow, f.base + 1000);
    restarted.handle(follow, f.base + 2000);
    assert.equal(new PersonalReminderService(f.repo).list("10001", "20001").length, 1);
    assert.equal(f.controls().length, 2);
    assert.match(JSON.parse(f.last().text).text, /开会/);
    service.handle({ ...follow, userId: "20002", messageId: "m3" }, f.base + 2000);
    assert.match(JSON.parse(f.last().text).text, /过期或不属于你/);
    service.handle({ ...follow, groupId: "10002", messageId: "m4" }, f.base + 2000);
    assert.equal(new PersonalReminderService(f.repo).list("10002", "20001").length, 0);
});
test("quoted reminder modifications cancel queued old notices, while sending and unknown results remain protected", t => {
    const f = fixture(t), service = new ReminderInteractionService(f.repo), reminders = new PersonalReminderService(f.repo);
    const input = { groupId: "10001", userId: "20001", messageId: "create", text: "一分钟后 喝水", explicit: true, hasAtBot: false, receivedAt: f.base };
    service.handle(input, f.base);
    const quote = f.ack(f.last()), task = reminders.list("10001", "20001")[0]!;
    reminders.tick(new Date(f.base + 60001));
    const oldNotice = f.repo.getScheduledReminder(task.id)!.personalOutboxId!;
    service.handle({ ...input, messageId: "edit", text: "改到半小时后", explicit: false, replyTo: quote, receivedAt: f.base + 60002 }, f.base + 60002);
    assert.equal((f.db.db.prepare("SELECT status FROM outbox WHERE id=?").get(oldNotice) as {
        status: string;
    }).status, "cancelled");
    assert.equal(f.repo.getScheduledReminder(task.id)?.nextRunAt, new Date(f.base + 60002 + 30 * 60000).toISOString());
    reminders.tick(new Date(f.base + 60002 + 30 * 60000));
    const pending = f.repo.getScheduledReminder(task.id)!.personalOutboxId!;
    f.db.db.prepare("UPDATE outbox SET status='sending' WHERE id=?").run(pending);
    assert.throws(() => reminders.cancelTask("10001", "20001", task.id), /unconfirmed/);
    f.db.markOutboxFailed(pending, null);
    assert.throws(() => reminders.changeTime("10001", "20001", task.id, new Date(f.base + 4000000).toISOString(), f.base), /unconfirmed/);
    f.db.ackOutboxDelivery(pending, "delivered-reminder", f.base + 60002 + 30 * 60000);
    assert.throws(() => reminders.cancelTask("10001", "20001", task.id), /already_sent/);
    service.handle({ ...input, messageId: "snooze", text: "十分钟后再提醒", explicit: false, replyTo: "delivered-reminder", receivedAt: f.base + 2000000 }, f.base + 2000000);
    const next = reminders.list("10001", "20001")[0]!;
    assert.equal(next.parentReminderId, task.id);
    assert.equal(next.topic, "喝水");
    service.handle({ ...input, messageId: "forged", text: "取消这个", explicit: false, replyTo: "fake" }, f.base);
    assert.match(JSON.parse(f.last().text).text, /真实发送/);
});
test("expired reminder prompts and disabled groups cannot produce late control messages", async (t) => {
    const f = fixture(t), service = new ReminderInteractionService(f.repo), input = { groupId: "10001", userId: "20001", messageId: "one", text: "开会", explicit: true, hasAtBot: false, receivedAt: f.base };
    service.handle(input, f.base);
    const row = f.last();
    let sent = 0;
    const transport = { async sendGroupMessage() { sent++; return { messageId: "one" }; }, async sendGroupImage() { } };
    await assert.rejects(deliverOutboxRow(f.db, transport, row, f.base + 31000), /question_expired/);
    f.ack(row);
    service.handle({ ...input, messageId: "expired", text: "明天九点", explicit: false, replyTo: "qq-" + row.id, receivedAt: f.base + 121000 }, f.base + 121000);
    assert.match(JSON.parse(f.last().text).text, /过期/);
    assert.equal(sent, 0);
    f.repo.saveGroup({ ...f.repo.getGroup("10001")!, interactionAssistanceEnabled: false });
    await assert.rejects(deliverOutboxRow(f.db, transport, f.last(), f.base), /disabled/);
});
test("progress is durable, once only, scoped to owner and blocked after completion or switch-off", async (t) => {
    const f = fixture(t), contexts = new ConversationContextRepository(f.db), feedback = new RequestFeedbackService(f.repo);
    const source = f.db.insertMessage({ groupId: "10001", userId: "20001", selfId: "99999", msgId: "request", msgTime: f.base, text: "帮我整理", imagesJson: "[]", hasAtBot: true, isBotMsg: false, createdAt: f.base });
    const route = contexts.saveMessageRoute({ sourceRowId: source, groupId: "10001", userId: "20001", sourceMessageId: "request", content: "帮我整理", createdAt: f.base, routeReason: "new-topic" });
    contexts.orchestration.registerTask(route, "10001", "20001", "new");
    feedback.track(source, "conversation", f.base);
    feedback.tick(f.base + 29999);
    assert.equal(f.db.db.prepare("SELECT count(*) n FROM outbox").get()!.n, 0);
    feedback.tick(f.base + 30000);
    new RequestFeedbackService(f.repo).tick(f.base + 31000);
    const row = f.db.db.prepare("SELECT * FROM outbox WHERE kind='request_progress'").get() as unknown as OutboxRow;
    assert.ok(row);
    assert.match(feedback.validate(row, f.base + 31000), /排队/);
    assert.equal(feedback.list("10001", "20002", f.base + 31000).length, 0);
    assert.equal(feedback.list("10002", "20001", f.base + 31000).length, 0);
    assert.throws(() => feedback.validate(row, f.base + 60001), /expired/);
    contexts.orchestration.setTaskStatus(source, "running");
    assert.match(feedback.validate(row, f.base + 31000), /处理/);
    const final = f.db.enqueueOutbox("10001", null, "结果", "text", { topicId: route.topicId, branchId: route.branchId, sourceTurnId: route.turnId, turnId: 1 });
    assert.throws(() => feedback.validate(row, f.base + 31000), /finished/, "a ready result cancels progress before its first send");
    f.db.ackOutboxDelivery(final, "final", f.base + 32000);
    let sends = 0;
    await assert.rejects(deliverOutboxRow(f.db, { async sendGroupMessage() { sends++; return { messageId: "progress" }; }, async sendGroupImage() { } }, row, f.base + 33000), /finished/);
    assert.equal(sends, 0);
    assert.equal(feedback.list("10001", "20001", f.base + 33000)[0]?.stage, "completed");
    assert.equal(feedback.list("10001", "20001", f.base + 633000).length, 0);
    f.repo.saveGroup({ ...f.repo.getGroup("10001")!, interactionAssistanceEnabled: false });
    assert.equal(feedback.list("10001", "20001").length, 0);
    assert.equal(markOutboxDeliveryFailed(f.db, row, new Error("unknown")), "terminal");
});
test("natural meme requests stay explicit and creation requests keep their existing route", () => {
    assert.equal(naturalMemeSelector("来张开心的表情", true), "开心");
    assert.equal(naturalMemeSelector("发个摸鱼表情", true), "摸鱼");
    assert.equal(naturalMemeSelector("再换一张", true), "换一张");
    assert.equal(naturalMemeSelector("来张表情", true), "分类");
    assert.equal(naturalMemeSelector("画一个开心表情包", true), undefined);
    assert.equal(naturalMemeSelector("来张开心的表情", false), undefined);
    assert.equal(suggestMemeCategories([{ name: "happy" }, { name: "work" }, { name: "sad" }], "hapy")[0], "happy");
});

test("waiting for missing fields suppresses automatic progress and reports the real state", t => {
    const f = fixture(t), feedback = new RequestFeedbackService(f.repo);
    const source = f.db.insertMessage({ groupId: "10001", userId: "20001", selfId: "99999", msgId: "missing", msgTime: f.base, createdAt: f.base, text: "提醒我开会", imagesJson: "[]", hasAtBot: true, isBotMsg: false });
    feedback.track(source, "task", f.base);
    feedback.wait(source, f.base);
    feedback.tick(f.base + 31000);
    assert.equal(f.db.db.prepare("SELECT count(*) n FROM outbox WHERE kind='request_progress'").get()!.n, 0);
    assert.equal(feedback.list("10001", "20001", f.base + 31000)[0]?.stage, "waiting_user");
    feedback.settleWaiting(source);
    assert.equal(feedback.list("10001", "20001", f.base + 32000).length, 0);
});
test("image progress reads the durable ledger, suppresses quick results and never resubmits unknown work", t => {
    const f = fixture(t), images = new ImageRequestRepository(f.db), feedback = new RequestFeedbackService(f.repo);
    const start = (msgId: string) => {
        const source = f.db.insertMessage({ groupId: "10001", userId: "20001", selfId: "99999", msgId, msgTime: f.base, text: "画一条鱼", imagesJson: "[]", hasAtBot: true, isBotMsg: false, createdAt: f.base });
        const { request } = images.claim({ groupId: "10001", creatorUserId: "20001", sourceMessageId: msgId, sourceRowId: source, requestKind: "generation", triggerSource: "command", now: f.base });
        feedback.track(source, "image", f.base);
        return { source, request };
    };
    const quick = start("fast");
    images.markFailed(quick.request.id, "known_rejection", f.base + 1000);
    feedback.tick(f.base + 9000);
    assert.equal(f.db.db.prepare("SELECT count(*) n FROM outbox WHERE kind='request_progress'").get()!.n, 0);
    assert.equal(feedback.list("10001", "20001", f.base + 9000)[0]?.stage, "failed");
    const slow = start("slow");
    images.beginSubmission(slow.request.id, f.base + 1000);
    feedback.tick(f.base + 30000);
    const row = f.db.db.prepare("SELECT * FROM outbox WHERE kind='request_progress'").get() as unknown as OutboxRow;
    assert.match(new RequestFeedbackService(f.repo).validate(row, f.base + 31000), /处理/);
    images.markOutcomeUnknown(slow.request.id, "timeout", f.base + 32000);
    assert.equal(feedback.list("10001", "20001", f.base + 33000)[0]?.stage, "unknown");
    assert.throws(() => feedback.validate(row, f.base + 33000), /finished/);
    new RequestFeedbackService(f.repo).tick(f.base + 34000);
    assert.equal(f.db.db.prepare("SELECT count(*) n FROM outbox WHERE kind='request_progress'").get()!.n, 1);
    assert.equal(images.claim({ groupId: "10001", creatorUserId: "20001", sourceMessageId: "slow", sourceRowId: slow.source, requestKind: "generation", triggerSource: "command" }).created, false);
});
test("quoted clock-only changes retain the original date and image ambiguity requires a real prompt quote", t => {
    const f = fixture(t), service = new ReminderInteractionService(f.repo), reminders = new PersonalReminderService(f.repo);
    const now = Date.parse("2026-10-30T03:00:00Z"), input = { groupId: "10001", userId: "20001", messageId: "create-date", text: "明天下午三点 开会", explicit: true, hasAtBot: false, receivedAt: now };
    service.handle(input, now);
    const quote = f.ack(f.last()), task = reminders.list("10001", "20001")[0]!;
    const edit = { ...input, explicit: false, hasAtBot: false, replyTo: quote, messageId: "clock", text: "九点", receivedAt: now + 1000 };
    assert.equal(service.canHandle(edit, now + 1000), true);
    service.handle(edit, now + 1000);
    assert.equal(f.repo.getScheduledReminder(task.id)?.nextRunAt, "2026-10-31T01:00:00.000Z");
    service.handle({ ...edit, messageId: "past-clock", receivedAt: Date.parse("2026-10-31T03:00:00Z") }, Date.parse("2026-10-31T03:00:00Z"));
    assert.match(JSON.parse(f.last().text).text, /过去/);
    assert.equal(f.repo.getScheduledReminder(task.id)?.nextRunAt, "2026-10-31T01:00:00.000Z");
    service.handle({ ...input, messageId: "draft", text: "提醒我喝水", receivedAt: f.base }, f.base);
    const draftQuote = f.ack(f.last());
    const source = f.db.insertMessage({ groupId: "10001", userId: "20001", selfId: "99999", msgId: "image-wait", msgTime: f.base, text: "改图", imagesJson: "[]", hasAtBot: true, isBotMsg: false, createdAt: f.base });
    f.db.db.prepare("INSERT INTO image_pending_requests VALUES (?,?,'waiting',?)").run(source, source, f.base + 120000);
    const fill = { ...input, messageId: "ambiguous", explicit: false, hasAtBot: true, text: "半小时后", receivedAt: f.base + 1000 };
    service.handle(fill, f.base + 1000);
    assert.match(JSON.parse(f.last().text).text, /引用对应/);
    service.handle({ ...fill, messageId: "quoted", replyTo: draftQuote }, f.base + 1000);
    assert.equal(reminders.list("10001", "20001").filter(t => t.topic === "喝水").length, 1);
});
