import { TIME_ZONE } from "./config";

const partsFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: TIME_ZONE,
  month: "2-digit",
  day: "2-digit",
});

/**
 * 会话创建时间（ISO 字符串）→ Asia/Shanghai 的 MMDD。
 * 只接受 createdAt；调用方必须保证不传 updatedAt / 当前时间。
 */
export function createdAtToMMDD(createdAt: string | null | undefined): string | null {
  if (typeof createdAt !== "string" || createdAt.length === 0) return null;
  const ms = Date.parse(createdAt);
  if (!Number.isFinite(ms)) return null;
  const parts = partsFormatter.formatToParts(new Date(ms));
  const month = parts.find((p) => p.type === "month")?.value;
  const day = parts.find((p) => p.type === "day")?.value;
  if (!month || !day || !/^\d{2}$/.test(month) || !/^\d{2}$/.test(day)) return null;
  return `${month}${day}`;
}
