import { TITLE_TYPES, TYPE_EMOJI, type TitleType } from "../shared/settings";

export interface CandidateOutput {
  action: "keep" | "rename";
  title: string;
  reason: string;
}

const ALLOWED_EMOJIS = Object.values(TYPE_EMOJI);

const TRIVIAL_WORDS = new Set([
  "",
  "你好",
  "您好",
  "hi",
  "hello",
  "嗨",
  "谢谢",
  "好的",
  "好",
  "ok",
  "收到",
  "继续",
  "嗯",
]);

const CONFIRMATION_WORDS = new Set([
  "好",
  "好的",
  "可以",
  "收到",
  "谢谢",
  "继续",
  "ok",
  "okay",
  "thanks",
  "thank you",
  "continue",
  "嗯",
  "行",
]);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function assertSafeContent(title: string): void {
  if (/\p{Cc}/u.test(title)) {
    throw new Error("标题含控制字符");
  }
  if (/[A-Za-z]:[\\/]|\\\\/.test(title)) {
    throw new Error("标题含 Windows 绝对路径");
  }
  const forbiddenFragments = [
    "\n",
    "\r",
    "`",
    "https://",
    "http://",
    "@",
    "/Users/",
    "/home/",
    "sk-",
  ];
  if (forbiddenFragments.some((frag) => title.includes(frag))) {
    throw new Error("标题含不允许的格式或私人信息");
  }
}

function containsDisallowedEmoji(text: string): boolean {
  if (ALLOWED_EMOJIS.some((emoji) => text.includes(emoji))) {
    return true;
  }
  return /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(text);
}

/**
 * 严格校验并规范化模型输出的标题候选（对齐 oil-agy-title 的 validate_candidate）：
 * - 输出结构固定为「类型emoji \u00a0MMDD｜类型｜主题」
 * - 若传入 expectedMmdd，钉住会话创建日期，防止模型漂移
 */
export function validateCandidate(
  candidate: unknown,
  currentTitle: string,
  expectedMmdd?: string,
): CandidateOutput {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    throw new Error("模型输出不是合法对象");
  }
  const record = candidate as Record<string, unknown>;
  const keys = Object.keys(record);
  if (
    keys.length !== 3 ||
    !keys.includes("action") ||
    !keys.includes("title") ||
    !keys.includes("reason")
  ) {
    throw new Error("模型输出字段无效");
  }
  if (record.action !== "keep" && record.action !== "rename") {
    throw new Error("模型 action 无效");
  }
  if (typeof record.title !== "string" || typeof record.reason !== "string") {
    throw new Error("模型输出类型无效");
  }

  const reason = record.reason.slice(0, 300);
  if (record.action === "keep") {
    return { action: "keep", title: currentTitle, reason };
  }

  const rawTitle = record.title;
  if (rawTitle !== rawTitle.trim()) {
    throw new Error("标题存在首尾空白");
  }
  const rawLen = [...rawTitle].length;
  if (rawLen < 4 || rawLen > 48) {
    throw new Error("标题长度无效");
  }
  if (
    !ALLOWED_EMOJIS.some(
      (emoji) => rawTitle.startsWith(`${emoji} `) || rawTitle.startsWith(`${emoji}\u00a0`),
    )
  ) {
    throw new Error("标题缺少允许的类别 emoji");
  }

  const splitMatch = /^(\S+)[ \u00a0]+([\s\S]+)$/.exec(rawTitle);
  if (!splitMatch) {
    throw new Error("标题缺少 emoji 与正文分隔");
  }
  const emoji = splitMatch[1];
  const body = splitMatch[2];

  const pipeCount = (body.match(/｜/g) ?? []).length;
  if (pipeCount !== 2 || body.includes("|")) {
    throw new Error("标题必须采用 MMDD｜类型｜主题 结构");
  }

  const parts = body.split("｜");
  if (parts.length !== 3 || parts.some((part) => !part || part !== part.trim())) {
    throw new Error("标题日期、类型与主题不能为空或带边缘空格");
  }

  const [mmdd, kind, topic] = parts;
  if (!/^\d{4}$/.test(mmdd)) {
    throw new Error("标题日期必须为 4 位 MMDD");
  }
  const month = Number(mmdd.slice(0, 2));
  const day = Number(mmdd.slice(2, 4));
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    throw new Error("标题日期必须为有效的 MMDD");
  }

  if (!TITLE_TYPES.includes(kind as TitleType) || TYPE_EMOJI[kind as TitleType] !== emoji) {
    throw new Error("标题类型不受支持或与开头 emoji 不匹配");
  }

  if (!body.trim() || containsDisallowedEmoji(body)) {
    throw new Error("标题正文无效或包含多个类别 emoji");
  }

  const compactTopic = topic.replace(/\s+/g, "");
  if (compactTopic.length < 2 || compactTopic === kind) {
    throw new Error("标题主题过短或仅重复类型词");
  }

  const finalMmdd = expectedMmdd && /^\d{4}$/.test(expectedMmdd) ? expectedMmdd : mmdd;
  const normalized = `${emoji} \u00a0${finalMmdd}｜${kind}｜${topic}`;

  if ([...normalized].length > 48) {
    throw new Error("规范化后标题超过 48 个字符");
  }
  assertSafeContent(normalized);

  return { action: "rename", title: normalized, reason };
}

export function isStandardEmojiTitle(title: string | null | undefined): boolean {
  if (!title) return false;
  try {
    validateCandidate({ action: "rename", title, reason: "" }, title);
    return true;
  } catch {
    return false;
  }
}

export function isLegacyFormatTitle(title: string | null | undefined): boolean {
  return !isStandardEmojiTitle(title);
}

/**
 * 去掉主题中与外层项目目录等价的重复前缀；保留跨项目对比表达（如「Kite 与 Maple」）。
 */
export function normalizeProjectPrefix(
  candidate: CandidateOutput,
  projectHint: string,
): CandidateOutput {
  const hint = projectHint.replace(/[^\p{L}\p{N}]/gu, "");
  if (
    candidate.action !== "rename" ||
    !hint ||
    !/[ \u00a0]/.test(candidate.title)
  ) {
    return candidate;
  }

  const splitMatch = /^(\S+)([ \u00a0]+)([\s\S]+)$/.exec(candidate.title);
  if (!splitMatch) return candidate;

  const [, emoji, sep, body] = splitMatch;
  const charPattern = Array.from(hint).map(escapeRegExp).join("[\\s._-]*");
  const prefixRegex = new RegExp(`^${charPattern}\\s+(.+)$`, "i");

  if ((body.match(/｜/g) ?? []).length === 2) {
    const [mmdd, kind, topic] = body.split("｜");
    const match = prefixRegex.exec(topic);
    if (!match) return candidate;
    const remaining = match[1].trim();
    if (
      remaining.length < 2 ||
      /^(?:与|和|到|及|→|->|vs\b|to\b)/i.test(remaining)
    ) {
      return candidate;
    }
    return { ...candidate, title: `${emoji}${sep}${mmdd}｜${kind}｜${remaining}` };
  }

  const match = prefixRegex.exec(body);
  if (!match) return candidate;
  const remaining = match[1].trim();
  if (
    remaining.length < 2 ||
    /^(?:与|和|到|及|→|->|vs\b|to\b)/i.test(remaining)
  ) {
    return candidate;
  }
  return { ...candidate, title: `${emoji} ${remaining}` };
}

export function isTrivialOnlyText(texts: readonly string[]): boolean {
  return texts.every((text) => {
    const normalized = text.replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();
    return TRIVIAL_WORDS.has(normalized);
  });
}

export function isConfirmationText(text: string): boolean {
  const trimmed = text.replace(/^[ \t\r\n.!。！]+|[ \t\r\n.!。！]+$/g, "").toLowerCase();
  return CONFIRMATION_WORDS.has(trimmed);
}
