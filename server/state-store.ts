import fs from "node:fs";
import path from "node:path";
import { getStatePath } from "./config";

export interface AgentState {
  /** 首次观察到该会话时记录的原始标题 */
  provisionalTitle: string | null;
  /** 插件最近一次成功写入的标题 */
  lastPluginTitle: string | null;
  /** 最近一次观察到的外部/当前标题（用于检测用户手动改名） */
  lastSeenTitle: string | null;
  /** 写入前落盘的待确认标题；崩溃恢复时用于避免误判为外部改名 */
  pendingTitle: string | null;
  /** 最近一次参与判断的最后一条用户 turn id */
  lastTurnId: string | null;
  /** 最近一次已判定对话快照的 SHA-256 指纹 */
  lastFingerprint: string | null;
  /** 建立基线时的规则版本 */
  policyVersion: number | null;
  /** 连续跳过的纯确认轮数（最多 2 轮） */
  confirmationSkips: number;
  /** 同项目重名检测作用域键 */
  scopeKey: string | null;
  /** 最近更新时间（Unix 秒） */
  updatedAt: number | null;
  /** 用户已手动改过名或用户手动锁定 → 停止自动改名 */
  locked: boolean;
  lockReason: string | null;
}

interface StateFile {
  agents: Record<string, AgentState>;
}

let cached: StateFile | null = null;
let cachedPath: string | null = null;

export function defaultAgentState(): AgentState {
  return {
    provisionalTitle: null,
    lastPluginTitle: null,
    lastSeenTitle: null,
    pendingTitle: null,
    lastTurnId: null,
    lastFingerprint: null,
    policyVersion: null,
    confirmationSkips: 0,
    scopeKey: null,
    updatedAt: null,
    locked: false,
    lockReason: null,
  };
}

function normalizeAgentState(raw: Record<string, unknown> | undefined): AgentState {
  const base = defaultAgentState();
  if (!raw) return base;
  return {
    provisionalTitle: typeof raw.provisionalTitle === "string" ? raw.provisionalTitle : null,
    lastPluginTitle: typeof raw.lastPluginTitle === "string" ? raw.lastPluginTitle : null,
    lastSeenTitle: typeof raw.lastSeenTitle === "string" ? raw.lastSeenTitle : null,
    pendingTitle: typeof raw.pendingTitle === "string" ? raw.pendingTitle : null,
    lastTurnId: typeof raw.lastTurnId === "string" ? raw.lastTurnId : null,
    lastFingerprint: typeof raw.lastFingerprint === "string" ? raw.lastFingerprint : null,
    policyVersion: typeof raw.policyVersion === "number" ? raw.policyVersion : null,
    confirmationSkips:
      typeof raw.confirmationSkips === "number" && Number.isFinite(raw.confirmationSkips)
        ? raw.confirmationSkips
        : 0,
    scopeKey: typeof raw.scopeKey === "string" ? raw.scopeKey : null,
    updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : null,
    locked: Boolean(raw.locked),
    lockReason: typeof raw.lockReason === "string" ? raw.lockReason : null,
  };
}

function emptyState(): StateFile {
  return { agents: {} };
}

function load(): StateFile {
  const currentPath = getStatePath();
  if (cached && cachedPath === currentPath) return cached;
  cachedPath = currentPath;
  try {
    const raw = fs.readFileSync(currentPath, "utf8");
    const parsed = JSON.parse(raw) as { agents?: Record<string, Record<string, unknown>> };
    if (parsed && typeof parsed === "object" && parsed.agents && typeof parsed.agents === "object") {
      const normalized: Record<string, AgentState> = {};
      for (const [id, entry] of Object.entries(parsed.agents)) {
        normalized[id] = normalizeAgentState(entry);
      }
      cached = { agents: normalized };
    } else {
      cached = emptyState();
    }
  } catch {
    cached = emptyState();
  }
  return cached;
}

function persist(): void {
  const statePath = getStatePath();
  const dir = path.dirname(statePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${statePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  const payload = JSON.stringify(cached, null, 2);
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmp, "w");
    fs.writeFileSync(fd, payload, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, statePath);
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    if (fs.existsSync(tmp)) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // ignore
      }
    }
  }
}

export function getAgentState(agentId: string): AgentState {
  const state = load();
  return state.agents[agentId] ?? defaultAgentState();
}

export function updateAgentState(agentId: string, patch: Partial<AgentState>): AgentState {
  const state = load();
  const next: AgentState = { ...getAgentState(agentId), ...patch };
  state.agents[agentId] = next;
  persist();
  return next;
}

export function listAgentStates(): Array<{ agentId: string; state: AgentState }> {
  const state = load();
  return Object.entries(state.agents).map(([agentId, entry]) => ({ agentId, state: entry }));
}

/** 供自测使用：清空内存缓存与磁盘状态 */
export function __resetStateForTest(): void {
  cached = emptyState();
  cachedPath = getStatePath();
  try {
    fs.rmSync(getStatePath(), { force: true });
  } catch {
    // ignore
  }
}
