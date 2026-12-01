import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { POLICY_VERSION } from "../shared/settings";
import { isConfirmationText, validateCandidate } from "./validator";

export interface AgentSnapshotLike {
  createdAt?: string;
  title?: string | null;
  cwd?: string;
  workspaceId?: string | null;
  model?: string | null;
  runtimeInfo?: { model?: string | null };
  archivedAt?: string | null;
  activeTurn?: unknown;
  background?: boolean;
  internal?: boolean;
}

export interface TimelineEntryLike {
  seqStart?: number;
  item: {
    type: string;
    text?: string;
    name?: string;
    attachments?: unknown[];
    images?: unknown[];
    agentMessage?: { event?: string; text?: string };
    detail?: { type?: string; text?: string };
  };
  turnId?: string;
  timestamp?: string;
}

export interface TimelineCursorLike {
  epoch: string;
  seq: number;
}

export interface TimelinePayloadLike {
  entries: TimelineEntryLike[];
  agent?: AgentSnapshotLike | null;
  hasOlder?: boolean;
  hasNewer?: boolean;
  startCursor?: TimelineCursorLike | null;
  endCursor?: TimelineCursorLike | null;
  reset?: boolean;
  error?: string | null;
}

export interface TimelineHandleLike {
  refetch(options?: {
    direction?: "tail" | "before" | "after";
    cursor?: TimelineCursorLike;
    limit?: number;
    projection?: "projected" | "canonical";
    wholeTurns?: boolean;
  }): Promise<TimelinePayloadLike>;
}

export interface TurnMessage {
  role: "user" | "assistant";
  text: string;
}

export interface ConversationTurn {
  id: string;
  rawUserText: string;
  hasAttachments: boolean;
  messages: TurnMessage[];
}

export interface NamingContextPayload {
  current_title: string;
  conversation_date: string;
  project_hint: string;
  original_goal: string;
  recent_turns: Array<{ id: string; messages: TurnMessage[] }>;
  conflicting_titles?: string[];
  naming_feedback?: string;
}

export interface ConversationSnapshot {
  title: string;
  latestId: string | null;
  fingerprint: string;
  context: NamingContextPayload;
  hasMessages: boolean;
  turnCount: number;
  turns: ConversationTurn[];
  scopeKey: string;
}

const MAX_RICH_MESSAGE_CHARS = 1400;
const MAX_RECENT_MESSAGES = 10;
const MAX_FIRST_USER_MESSAGES = 2;

const WRAPPER_TAGS = [
  "ADDITIONAL_METADATA",
  "USER_SETTINGS_CHANGE",
  "SYSTEM_MESSAGE",
  "in-app-browser-context",
  "environment_context",
  "recommended_plugins",
  "skills_instructions",
  "app-context",
] as const;

export function stripWrapperTags(raw: string): string {
  if (!raw) return "";
  const reqMatch = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(raw);
  let text = reqMatch ? reqMatch[1] : raw;
  for (const tag of WRAPPER_TAGS) {
    text = text.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?</${tag}>`, "g"), "");
  }
  return text.trim();
}

function cleanText(raw: string, maxChars = MAX_RICH_MESSAGE_CHARS): string {
  return stripWrapperTags(raw)
    .replace(/```[\s\S]*?```/g, "[代码片段]")
    .replace(/\r/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, maxChars);
}

function hasEntryAttachments(entry: TimelineEntryLike, rawText: string): boolean {
  const item = entry.item;
  if (Array.isArray(item.attachments) && item.attachments.length > 0) return true;
  if (Array.isArray(item.images) && item.images.length > 0) return true;
  return /<attached_/i.test(rawText);
}

function readUserMessageText(entry: TimelineEntryLike): string | null {
  const item = entry.item;
  if (!item) return null;
  if (item.type === "user_message" && typeof item.text === "string") {
    return item.text;
  }
  // 经 CLI / 其它 agent 发进来的用户消息在 timeline 里是 tool_call，
  // 文本位于 agentMessage.text（或 plain_text detail）。
  if (item.type === "tool_call" && (item.name === "paseo-agent-message" || item.agentMessage)) {
    const raw =
      item.agentMessage?.event === "message"
        ? item.agentMessage?.text
        : item.detail?.type === "plain_text"
          ? item.detail?.text
          : undefined;
    return typeof raw === "string" ? raw : null;
  }
  return null;
}

function isDialogueEntry(entry: TimelineEntryLike): boolean {
  if (readUserMessageText(entry) !== null) {
    return cleanText(readUserMessageText(entry) ?? "").length > 0;
  }
  return (
    entry.item?.type === "assistant_message" &&
    typeof entry.item.text === "string" &&
    cleanText(entry.item.text).length > 0
  );
}

export function extractFirstUserText(entries: TimelineEntryLike[]): string | null {
  for (const entry of entries) {
    const raw = readUserMessageText(entry);
    if (raw !== null) {
      const cleaned = cleanText(raw);
      if (cleaned) return cleaned;
    }
  }
  return null;
}

/**
 * 将 timeline entries 归并成结构化轮次；同轮多条助手最终输出仅保留最新一条。
 */
export function collectTurns(entries: TimelineEntryLike[]): ConversationTurn[] {
  const turns: ConversationTurn[] = [];
  let current: ConversationTurn | null = null;

  for (const entry of entries) {
    const rawUser = readUserMessageText(entry);
    if (rawUser !== null) {
      const cleaned = cleanText(rawUser, MAX_RICH_MESSAGE_CHARS);
      const id =
        typeof entry.turnId === "string" && entry.turnId.trim()
          ? entry.turnId.trim()
          : typeof entry.seqStart === "number"
            ? String(entry.seqStart)
            : String(turns.length);
      current = {
        id,
        rawUserText: cleaned,
        hasAttachments: hasEntryAttachments(entry, rawUser),
        messages: cleaned ? [{ role: "user", text: cleaned }] : [],
      };
      turns.push(current);
      continue;
    }

    if (
      entry.item?.type === "assistant_message" &&
      current &&
      typeof entry.item.text === "string"
    ) {
      const cleaned = cleanText(entry.item.text, MAX_RICH_MESSAGE_CHARS);
      if (cleaned) {
        current.messages = current.messages.filter((m) => m.role === "user");
        current.messages.push({ role: "assistant", text: cleaned });
      }
    }
  }

  return turns;
}

const GENERIC_DIR_NAMES = new Set([
  "desktop",
  "documents",
  "downloads",
  "tmp",
  "project",
  "projects",
]);

export function deriveProjectHint(cwd: string | null | undefined): string {
  if (typeof cwd !== "string" || !cwd.trim()) return "";
  const normalized = path.resolve(cwd.trim());
  if (normalized === path.resolve(os.homedir())) return "";
  const parentName = path.basename(path.dirname(normalized)).toLowerCase();
  if (parentName === "users" || parentName === "home") return "";
  const base = path.basename(normalized);
  if (!base || GENERIC_DIR_NAMES.has(base.toLowerCase())) return "";
  return /^[\p{L}\p{N}_ .-]{1,64}$/u.test(base) ? base : "";
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function sha256(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

export function buildConversationSnapshot(input: {
  turns: ConversationTurn[];
  currentTitle: string | null | undefined;
  mmdd: string;
  cwd?: string | null;
  projectId?: string | null;
  recentTurns: number;
  maxContextChars: number;
}): ConversationSnapshot {
  const effective = input.turns.filter((turn) =>
    turn.messages.some((msg) => msg.role === "user" && msg.text.length > 0),
  );
  const title = input.currentTitle ?? "";
  const selected = effective.slice(-Math.max(1, input.recentTurns));
  const msgCount = Math.max(
    1,
    selected.reduce((sum, turn) => sum + turn.messages.length, 0),
  );
  const perMessage = Math.max(200, Math.floor((input.maxContextChars - 2000) / msgCount));

  const recent = selected.map((turn) => ({
    id: turn.id,
    messages: turn.messages.map((msg) => ({
      role: msg.role,
      text: msg.text.slice(0, Math.min(perMessage, msg.role === "user" ? 1200 : 500)),
    })),
  }));

  const firstUserMsg = effective[0]?.messages.find((msg) => msg.role === "user");
  const originalGoal = firstUserMsg ? firstUserMsg.text.slice(0, 800) : "";
  const latestId = effective.length > 0 ? effective[effective.length - 1].id : null;
  const projectHint = deriveProjectHint(input.cwd);

  const context: NamingContextPayload = {
    current_title: title,
    conversation_date: input.mmdd,
    project_hint: projectHint,
    original_goal: originalGoal,
    recent_turns: recent,
  };

  const signature = stableJson({
    policy_version: POLICY_VERSION,
    conversation_date: input.mmdd,
    project_hint: projectHint,
    latest_id: latestId,
    effective: selected.map((turn) => ({ id: turn.id, messages: turn.messages })),
  });

  const scopeBasis = (input.projectId || input.cwd || "").trim();
  return {
    title,
    latestId,
    fingerprint: sha256(signature),
    context,
    hasMessages: effective.length > 0,
    turnCount: effective.length,
    turns: effective,
    scopeKey: scopeBasis ? sha256(scopeBasis) : "",
  };
}

/**
 * 基线一致且现有标题合规时，跳过最多两轮无附件的纯确认输入；
 * 出现附件、规则版本变化或超过两轮时重新交由模型判断。
 */
export function countConfirmationSkip(input: {
  turns: ConversationTurn[];
  currentTitle: string | null | undefined;
  mmdd: string;
  cwd?: string | null;
  projectId?: string | null;
  recentTurns: number;
  maxContextChars: number;
  state: {
    policyVersion: number | null;
    lastFingerprint: string | null;
    lastTurnId: string | null;
    confirmationSkips: number;
  };
}): number {
  const { state } = input;
  if (
    state.policyVersion !== POLICY_VERSION ||
    !state.lastFingerprint ||
    !state.lastTurnId
  ) {
    return 0;
  }

  const current = input.currentTitle ?? "";
  try {
    validateCandidate({ action: "rename", title: current, reason: "" }, current);
  } catch {
    return 0;
  }

  const effective = input.turns.filter((turn) =>
    turn.messages.some((msg) => msg.role === "user"),
  );
  const idx = effective.findIndex((turn) => turn.id === state.lastTurnId);
  if (idx < 0) return 0;

  const pending = effective.slice(idx + 1);
  if (pending.length === 0 || pending.length + (state.confirmationSkips ?? 0) > 2) {
    return 0;
  }

  const baseSnap = buildConversationSnapshot({
    turns: effective.slice(0, idx + 1),
    currentTitle: current,
    mmdd: input.mmdd,
    cwd: input.cwd,
    projectId: input.projectId,
    recentTurns: input.recentTurns,
    maxContextChars: input.maxContextChars,
  });
  if (baseSnap.fingerprint !== state.lastFingerprint) {
    return 0;
  }

  for (const turn of pending) {
    if (turn.hasAttachments || !isConfirmationText(turn.rawUserText)) {
      return 0;
    }
  }
  return pending.length;
}

/**
 * 分页读取对话：从开头（after）读前 firstUserLimit 条用户消息以锚定真实首条输入，
 * 再从末尾（tail/before）逆序回溯直到集齐 recentMessagesLimit 条有效问答消息。
 * 这样在长会话、或者一轮里有大量 tool_call 时，既不会把中间某条消息误当成第一条，
 * 也不会因为末尾一页全是 tool_call 而漏掉最近的用户诉求。
 */
export async function fetchConversationEntries(
  timeline: TimelineHandleLike,
  options?: {
    firstUserLimit?: number;
    recentMessagesLimit?: number;
    maxPages?: number;
    pageSize?: number;
  },
): Promise<{
  entries: TimelineEntryLike[];
  firstUserText: string | null;
  agent: AgentSnapshotLike | null;
}> {
  const firstUserLimit = options?.firstUserLimit ?? MAX_FIRST_USER_MESSAGES;
  const recentMessagesLimit = options?.recentMessagesLimit ?? MAX_RECENT_MESSAGES;
  const maxPages = options?.maxPages ?? 6;
  const pageSize = options?.pageSize ?? 24;

  let agent: AgentSnapshotLike | null = null;

  // 1) 从头向后翻页，拿真实的第 1~2 条用户消息
  const headEntries: TimelineEntryLike[] = [];
  let firstUserText: string | null = null;
  let headUserCount = 0;
  let afterCursor: TimelineCursorLike | undefined;
  for (let i = 0; i < maxPages; i += 1) {
    const page = await timeline.refetch({
      direction: "after",
      limit: pageSize,
      ...(afterCursor ? { cursor: afterCursor } : {}),
    });
    if (page.agent && !agent) agent = page.agent;
    if (page.error || (page.reset && afterCursor)) break;
    const entries = page.entries ?? [];
    if (!afterCursor && entries.length === 0 && !page.startCursor && !page.endCursor) break;

    for (const entry of entries) {
      if (isDialogueEntry(entry)) {
        headEntries.push(entry);
        const rawUser = readUserMessageText(entry);
        if (rawUser !== null) {
          const cleanedUser = cleanText(rawUser);
          if (cleanedUser) {
            if (firstUserText === null) firstUserText = cleanedUser;
            headUserCount += 1;
          }
        }
        if (headUserCount >= firstUserLimit) break;
      }
    }
    if (headUserCount >= firstUserLimit || !page.hasNewer || !page.endCursor) break;
    if (
      afterCursor &&
      (page.endCursor.epoch !== afterCursor.epoch || page.endCursor.seq <= afterCursor.seq)
    ) {
      break;
    }
    afterCursor = page.endCursor;
  }

  // 2) 从末尾向前翻页，保证拿到最近 recentMessagesLimit 条问答消息
  const tailPages: TimelineEntryLike[][] = [];
  let tailMessageCount = 0;
  let beforeCursor: TimelineCursorLike | undefined;
  for (let i = 0; i < maxPages; i += 1) {
    const page = await timeline.refetch({
      direction: beforeCursor ? "before" : "tail",
      limit: pageSize,
      wholeTurns: true,
      ...(beforeCursor ? { cursor: beforeCursor } : {}),
    });
    if (page.agent) agent = page.agent;
    if (page.error || (page.reset && beforeCursor)) break;
    const entries = page.entries ?? [];
    if (!beforeCursor && entries.length === 0 && !page.startCursor && !page.endCursor) break;

    const msgEntries = entries.filter(isDialogueEntry);
    tailPages.push(msgEntries);
    tailMessageCount += msgEntries.length;

    if (tailMessageCount >= recentMessagesLimit || !page.hasOlder || !page.startCursor) break;
    if (
      beforeCursor &&
      (page.startCursor.epoch !== beforeCursor.epoch || page.startCursor.seq >= beforeCursor.seq)
    ) {
      break;
    }
    beforeCursor = page.startCursor;
  }

  const tailEntries = tailPages.reverse().flat();
  if (firstUserText === null) {
    firstUserText = extractFirstUserText(tailEntries);
  }

  // 3) 按 seqStart 去重合并（无 seqStart 时按引用顺序保留）
  const merged: TimelineEntryLike[] = [];
  const seenSeq = new Set<number>();
  for (const entry of [...headEntries, ...tailEntries]) {
    if (typeof entry.seqStart === "number") {
      if (seenSeq.has(entry.seqStart)) continue;
      seenSeq.add(entry.seqStart);
    }
    merged.push(entry);
  }
  return { entries: merged, firstUserText, agent };
}
