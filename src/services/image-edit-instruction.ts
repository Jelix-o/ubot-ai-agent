const repair = /(?:修复|修好|修一修|修一下|修下|修图|修整|修补|修清楚|修清晰|变清晰|弄清晰|清晰点|清晰一点|高清化?|去噪|美化|优化一下|精修|翻新)/u;
const concrete = /(?:改成|换成|变成|加上|加个|加一|加点|添加|去掉|去除|抹掉|删除|清理|清空|移除|裁剪|调亮|调暗|放大|缩小|替换|换掉|P掉|打码|合成|拼接|拼图|去水印|去背景|抠图)\s*\S+/iu;
const excluded = /^(?:他[说让]|她[说让]|如何|怎么|为什么)|(?:不要|不用|无需|不必|不需要|不想|别|停止|取消|算了|教程|支持吗|修好了吗|修好没|修好了没|还没修好)/u;
const imageNoun = /(?:图片|照片|图像|截图|这张图|那张图|原图|修图)/u;

function normalize(text: string): string {
  return text.replace(/情况(?:一下|下)?(?=(?:他[的那]?|一下|这个|的|\s)*(?:磁盘|硬盘|[A-Za-z]盘)空间)/gu, "清理一下");
}

export function hasEditInstruction(text: string): boolean {
  const clean = normalize(text.trim());
  return !excluded.test(clean) && (repair.test(clean) || concrete.test(clean));
}

/** Only unambiguous requests may override the classifier. Never act on a status question. */
export function explicitRepair(text: string, hasImage: boolean): boolean {
  const clean = text.trim();
  if (excluded.test(clean) || /[?？]|吗|教程|教我|头像|如何|怎么|能否|修好了|修好啦|软件|代码|程序|电脑坏了/u.test(clean)) return false;
  const imperative = /^(?:(?:麻烦|请|帮忙|给我|帮我|把|将|你|这张|那张|图片|照片|截图|图像|图|我|的)\s*)*(?:修好|修复|修整|修补|修图|修一修|修一下|修下|美化|优化|弄清晰|高清|精修|翻新)/u;
  return repair.test(clean) && ((imageNoun.test(clean) && imperative.test(clean)) || (hasImage &&
    /^(?:(?:麻烦|请|帮忙|给我|帮我|把它|把这张|你)\s*)*(?:帮我)?(?:修好|修复|修一修|修一下|修下|美化|优化|弄清晰|高清|精修)(?:一下|下|点|一点)?[吧啊呀。！!]*$/u.test(clean)));
}

export function editPrompt(text: string): string {
  const clean = normalize(text);
  if (!hasEditInstruction(clean)) return text;
  const notes: string[] = [];
  if (/清(?:理|空).{0,12}(?:磁盘|硬盘|[A-Za-z]盘)空间|(?:磁盘|硬盘|[A-Za-z]盘)空间.{0,12}清(?:理|空)/u.test(clean)) {
    notes.push("仅修改截图中磁盘空间的显示，表现清理后可用空间增加、占用减少，保持总容量不变，容量数字、百分比与进度条一致，保留原布局、图标和其余文字。");
  }
  if (/修复|修好|修一修|修一下|修下|修图|修整|修补|精修|翻新/u.test(clean)) {
    notes.push("保留原图主体、构图和未指定修改的内容，修复明显破损、模糊或瑕疵，避免改写无关文字。");
  }
  if (/清晰|高清|去噪/u.test(clean)) notes.push("自然提升清晰度、纹理细节，减少噪点。");
  if (/美化|优化/u.test(clean)) notes.push("保留主体，自然改善色彩、质感和构图。");
  return [clean, ...notes].join("\n");
}

export const multiReference = /多图|拼图|拼接|合成|融合|组合|结合|(?:两|二|三|四|多|[2-4])张|图[一二三四1234]|一起参考/u;
