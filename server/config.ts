import os from "node:os";
import path from "node:path";
import {
  POLICY_VERSION,
  TITLE_TYPES,
  TYPE_EMOJI,
  type TitleType,
} from "../shared/settings";
import { resolveExecutable } from "./binaries";

export const PLUGIN_ID = "auto-session-title";
export const TYPES = TITLE_TYPES;
export { POLICY_VERSION, TYPE_EMOJI };
export type { TitleType };

/** 每轮结束后立即触发前的落盘稳定等待（毫秒，对齐 oil-agy-title 的 1.2s） */
export const SETTLE_DELAY_MS = 1_200;
/** 首轮尚无标题时的缓冲等待（毫秒，对齐 oil-agy-title 的 1.5s，避免与客户端初始标题互相覆盖） */
export const FIRST_TURN_GRACE_MS = 1_500;
/** 本机 pi 调用超时（毫秒） */
export const PI_TIMEOUT_MS = 45_000;
/** paseo agent update 调用超时（毫秒） */
export const RENAME_TIMEOUT_MS = 10_000;

export const TIME_ZONE = "Asia/Shanghai";

export function getDataDir(): string {
  const override = (process.env.PASEO_AUTO_TITLE_DATA_DIR ?? "").trim();
  if (override) return path.resolve(override);
  return path.join(os.homedir(), ".paseo", "plugin-data", PLUGIN_ID);
}

export function getStatePath(): string {
  return path.join(getDataDir(), "state.json");
}

export function getLogsDir(): string {
  return path.join(getDataDir(), "logs");
}

export function getUsageDir(): string {
  return path.join(getDataDir(), "usage");
}

export const STATE_PATH = getStatePath();

/**
 * 优先使用 daemon 的 PATH，避免写死某个账号的 home 目录。
 * 需要指定其它位置时可用 PASEO_AUTO_TITLE_PI_BIN / PASEO_AUTO_TITLE_PASEO_BIN 覆盖。
 */
const binaryLookup = {
  pathValue: process.env.PATH,
  home: process.env.HOME ?? process.env.USERPROFILE,
};

export const PASEO_BIN = resolveExecutable({
  name: "paseo",
  envValue: process.env.PASEO_AUTO_TITLE_PASEO_BIN,
  ...binaryLookup,
});

export const PI_BIN = resolveExecutable({
  name: "pi",
  envValue: process.env.PASEO_AUTO_TITLE_PI_BIN,
  ...binaryLookup,
});
