import type { AiInteractionTarget, GroupBotConfig, NapcatGroupMember } from "../types.js";

export const IDENTITY_UNCONFIRMED = "暂时无法确认这两个称呼是否指同一位群友，请明确 @ 或回复要核对的成员。";
const IDENTITY_DIRECTORY_UNAVAILABLE = "暂时无法核验当前群成员，请稍后重试或使用真实 @ 指定成员。";
const IDENTITY_PRIVACY_UNAVAILABLE = "暂时不能提供这位成员的身份资料。";
const normalize = (text: string) => text.normalize("NFKC").toLocaleLowerCase("zh-CN").replace(/\s+/gu, "");

function exactAliasIds(group: GroupBotConfig, label: string): string[] {
  if (!label || /^\d+$/u.test(label)) return [];
  return [...new Set((group.manualIdentities ?? [])
    .filter(identity => identity.names.some(name => normalize(name) === normalize(label)))
    .flatMap(identity => identity.userIds))];
}

export interface MemberIdentityQuery {
  kind: "who" | "recognize" | "self" | "compare";
  label: string;
  groupScoped?: boolean;
  /** A real platform @bot segment, never text that merely resembles one. */
  directedByTrustedBotMention?: boolean;
  check?: IdentityCheck;
}

export interface MemberIdentityQueryOptions {
  /** Enables an exact, current-group lookup for a bare QQ/name question. */
  directedByTrustedBotMention?: boolean;
}

export interface MemberIdentityResolution {
  kind: MemberIdentityQuery["kind"];
  status: "resolved" | "ambiguous" | "unknown" | "conflict" | "fallback";
  source: "saved_alias" | "member_object" | "current_speaker" | "directory";
  targetIds: string[];
  reason: string;
  text: string;
  needsDirectory: boolean;
  /** Whether the caller should send the deterministic identity response. */
  handled: boolean;
}

const personPronoun = /^(?:他|她|这位|这人|这个人|这位群友)$/u;
const WHO_QUESTION_PARTICLES = "(?:\\s*[吗嘛呢啊呀哇啦哦呐哈]){0,3}";
const WHO_QUESTION_PUNCTUATION = /[?？。!！~～\s]+$/u;
const trailingWhoParticles = new RegExp(`${WHO_QUESTION_PARTICLES}$`, "u");
const namedWhoQuestion = new RegExp(
  `^(?:请问|告诉我|说说|你知道|你还记得|知道|还记得)?(.{0,40}?)(?:是谁|是哪位|是哪个)${WHO_QUESTION_PARTICLES}$`,
  "u",
);
const realTargetIds = (targets: AiInteractionTarget[], botQq: string) => [...new Set(targets
  .filter(target => target.source === "mention" || target.source === "reply")
  .flatMap(target => target.userId && target.userId !== botQq ? [target.userId] : []))];
const realMentionIds = (targets: AiInteractionTarget[], botQq: string) => [...new Set(targets
  .filter(target => target.source === "mention")
  .flatMap(target => target.userId && target.userId !== botQq ? [target.userId] : []))];

// This is deliberately a complete sentence shell rather than a general
// filler-removal rule.  It only covers forms such as "然后再 @成员 问他是谁";
// a real alias after the @ must remain untouched so normal conflict handling
// can still ask which person the sender meant.
const spokenMentionPronounShell = /^(?:然后(?:再)?|再|那就)[，,：:\s]*(?:(?:请|麻烦你|帮我)[，,：:\s]*)?(?:问一下|问问|问)[，,：:\s]*(他|她|这位|这人|这个人|这位群友)$/u;

function normalizeSingleMentionPronounShell(
  raw: string,
  targets: AiInteractionTarget[],
  botQq: string,
): string {
  const memberMentions = targets.filter(target => target.source === "mention" && target.userId && target.userId !== botQq);
  // Do not collapse a pronoun if a reply/second @ introduces another person.
  if (memberMentions.length !== 1 || realTargetIds(targets, botQq).length !== 1) return raw;
  return spokenMentionPronounShell.exec(raw.normalize("NFKC").trim())?.[1] ?? raw;
}

function normalizeDeicticImagePersonQuestion(text: string): string {
  return text.normalize("NFKC").trim()
    .replace(/^(?:(?:请问|请|麻烦(?:你)?|帮我|(?:你(?:帮我)?)?(?:看看|看下|看一下)|告诉我|说说|你知道)[，,：:\s]*)+/u, "")
    .replace(WHO_QUESTION_PUNCTUATION, "")
    .replace(trailingWhoParticles, "")
    .replace(/\s+/gu, "");
}

/**
 * A visual-deictic person question that should ask for a picture when no
 * image anchor exists. It deliberately excludes names, @ mentions and pronouns.
 */
export function isExplicitImagePersonQuestion(text: string): boolean {
  const value = normalizeDeicticImagePersonQuestion(text);
  return /^(?:这|这个|这位|这人|这个人)(?:是)?(?:谁|哪位|哪个)$/u.test(value) ||
    /^(?:(?:这|那)(?:张)?(?:图|图片|照片)|图|图片|照片)(?:里|中|上)?(?:的)?(?:(?:这|那)(?:个(?:人)?|位|人)?|此人|人|人物)?(?:是)?(?:谁|哪位|哪个)$/u.test(value);
}

/**
 * These phrases identify the subject by visual deixis, not by a member name.
 * They only mean "use the image" after the caller has already established a
 * same-group image anchor; on their own, they remain ordinary identity syntax.
 */
export function isDeicticImagePersonQuestion(text: string): boolean {
  return isExplicitImagePersonQuestion(text) || /^(?:他|她)(?:是)?(?:谁|哪位)$/u.test(normalizeDeicticImagePersonQuestion(text));
}

function identityLabel(text: string): { kind: "who" | "recognize"; label: string; groupScoped: boolean } | undefined {
  const question = text.normalize("NFKC").trim().replace(WHO_QUESTION_PUNCTUATION, "");
  const value = question.replace(/(?:吗|嘛|呢)$/u, "").trim();
  const who = question.match(namedWhoQuestion);
  const reverse = value.match(/^(?:请问)?谁是(.{1,40})$/u);
  const recognize = value.match(/^(?:你)?(?:认识|认得)(.{1,40})$/u);
  const label = (who?.[1] ?? reverse?.[1] ?? recognize?.[1])?.trim();
  if (label === undefined) return undefined;
  const groupScoped = /^(?:群里|本群|我们群)(?:的)?/u.test(label);
  return { kind: recognize ? "recognize" : "who", label: label.replace(/^(?:群里|本群|我们群)(?:的)?/u, "").trim(), groupScoped };
}

/**
 * Removes only a small set of conversational fillers that can occur between
 * an explicit group anchor and an exact member label. This is intentionally
 * not fuzzy matching: spelling, aliases and platform names remain exact.
 */
export function normalizeIdentityLookupLabel(
  raw: string,
  context: { groupScoped: boolean; hasVerifiedMemberAnchor: boolean },
): string {
  let value = raw.normalize("NFKC").trim();
  if (!context.groupScoped && !context.hasVerifiedMemberAnchor) return value;
  // "群里说的小菜鸡是谁" and "@成员 叫做什么" are common spoken forms.
  // At most two adjacent fillers are removed so a real name is never scanned
  // or shortened beyond this syntactic position.
  for (let index = 0; index < 2; index += 1) {
    const next = value.replace(
      /^(?:(?:说的?|叫(?:做|作)?|称(?:作|为)?)(?:的)?|(?:那个|这位)(?:叫)?)(?:[，,：:\s]*)/u,
      "",
    ).trim();
    if (next === value) break;
    value = next;
  }
  return value;
}

/** A cheap syntactic check for queue routing; it never authorizes member data reads. */
export function isMemberIdentityQuerySyntax(text: string): boolean {
  return Boolean(identityLabel(text.replace(/@\d+\b/gu, "").trim()));
}

/** Saved aliases can be isolated before routing because both operands are already verified. */
export function isSavedIdentityComparisonSyntax(text: string, group: GroupBotConfig): boolean {
  const check = parseIdentityCheck(text, group, [], "");
  return Boolean(
    check && !check.fallbackReason &&
    exactAliasIds(group, check.left).length > 0 &&
    exactAliasIds(group, check.right).length > 0,
  );
}

/** Unknown unanchored names stay ordinary questions, including public figures. */
export function parseMemberIdentityQuery(
  text: string,
  group: GroupBotConfig,
  targets: AiInteractionTarget[],
  botQq: string,
  options: MemberIdentityQueryOptions = {},
): MemberIdentityQuery | undefined {
  if (isExplicitImagePersonQuestion(text)) return undefined;
  const check = parseIdentityCheck(text, group, targets, botQq);
  if (check) return { kind: "compare", label: check.left, check };
  const explicit = realTargetIds(targets, botQq);
  const mentioned = realMentionIds(targets, botQq);
  const parsed = identityLabel(text.replace(/@(\d+)\b/gu, (token, id: string) => explicit.includes(id) ? "" : token).trim());
  if (!parsed) return undefined;
  const spokenLabel = parsed.kind === "who"
    ? normalizeSingleMentionPronounShell(parsed.label, targets, botQq)
    : parsed.label;
  const label = normalizeIdentityLookupLabel(spokenLabel, {
    groupScoped: parsed.groupScoped,
    // A quoted/replied-to author remains useful for "他是谁", but it must
    // never authorize a typed QQ or bare platform-name directory lookup.
    hasVerifiedMemberAnchor: mentioned.length > 0,
  });
  if (/^(?:我|本人|自己)$/u.test(label)) return { ...parsed, label, kind: "self", directedByTrustedBotMention: options.directedByTrustedBotMention === true };
  const savedAlias = exactAliasIds(group, label).length > 0;
  const canReadCurrentGroup = parsed.groupScoped || options.directedByTrustedBotMention === true || mentioned.length > 0 || savedAlias;
  if (!canReadCurrentGroup && !personPronoun.test(label)) return undefined;
  return { ...parsed, label, directedByTrustedBotMention: options.directedByTrustedBotMention === true };
}

export function resolveMemberIdentityQuery(query: MemberIdentityQuery, args: {
  group: GroupBotConfig; userId: string; targets: AiInteractionTarget[]; botQq: string;
  members?: NapcatGroupMember[]; senderCard?: string; senderNickname?: string;
}): MemberIdentityResolution {
  const { group } = args;
  const members = args.members ?? [];
  const explicit = realTargetIds(args.targets, args.botQq);
  if (query.kind === "compare") {
    // A deterministic comparison still identifies group members. Resolve it
    // only after a current roster read so departed and privacy-opted-out
    // accounts never leak through a saved alias.
    if (!query.check!.fallbackReason && args.members === undefined) {
      return {
        kind: query.kind,
        status: "fallback",
        source: explicit.length ? "member_object" : "saved_alias",
        targetIds: [],
        reason: "directory_required",
        text: "",
        needsDirectory: true,
        handled: false,
      };
    }
    const answer = answerIdentityCheck(query.check!, group, members);
    if (!query.check!.fallbackReason && answer.targetIds.length) {
      const currentIds = new Set(members.map(member => String(member.user_id)));
      if (answer.targetIds.some(id => !currentIds.has(id))) {
        return {
          kind: query.kind, status: "unknown", source: explicit.length ? "member_object" : "saved_alias",
          targetIds: [], reason: "target_not_current_member",
          text: "这个成员不在当前群成员目录中，请使用真实 @ 重新确认。", needsDirectory: false, handled: true,
        };
      }
      if (answer.targetIds.some(id => (group.memoryDisabledUserIds ?? []).includes(id))) {
        return {
          kind: query.kind, status: "unknown", source: explicit.length ? "member_object" : "saved_alias",
          targetIds: [], reason: "privacy_opt_out", text: IDENTITY_PRIVACY_UNAVAILABLE,
          needsDirectory: false, handled: true,
        };
      }
    }
    return {
      kind: query.kind,
      status: !answer.handled ? "fallback" : ["same_qq", "different_qq"].includes(answer.reason) ? "resolved" : answer.reason === "target_conflict" ? "conflict" : "ambiguous",
      source: explicit.length ? "member_object" : "saved_alias",
      ...answer,
      needsDirectory: !answer.handled && args.members === undefined && identityCheckNeedsDirectory(query.check!, group),
    };
  }
  const aliases = query.kind === "self" ? [args.userId] : exactAliasIds(group, query.label);
  const sourceForAlias: MemberIdentityResolution["source"] = query.kind === "self" ? "current_speaker" : aliases.length ? "saved_alias" : "member_object";
  const result = (
    status: MemberIdentityResolution["status"],
    source: MemberIdentityResolution["source"],
    targetIds: string[],
    reason: string,
    text: string,
    needsDirectory = false,
    handled = true,
  ): MemberIdentityResolution => ({ kind: query.kind, status, source, targetIds, reason, text, needsDirectory, handled });

  const literalAt = /^@(\d+)$/u.exec(query.label)?.[1];
  const mentionIds = realMentionIds(args.targets, args.botQq);
  if (literalAt && !mentionIds.includes(literalAt)) {
    return result("unknown", "member_object", [], "unverified_mention", "请使用消息里的真实 @ 指定成员。");
  }
  if (query.kind !== "self" && (!query.label || personPronoun.test(query.label) || literalAt) && explicit.length !== 1) {
    return result("ambiguous", "member_object", explicit, "missing_member_object", "你指的是哪位？@ 一下或引用他的消息就行。");
  }

  // A group identity answer must be tied to a fresh directory response. This
  // prevents stale aliases from identifying a member who has since left.
  if (args.members === undefined) {
    return result("unknown", sourceForAlias, aliases.length ? aliases : explicit, "directory_required", "", true, false);
  }

  // An alias conflict or duplicate is itself identity information. Validate
  // every candidate against the freshly read roster (and privacy opt-out)
  // before returning either clarification, including a real @ which conflicts
  // with a saved alias.
  const identityCandidates = [...new Set([...aliases, ...explicit])];
  const currentMemberIds = new Set(members.map(member => String(member.user_id)));
  if (identityCandidates.some(id => (group.memoryDisabledUserIds ?? []).includes(id))) {
    return result("unknown", sourceForAlias, [], "privacy_opt_out", IDENTITY_PRIVACY_UNAVAILABLE);
  }
  if (identityCandidates.some(id => !currentMemberIds.has(id))) {
    return result("unknown", sourceForAlias, [], "target_not_current_member", "这个成员不在当前群成员目录中，请使用真实 @ 重新确认。");
  }
  if (aliases.length > 1) {
    return result("ambiguous", "saved_alias", aliases, "ambiguous_saved_alias", "这个称呼对应不止一位群友，你 @ 一下要问的那位？");
  }
  if (query.kind !== "self" && aliases.length && explicit.some(id => id !== aliases[0])) {
    return result("conflict", sourceForAlias, aliases, "target_conflict", "你问的是这个外号对应的人，还是你 @ 或引用的那位？");
  }

  let ids: string[];
  let source: MemberIdentityResolution["source"];
  if (query.kind === "self") {
    ids = [args.userId];
    source = "current_speaker";
  } else if (aliases.length === 1) {
    ids = aliases;
    source = "saved_alias";
  } else if (literalAt) {
    ids = [literalAt];
    source = "member_object";
  } else if (!query.label || personPronoun.test(query.label)) {
    ids = explicit;
    source = "member_object";
  } else if (/^\d+$/u.test(query.label)) {
    ids = members.filter(member => String(member.user_id) === query.label).map(member => String(member.user_id));
    source = "directory";
  } else {
    ids = [...new Set(members
      .filter(member => [member.card, member.nickname].some(name => name && normalize(name) === normalize(query.label)))
      .map(member => String(member.user_id)))];
    source = "directory";
  }

  if (ids.length > 1) {
    return result("ambiguous", source, ids, "duplicate_platform_name", "群里不止一位用这个名字，你 @ 一下要问的那位？");
  }
  if (!ids.length) {
    // A bare, bot-addressed ordinary name can still be a public-figure or
    // normal knowledge question. Once the fresh current-group lookup finds
    // no exact member, return it to normal chat. Group-scoped and numeric
    // forms remain deterministic identity requests and never guess.
    if (!query.groupScoped && query.directedByTrustedBotMention === true &&
        !/^\d+$/u.test(query.label) && !aliases.length && !literalAt && !explicit.length) {
      return result("fallback", source, [], "unknown_member_name", "", false, false);
    }
    return result("unknown", source, [], /^\d+$/u.test(query.label) ? "unknown_member_qq" : "unknown_member_name", "这个称呼还没对上当前群里的具体成员，你 @ 一下那位？");
  }
  if (query.kind !== "self" && explicit.some(id => id !== ids[0])) {
    return result("conflict", source, ids, "target_conflict", "这个名字和你 @ 或引用的成员对不上，你问哪位？");
  }

  const userId = ids[0]!;
  const member = members.find(item => String(item.user_id) === userId);
  if (!member) {
    return result("unknown", source, [userId], "target_not_current_member", "这个成员不在当前群成员目录中，请使用真实 @ 重新确认。");
  }
  if ((group.memoryDisabledUserIds ?? []).includes(userId)) {
    return result("unknown", source, [userId], "privacy_opt_out", IDENTITY_PRIVACY_UNAVAILABLE);
  }
  const platformName = member.card?.trim() || member.nickname?.trim();
  if (query.kind === "self") {
    return result("resolved", source, [userId], "current_speaker", platformName
      ? `你是群里「${platformName}」（QQ ${userId}）。`
      : `你是当前群成员（QQ ${userId}）。`);
  }
  const intro = query.kind === "recognize" ? "认识，" : "";
  return result("resolved", source, [userId], "verified_member", platformName
    ? `${intro}这位是群里「${platformName}」（QQ ${userId}）。`
    : `${intro}这位是当前群成员（QQ ${userId}）。`);
}

/** Never fall through to the language model when the real-time roster is unavailable. */
export function memberIdentityDirectoryUnavailableResolution(query: MemberIdentityQuery): MemberIdentityResolution {
  return {
    kind: query.kind,
    status: "unknown",
    source: "directory",
    targetIds: [],
    reason: "member_directory_unavailable",
    text: IDENTITY_DIRECTORY_UNAVAILABLE,
    needsDirectory: false,
    handled: true,
  };
}

export interface IdentityCheck {
  left: string;
  right: string;
  explicitIds: string[];
  /** Only platform mention segments can authorize a literal @QQ operand. */
  mentionIds: string[];
  /** The comparison is ordinary prose and must resume the normal chat path. */
  fallbackReason?: "narrative" | "relationship_or_intent";
}

const comparisonNarrative = /[，,；;：:。]/u;
const comparisonRelationshipOrIntent = /(?:暗恋|喜欢|爱慕|讨厌|在乎|追(?:我|他|她)?|想(?:要|让|跟|我|他|她)|会不会|有没有|觉得|认为|说(?:我|他|她)?|骂(?:我|他|她)?|吊(?:我|他|她)?|配不配|能不能|愿不愿意)/u;

function stripVerifiedMentionPrefix(text: string, mentionIds: string[]): string {
  const prefix = text.match(/^(?:(?:@\d+)\s*)+/u);
  if (!prefix) return text;
  const ids = [...prefix[0].matchAll(/@(\d+)\b/gu)].map(match => match[1]!);
  if (!ids.length || ids.some(id => !mentionIds.includes(id))) return text;
  return text.slice(prefix[0].length).trim();
}

function comparisonFallbackReason(left: string, right: string, group: GroupBotConfig): IdentityCheck["fallbackReason"] {
  if (comparisonNarrative.test(left) || comparisonNarrative.test(right)) return "narrative";
  const unresolvedOperands = [left, right].filter(label => !exactAliasIds(group, label).length).join(" ");
  return comparisonRelationshipOrIntent.test(unresolvedOperands) ? "relationship_or_intent" : undefined;
}

/** Only a saved identity or a real member object can activate this lookup. */
export function parseIdentityCheck(
  text: string, group: GroupBotConfig, targets: AiInteractionTarget[], botQq: string,
): IdentityCheck | undefined {
  const explicitIds = realTargetIds(targets, botQq);
  const mentionIds = realMentionIds(targets, botQq);
  const normalized = text.normalize("NFKC").trim();
  const value = stripVerifiedMentionPrefix(normalized, mentionIds);
  const match = value.match(/^(?:请问|请确认|确认一下)?(.{0,30}?)(?:是不是|是否是)(.{1,30}?)(?:[?？。！!]|吗|嘛|呢)*$/u);
  if (!match) return undefined;
  const left = match[1]!.trim();
  const right = match[2]!.trim();
  const operands = [left, right];
  const hasIdentityOperand = operands.some(label => exactAliasIds(group, label).length > 0 ||
    (personPronoun.test(label) && explicitIds.length > 0) ||
    (label.startsWith("@") && mentionIds.includes(label.slice(1))));
  // A reply identifies the message author, but the question might be about
  // its contents. Require an operand to refer to a member explicitly. A
  // leading verified @ can itself be the subject when no words follow it.
  const hasMentionSubject = !left && value !== normalized;
  if (!hasIdentityOperand && !hasMentionSubject) return undefined;
  const fallbackReason = comparisonFallbackReason(left, right, group);
  return { left, right, explicitIds, mentionIds, ...(fallbackReason ? { fallbackReason } : {}) };
}

export function identityCheckNeedsDirectory(check: IdentityCheck, group: GroupBotConfig): boolean {
  if (check.fallbackReason) return false;
  const anchored = (label: string) => exactAliasIds(group, label).length > 0 ||
    (label.startsWith("@") && check.mentionIds.includes(label.slice(1))) ||
    ((!label || /^(?:他|她|这位|这人|这个人|这位群友)$/u.test(label)) && check.explicitIds.length > 0);
  const cannotResolveFromDirectory = (label: string) => /^@?\d+$/u.test(label) && !check.mentionIds.includes(label.replace(/^@/u, ""));
  return [check.left, check.right].some(label => !anchored(label) && !cannotResolveFromDirectory(label));
}

export function answerIdentityCheck(check: IdentityCheck, group: GroupBotConfig, members: NapcatGroupMember[] = []) {
  const fallback = (reason: string, targetIds: string[]) => ({ handled: false, text: "", targetIds, reason });
  if (check.fallbackReason) return fallback(check.fallbackReason, check.explicitIds);
  const resolve = (label: string, left: boolean): string[] => {
    if (/^@\d+$/u.test(label) && check.mentionIds.includes(label.slice(1))) return [label.slice(1)];
    const aliases = exactAliasIds(group, label);
    // Never let a platform name silently disambiguate a duplicated saved alias.
    if (aliases.length) return aliases;
    if ((left && !label) || /^(?:他|她|这位|这人|这个人|这位群友)$/u.test(label)) return check.explicitIds;
    if (/^\d+$/u.test(label)) return [];
    return [...new Set(members.filter(member => [member.card, member.nickname]
      .some(name => name && normalize(name) === normalize(label))).map(member => String(member.user_id)))];
  };
  const left = resolve(check.left, true);
  const right = resolve(check.right, false);
  const targetIds = [...new Set([...left, ...right, ...check.explicitIds])];
  const explicitConflict = check.explicitIds.some(id => !left.includes(id) && !right.includes(id));
  if (check.explicitIds.length > 1 || explicitConflict || left.length > 1 || right.length > 1) {
    return { handled: true, text: IDENTITY_UNCONFIRMED, targetIds, reason: explicitConflict || check.explicitIds.length > 1 ? "target_conflict" : "mapping_not_unique" };
  }
  if (left.length === 0 || right.length === 0) {
    return fallback("unmatched_member", targetIds);
  }
  return {
    handled: true,
    text: left[0] === right[0] ? "是同一位群友，这两个称呼对应同一个 QQ。" : "不是同一位群友，这两个称呼对应不同的 QQ。",
    targetIds, reason: left[0] === right[0] ? "same_qq" : "different_qq",
  };
}

/** Deadline includes directory refresh; a late result is never delivered. */
export async function refreshIdentityDirectory(read: () => Promise<NapcatGroupMember[]>, timeoutMs = 3000): Promise<NapcatGroupMember[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(read),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("identity_directory_timeout")), timeoutMs); }),
    ]);
  } finally { if (timer) clearTimeout(timer); }
}
