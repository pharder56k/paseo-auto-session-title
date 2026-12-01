import fs from "node:fs";
import path from "node:path";
import { getLogsDir, getUsageDir } from "./config";

export interface UsageTokens {
  inputTokens?: number;
  cacheReadTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  costTotal?: number;
}

export interface UsageAttemptEntry {
  time: string;
  purpose: string;
  agentId: string;
  provider: string;
  model: string;
  status: string;
  durationMs: number;
  usage: UsageTokens;
  error?: string;
}

export interface AuditEvent {
  time: number;
  agentId: string;
  status: string;
  title?: string | null;
  previousTitle?: string | null;
  reason?: string;
  skipReason?: string;
  provider?: string;
  model?: string;
}

export interface UsageReport {
  days: number;
  attempts: number;
  completed: number;
  failed: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalTokens: number;
  costTotal: number;
  byModel: Array<{
    key: string;
    attempts: number;
    completed: number;
    failed: number;
    totalTokens: number;
    costTotal: number;
  }>;
}

const MAX_AUDIT_FILE_BYTES = 256 * 1024;

function utcDayString(date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

export function recordUsageAttempt(entry: Omit<UsageAttemptEntry, "time">): void {
  try {
    const dir = getUsageDir();
    fs.mkdirSync(dir, { recursive: true });
    const record: UsageAttemptEntry = {
      time: new Date().toISOString(),
      ...entry,
    };
    const filePath = path.join(dir, `${utcDayString()}.jsonl`);
    fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, "utf8");
  } catch (error) {
    console.error("[auto-session-title] 写入用量账本失败", error);
  }
}

export function getUsageReport(days = 30): UsageReport {
  const dir = getUsageDir();
  const report: UsageReport = {
    days,
    attempts: 0,
    completed: 0,
    failed: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    costTotal: 0,
    byModel: [],
  };
  if (!fs.existsSync(dir)) return report;

  let files: string[];
  try {
    files = fs
      .readdirSync(dir)
      .filter((name) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
      .sort()
      .slice(-Math.max(1, days));
  } catch {
    return report;
  }

  const buckets = new Map<
    string,
    { key: string; attempts: number; completed: number; failed: number; totalTokens: number; costTotal: number }
  >();

  for (const name of files) {
    let lines: string[];
    try {
      lines = fs.readFileSync(path.join(dir, name), "utf8").split(/\r?\n/);
    } catch {
      continue;
    }
    for (const line of lines) {
      if (!line.trim()) continue;
      let item: Partial<UsageAttemptEntry>;
      try {
        item = JSON.parse(line) as Partial<UsageAttemptEntry>;
      } catch {
        continue;
      }
      const provider = typeof item.provider === "string" && item.provider ? item.provider : "pi";
      const model = typeof item.model === "string" && item.model ? item.model : "default";
      const key = `${provider}:${model}`;
      const bucket = buckets.get(key) ?? {
        key,
        attempts: 0,
        completed: 0,
        failed: 0,
        totalTokens: 0,
        costTotal: 0,
      };
      buckets.set(key, bucket);

      report.attempts += 1;
      bucket.attempts += 1;
      if (item.status === "completed") {
        report.completed += 1;
        bucket.completed += 1;
      } else {
        report.failed += 1;
        bucket.failed += 1;
      }

      const usage = item.usage ?? {};
      const inputTokens = typeof usage.inputTokens === "number" && usage.inputTokens >= 0 ? usage.inputTokens : 0;
      const cacheReadTokens =
        typeof usage.cacheReadTokens === "number" && usage.cacheReadTokens >= 0 ? usage.cacheReadTokens : 0;
      const outputTokens =
        typeof usage.outputTokens === "number" && usage.outputTokens >= 0 ? usage.outputTokens : 0;
      const totalTokens =
        typeof usage.totalTokens === "number" && usage.totalTokens >= 0
          ? usage.totalTokens
          : inputTokens + cacheReadTokens + outputTokens;
      const costTotal = typeof usage.costTotal === "number" && usage.costTotal >= 0 ? usage.costTotal : 0;

      report.inputTokens += inputTokens;
      report.cacheReadTokens += cacheReadTokens;
      report.outputTokens += outputTokens;
      report.totalTokens += totalTokens;
      report.costTotal += costTotal;
      bucket.totalTokens += totalTokens;
      bucket.costTotal += costTotal;
    }
  }

  report.byModel = Array.from(buckets.values()).sort((a, b) => b.attempts - a.attempts);
  return report;
}

function safeLogStem(agentId: string): string {
  return agentId.replace(/[^A-Za-z0-9._-]/g, "_");
}

export function appendAuditEvent(
  agentId: string,
  event: Omit<AuditEvent, "time" | "agentId">,
): void {
  try {
    const dir = getLogsDir();
    fs.mkdirSync(dir, { recursive: true });
    const stem = safeLogStem(agentId);
    const filePath = path.join(dir, `${stem}.jsonl`);
    try {
      const stat = fs.statSync(filePath);
      if (stat.size > MAX_AUDIT_FILE_BYTES) {
        fs.renameSync(filePath, path.join(dir, `${stem}.previous.jsonl`));
      }
    } catch {
      // file does not exist yet
    }
    const entry: AuditEvent = {
      time: Math.floor(Date.now() / 1000),
      agentId,
      ...event,
    };
    fs.appendFileSync(filePath, `${JSON.stringify(entry)}\n`, "utf8");
  } catch (error) {
    console.error("[auto-session-title] 写入审计日志失败", error);
  }
}

export function getRecentAuditEvents(limit = 8): AuditEvent[] {
  const dir = getLogsDir();
  if (!fs.existsSync(dir)) return [];

  let entries: Array<{ file: string; mtimeMs: number }> = [];
  try {
    entries = fs
      .readdirSync(dir)
      .filter((name) => name.endsWith(".jsonl") && !name.endsWith(".previous.jsonl"))
      .map((name) => {
        const full = path.join(dir, name);
        return { file: full, mtimeMs: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, Math.max(1, limit * 2));
  } catch {
    return [];
  }

  const events: AuditEvent[] = [];
  for (const item of entries) {
    try {
      const lines = fs
        .readFileSync(item.file, "utf8")
        .split(/\r?\n/)
        .filter((line) => line.trim());
      if (lines.length === 0) continue;
      const parsed = JSON.parse(lines[lines.length - 1]) as AuditEvent;
      if (parsed && typeof parsed.status === "string" && typeof parsed.time === "number") {
        events.push(parsed);
      }
    } catch {
      // ignore corrupted line
    }
  }

  return events.sort((a, b) => b.time - a.time).slice(0, limit);
}
