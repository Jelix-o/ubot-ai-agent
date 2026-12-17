import type { MessageSegment } from "../types.js";

const EMPLOYER_QUESTION = "(?:(?:的)?(?:(?:就职|任职|供职)于|(?:目前)?在)?(?:哪(?:一)?家(?:公司|企业|单位)(?:上班|工作|任职|就职)?|(?:公司|单位)(?:是)?哪(?:一)?家)|是[哪那](?:一)?家(?:公司|企业|单位)的)";
const PAY_QUESTION = "(?:的)?(?:月薪|年薪|工资|薪资|薪水|收入|税前月薪|税后月薪)(?:是|有|大概)?(?:多少|几[千万])";
const WORK_PLACE = "(?:现在|目前)?(?:在哪(?:里|儿|个城市|个地方|个公司|个单位)?(?:上班|工作|任职)|(?:是)?(?:干|做)什么(?:工作(?:的)?|的)|工作地点(?:是)?在哪(?:里|儿)?)";
const EARNINGS = "(?:的)?(?:一年|每年|一个月|每月|一月|年|月)?(?:大概|大约)?(?:能|可以)?(?:赚|挣|拿|赚到|挣到|赚得|挣得)(?:多少(?:钱)?|几[千万])";
const PROFILE_FIELD = [EMPLOYER_QUESTION, PAY_QUESTION, WORK_PLACE, EARNINGS,
  "(?:平时)?(?:喜欢|爱)(?:干|做)什么", "(?:的)?(?:年收入|月收入|年薪|月薪|工资|收入)(?:有|是)?多少(?:钱)?"].join("|");
const WORK_PROFILE_FIELD = new RegExp("^(?:" + PROFILE_FIELD + ")$", "u");
const WORK_PROFILE_QUESTION = new RegExp("^([^,，。!?]{0,32}?)(" + PROFILE_FIELD + ")$", "u");

export function parseMemberWorkProfileQuestion(text: string): { subject: string; question: string } | undefined {
  const clean = text.normalize("NFKC").trim().replace(/^(?:请问|想问一下|帮我查一下|帮我看看)[,，\s]*/u, "").replace(/[\s?？。！!]+$/u, "").replace(/[啊呢呀]$/u, "");
  const [first, ...rest] = clean.split(/[,，、；;]|以及|还有/u).map(part => part.trim());
  if (!first || /^(?:我不知道|我不清楚|听说|他[问说]|她[问说]|有人[问说]|解释|科普)/u.test(first)) return undefined;
  const match = WORK_PROFILE_QUESTION.exec(first);
  if (!match || /(?:聊天记录|群聊记录|据说|听说|说过|告诉我说|他问|她问)/u.test(match[1]!) || !rest.every(part => WORK_PROFILE_FIELD.test(part))) return undefined;
  return { subject: match[1]!.trim(), question: [match[2]!.replace(/^的/u, ""), ...rest].join("，") };
}

export function parseMemberWorkProfileCorrection(text: string): { subject: string; userId: string } | undefined {
  const match = /^(?:不是[^，,。!?]{1,24}[，,]\s*)?(?:是|我说的是)\s*([\p{L}\p{N}_· -]{1,24}?)\s*QQ\s*[:：]?\s*(\d{5,12})[。！!]?$/iu.exec(text.normalize("NFKC").trim());
  return match ? { subject: match[1]!.trim(), userId: match[2]! } : undefined;
}

export function isImageCritiqueRequest(text: string): boolean {
  const clean = text.normalize("NFKC").replace(/^(?:@\d+\s+)+/u, "").replace(/\s+/gu, "");
  return /^(?:(?:请问|请你?|麻烦你?|帮我)[,，:：]?)*(?:给|对)?(?:这个|这张|那张|刚发的|刚才发的|上面那张|引用的)?(?:图片|图|截图)(?:怎么评价|怎么样|如何评价|说两句|评一下|点评一下)[?？。！!]*$/u.test(clean) ||
    /^(?:(?:请问|请你?|麻烦你?|帮我)[,，:：]?)*(?:评价|点评|锐评|评一评|评评)(?:一下|下)?(?:一下[，,])?(?:(?:这|那)(?:张|个)|(?:刚才|刚|上面)(?:发的|那张|的)|(?:我|他|她)刚发的|引用的)?(?:图片|截图|图)(?:吧|呗|呢|吗)?[?？。！!]*$/u.test(clean);
}

export function parseMemberEvaluationRequest(text: string, hasMemberTarget: boolean): { label: string; annual: boolean; maxChars?: number } | undefined {
  if (isImageCritiqueRequest(text)) return undefined;
  const clean = text.normalize("NFKC").trim();
  const short = /(?:[，,。]\s*)?(?:然后\s*)?(?:请\s*)?(?:用|成|在)?\s*(?:概括(?:总结)?|总结(?:成)?)\s*(?:成|为)?\s*(20|二十)\s*个?字(?:以内|内)(?:的)?一句话[?？。！!\s]*$/u.exec(clean);
  const request = short ? clean.slice(0, short.index).trim() : clean;
  const image = /^(?:(?:我想要|我要|请(?:你)?(?:总结(?:一下|下)?|概括(?:一下|下)?|评价(?:一下|下)?))\s*)?(?:(\d{4}\s*年(?:度)?|本年度|今年|去年|全年)\s*)?["“「]?(.*?)["”」]?\s*(?:的)?(?:在本群的)?群内(?:形象|印象)[?？。！!\s]*$/u.exec(request);
  const annualJudgment = /^(?:(?:请|你|帮我)\s*)*(?:总结(?:一下|下)?|分析(?:一下|下)?|说说|判断(?:一下|下)?)\s*(.*?)\s*(?:是(?:不是|否)|有(?:没有))\s*(?:(?:\d{4}\s*年(?:度)?|今年|去年)\s*)?全年[^，。！？?]{1,20}[?？。！!\s]*$/u.exec(request);
  const scopedLabel = (image?.[2] ?? annualJudgment?.[1])?.trim();
  if (scopedLabel !== undefined && (
    (!scopedLabel && hasMemberTarget) || isMemberEvaluationPronoun(scopedLabel) ||
    /^[\p{L}\p{N}_· -]{1,24}$/u.test(scopedLabel)
  )) {
    return { label: scopedLabel, annual: Boolean(image?.[1] || annualJudgment), ...(short ? { maxChars: 20 } : {}) };
  }
  const grouped = /^(?:请问(?:一下)?\s*|想问(?:一下)?\s*)?(?:群里|本群|我们群)(?:的)?\s*(.*)$/u.exec(clean);
  const body = (grouped?.[1] ?? clean).trim();
  const who = /^(.*?)\s*(?:是谁|是哪位)[,，。？?\s]*(?:他|她|这位)?(?:的|有)?(?:什么样的|怎么样的|怎样的|什么)?(?:性格|脾气|人品|为人|作风|特点|印象)[?？。！!\s]*$/u.exec(body);
  const traitQuestion = /^(.*?)\s*(?:是|有)(?:什么样的?|怎么样的?|怎样的?|什么|啥)(?:性格|脾气|为人|作风|特点|聊天风格|人品|印象)[?？。！!\s]*$/u.exec(body);
  const trait = /^(?:请(?:你)?\s*)?(?:说说|聊聊|评价(?:一下)?|介绍(?:一下)?)?\s*(.*?)\s*(?:的)?(?:性格|脾气|为人|作风|特点|聊天风格|人品|印象)(?:是|有)?(?:怎么样|怎样|如何|是什么样|什么样|好不好)?[?？。！!\s]*$/u.exec(body);
  const person = /^(.*?)\s*(?:是个?(?:什么样|怎样)的人|是个?什么人)[?？。！!\s]*$/u.exec(body);
  const evaluate = /^(?:请(?:你)?\s*)?(?:评价|锐评|点评|评一评)(?:一下)?\s*(.*?)[?？。！!\s]*$/u.exec(body);
  const label = (who?.[1] ?? traitQuestion?.[1] ?? trait?.[1] ?? person?.[1] ?? evaluate?.[1])?.trim();
  if (label === undefined || /[。！？?，,]/u.test(label)) return undefined;
  if (grouped || hasMemberTarget || isMemberEvaluationPronoun(label) || looksLikeMemberName(label)) return { label, annual: false };
  return undefined;
}

export function memberEvaluationLabel(text: string, hasMemberTarget: boolean): string | undefined {
  return parseMemberEvaluationRequest(text, hasMemberTarget)?.label;
}

export function memberEvaluationCorrectionLabel(text: string): string | undefined {
  const clean = text.normalize("NFKC").trim();
  const match = /^(?:我(?:想)?要|我问的是|我说的是)\s*["“「]?([\p{L}\p{N}_· -]{1,24}?)["”」]?\s*(?:的)?\s*[,，、]?\s*不是\s*(?:我(?:的|自己)?|本人|自己)[。！!？?]*$/u.exec(clean);
  return match?.[1]?.trim();
}

export function isMemberEvaluationPronoun(label: string): boolean {
  return /^(?:他|她|这位(?:群友)?|那位(?:群友)?|这(?:个)?人|那(?:个)?人)$/u.test(label);
}

function looksLikeMemberName(label: string): boolean {
  return /^[\p{Script=Han}·]{2,12}$/u.test(label) &&
    !/^(?:这个|那个|这段|那段|这份|那份|这条|那条|我的|你的|我刚|你刚)|(?:方案|代码|作品|产品|设计|文章|图片|视频|电影|游戏|模型|软件|网站|功能|服务|品牌|公司|政策|观点|发言|内容|回答|表现)$/u.test(label);
}

export function memberEvaluationSupplement(text: string): string | undefined {
  const label = text.normalize("NFKC").trim().replace(/[。！!]+$/u, "");
  if (/^(?:我|自己|取消|算了|不用了|不要了|好的?|是的?|不是|对的?|不对|谢谢|你好)$/u.test(label) || /(?:什么|怎么|如何|吗$|是谁|查一下|搜索|帮我|看图|生成|改图)/u.test(label)) return undefined;
  return /^[\p{L}\p{N}_· -]{1,24}$/u.test(label) ? label : undefined;
}

export function structuredRequestText(segments: MessageSegment[]): string {
  return segments.map(segment => typeof segment === "string" ? segment : segment.type === "text" ? (segment.data?.text ?? "") : "").join("").trim();
}

export function isPendingCancellation(text: string): boolean {
  return /^(?:取消|算了|不用了|不要了)[。！!]?$/u.test(text);
}

export function isIncompleteLivestreamQuestion(text: string): boolean {
  return /^(?:请问(?:一下)?\s*)?[^?!。！？\n]{2,72}(?:直播间|直播平台)(?:到底|究竟)?(?:是|在)\s*[?？。]*$/u.test(text.trim());
}
