import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";

import type { GroupBotConfig } from "../types.js";
import { SharedDb } from "../shared/sqlite.js";
import { DailyReportService } from "./daily-report-service.js";
import { DailyReportStore } from "./daily-report-store.js";
import { V3StateRepository } from "./v3-state-repository.js";

const TEST_STATE_KEY = "0".repeat(64);

test("archived evening ranking counts valid reports by account and excludes today before broadcast", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "archived-evening-ranking-"));
  const db = new SharedDb(path.join(root, "state.db"));
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  const repo = new V3StateRepository(db, { stateEncryptionKey: TEST_STATE_KEY });
  const store = new DailyReportStore("unused", repo);
  const service = new DailyReportService(store, {} as never);
  const group = { groupId: "group-a", dailyReportTime: "17:59" } as GroupBotConfig;
  const save = (dayKey: string, id: string, groupId = group.groupId, clock = "17:59", row = true) => {
    const [year, month, day] = dayKey.split("-");
    return store.saveReportOutput({
      groupId, dayKey, sentAt: new Date(dayKey + "T" + clock + ":00+08:00").toISOString(),
      renderedText: [
        year + "年" + month + "月" + day + "日 " + clock + " 星期一 下午好，摸鱼人",
        "下班了", "今日消息 8 条", "活跃人数 1 人", "最热时段 14:00", "发言 TOP1",
        row ? "1. 同名成员（" + id + "） 8 条" : "榜单残缺",
      ].join("\n"),
    });
  };
  const today = new Date("2026-12-09T14:47:00+08:00");
  let weekdayReports = 0;
  for (let offset = 30; offset > 0; offset--) {
    const day = new Date(Date.parse("2026-12-09T00:00:00Z") - offset * 86_400_000);
    if (day.getUTCDay() === 0 || day.getUTCDay() === 6) continue;
    await save(day.toISOString().slice(0, 10), "20002");
    weekdayReports++;
  }
  assert.equal(weekdayReports, 22);
  await save("2026-12-09", "20002");
  const before = await service.getArchivedEveningRanking(group, "20002", today);
  assert.deepEqual(before, { startDay: "2026-11-09", endDay: "2026-12-08", clock: "17:59", listed: 22, unlisted: 0, missing: 8 });
  await save("2026-12-08", "20003");
  await save("2026-12-07", "20002", group.groupId, "18:10");
  await save("2026-12-04", "20002", group.groupId, "17:59", false);
  await save("2026-12-06", "20002", "group-b");
  const after = await service.getArchivedEveningRanking(group, "20002", new Date("2026-12-09T18:01:00+08:00"));
  assert.deepEqual(after, { startDay: "2026-11-10", endDay: "2026-12-09", clock: "17:59", listed: 19, unlisted: 1, missing: 10 });
});

test("V3 live summaries reuse retained ingress when scheduled reports are off, excluding recalls, commands, bots and the query itself", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "live-summary-ingress-"));
  const db = new SharedDb(path.join(root, "state.db"));
  t.after(async()=>{db.close();await rm(root,{recursive:true,force:true});});
  const repo = new V3StateRepository(db, {stateEncryptionKey:TEST_STATE_KEY});
  const start = Date.parse("2026-04-15T16:00:00Z");
  const insert=(msgId:string,text:string,extra:Record<string,unknown>={})=>db.insertMessage({groupId:"group-a",userId:"member-a",selfId:"bot",msgId,msgTime:start,text,imagesJson:"[]",hasAtBot:false,isBotMsg:false,createdAt:start,...extra});
  insert("before", "昨日聊天", {createdAt:start-1});
  insert("first", "接口文档已经整理好了", {senderCard:"成员甲"});
  insert("image", "", {imagesJson:'[{"url":"https://example.test/image"}]',userId:"member-b"});
  insert("command", "#模型 状态");
  insert("bot", "机器人自身", {isBotMsg:true});
  insert("blocked", "禁止处理", {processable:false,dropReason:"disabled_group"});
  insert("recall", "被撤回的秘密");db.markRetracted("group-a","recall",start+1);
  insert("query", "今天群里聊了什么");
  insert("other", "其他群秘密", {groupId:"group-b"});
  insert("future", "未来消息", {createdAt:start+600_000});
  const service=new DailyReportService(new DailyReportStore("unused",repo),{} as never);
  const input={groupId:"group-a",request:{label:"今天",mode:"custom_range" as const,startMinute:0,endMinute:1439},now:new Date(start+300_000),useAiSummary:false,includeStatistics:true,excludeMessageId:"query"};
  const summary=await service.buildChatSummary(input);
  assert.match(summary,/已收录 2 条消息｜2 人参与/);
  assert.match(summary,/接口文档/);
  assert.doesNotMatch(summary,/昨日聊天|机器人自身|禁止处理|被撤回的秘密|今天群里聊了什么|其他群秘密|未来消息/);
  insert("latest","部署安排已经确认",{createdAt:start+100_000});
  assert.match(await service.buildChatSummary(input),/已收录 3 条消息/);
  assert.equal(await repo.getDailyReportLastSent("group-a"),undefined);
  assert.equal(db.db.prepare("SELECT count(*) n FROM v3_daily_report_messages").get()!.n,0);
});

test("live summary reads fresh Beijing-day records on a UTC host and leaves scheduled reports intact", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "live-summary-utc-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = `
    import assert from 'node:assert/strict';
    import { DailyReportService } from ${JSON.stringify(new URL("./daily-report-service.js", import.meta.url).href)};
    import { DailyReportStore } from ${JSON.stringify(new URL("./daily-report-store.js", import.meta.url).href)};
    const store = new DailyReportStore(process.argv[1]);
    let calls = 0;
    const service = new DailyReportService(store, { async generateChatPeriodSummary(args) {
      calls++;
      assert.equal(args.dateLabel, '2026-04-16');
      assert.equal(args.totalMessages, calls);
      assert.ok(args.sampleMessages.every(m => m.text.startsWith('本日')));
      throw new Error('upstream unavailable');
    }});
    const record = (text, timestamp, groupId = 'group-a') => service.recordMessage({groupId,userId:'member-a',userName:'成员甲',text,timestamp});
    await record('昨日不应计入', '2026-04-15T15:59:59Z');
    await record('本日接口讨论', '2026-04-15T16:00:00Z');
    await record('未来不应计入', '2026-04-15T17:00:00Z');
    await record('其他群不应计入', '2026-04-15T16:00:01Z', 'group-b');
    await service.markSent('group-a', new Date('2026-04-15T12:00:00Z'), '已发送日报');
    const request = {label:'今天',mode:'custom_range',startMinute:0,endMinute:1439,dayOffset:0};
    const build = () => service.buildChatSummary({groupId:'group-a',request,now:new Date('2026-04-15T16:05:00Z'),includeStatistics:true});
    const first = await build();
    assert.match(first, /2026-04-16.*今天/);
    assert.match(first, /截至 00:05（北京时间）.*已收录 1 条消息.*1 人参与/);
    assert.doesNotMatch(first, /昨日不应计入|未来不应计入|其他群不应计入/);
    await record('本日午饭讨论', '2026-04-15T16:04:00Z');
    assert.match(await build(), /已收录 2 条消息/);
    assert.equal(await store.getLastSentDate('group-a'), '2026-04-15');
    assert.equal((await store.getReportOutput('group-a','2026-04-15')).renderedText, '已发送日报');
    assert.equal(await store.getReportOutput('group-a','2026-04-16'), undefined);
    const empty = await service.buildChatSummary({groupId:'empty',request,now:new Date('2026-04-15T16:05:00Z'),includeStatistics:true});
    assert.match(empty, /已收录 0 条消息/);
    assert.equal(calls,2);
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", source, path.join(root, "records.json")], { env: { ...process.env, TZ: "UTC" }, encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr || child.stdout);
});

test("live summaries disclose topic sampling while counting every recorded message", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "live-summary-samples-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const service = new DailyReportService(new DailyReportStore(path.join(root, "records.json")), {} as never);
  for (let i = 0; i < 40; i++) await service.recordMessage({groupId:"group-a",userId:String(i % 3),userName:"成员",text:`讨论项目 ${i}`,timestamp:new Date(Date.parse("2026-04-15T01:00:00Z")+i*60_000).toISOString()});
  const result = await service.buildChatSummary({groupId:"group-a",request:{label:"今天",mode:"custom_range",startMinute:0,endMinute:1439},now:new Date("2026-04-15T12:00:00Z"),useAiSummary:false,includeStatistics:true});
  assert.match(result,/已收录 40 条消息｜3 人参与/);
  assert.match(result,/24 条均匀抽样/);
});

const baseGroupConfig: GroupBotConfig = {
  groupId: "67890",
  currentSkillId: "assistant",
  allowedSkillIds: ["assistant"],
  switcherUserIds: ["99999"],
  liveChatUserIds: [],
  liveChatDelayMinutes: 5,
  dailyReportEnabled: true,
  dailyReportTime: "17:59",
  dailyReportDateRule: "workday",
  dailyReportTopUserCount: 5,
  holidayCountdownEnabled: true,
  holidayCountdownTime: "09:00",
};

test("DailyReportStore refreshes sent-state after an external write", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "daily-report-store-refresh-"));
  const storePath = path.join(tempDir, "daily-report-store.json");
  try {
    const workerStore = new DailyReportStore(storePath);
    const adminStore = new DailyReportStore(storePath);
    assert.equal(await workerStore.getLastSentDate("67890"), undefined);
    await adminStore.markSent("67890", "2026-08-23");

    const raw = JSON.parse(await readFile(storePath, "utf8")) as { days: Record<string, unknown>; lastSentDateByGroup: Record<string, string> };
    raw.lastSentDateByGroup["67890"] = "2026-08-23";
    await writeFile(storePath, JSON.stringify(raw), "utf8");
    const metadata = await stat(storePath);
    await utimes(storePath, metadata.atime, new Date(metadata.mtimeMs + 1_000));

    assert.equal(await workerStore.getLastSentDate("67890"), "2026-08-23");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("daily report service persists successful rendered output through V3 state", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "daily-report-v3-output-"));
  const db = new SharedDb(path.join(tempDir, "bot-shared.db"));
  try {
    const service = new DailyReportService(
      new DailyReportStore(path.join(tempDir, "unused.json"), new V3StateRepository(db, { stateEncryptionKey: TEST_STATE_KEY })),
      { async generateBroadcastQuip() { return "unused"; } } as never,
    );
    const scheduledAt = new Date("2026-08-20T10:00:00.000Z");

    await service.markSent("67890", scheduledAt, "2026-08-20 群聊日报\n今日消息 12 条");

    assert.deepEqual(await service.getDeliveredReport("67890", "2026-08-20"), {
      groupId: "67890",
      dayKey: "2026-08-20",
      renderedText: "2026-08-20 群聊日报\n今日消息 12 条",
      sentAt: "2026-08-20T10:00:00.000Z",
    });
    assert.equal(await new DailyReportStore("ignored", new V3StateRepository(db, { stateEncryptionKey: TEST_STATE_KEY })).getLastSentDate("67890"), "2026-08-20");

    await service.recordDeliveredReport("67890", "手动日报结果", new Date("2026-08-20T11:00:00.000Z"));
    assert.equal((await service.getDeliveredReport("67890", "2026-08-20"))?.renderedText, "手动日报结果");
    assert.equal(await new DailyReportStore("ignored", new V3StateRepository(db, { stateEncryptionKey: TEST_STATE_KEY })).getLastSentDate("67890"), "2026-08-20");
  } finally {
    db.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("daily report scheduler only fires during the configured minute on weekdays", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "daily-report-service-test-"));
  const storePath = path.join(tempDir, "daily-report-store.json");

  try {
    const service = new DailyReportService(
      new DailyReportStore(storePath),
      {
        async generateDailyReportInsights() {
          return null;
        },
        async generateChatPeriodSummary() {
          return null;
        },
        async generateBroadcastQuip() {
          return "摸完这一会儿，人生都通透了";
        },
      } as never,
    );

    assert.equal(
      await service.shouldSendScheduledReport(
        baseGroupConfig,
        new Date("2026-04-15T17:59:10"),
      ),
      true,
    );
    assert.equal(
      await service.shouldSendScheduledReport(
        baseGroupConfig,
        new Date("2026-04-15T18:00:00"),
      ),
      false,
    );
    assert.equal(
      await service.shouldSendScheduledReport(
        baseGroupConfig,
        new Date("2026-04-18T17:59:00"),
      ),
      false,
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("daily report scheduler follows configured date rules", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "daily-report-date-rule-test-"));
  const storePath = path.join(tempDir, "daily-report-store.json");

  try {
    const service = new DailyReportService(
      new DailyReportStore(storePath),
      {
        async generateChatPeriodSummary() {
          return null;
        },
        async generateBroadcastQuip() {
          return "unused";
        },
      } as never,
    );

    assert.equal(
      await service.shouldSendScheduledReport(
        { ...baseGroupConfig, groupId: "all", dailyReportDateRule: "all" },
        new Date("2026-04-18T17:59:00"),
      ),
      true,
    );
    assert.equal(
      await service.shouldSendScheduledReport(
        { ...baseGroupConfig, groupId: "custom-ok", dailyReportDateRule: "custom", dailyReportWeekdays: [6] },
        new Date("2026-04-18T17:59:00"),
      ),
      true,
    );
    assert.equal(
      await service.shouldSendScheduledReport(
        { ...baseGroupConfig, groupId: "custom-skip", dailyReportDateRule: "custom", dailyReportWeekdays: [1] },
        new Date("2026-04-18T17:59:00"),
      ),
      false,
    );
    assert.equal(
      await service.shouldSendScheduledReport(
        { ...baseGroupConfig, groupId: "smart-workday-skip", dailyReportDateRule: "workday" },
        new Date("2026-01-01T17:59:00"),
      ),
      false,
    );
    assert.equal(
      await service.shouldSendScheduledReport(
        { ...baseGroupConfig, groupId: "smart-workday-adjusted", dailyReportDateRule: "workday" },
        new Date("2026-01-04T17:59:00"),
      ),
      true,
    );
    assert.equal(
      await service.shouldSendScheduledReport(
        { ...baseGroupConfig, groupId: "smart-holiday-adjusted-skip", dailyReportDateRule: "holiday" },
        new Date("2026-01-04T17:59:00"),
      ),
      false,
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("daily report layout is concise and includes model-generated after-work quip", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "daily-report-layout-test-"));
  const storePath = path.join(tempDir, "daily-report-store.json");

  try {
    const service = new DailyReportService(
      new DailyReportStore(storePath),
      {
        async generateBroadcastQuip() {
          return "打卡不是加班许可证，赶紧撤";
        },
      } as never,
    );

    await service.recordMessage({
      groupId: "67890",
      userId: "u1",
      userName: "小王",
      text: "大家早啊",
      timestamp: "2026-04-15T05:12:00",
    });
    await service.recordMessage({
      groupId: "67890",
      userId: "u2",
      userName: "老张",
      text: "今天我来收个尾，先下了",
      timestamp: "2026-04-15T17:45:00",
    });
    await service.recordMessage({
      groupId: "67890",
      userId: "u2",
      userName: "老张",
      text: "中午这个话题我接一下",
      timestamp: "2026-04-15T12:30:00",
    });

    const report = await service.buildReport(
      baseGroupConfig,
      new Date("2026-04-15T17:59:00"),
    );

    assert.match(report, /^2026年04月15日 17:59 星期三 下午好，摸鱼人/m);
    assert.match(report, /^下班了，该回家了，别磨磨叽叽的，打卡不是加班许可证，赶紧撤/m);
    assert.match(report, /今日消息 3 条/);
    assert.match(report, /活跃人数 2 人/);
    assert.match(report, /最热时段/);
    assert.match(report, /发言 TOP5/);
    assert.match(report, /1\. 老张（u2） 2 条/);
    assert.doesNotMatch(report, /今日最高光/);
    assert.doesNotMatch(report, /晨间开场/);
    assert.doesNotMatch(report, /白天收尾/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("daily report uses configured primary names then QQ nicknames with QQ identifiers", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "daily-report-member-name-test-"));
  const storePath = path.join(tempDir, "daily-report-store.json");

  try {
    const service = new DailyReportService(
      new DailyReportStore(storePath),
      {
        async generateBroadcastQuip() {
          return "收工";
        },
      } as never,
    );
    await service.recordMessage({
      groupId: "67890",
      userId: "10001",
      userName: "10001",
      text: "first",
      timestamp: "2026-04-15T10:00:00",
    });
    await service.recordMessage({
      groupId: "67890",
      userId: "10002",
      userName: "消息时昵称",
      text: "second",
      timestamp: "2026-04-15T11:00:00",
    });

    const report = await service.buildReport({ ...baseGroupConfig, manualIdentities: [
      { userIds: ["10001"], names: ["系统主称呼", "其他别名"] },
    ] }, new Date("2026-04-15T17:59:00"), {
      members: [
        { user_id: 10001, card: "当前群名片", nickname: "当前昵称" },
        { user_id: 10002, card: "另一群名片", nickname: "当前QQ昵称" },
      ],
    });

    assert.match(report, /系统主称呼（10001） 1 条/);
    assert.match(report, /当前QQ昵称（10002） 1 条/);
    assert.doesNotMatch(report, /当前群名片|另一群名片|其他别名|消息时昵称/);
    assert.doesNotMatch(report, /1\. 10001 1 条|2\. 10001 1 条/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("daily report keeps stored sender snapshot when member lookup is unavailable", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "daily-report-member-fallback-test-"));
  const storePath = path.join(tempDir, "daily-report-store.json");

  try {
    const service = new DailyReportService(
      new DailyReportStore(storePath),
      { async generateBroadcastQuip() { return "收工"; } } as never,
    );
    await service.recordMessage({
      groupId: "67890",
      userId: "10001",
      userName: "消息时群名片",
      text: "first",
      timestamp: "2026-04-15T10:00:00",
    });

    const report = await service.buildReport(baseGroupConfig, new Date("2026-04-15T17:59:00"), {
      members: [],
    });
    assert.match(report, /消息时群名片（10001） 1 条/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("daily report renders requested ranks up to 20 without changing stored messages", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "daily-report-top20-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new DailyReportStore(path.join(root, "reports.json"));
  const service = new DailyReportService(store, { async generateBroadcastQuip() { return "unused"; } } as never);
  for (let index = 1; index <= 22; index++) {
    await service.recordMessage({ groupId: "67890", userId: String(10000 + index), userName: "同名成员", text: "hello",
      timestamp: `2026-04-15T10:${String(index).padStart(2, "0")}:00` });
  }
  for (const [configured, expected] of [[1, 1], [6, 6], [20, 20], [21, 20], [undefined, 5]] as const) {
    const report = await service.buildReport({ ...baseGroupConfig, dailyReportTopUserCount: configured }, new Date("2026-04-15T17:59:00"), { useAiQuip: false });
    assert.match(report, new RegExp(`发言 TOP${expected}\\n`));
    assert.equal(report.split("\n").filter(line => /^\d+\. /.test(line)).length, expected);
    assert.match(report, /1\. 同名成员（10022） 1 条/);
    if (expected > 1) assert.match(report, /2\. 同名成员（10021） 1 条/);
  }
  assert.equal((await store.getMessages("67890", "2026-04-15"))[0]?.userName, "同名成员");
});

test("daily report identities are group-specific and resolve without a member directory", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "daily-report-identities-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const service = new DailyReportService(new DailyReportStore(path.join(root, "reports.json")), {} as never);
  for (const groupId of ["67890", "100200"]) {
    for (const userId of ["10001", "10002", "10003"]) {
      await service.recordMessage({ groupId, userId, userName: userId, text: "hello", timestamp: "2026-04-15T10:00:00" });
    }
    const primary = groupId === "67890" ? "甲群称呼" : "乙群称呼";
    const report = await service.buildReport({ ...baseGroupConfig, groupId, manualIdentities: [
      { userIds: ["10001", "10002"], names: [primary, "不显示的别名"] },
    ] }, new Date("2026-04-15T17:59:00"), { useAiQuip: false, members: [] });
    assert.ok(report.includes(`${primary}（10001）`));
    assert.ok(report.includes(`${primary}（10002）`));
    assert.match(report, /3\. 10003 1 条/);
    assert.doesNotMatch(report, /不显示的别名|10003（10003）/);
  }
});

test("daily report and chat summary skip ai calls when disabled", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "daily-report-token-control-test-"));
  const storePath = path.join(tempDir, "daily-report-store.json");
  let quipCalls = 0;
  let summaryCalls = 0;

  try {
    const service = new DailyReportService(
      new DailyReportStore(storePath),
      {
        async generateBroadcastQuip() {
          quipCalls += 1;
          return "unused ai quip";
        },
        async generateChatPeriodSummary() {
          summaryCalls += 1;
          return "unused ai summary";
        },
      } as never,
    );

    await service.recordMessage({
      groupId: "67890",
      userId: "u1",
      userName: "Tester",
      text: "hello",
      timestamp: "2026-04-15T10:00:00",
    });

    const report = await service.buildReport(baseGroupConfig, new Date("2026-04-15T17:59:00"), { useAiQuip: false });
    await service.buildChatSummary({
      groupId: "67890",
      request: { mode: "custom_range", label: "today", startMinute: 0, endMinute: 23 * 60 + 59 },
      now: new Date("2026-04-15T18:00:00"),
      useAiSummary: false,
    });

    assert.equal(quipCalls, 0);
    assert.equal(summaryCalls, 0);
    assert.match(report, /今天也辛苦了/);
    assert.doesNotMatch(report, /[�浠璁绠缁锛銆]/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("builds named-period chat summary from stored messages", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "daily-report-chat-summary-test-"));
  const storePath = path.join(tempDir, "daily-report-store.json");

  try {
    const service = new DailyReportService(
      new DailyReportStore(storePath),
      {
        async generateBroadcastQuip() {
          return "unused";
        },
        async generateChatPeriodSummary(args: {
          totalMessages: number;
          participantCount: number;
          periodLabel: string;
          sampleMessages: Array<{ text: string; userName: string }>;
        }) {
          assert.equal(args.periodLabel, "上午");
          assert.equal(args.totalMessages, 2);
          assert.equal(args.participantCount, 2);
          assert.equal(args.sampleMessages.length, 2);
          assert.equal(args.sampleMessages[0]?.text, "早会先过一下需求");
          assert.equal(args.sampleMessages[1]?.text, "行，我补一下接口文档");
          assert.equal(args.sampleMessages[0]?.userName, "当前群名片");
          assert.equal(args.sampleMessages[1]?.userName, "当前QQ昵称");
          return "上午聊天总结\n主要在聊：需求和接口文档\n比较活跃：小王、老张\n整体感觉：推进项目为主";
        },
      } as never,
    );

    await service.recordMessage({
      groupId: "67890",
      userId: "10001",
      userName: "10001",
      text: "早会先过一下需求",
      timestamp: "2026-04-15T09:12:00+08:00",
    });
    await service.recordMessage({
      groupId: "67890",
      userId: "10002",
      userName: "10002",
      text: "行，我补一下接口文档",
      timestamp: "2026-04-15T10:03:00+08:00",
    });
    await service.recordMessage({
      groupId: "67890",
      userId: "u3",
      userName: "阿强",
      text: "晚上去吃什么",
      timestamp: "2026-04-15T19:30:00+08:00",
    });

    const summary = await service.buildChatSummary({
      groupId: "67890",
      request: {
        label: "上午",
        startMinute: 6 * 60,
        endMinute: 11 * 60 + 59,
        mode: "named_period",
      },
      now: new Date("2026-04-15T20:00:00+08:00"),
      members: [
        { user_id: 10001, card: "当前群名片", nickname: "旧昵称" },
        { user_id: 10002, card: "", nickname: "当前QQ昵称" },
      ],
    });

    assert.match(summary, /上午聊天总结/);
    assert.doesNotMatch(summary, /晚上去吃什么/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("returns friendly text when requested range has no messages", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "daily-report-chat-summary-empty-test-"));
  const storePath = path.join(tempDir, "daily-report-store.json");

  try {
    const service = new DailyReportService(
      new DailyReportStore(storePath),
      {
        async generateBroadcastQuip() {
          return "unused";
        },
        async generateChatPeriodSummary() {
          return null;
        },
      } as never,
    );

    const summary = await service.buildChatSummary({
      groupId: "67890",
      request: {
        label: "下午",
        startMinute: 14 * 60,
        endMinute: 17 * 60 + 59,
        mode: "named_period",
      },
      now: new Date("2026-04-15T18:00:00+08:00"),
    });

    assert.equal(summary, "下午这段时间没有可总结的聊天记录");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("fallback summary still points out concrete topics when ai summary is unavailable", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "daily-report-chat-summary-fallback-test-"));
  const storePath = path.join(tempDir, "daily-report-store.json");

  try {
    const service = new DailyReportService(
      new DailyReportStore(storePath),
      {
        async generateBroadcastQuip() {
          return "unused";
        },
        async generateChatPeriodSummary() {
          return null;
        },
      } as never,
    );

    await service.recordMessage({
      groupId: "67890",
      userId: "u1",
      userName: "小王",
      text: "早会先过一下需求，下午再补接口文档",
      timestamp: "2026-04-15T09:12:00+08:00",
    });
    await service.recordMessage({
      groupId: "67890",
      userId: "u2",
      userName: "老张",
      text: "行，我顺手把回滚方案也整理一下",
      timestamp: "2026-04-15T09:20:00+08:00",
    });
    await service.recordMessage({
      groupId: "67890",
      userId: "u3",
      userName: "阿强",
      text: "接口文档晚点我来对一下字段",
      timestamp: "2026-04-15T09:28:00+08:00",
    });

    const summary = await service.buildChatSummary({
      groupId: "67890",
      request: {
        label: "上午",
        startMinute: 6 * 60,
        endMinute: 11 * 60 + 59,
        mode: "named_period",
      },
      now: new Date("2026-04-15T12:00:00+08:00"),
    });

    assert.match(summary, /上午聊天总结/);
    assert.match(summary, /主要在聊：/);
    assert.match(summary, /(需求|接口文档|回滚方案)/);
    assert.match(summary, /典型内容：/);
    assert.doesNotMatch(summary, /这段时间共 3 条消息/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("uses previous day records when request targets yesterday", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "daily-report-chat-summary-yesterday-test-"));
  const storePath = path.join(tempDir, "daily-report-store.json");

  try {
    const service = new DailyReportService(
      new DailyReportStore(storePath),
      {
        async generateBroadcastQuip() {
          return "unused";
        },
        async generateChatPeriodSummary(args: {
          dateLabel: string;
          periodLabel: string;
          totalMessages: number;
          sampleMessages: Array<{ text: string }>;
        }) {
          assert.equal(args.dateLabel, "2026-04-14");
          assert.equal(args.periodLabel, "昨晚");
          assert.equal(args.totalMessages, 1);
          assert.equal(args.sampleMessages[0]?.text, "昨晚在聊发布版本");
          return "昨晚聊天总结\n主要在聊：发布版本\n比较活跃：小王\n整体感觉：节奏还挺赶";
        },
      } as never,
    );

    await service.recordMessage({
      groupId: "67890",
      userId: "u1",
      userName: "小王",
      text: "昨晚在聊发布版本",
      timestamp: "2026-04-14T21:05:00+08:00",
    });
    await service.recordMessage({
      groupId: "67890",
      userId: "u2",
      userName: "老张",
      text: "今天上午聊接口联调",
      timestamp: "2026-04-15T10:05:00+08:00",
    });

    const summary = await service.buildChatSummary({
      groupId: "67890",
      request: {
        label: "昨晚",
        startMinute: 18 * 60,
        endMinute: 23 * 60 + 59,
        mode: "named_period",
        dayOffset: -1,
      },
      now: new Date("2026-04-15T20:00:00+08:00"),
    });

    assert.match(summary, /昨晚聊天总结/);
    assert.doesNotMatch(summary, /接口联调/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("collects cross-day records for fixed range windows", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "daily-report-chat-summary-fixed-cross-day-test-"));
  const storePath = path.join(tempDir, "daily-report-store.json");

  try {
    const service = new DailyReportService(
      new DailyReportStore(storePath),
      {
        async generateBroadcastQuip() {
          return "unused";
        },
        async generateChatPeriodSummary(args: {
          totalMessages: number;
          sampleMessages: Array<{ text: string }>;
        }) {
          assert.equal(args.totalMessages, 2);
          assert.equal(args.sampleMessages[0]?.text, "昨晚继续聊发布");
          assert.equal(args.sampleMessages[1]?.text, "今天上午聊回滚方案");
          return "昨晚到今天上午聊天总结\n主要在聊：发布和回滚\n比较活跃：小王、老张\n整体感觉：事情还没收口";
        },
      } as never,
    );

    await service.recordMessage({
      groupId: "67890",
      userId: "u1",
      userName: "小王",
      text: "昨晚继续聊发布",
      timestamp: "2026-04-14T22:30:00+08:00",
    });
    await service.recordMessage({
      groupId: "67890",
      userId: "u2",
      userName: "老张",
      text: "今天上午聊回滚方案",
      timestamp: "2026-04-15T10:30:00+08:00",
    });
    await service.recordMessage({
      groupId: "67890",
      userId: "u3",
      userName: "阿强",
      text: "今天下午闲聊",
      timestamp: "2026-04-15T15:10:00+08:00",
    });

    const summary = await service.buildChatSummary({
      groupId: "67890",
      request: {
        label: "昨天18:00到今天11:59",
        startMinute: 18 * 60,
        endMinute: 11 * 60 + 59,
        mode: "custom_range",
        dayOffset: -1,
        startDayOffset: -1,
        endDayOffset: 0,
      },
      now: new Date("2026-04-15T20:00:00+08:00"),
    });

    assert.match(summary, /昨晚到今天上午聊天总结/);
    assert.doesNotMatch(summary, /今天下午闲聊/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("collects cross-day records for relative summary windows", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "daily-report-chat-summary-relative-test-"));
  const storePath = path.join(tempDir, "daily-report-store.json");

  try {
    const service = new DailyReportService(
      new DailyReportStore(storePath),
      {
        async generateBroadcastQuip() {
          return "unused";
        },
        async generateChatPeriodSummary(args: {
          totalMessages: number;
          sampleMessages: Array<{ text: string }>;
        }) {
          assert.equal(args.totalMessages, 2);
          assert.equal(args.sampleMessages[0]?.text, "昨晚收尾");
          assert.equal(args.sampleMessages[1]?.text, "今天凌晨继续");
          return "最近半小时聊天总结\n主要在聊：收尾和继续处理\n比较活跃：小王、老张\n整体感觉：跨天还在接着聊";
        },
      } as never,
    );

    await service.recordMessage({
      groupId: "67890",
      userId: "u1",
      userName: "小王",
      text: "昨晚收尾",
      timestamp: "2026-04-14T23:55:00+08:00",
    });
    await service.recordMessage({
      groupId: "67890",
      userId: "u2",
      userName: "老张",
      text: "今天凌晨继续",
      timestamp: "2026-04-15T00:10:00+08:00",
    });
    await service.recordMessage({
      groupId: "67890",
      userId: "u3",
      userName: "阿强",
      text: "太早了先不聊",
      timestamp: "2026-04-14T22:10:00+08:00",
    });

    const summary = await service.buildChatSummary({
      groupId: "67890",
      request: {
        label: "最近半小时",
        startMinute: 0,
        endMinute: 0,
        mode: "relative_window",
        dayOffset: 0,
        relativeDurationMinutes: 30,
      },
      now: new Date("2026-04-15T00:20:00+08:00"),
    });

    assert.match(summary, /最近半小时聊天总结/);
    assert.doesNotMatch(summary, /太早了先不聊/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
