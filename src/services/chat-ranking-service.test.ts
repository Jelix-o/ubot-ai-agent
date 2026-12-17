import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { MessageTransport } from "../bot.js";
import { deliverOutboxRow, markOutboxDeliveryFailed } from "../index-ingress.js";
import { NapCatActionNotSentError, NapCatActionOutcomeUnknownError } from "../napcat-action-errors.js";
import { SharedDb } from "../shared/sqlite.js";
import { ChatRankingService, CHAT_RANKING_DOCUMENT, CHAT_RANKING_TTL_MS } from "./chat-ranking-service.js";
import { DailyReportStore } from "./daily-report-store.js";
import { SystemSettingsStore } from "./system-settings-store.js";
import { V3StateRepository } from "./v3-state-repository.js";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6B9sAAAAASUVORK5CYII=", "base64");
test("recent-hour service reads both Beijing days without including the query or future records", async t => {
  const f = await fixture(t), now = new Date(), midnight = new Date(now); midnight.setUTCHours(16,15,0,0);
  t.mock.method(Date,"now",()=>midnight.getTime());
  const times=[midnight.getTime()-3600001,midnight.getTime()-3600000,midnight.getTime(),midnight.getTime()+1];
  times.forEach((time,i)=>f.insert("range-"+i,"GPT",{msgTime:time,createdAt:time}));
  // Both Beijing days are necessary even for a single rolling hour.
  const days: string[]=[];
  const service=new ChatRankingService({async getSummaryMessages(groupId,day){days.push(day);return times.map(time=>({groupId,userId:"20001",userName:"成员甲",timestamp:new Date(time).toISOString(),text:"GPT"})).filter(m=>new Date(Date.parse(m.timestamp)+8*3600000).toISOString().slice(0,10)===day);}},f.root,undefined,async snapshot=>{assert.equal(snapshot.totalMessages,2);return PNG;});
  await service.send({...f.input,now:midnight,period:"recent_hour"},f.transport);
  assert.equal(new Set(days).size,2);assert.equal(f.sent.length,2);assert.match(f.sent[0]!,/最近一小时消息 2 条/);
});
async function fixture(t: test.TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ubot-chat-ranking-")), db = new SharedDb(path.join(dir, "state.db"));
  t.after(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });
  const repo = new V3StateRepository(db, { stateEncryptionKey: "0".repeat(64) });
  repo.markCutover();
  repo.saveGroup({ groupId: "10001", enabled: true, currentSkillId: "huixian", allowedSkillIds: ["huixian"], switcherUserIds: [], liveChatUserIds: [], dailyReportTopUserCount: 3, dailyReportEnabled: false });
  repo.saveCapabilityPolicy({ version: 1, updatedAt: new Date().toISOString(), enabledCapabilities: ["daily_reports"] });
  const settings = new SystemSettingsStore("", [], undefined, repo); await settings.getInternal();
  const insert = (msgId: string, text: string, extra: Record<string, unknown> = {}) => db.insertMessage({ groupId: "10001", userId: "20001", selfId: "12345", msgId, msgTime: Date.now(), text, imagesJson: "[]", hasAtBot: false, isBotMsg: false, createdAt: Date.now(), ...extra });
  insert("first", "GPT 模型代码"); insert("second", "午饭吃外卖", { userId: "20002" }); insert("query", "#排行");
  const root = path.join(dir, "group-statistics"), store = new DailyReportStore("", repo);
  const service = new ChatRankingService(store, root, repo, async () => PNG);
  const sent: string[] = [], transport: MessageTransport = {
    async sendGroupMessage(_group, text) { sent.push(text); return { platformMessageId: `qq-${sent.length}` }; },
    async sendGroupImage(_group, bytes) { sent.push(bytes); return { platformMessageId: `qq-${sent.length}` }; },
  };
  const input = { group: repo.getGroup("10001")!, userId: "20001", sourceMessageId: "query" };
  return { dir, db, repo, settings, insert, root, store, service, sent, transport, input };
}

test("ranking emits one durable text/image batch across duplicate calls and restart, with real ordered receipts", async t => {
  const f = await fixture(t);
  await Promise.all([f.service.send(f.input, f.transport), new ChatRankingService(f.store, f.root, f.repo, async () => PNG).send(f.input, f.transport)]);
  await new ChatRankingService(f.store, f.root, f.repo, async () => { assert.fail("duplicate render"); }).send(f.input, f.transport);
  const rows = f.db.db.prepare("SELECT * FROM outbox ORDER BY id").all(); assert.equal(rows.length, 2);
  assert.equal(rows[0]!.kind, "chat_ranking_text"); assert.equal(rows[1]!.kind, "chat_ranking_image");
  assert.equal(rows[0]!.batch_id, rows[1]!.batch_id); assert.equal(rows[1]!.delay_before_ms, 0);
  assert.match(String(rows[1]!.text), /^[a-f0-9]{64}$/u); assert.equal(rows[1]!.topic_id, null);
  const first = f.db.claimOutbox(10); assert.equal(first.length, 1); assert.equal(first[0]!.kind, "chat_ranking_text");
  await deliverOutboxRow(f.db, f.transport, first[0]!, undefined, undefined, undefined, undefined, undefined, f.service);
  assert.match(f.sent[0]!, /今日消息 2 条/u);
  const second = f.db.claimOutbox(10); assert.equal(second.length, 1); assert.equal(second[0]!.kind, "chat_ranking_image");
  await deliverOutboxRow(f.db, f.transport, second[0]!, undefined, undefined, undefined, undefined, undefined, f.service);
  assert.match(f.sent[1]!, /^base64:\/\//u); assert.equal(f.db.claimOutbox(10).length, 0);
  assert.equal(f.db.db.prepare("SELECT count(*) n FROM outbox WHERE status='sent' AND platform_message_id IS NOT NULL").get()!.n, 2);
  assert.equal(f.db.db.prepare("SELECT count(*) n FROM v3_daily_report_runs").get()!.n, 0);
  assert.equal(f.db.db.prepare("SELECT count(*) n FROM v3_daily_report_outputs").get()!.n, 0);
  assert.equal(f.db.db.prepare("SELECT count(*) n FROM v3_daily_report_messages").get()!.n, 0);
});

test("ranking source filters duplicate, bot, command, recalled and foreign-group records and reads fresh records", async t => {
  const f = await fixture(t);
  f.insert("second", "重复"); f.insert("bot", "机器人", { isBotMsg: true }); f.insert("control", "#帮助");
  f.insert("other", "其他群", { groupId: "10002" }); f.insert("recall", "这条被撤回");
  f.db.db.prepare("INSERT INTO retracted(msg_key,retracted_at) VALUES(?,?)").run("10001:recall", Date.now());
  await f.service.send(f.input, f.transport);
  assert.equal(f.repo.listDocuments<{ snapshot: { totalMessages: number } }>(CHAT_RANKING_DOCUMENT)[0]!.value.snapshot.totalMessages, 2);
  f.insert("third", "游戏副本"); f.insert("next-query", "#排行");
  await f.service.send({ ...f.input, sourceMessageId: "next-query" }, f.transport);
  assert.equal(f.repo.listDocuments<{ sourceMessageId: string; snapshot: { totalMessages: number } }>(CHAT_RANKING_DOCUMENT).find(d => d.value.sourceMessageId === "next-query")!.value.snapshot.totalMessages, 3);
});

test("complete-day ranking combines archived and retained counts and gives the caller's daily podium", async t => {
  const f = await fixture(t);
  const now = new Date("2026-12-02T10:00:00+08:00");
  t.mock.method(Date, "now", () => now.getTime());
  const earliest = Date.parse("2026-11-23T11:00:00+08:00");
  f.db.db.prepare("UPDATE chat_ranking_coverage SET covered_after = ?, archived_through = ?")
    .run(earliest, earliest);
  const add = (day: string, userId: string, count: number, minute = 0, props: Record<string, unknown> = {}) => {
    for (let i = 0; i < count; i++) {
      const createdAt = Date.parse(day + "T00:00:00+08:00") + (minute + i) * 60_000;
      f.insert([day, userId, minute, i].join("-"), "发言内容", { userId, createdAt, ...props });
    }
  };
  add("2026-11-23", "20001", 12);
  add("2026-11-24", "20001", 3);
  add("2026-11-24", "20002", 1);
  add("2026-11-25", "20001", 2);
  add("2026-11-25", "20001", 1, 14 * 60, { text: "", imagesJson: '[{"url":"https://example.test/photo"}]' });
  add("2026-11-25", "20002", 3, 20 * 60);
  add("2026-11-25", "20001", 1, 60, { text: "#排行 近2天" });
  add("2026-11-25", "20001", 1, 65, { text: "撤回" });
  f.db.markRetracted("10001", "2026-11-25-20001-65-0", now.getTime());
  add("2026-11-25", "20001", 1, 66, { text: "", imagesJson: "malformed" });
  add("2026-11-25", "20001", 1, 67, { groupId: "10002" });
  add("2026-11-30", "20001", 1);
  add("2026-11-30", "20002", 2);
  add("2026-11-30", "20003", 3, 12, { processable: false, dropReason: "rate_limited" });
  add("2026-12-01", "20002", 2);
  add("2026-12-02", "20001", 9);
  f.insert("range-query", "#排行 近30天");
  f.insert("zero-query", "#排行 近1天");

  const before = f.repo.getChatRankingDays("10001", 30, now);
  const cutoff = now.getTime() - 7 * 86_400_000;
  f.repo.pruneRawMessageRetention(cutoff);
  assert.deepEqual(f.repo.getChatRankingDays("10001", 30, now), before);
  f.repo.pruneRawMessageRetention(cutoff);
  assert.deepEqual(f.repo.getChatRankingDays("10001", 30, now), before);
  const archived = f.db.db.prepare("SELECT day_key, message_count FROM chat_ranking_daily_counts WHERE group_id='10001' AND user_id='20001' ORDER BY day_key").all();
  assert.deepEqual(archived.map(row => [row.day_key, row.message_count]), [["2026-11-24", 3], ["2026-11-25", 2]]);

  const service = new ChatRankingService(f.store, f.root, f.repo, async () => assert.fail("daily range should send only text"));
  const input = { ...f.input, sourceMessageId: "range-query", days: 30, now, members: [
    { user_id: 20001, nickname: "同名成员" }, { user_id: 20002, nickname: "同名成员" },
  ] };
  await service.send(input, f.transport);
  await service.send(input, f.transport);
  const rows = f.db.claimOutbox(10, now.getTime());
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.kind, "chat_ranking_text");
  const text = service.textFor(rows[0]!, now.getTime());
  assert.match(text, /请求范围 2026-11-02 至 2026-12-01/);
  assert.match(text, /实际统计 2026-11-24 至 2026-12-01/);
  assert.match(text, /1\. 同名成员（20002） 8 条/);
  assert.match(text, /你共发言 7 条，总排名第 2/);
  assert.match(text, /第一 1 次，第二 1 次，第三 1 次/);
  f.db.ackOutboxDelivery(rows[0]!.id, "range-receipt", now.getTime());

  await service.send({ ...input, sourceMessageId: "zero-query", days: 1 }, f.transport);
  const zero = f.db.claimOutbox(10, now.getTime())[0]!;
  assert.match(service.textFor(zero, now.getTime()), /发言 0 条，暂无名次[\s\S]*第一 0 次，第二 0 次，第三 0 次/);
  f.db.ackOutboxDelivery(zero.id, "zero-receipt", now.getTime());
  f.insert("member-query", "发言总榜查一下成员乙");
  await service.send({ ...input, sourceMessageId: "member-query", target: { id: "20002", name: "成员乙" } }, f.transport);
  const member = f.db.claimOutbox(10, now.getTime())[0]!;
  const other = service.textFor(member, now.getTime());
  assert.equal(other.split("\n").slice(0, -2).join("\n"), text.split("\n").slice(0, -2).join("\n"));
  assert.match(other, /成员乙共发言 8 条，总排名第 1。\n成员乙的每日前三.*第一 2 次，第二 2 次，第三 0 次/);
  f.db.ackOutboxDelivery(member.id, "member-receipt", now.getTime());
  const afterLegacyPurge = cutoff + 86_400_000;
  f.repo.recordMaintenanceRun("v3-retention", {}, afterLegacyPurge + 7 * 86_400_000);
  assert.equal(f.repo.getChatRankingDays("10001", 30, now).coveredStart, "2026-11-27");
  f.repo.pruneRawMessageRetention(afterLegacyPurge);
  assert.equal(f.db.db.prepare("SELECT COUNT(*) AS count FROM chat_ranking_daily_counts").get()!.count, 0);
});

test("render failure retains text and explains image failure without leaving a blocked image row", async t => {
  const f = await fixture(t);
  const service = new ChatRankingService(f.store, f.root, f.repo, async () => { throw new Error("font missing"); });
  await service.send(f.input, f.transport);
  const rows = f.db.claimOutbox(10); assert.equal(rows.length, 1);
  await deliverOutboxRow(f.db, f.transport, rows[0]!, undefined, undefined, undefined, undefined, undefined, service);
  assert.match(f.sent[0]!, /图片暂时生成失败/u); assert.equal(f.db.db.prepare("SELECT count(*) n FROM outbox").get()!.n, 1);
});

test("disabled group, command, rollout, capability, blacklist and changed permission discard queued ranking", async t => {
  for (const change of ["group", "command", "permission", "rollout", "capability", "blacklist", "recall"] as const) {
    await t.test(change, async sub => {
      const f = await fixture(sub); await f.service.send(f.input, f.transport);
      const row = f.db.claimOutbox(1)[0]!;
      if (change === "group") f.repo.saveGroup({ ...f.input.group, enabled: false });
      if (change === "blacklist") f.repo.saveGroup({ ...f.input.group, blacklistedUserIds: ["20001"] });
      if (change === "command" || change === "permission") await f.settings.update({ commands: (await f.settings.getInternal()).commands.map(c => c.id === "chat_ranking" ? { ...c, enabled: change !== "command", permission: change === "permission" ? "super_admin" : c.permission } : c) });
      if (change === "rollout") f.repo.saveDocument("chat-ranking-rollout", "default", { allowedGroupIds: [] });
      if (change === "capability") f.repo.saveCapabilityPolicy({ version: 1, enabledCapabilities: [], updatedAt: new Date().toISOString() });
      if (change === "recall") f.db.db.prepare("INSERT INTO retracted(msg_key,retracted_at) VALUES(?,?)").run("10001:query", Date.now());
      await assert.rejects(deliverOutboxRow(f.db, f.transport, row, undefined, undefined, undefined, undefined, undefined, f.service), /chat_ranking_unavailable/u);
      assert.equal(markOutboxDeliveryFailed(f.db, row, new Error("chat_ranking_unavailable")), "terminal");
      assert.equal(f.db.db.prepare("SELECT count(*) n FROM outbox WHERE status='cancelled'").get()!.n, 2); assert.equal(f.sent.length, 0);
    });
  }
});

test("expired ranking and forged cross-group image references never send", async t => {
  const f = await fixture(t); await f.service.send(f.input, f.transport);
  const row = f.db.claimOutbox(1)[0]!;
  await assert.rejects(deliverOutboxRow(f.db, f.transport, row, Date.now() + CHAT_RANKING_TTL_MS + 1000, undefined, undefined, undefined, undefined, f.service), /chat_ranking_expired/u);
  assert.throws(() => f.service.validate({ ...row, group_id: "10002" }), /chat_ranking_unavailable/u);
  const image = { ...row, id: row.id + 1, kind: "chat_ranking_image" };
  await assert.rejects(f.service.imageFor(image), /chat_ranking_text_unconfirmed/u);
  assert.throws(() => f.service.validate({ ...row, text: "../../secret" }), /chat_ranking_unavailable/u);
});

test("unknown sends and interrupted sending rows do not retry; confirmed-not-sent uses existing retry policy", async t => {
  const f = await fixture(t); await f.service.send(f.input, f.transport);
  const row = f.db.claimOutbox(1)[0]!;
  assert.equal(markOutboxDeliveryFailed(f.db, row, new NapCatActionNotSentError("offline")), "retryable");
  f.db.db.prepare("UPDATE outbox SET retry_after=0 WHERE id=?").run(row.id);
  const retry = f.db.claimOutbox(1)[0]!;
  assert.equal(markOutboxDeliveryFailed(f.db, retry, new NapCatActionOutcomeUnknownError("timeout")), "terminal");
  assert.equal(f.db.claimOutbox(10).length, 0); assert.equal(f.sent.length, 0);
  f.insert("new-query", "#排行"); await f.service.send({ ...f.input, sourceMessageId: "new-query" }, f.transport);
  const interrupted = f.db.claimOutbox(1)[0]!;
  f.db.recoverStaleSendingOutbox(Date.now() + 61_000);
  assert.equal(f.db.db.prepare("SELECT status,retry_after FROM outbox WHERE id=?").get(interrupted.id)!.retry_after, null);
  assert.equal(f.db.claimOutbox(10).length, 0);
});

test("cleanup removes old orphan and completed files but preserves young and actively referenced files", async t => {
  const f = await fixture(t); await f.service.send(f.input, f.transport);
  const first = f.db.claimOutbox(1)[0]!;
  const file = path.join(f.root, `${first.text}.png`);
  const old = new Date(Date.now() - 25 * 3_600_000); await utimes(file, old, old);
  await f.service.cleanup(); assert.ok((await readFile(file)).length);
  const orphan = path.join(f.root, `${"a".repeat(64)}.png`); await writeFile(orphan, PNG); await utimes(orphan, old, old);
  await writeFile(path.join(f.root, "unrelated.txt"), "keep"); await f.service.cleanup();
  await assert.rejects(readFile(orphan), /ENOENT/u); assert.equal(await readFile(path.join(f.root, "unrelated.txt"), "utf8"), "keep");
  await f.service.cleanup(Date.now() + 25 * 3_600_000);
  assert.ok((await readFile(file)).length, "an active sending reference protects the file");
  f.db.recoverStaleSendingOutbox(Date.now() + 25 * 3_600_000);
  await f.service.cleanup(Date.now() + 25 * 3_600_000);
  await assert.rejects(readFile(file), /ENOENT/u); assert.equal(f.repo.listDocuments(CHAT_RANKING_DOCUMENT).length, 0);
  assert.equal(f.db.db.prepare("SELECT count(*) n FROM outbox WHERE status='cancelled'").get()!.n, 2);
  assert.deepEqual(await readdir(f.root), ["unrelated.txt"]);
});

test("a missing image never sends", async t => {
  const f = await fixture(t); await f.service.send(f.input, f.transport);
  const text = f.db.claimOutbox(1)[0]!;
  await deliverOutboxRow(f.db, f.transport, text, undefined, undefined, undefined, undefined, undefined, f.service);
  const image = f.db.claimOutbox(1)[0]!;
  await unlink(path.join(f.root, `${image.text}.png`));
  await assert.rejects(f.service.imageFor(image), /ENOENT/u);
});

test("a symlinked image cannot read outside the persistent statistics directory", async t => {
  const f = await fixture(t); await f.service.send(f.input, f.transport);
  const text = f.db.claimOutbox(1)[0]!;
  await deliverOutboxRow(f.db, f.transport, text, undefined, undefined, undefined, undefined, undefined, f.service);
  const image = f.db.claimOutbox(1)[0]!, file = path.join(f.root, `${image.text}.png`);
  const outside = path.join(f.dir, "outside.png"); await writeFile(outside, PNG); await unlink(file);
  try { await symlink(outside, file, "file"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "EPERM") { t.skip("File symlinks require Windows Developer Mode or administrator privileges"); return; } throw error; }
  await assert.rejects(f.service.imageFor(image), /chat_ranking_image_unavailable/u);
  assert.equal(f.sent.length, 1);
});
