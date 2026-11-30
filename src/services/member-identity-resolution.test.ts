import assert from "node:assert/strict";
import test from "node:test";
import {
  parseMemberIdentityQuery,
  resolveMemberIdentityQuery,
  refreshIdentityDirectory,
} from "./member-identity-query.js";
import type { AiInteractionTarget, GroupBotConfig, NapcatGroupMember } from "../types.js";

const group: GroupBotConfig = {
  groupId: "67890", currentSkillId: "huixian", allowedSkillIds: ["huixian"], liveChatUserIds: [], switcherUserIds: [],
  manualIdentities: [
    { userIds: ["20001"], names: ["成员甲", "甲哥", "群主", "小菜鸡"] },
    { userIds: ["20002"], names: ["成员乙", "同名"] },
    { userIds: ["20003"], names: ["成员丙", "同名"] },
  ],
};
const members: NapcatGroupMember[] = [
  { user_id: 20001, card: "当前甲名片", nickname: "甲昵称" },
  { user_id: 20002, card: "当前乙名片", nickname: "乙昵称" },
  { user_id: 20003, card: "当前丙名片", nickname: "丙昵称" },
];
const mention: AiInteractionTarget[] = [{ userId: "20001", names: ["假名片"], source: "mention" }];
const reply: AiInteractionTarget[] = [{ userId: "20001", names: ["假名片"], source: "reply" }];
const query = (
  text: string,
  targets: AiInteractionTarget[] = [],
  directedByTrustedBotMention = false,
) => parseMemberIdentityQuery(text, group, targets, "12345", { directedByTrustedBotMention });
const resolve = (text: string, targets: AiInteractionTarget[] = []) => resolveMemberIdentityQuery(
  query(text, targets, true)!,
  { group, userId: "20001", targets, botQq: "12345", members },
);

test("directed who and recognize queries resolve every exact saved alias against the live roster", () => {
  for (const text of ["甲哥是谁？", "甲哥是谁啊", "甲哥是哪位 呀？！", "谁是甲哥", "认识甲哥吗", "你认识甲哥吗？"]) {
    const answer = resolve(text);
    assert.equal(answer.status, "resolved");
    assert.deepEqual(answer.targetIds, ["20001"]);
    assert.equal(answer.text, text.includes("认识")
      ? "认识，这位是群里「当前甲名片」（QQ 20001）。"
      : "这位是群里「当前甲名片」（QQ 20001）。");
  }
  assert.equal(resolve("甲哥是不是成员甲").reason, "same_qq");
  assert.equal(resolve("甲哥是不是成员甲").text, "是同一位群友，这两个称呼对应同一个 QQ。");
  assert.equal(resolve("20001是谁啊").reason, "verified_member");
  assert.equal(resolve("他是谁呀", mention).reason, "verified_member");
  assert.equal(query("甲哥是谁啊我也不知道", [], true), undefined);
});

test("bare QQ and a current platform name require a trusted bot mention, real member @, or explicit group scope", () => {
  assert.equal(query("20001是谁"), undefined);
  assert.equal(query("当前甲名片是谁"), undefined);
  assert.equal(query("20001是谁", reply), undefined, "a reply cannot authorize a typed QQ lookup");
  assert.equal(query("当前甲名片是谁", reply), undefined, "a reply cannot authorize a bare platform-name lookup");
  assert.equal(query("他是谁", reply)?.kind, "who", "a reply still identifies a deictic subject");
  assert.equal(query("20001是谁", [], true)?.kind, "who");
  assert.equal(query("当前甲名片是谁", [], true)?.kind, "who");
  assert.equal(query("20001是谁", mention)?.kind, "who");
  assert.equal(query("群里20001是谁")?.kind, "who");
  assert.equal(resolve("20001是谁").text, "这位是群里「当前甲名片」（QQ 20001）。");
  assert.equal(resolve("当前甲名片是谁").text, "这位是群里「当前甲名片」（QQ 20001）。");
  assert.equal(resolve("群里20001是谁").text, "这位是群里「当前甲名片」（QQ 20001）。");
});

test("group-scoped spoken fillers normalize only before the exact lookup", () => {
  const parsed = query("群里说的小菜鸡是谁")!;
  assert.equal(parsed.label, "小菜鸡");
  assert.equal(resolveMemberIdentityQuery(parsed, {
    group, userId: "20002", targets: [], botQq: "12345", members,
  }).text, "这位是群里「当前甲名片」（QQ 20001）。");
  assert.equal(query("群里说的小菜鸡二号是谁")?.label, "小菜鸡二号");
});

test("a fresh roster is required before final identity answers", () => {
  const pending = resolveMemberIdentityQuery(query("甲哥是谁", [], true)!, {
    group, userId: "20001", targets: [], botQq: "12345",
  });
  assert.equal(pending.handled, false);
  assert.equal(pending.needsDirectory, true);
  assert.equal(pending.reason, "directory_required");

  const stale = resolveMemberIdentityQuery(query("甲哥是谁", [], true)!, {
    group, userId: "20001", targets: [], botQq: "12345", members: [],
  });
  assert.equal(stale.handled, true);
  assert.equal(stale.reason, "target_not_current_member");

  const comparison = resolveMemberIdentityQuery(query("甲哥是不是成员甲", [], true)!, {
    group, userId: "20001", targets: [], botQq: "12345",
  });
  assert.equal(comparison.handled, false);
  assert.equal(comparison.needsDirectory, true);
  assert.equal(resolve("甲哥是不是成员甲").reason, "same_qq");
});

test("real mentions, self, duplicates and privacy never guess or leak", () => {
  assert.equal(resolve("他是谁", mention).text, "这位是群里「当前甲名片」（QQ 20001）。");
  assert.equal(resolve("我是谁").text, "你是群里「当前甲名片」（QQ 20001）。");
  const duplicate = resolveMemberIdentityQuery(query("同名是谁", [], true)!, {
    group, userId: "20001", targets: [], botQq: "12345", members,
  });
  assert.equal(duplicate.reason, "ambiguous_saved_alias");

  const privacy = resolveMemberIdentityQuery(query("甲哥是谁", [], true)!, {
    group: { ...group, memoryDisabledUserIds: ["20001"] }, userId: "20002", targets: [], botQq: "12345", members,
  });
  assert.equal(privacy.reason, "privacy_opt_out");
  assert.equal(privacy.text, "暂时不能提供这位成员的身份资料。");
  assert.doesNotMatch(privacy.text, /20001|当前甲名片/u);

  const comparisonPrivacy = resolveMemberIdentityQuery(query("甲哥是不是陌生人", [], true)!, {
    group: { ...group, memoryDisabledUserIds: ["20001"] }, userId: "20002", targets: [], botQq: "12345", members,
  });
  assert.equal(comparisonPrivacy.handled, true);
  assert.equal(comparisonPrivacy.reason, "privacy_opt_out");
  assert.equal(comparisonPrivacy.text, "暂时不能提供这位成员的身份资料。");
});

test("alias ambiguity and alias-plus-mention conflicts validate every candidate before clarifying", () => {
  const duplicate = query("同名是谁", [], true)!;
  const departed = resolveMemberIdentityQuery(duplicate, {
    group, userId: "20001", targets: [], botQq: "12345", members: members.slice(0, 2),
  });
  assert.equal(departed.reason, "target_not_current_member");
  assert.doesNotMatch(departed.text, /不止一位|同名|20003/u);

  const privateDuplicate = resolveMemberIdentityQuery(duplicate, {
    group: { ...group, memoryDisabledUserIds: ["20003"] }, userId: "20001", targets: [], botQq: "12345", members,
  });
  assert.equal(privateDuplicate.reason, "privacy_opt_out");
  assert.equal(privateDuplicate.text, "暂时不能提供这位成员的身份资料。");
  assert.deepEqual(privateDuplicate.targetIds, []);

  const conflictingMention = resolveMemberIdentityQuery(query("成员乙是谁", mention, true)!, {
    group: { ...group, memoryDisabledUserIds: ["20001"] }, userId: "20002", targets: mention, botQq: "12345", members,
  });
  assert.equal(conflictingMention.reason, "privacy_opt_out");
  assert.equal(conflictingMention.text, "暂时不能提供这位成员的身份资料。");
  assert.deepEqual(conflictingMention.targetIds, []);
});

test("directory refresh is bounded, propagates failure and ignores late completions", async () => {
  assert.deepEqual(await refreshIdentityDirectory(async () => members, 20), members);
  await assert.rejects(refreshIdentityDirectory(async () => { throw new Error("offline"); }, 20), /offline/);
  let finish!: (value: NapcatGroupMember[]) => void;
  await assert.rejects(refreshIdentityDirectory(() => new Promise(resolve => { finish = resolve; }), 10), /identity_directory_timeout/);
  finish(members);
});
