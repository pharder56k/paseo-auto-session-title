import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Text, View } from "react-native";
import type { TitleCardData } from "../shared/settings";

function statusMeta(
  data: TitleCardData,
  colors: PluginTimelineItemProps["theme"]["colors"],
): { label: string; color: string } {
  switch (data.status) {
    case "renamed":
      return { label: "已重命名", color: colors.statusSuccess };
    case "preview_rename":
      return { label: "预览建议", color: colors.accent };
    case "preview_keep":
    case "kept":
    case "unchanged":
      return { label: "保留原名", color: colors.foregroundMuted };
    case "locked":
    case "manual_title":
      return { label: "已锁定", color: colors.statusWarning };
    case "unlocked":
      return { label: "已解锁", color: colors.statusSuccess };
    case "ambiguous_title":
    case "stale_result":
      return { label: "未覆盖", color: colors.statusWarning };
    case "tracked":
    case "untracked":
      return { label: "当前状态", color: colors.foregroundMuted };
    default:
      return { label: data.error ? "执行失败" : data.status, color: data.error ? colors.statusDanger : colors.foregroundMuted };
  }
}

export function TitleCard({ item, theme, layout }: PluginTimelineItemProps<TitleCardData>) {
  const { colors } = theme;
  const data = item.data;
  const meta = statusMeta(data, colors);
  const pad = layout.compact ? 10 : 12;

  const displayTitle =
    data.action === "preview"
      ? (data.candidateTitle ?? data.title ?? "（无）")
      : (data.title ?? "（无）");

  const showTransition =
    Boolean(data.previousTitle) &&
    Boolean(displayTitle) &&
    data.previousTitle !== displayTitle;

  const usageSummary = [
    data.provider && data.model ? `${data.provider}/${data.model}` : data.model,
    typeof data.totalTokens === "number" && data.totalTokens > 0
      ? `${data.totalTokens} tokens`
      : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <View
      style={{
        backgroundColor: colors.surface1,
        borderColor: colors.border,
        borderWidth: 1,
        borderRadius: 10,
        padding: pad,
        gap: 6,
      }}
    >
      <View
        style={{
          flexDirection: layout.compact ? "column" : "row",
          justifyContent: "space-between",
          alignItems: layout.compact ? "flex-start" : "center",
          gap: 4,
        }}
      >
        <Text style={{ color: meta.color, fontSize: 12, fontWeight: "600" }}>
          自动会话标题 · {meta.label}
        </Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
          {data.locked ? `锁定保护中${data.lockReason ? ` (${data.lockReason})` : ""}` : "自动跟踪中"}
        </Text>
      </View>

      <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "600" }}>
        {displayTitle}
      </Text>

      {showTransition ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
          原标题：{data.previousTitle}
        </Text>
      ) : null}

      {data.reason ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
          依据：{data.reason}
        </Text>
      ) : null}

      {data.error ? (
        <Text style={{ color: colors.statusDanger, fontSize: 12 }}>
          错误：{data.error}
        </Text>
      ) : null}

      {usageSummary ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
          模型：{usageSummary}
        </Text>
      ) : null}
    </View>
  );
}
