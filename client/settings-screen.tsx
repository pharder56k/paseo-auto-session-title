import { useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  type PluginSurfaceProps,
  useRpc,
  useSettings,
} from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import {
  doctorRpc,
  namingSettings,
  overviewRpc,
  scanRpc,
  type NamingSettingsValues,
} from "../shared/settings";

function clampInt(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

function formatTime(unixSec: number): string {
  try {
    return new Date(unixSec * 1000).toLocaleString();
  } catch {
    return String(unixSec);
  }
}

export function NamingSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const { colors } = theme;
  const settings = useSettings(namingSettings);
  const toast = useToast();
  const runScan = useRpc(scanRpc);
  const fetchOverview = useRpc(overviewRpc);
  const runDoctor = useRpc(doctorRpc);

  const [draft, setDraft] = useState<NamingSettingsValues | null>(null);
  const syncedRevisionRef = useRef<string | null>(null);

  useEffect(() => {
    if (settings.status === "ready" && syncedRevisionRef.current !== settings.revision) {
      syncedRevisionRef.current = settings.revision;
      setDraft({ ...settings.values });
    }
  }, [settings]);

  const overviewQuery = useQuery({
    queryKey: ["auto-session-title", "overview", 30],
    queryFn: () => fetchOverview({ days: 30 }),
  });

  const scanMutation = useMutation({
    mutationFn: (input: { force?: boolean }) => runScan(input),
    onSuccess: (result, variables) => {
      if (result.skippedDisabled) {
        toast.show("当前已暂停自动命名；可先开启全局开关或使用“强制重命名”", {
          variant: "warning",
        });
        return;
      }
      toast.show(
        variables.force
          ? `已解锁并安排 ${result.scheduled}/${result.scanned} 个会话重新命名`
          : `已扫描 ${result.scanned} 个会话，安排 ${result.scheduled} 个`,
        { variant: "success" },
      );
      void overviewQuery.refetch();
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "扫描失败");
    },
  });

  const doctorMutation = useMutation({
    mutationFn: (probeModel: boolean) => runDoctor({ probeModel }),
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "诊断失败");
    },
  });

  if (settings.status !== "ready" || !draft) {
    const info =
      settings.status === "error" || settings.status === "invalid"
        ? settings.error
        : settings.status === "loading"
          ? "读取中…"
          : "设置不可用";
    return (
      <SettingsSection title="自动会话标题" info={info}>
        <SettingsAction
          label="设置"
          actionLabel="重新读取"
          onPress={() => void settings.reload()}
        />
      </SettingsSection>
    );
  }

  const patch = (next: Partial<NamingSettingsValues>): void => {
    setDraft((prev) => (prev ? { ...prev, ...next } : prev));
  };

  const save = async (): Promise<void> => {
    const normalized: NamingSettingsValues = {
      ...draft,
      recentTurns: clampInt(Number(draft.recentTurns), 3, 8, 5),
      maxContextChars: clampInt(Number(draft.maxContextChars), 3000, 20000, 12000),
      modelTimeoutSeconds: clampInt(Number(draft.modelTimeoutSeconds), 10, 120, 45),
      maxParallelWorkers: clampInt(Number(draft.maxParallelWorkers), 1, 6, 2),
    };
    setDraft(normalized);
    const ok = await settings.save(normalized, settings.revision);
    toast.show(ok ? "设置已保存" : "保存失败，请重试", {
      variant: ok ? "success" : "error",
    });
    if (ok) {
      void overviewQuery.refetch();
    }
  };

  const resetAll = async (): Promise<void> => {
    const ok = await settings.reset();
    toast.show(ok ? "已恢复默认设置" : "重置失败，请重试", {
      variant: ok ? "success" : "error",
    });
    if (ok) {
      void overviewQuery.refetch();
    }
  };

  const revisionKey = settings.revision;
  const overview = overviewQuery.data;
  const diag = doctorMutation.data;
  const boxStyle = {
    backgroundColor: colors.surface1,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 8,
    padding: layout.compact ? 10 : 12,
    gap: 6,
  } as const;

  return (
    <>
      <SettingsSection
        title="自动命名"
        info="每轮对话结束后约 1.2 秒在后台触发评估；纯寒暄或最多 2 轮纯确认将零调用跳过，多轮后主线转向时自动更新标题，手改后永久锁定。"
      >
        <SettingsSwitch
          label="启用自动会话命名"
          hint="关闭后暂停每轮后台自动触发（仍可通过 /title 或命令面板手动操作）"
          value={draft.enabled}
          onValueChange={(enabled) => patch({ enabled })}
        />
        <SettingsSwitch
          label="同步重命名工作区标题"
          hint="开启后同步更新侧栏 workspace 显示标题；只改显示标题，不改项目或内容"
          value={draft.syncWorkspaceTitle}
          onValueChange={(syncWorkspaceTitle) => patch({ syncWorkspaceTitle })}
        />
        <SettingsRow
          label="统一标题规范"
          hint="🧩功能 · 🎨设计 · 🐛修复 · ⚡优化 · 🚀发布 · 🧭探索 · 📝文档 · 🔎研究（格式：emoji  MMDD｜类型｜主题）"
        />
      </SettingsSection>

      <SettingsSection
        title="命名模型（pi CLI）"
        info="调用本机 pi --mode json 提炼标题并记录 token 用量；失败时保留原名，不影响会话本身。"
      >
        <SettingsSelect
          label="模型来源"
          hint="固定模型建议选用低延迟轻量模型"
          value={draft.modelMode}
          options={[
            { label: "pi 默认模型（推荐）", value: "default" },
            { label: "跟随本轮会话主模型", value: "follow-agent" },
            { label: "固定模型", value: "fixed" },
          ]}
          onValueChange={(modelMode) => patch({ modelMode })}
        />
        {draft.modelMode === "fixed" ? (
          <SettingsInput
            key={`fixed-${revisionKey}`}
            label="固定模型 ID"
            hint="例如 opencode-go/deepseek-v4.1-flash 或 deepseek/deepseek-flash"
            initialValue={draft.fixedModel}
            onChangeText={(fixedModel) => patch({ fixedModel })}
            placeholder="opencode-go/deepseek-v4.1-flash"
          />
        ) : null}
      </SettingsSection>

      <SettingsSection
        title="上下文与并发"
        info="每次同时传入第 1 轮原始目标与最近多轮对话，兼顾全局主线稳定性与近期话题转向。"
      >
        <SettingsInput
          key={`turns-${revisionKey}`}
          label="最近对话轮数"
          hint="范围 3–8 轮，默认 5 轮"
          initialValue={String(draft.recentTurns)}
          onChangeText={(text) => patch({ recentTurns: Number(text) || 5 })}
          placeholder="5"
        />
        <SettingsInput
          key={`chars-${revisionKey}`}
          label="上下文字符预算"
          hint="范围 3000–20000，默认 12000"
          initialValue={String(draft.maxContextChars)}
          onChangeText={(text) => patch({ maxContextChars: Number(text) || 12000 })}
          placeholder="12000"
        />
        <SettingsInput
          key={`workers-${revisionKey}`}
          label="最大并发命名数"
          hint="范围 1–6，默认 2（批量扫描时防止同时拉起过多 pi 进程）"
          initialValue={String(draft.maxParallelWorkers)}
          onChangeText={(text) => patch({ maxParallelWorkers: Number(text) || 2 })}
          placeholder="2"
        />
        <SettingsInput
          key={`timeout-${revisionKey}`}
          label="单次模型超时（秒）"
          hint="范围 10–120 秒，默认 45 秒"
          initialValue={String(draft.modelTimeoutSeconds)}
          onChangeText={(text) => patch({ modelTimeoutSeconds: Number(text) || 45 })}
          placeholder="45"
        />
      </SettingsSection>

      <SettingsSection
        title="已有会话与单会话命令"
        info="在任意会话输入 /title preview | apply | lock | unlock | status 或使用 Cmd+K 命令面板可单独控制当前会话。"
      >
        <SettingsAction
          label="历史会话批量改名"
          hint="仅扫描未锁定会话；旧版无 emoji 标题会自动迁移为新格式"
          actionLabel={scanMutation.isPending ? "扫描中…" : "立即扫描"}
          onPress={() => scanMutation.mutate({})}
          disabled={scanMutation.isPending}
        />
        <SettingsAction
          label="解锁全部并重新命名"
          hint="清除所有会话锁定标记，按最新多轮对话与新规则重新总结一次"
          actionLabel={scanMutation.isPending ? "处理中…" : "强制重命名"}
          onPress={() => scanMutation.mutate({ force: true })}
          disabled={scanMutation.isPending}
        />
      </SettingsSection>

      <SettingsSection
        title="用量统计与环境自检"
        info="统计独立命名模型近 30 天调用次数、Token 消耗与最近事件，并可一键实测 pi 连通性。"
      >
        <SettingsAction
          label="运行概览"
          actionLabel={overviewQuery.isFetching ? "刷新中…" : "刷新统计"}
          onPress={() => void overviewQuery.refetch()}
          disabled={overviewQuery.isFetching}
        />
        {overview ? (
          <View style={boxStyle}>
            <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
              追踪会话 {overview.trackedAgents} · 已锁定 {overview.lockedAgents} · 运行中{" "}
              {overview.activeWorkers}（排队 {overview.queuedWorkers}）
            </Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
              近 30 天调用 {overview.usage.attempts} 次（成功 {overview.usage.completed} / 失败{" "}
              {overview.usage.failed}）· Token {overview.usage.totalTokens}（输入{" "}
              {overview.usage.inputTokens} / 输出 {overview.usage.outputTokens}）
              {overview.usage.costTotal > 0
                ? ` · 估算费用 $${overview.usage.costTotal.toFixed(4)}`
                : ""}
            </Text>
            {overview.usage.byModel.slice(0, 4).map((m) => (
              <Text key={m.key} style={{ color: colors.foregroundMuted, fontSize: 11 }}>
                • {m.key}：{m.completed}/{m.attempts} 成功，{m.totalTokens} tokens
              </Text>
            ))}
            {overview.recentEvents.length > 0 ? (
              <View style={{ marginTop: 4, gap: 2 }}>
                <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "600" }}>
                  最近事件
                </Text>
                {overview.recentEvents.slice(0, 5).map((ev, index) => (
                  <Text
                    key={`${ev.agentId}-${ev.time}-${index}`}
                    style={{ color: colors.foregroundMuted, fontSize: 11 }}
                  >
                    [{ev.status}] {ev.title ?? ev.agentId.slice(0, 8)} ·{" "}
                    {ev.reason ? `${ev.reason} · ` : ""}
                    {formatTime(ev.time)}
                  </Text>
                ))}
              </View>
            ) : (
              <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
                暂无审计记录
              </Text>
            )}
          </View>
        ) : null}

        <SettingsAction
          label="环境与模型自检（Doctor）"
          hint="检查 pi / paseo 可执行文件，并实测一次 pi --mode json 调用"
          actionLabel={doctorMutation.isPending ? "检测中…" : "运行诊断"}
          onPress={() => doctorMutation.mutate(true)}
          disabled={doctorMutation.isPending}
        />
        {diag ? (
          <View style={boxStyle}>
            <Text style={{ color: colors.foreground, fontSize: 12 }}>
              pi：{diag.piFound ? `就绪 (${diag.piVersion ?? diag.piBin})` : `未找到 (${diag.piBin})`}
            </Text>
            <Text style={{ color: colors.foreground, fontSize: 12 }}>
              paseo：
              {diag.paseoFound
                ? `就绪 (${diag.paseoVersion ?? diag.paseoBin})`
                : `未找到 (${diag.paseoBin})`}
            </Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
              数据目录：{diag.dataDir}
            </Text>
            {diag.probeOk !== undefined ? (
              <Text
                style={{
                  color: diag.probeOk ? colors.statusSuccess : colors.statusDanger,
                  fontSize: 12,
                }}
              >
                {diag.probeOk
                  ? `模型探针通过：${diag.probeProvider ?? "pi"}/${diag.probeModel ?? "default"} (${diag.probeDurationMs ?? 0}ms)`
                  : `模型探针失败：${diag.probeError ?? "未知错误"}`}
              </Text>
            ) : null}
          </View>
        ) : null}
      </SettingsSection>

      <SettingsSection title="保存">
        <SettingsAction
          label="应用设置"
          actionLabel="保存"
          onPress={() => void save()}
          disabled={settings.saving}
        />
        <SettingsAction
          label="恢复默认"
          hint="把所有选项恢复为插件默认值"
          actionLabel="重置"
          onPress={() => void resetAll()}
          disabled={settings.saving}
        />
        {settings.saveError ? (
          <SettingsAction
            label="错误"
            actionLabel={settings.saveError}
            onPress={() => undefined}
          />
        ) : null}
      </SettingsSection>
    </>
  );
}
