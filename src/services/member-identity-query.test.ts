import assert from "node:assert/strict";
import test from "node:test";
import {
  IDENTITY_UNCONFIRMED,
  answerIdentityCheck,
  identityCheckNeedsDirectory,
  isDeicticImagePersonQuestion,
  isExplicitImagePersonQuestion,
  isMemberIdentityQuerySyntax,
  isSavedIdentityComparisonSyntax,
  parseIdentityCheck,
  parseMemberIdentityQuery,
  refreshIdentityDirectory,
  resolveMemberIdentityQuery,
} from "./member-identity-query.js";
import type { GroupBotConfig, NapcatGroupMember } from "../types.js";

const group: GroupBotConfig = {
  groupId: "1", currentSkillId: "huixian", allowedSkillIds: ["huixian"], liveChatUserIds: [], switcherUserIds: [],
  manualIdentities: [
    { userIds: ["1418509802"], names: ["鸡哥", "鸡某"] },
    { userIds: ["429462108"], names: ["悠米", "重名"] },
    { userIds: ["2458031445"], names: ["外包仙人", "重名"] },
  ],
};
const members: NapcatGroupMember[] = [{ user_id: 1418509802, card: "成都林心如", nickname: "☉_☉" }];

test("deictic person questions are available to an established image anchor without widening named identity queries", () => {
  for (const text of ["这是哪位", "这是谁？", "这个人是谁", "图里是谁", "图片中这人是哪位", "照片上的人是谁", "她是谁啊"]) {
    assert.equal(isDeicticImagePersonQuestion(text), true, text);
  }
  for (const text of ["这是哪位", "这是谁？", "这个人是谁", "图里是谁", "图片中这人是哪位", "照片上的人是谁", "这张图里是谁", "图里这是谁", "图中这个是谁", "照片上这位是谁", "请问， 图里 这 是 谁？", "麻烦你看看这张图片里这个人是谁啊？"]) {
    assert.equal(isExplicitImagePersonQuestion(text), true, text);
  }
  for (const text of ["他是谁", "她是谁", "鸡哥是谁", "@1418509802 他是谁"]) {
    assert.equal(isExplicitImagePersonQuestion(text), false, text);
  }
  for (const text of ["鸡哥是谁", "谁是鸡哥", "我是谁", "群里他是谁", "@1418509802 他是谁", "这是什么"]) {
    assert.equal(isDeicticImagePersonQuestion(text), false, text);
  }
});

test("a single real mention may use a narrowly defined spoken pronoun shell", () => {
  const mention = [{ userId: "1418509802", names: [], source: "mention" as const }];
  for (const [text, label] of [
    ["然后再 @1418509802 问他是谁", "他"],
    ["再 @1418509802 问一下她是哪位", "她"],
    ["那就请 @1418509802 问这个人是谁", "这个人"],
  ] as const) {
    const query = parseMemberIdentityQuery(text, group, mention, "99")!;
    assert.equal(query.label, label, text);
    const answer = resolveMemberIdentityQuery(query, { group, userId: "100", targets: mention, botQq: "99", members });
    assert.equal(answer.reason, "verified_member", text);
    assert.deepEqual(answer.targetIds, ["1418509802"], text);
  }

  const conflictingMention = [{ userId: "429462108", names: [], source: "mention" as const }];
  const alias = parseMemberIdentityQuery("@429462108 鸡哥是谁", group, conflictingMention, "99")!;
  assert.equal(alias.label, "鸡哥", "a semantic alias must not become the mentioned person");
  assert.equal(
    resolveMemberIdentityQuery(alias, {
      group,
      userId: "100",
      targets: conflictingMention,
      botQq: "99",
      members: [...members, { user_id: 429462108, card: "悠米" }],
    }).reason,
    "target_conflict",
  );
  const wrappedAlias = parseMemberIdentityQuery("然后再 @429462108 问鸡哥是谁", group, conflictingMention, "99")!;
  assert.match(wrappedAlias.label, /鸡哥$/u, "the spoken shell must not erase a meaningful alias");
  assert.notEqual(
    resolveMemberIdentityQuery(wrappedAlias, {
      group,
      userId: "100",
      targets: conflictingMention,
      botQq: "99",
      members: [...members, { user_id: 429462108, card: "悠米" }],
    }).targetIds[0],
    "429462108",
    "a meaningful alias inside the shell must not silently become the @ target",
  );

  const multipleMentions = [
    { userId: "1418509802", names: [], source: "mention" as const },
    { userId: "429462108", names: [], source: "mention" as const },
  ];
  assert.notEqual(
    parseMemberIdentityQuery("@1418509802 @429462108 然后再问他是谁", group, multipleMentions, "99")!.label,
    "他",
    "the shortcut must not choose among multiple real mentions",
  );
  assert.equal(
    parseMemberIdentityQuery("然后再 @1418509802 问他是谁", group, [], "99"),
    undefined,
    "typed @ text without a platform mention must not authorize the shortcut",
  );
});

test("identity checks require an exact saved anchor and compare exact QQ mappings", () => {
  assert.equal(parseIdentityCheck("苹果是不是水果", group, [], "99"), undefined);
  assert.equal(parseIdentityCheck("小鸡哥是不是成都林心如", group, [], "99"), undefined);
  assert.equal(parseIdentityCheck("1418509802是不是成都林心如", group, [], "99"), undefined);
  const same = parseIdentityCheck("鸡哥是不是鸡某？", group, [], "99")!;
  assert.equal(identityCheckNeedsDirectory(same, group), false);
  assert.equal(answerIdentityCheck(same, group).reason, "same_qq");
  assert.equal(answerIdentityCheck(parseIdentityCheck("鸡哥是不是悠米", group, [], "99")!, group).reason, "different_qq");
  assert.equal(answerIdentityCheck(parseIdentityCheck("鸡哥是不是成都林心如", group, [], "99")!, group, members).reason, "same_qq");
  const aliasAndCard = parseMemberIdentityQuery("鸡哥是不是成都林心如", group, [], "99")!;
  const unresolvedAliasAndCard = resolveMemberIdentityQuery(aliasAndCard, { group, userId: "100", targets: [], botQq: "99" });
  assert.equal(unresolvedAliasAndCard.handled, false);
  assert.equal(unresolvedAliasAndCard.needsDirectory, true);
  assert.equal(
    resolveMemberIdentityQuery(aliasAndCard, { group, userId: "100", targets: [], botQq: "99", members }).reason,
    "same_qq",
  );
  const unmatchedAliasAndCard = parseMemberIdentityQuery("鸡哥是不是陌生人", group, [], "99")!;
  assert.equal(
    resolveMemberIdentityQuery(unmatchedAliasAndCard, { group, userId: "100", targets: [], botQq: "99" }).needsDirectory,
    true,
  );
  assert.equal(
    resolveMemberIdentityQuery(unmatchedAliasAndCard, { group, userId: "100", targets: [], botQq: "99", members: [] }).reason,
    "target_not_current_member",
  );
  assert.equal(isSavedIdentityComparisonSyntax("鸡哥是不是鸡某", group), true);
  assert.equal(isSavedIdentityComparisonSyntax("鸡哥是不是陌生人", group), false);
  const mention = [{ userId: "1418509802", names: [], source: "mention" as const }];
  assert.equal(answerIdentityCheck(parseIdentityCheck("@1418509802 他是不是鸡哥", group, mention, "99")!, group).reason, "same_qq");
  assert.equal(answerIdentityCheck(parseIdentityCheck("他是不是鸡哥", group, [{ userId: "1418509802", names: [], source: "reply" }], "99")!, group).reason, "same_qq");
});

test("ordinary comparison candidates explicitly fall back without an identity clarification", () => {
  const mention = [{ userId: "1418509802", names: [], source: "mention" as const }];
  const resolve = (text: string) => resolveMemberIdentityQuery(
    parseMemberIdentityQuery(text, group, mention, "99")!,
    { group, userId: "100", targets: mention, botQq: "99" },
  );
  const relationship = resolve("@1418509802 她是不是暗恋我");
  assert.equal(relationship.status, "fallback");
  assert.equal(relationship.handled, false);
  assert.equal(relationship.needsDirectory, false);
  assert.equal(parseMemberIdentityQuery("@1418509802 先说一句，她是不是喜欢我", group, mention, "99"), undefined);
  assert.equal(isMemberIdentityQuerySyntax("她是不是喜欢我"), false);
  assert.equal(isMemberIdentityQuerySyntax("@1418509802 她是不是喜欢我"), false);
  assert.equal(isMemberIdentityQuerySyntax("@1418509802 他是谁"), true);

  const typedAtWithReply = [{ userId: "1418509802", names: [], source: "reply" as const }];
  const typedAt = resolveMemberIdentityQuery(
    parseMemberIdentityQuery("@1418509802是不是鸡哥", group, typedAtWithReply, "99")!,
    { group, userId: "100", targets: typedAtWithReply, botQq: "99", members },
  );
  assert.equal(typedAt.status, "fallback", "a reply does not authorize a typed @QQ operand");
  assert.equal(typedAt.handled, false);
});

test("directory duplicates, unknowns and explicit conflicting objects never guess", () => {
  const check = parseIdentityCheck("鸡哥是不是成都林心如", group, [], "99")!;
  assert.equal(answerIdentityCheck(check, group, [...members, { user_id: 20001, card: "成都林心如" }]).reason, "mapping_not_unique");
  assert.equal(answerIdentityCheck(check, group, []).handled, false);
  assert.equal(answerIdentityCheck(parseIdentityCheck("重名是不是成都林心如", group, [], "99")!, group, members).reason, "mapping_not_unique");
  const mention = [{ userId: "1418509802", names: [], source: "mention" as const }];
  assert.equal(answerIdentityCheck(parseIdentityCheck("他是不是成都林心如", group, mention, "99")!, group, members).reason, "same_qq");
  assert.equal(answerIdentityCheck({ ...check, explicitIds: ["429462108"] }, group, members).reason, "target_conflict");
  const multipleTargets = parseIdentityCheck("他是不是鸡哥", group, [
    { userId: "1418509802", names: [], source: "mention" },
    { userId: "429462108", names: [], source: "reply" },
  ], "99")!;
  assert.equal(identityCheckNeedsDirectory(multipleTargets, group), false);
  const multipleTargetAnswer = answerIdentityCheck(multipleTargets, group);
  assert.equal(multipleTargetAnswer.handled, true);
  assert.equal(multipleTargetAnswer.reason, "target_conflict");
  assert.equal(multipleTargetAnswer.text, IDENTITY_UNCONFIRMED);
  const unknownWithMultipleTargets = parseIdentityCheck("他是不是陌生人", group, [
    { userId: "1418509802", names: [], source: "mention" },
    { userId: "429462108", names: [], source: "reply" },
  ], "99")!;
  const unknownWithMultipleTargetsAnswer = answerIdentityCheck(unknownWithMultipleTargets, group);
  assert.equal(unknownWithMultipleTargetsAnswer.handled, true);
  assert.equal(unknownWithMultipleTargetsAnswer.reason, "target_conflict");
  assert.equal(unknownWithMultipleTargetsAnswer.text, IDENTITY_UNCONFIRMED);
  const unknownWithConflictingTarget = parseIdentityCheck("鸡哥是不是陌生人", group, [
    { userId: "429462108", names: [], source: "mention" },
  ], "99")!;
  const unknownWithConflictingTargetAnswer = answerIdentityCheck(unknownWithConflictingTarget, group);
  assert.equal(unknownWithConflictingTargetAnswer.handled, true);
  assert.equal(unknownWithConflictingTargetAnswer.reason, "target_conflict");
  assert.equal(unknownWithConflictingTargetAnswer.text, IDENTITY_UNCONFIRMED);
  assert.equal(answerIdentityCheck(parseIdentityCheck("鸡哥是不是@1418509802", group, mention, "99")!, group).reason, "same_qq");
  assert.equal(answerIdentityCheck(parseIdentityCheck("@1418509802是不是鸡哥", group, mention, "99")!, group).reason, "same_qq");
  assert.equal(answerIdentityCheck(parseIdentityCheck("鸡哥是不是@429462108", group, [{ userId: "429462108", names: [], source: "mention" }], "99")!, group).reason, "different_qq");
  assert.equal(answerIdentityCheck(parseIdentityCheck("鸡哥是不是@1418509802", group, [], "99")!, group).handled, false, "typed @ alone cannot authorize identity mapping");
});

test("a quoted author does not turn questions about the message into identity checks", () => {
  const reply = [{ userId: "20002", names: [], source: "reply" as const }];
  const mention = [{ userId: "20003", names: [], source: "mention" as const }];
  for (const text of ["这个统计是不是不包含某些渠道的调用量", "这份数据是否是按周汇总", "这条消息是不是少了一段", "是不是只按周汇总"]) {
    assert.equal(parseMemberIdentityQuery(text, group, reply, "99", { directedByTrustedBotMention: true }), undefined, text);
  }
  assert.equal(parseIdentityCheck("@20003 这份数据是不是按周汇总", group, [...reply, ...mention], "99"), undefined);
});

test("directory refresh is bounded, propagates failure and ignores late completions", async () => {
  assert.deepEqual(await refreshIdentityDirectory(async () => members, 20), members);
  await assert.rejects(refreshIdentityDirectory(async () => { throw new Error("offline"); }, 20), /offline/);
  let finish!: (members: NapcatGroupMember[]) => void;
  await assert.rejects(refreshIdentityDirectory(() => new Promise(resolve => { finish = resolve; }), 10), /identity_directory_timeout/);
  finish(members);
});
