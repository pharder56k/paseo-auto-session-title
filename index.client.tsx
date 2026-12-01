import type {
  PluginAgentCommandContext,
  PluginClientContext,
} from "@getpaseo/plugin/client";
import {
  agentActionRpc,
  TITLE_CARD_KIND,
  titleCardSchema,
} from "./shared/settings";
import { NamingSettingsScreen } from "./client/settings-screen";
import { TitleCard } from "./client/title-card";

type SlashAction = "preview" | "apply" | "lock" | "unlock" | "status";

function parseSlashAction(rawArgs: string): SlashAction {
  const token = rawArgs.trim().toLowerCase().split(/\s+/)[0] ?? "";
  if (!token || token === "preview") return "preview";
  if (token === "apply" || token === "now" || token === "rename") return "apply";
  if (token === "lock") return "lock";
  if (token === "unlock") return "unlock";
  return "status";
}

async function runAgentTitleAction(
  context: PluginAgentCommandContext,
  action: SlashAction,
): Promise<void> {
  await context.rpc(agentActionRpc, {
    agentId: context.agent.id,
    action,
    appendTimeline: true,
  });
}

export default function contribute(client: PluginClientContext) {
  const cleanups: Array<() => void> = [];

  cleanups.push(
    client.addSettingsScreen({
      id: "naming",
      title: "自动命名",
      icon: "Sparkles",
      Component: NamingSettingsScreen,
    }),
  );

  if (typeof client.addTimelineRenderer === "function") {
    cleanups.push(
      client.addTimelineRenderer({
        kind: TITLE_CARD_KIND,
        version: 1,
        schema: titleCardSchema,
        Component: TitleCard,
      }),
    );
  }

  if (typeof client.addSlashCommand === "function") {
    cleanups.push(
      client.addSlashCommand({
        name: "title",
        description: "预览、重命名或锁定/解锁当前会话标题",
        argumentHint: "preview | apply | lock | unlock | status",
        context: "agent",
        async onSubmit(context) {
          await runAgentTitleAction(context, parseSlashAction(context.args));
        },
      }),
    );
  }

  if (typeof client.addCommandCenterItem === "function") {
    const items: Array<{
      id: string;
      title: string;
      icon: string;
      action: SlashAction;
      keywords: string[];
    }> = [
      {
        id: "title-preview",
        title: "自动命名：预览当前会话新标题",
        icon: "Eye",
        action: "preview",
        keywords: ["title", "preview", "rename", "标题", "预览"],
      },
      {
        id: "title-apply",
        title: "自动命名：立即重命名当前会话",
        icon: "Sparkles",
        action: "apply",
        keywords: ["title", "apply", "rename", "标题", "重命名"],
      },
      {
        id: "title-lock",
        title: "自动命名：锁定当前会话标题",
        icon: "Lock",
        action: "lock",
        keywords: ["title", "lock", "标题", "锁定"],
      },
      {
        id: "title-unlock",
        title: "自动命名：解锁当前会话标题",
        icon: "Unlock",
        action: "unlock",
        keywords: ["title", "unlock", "标题", "解锁"],
      },
    ];

    for (const item of items) {
      cleanups.push(
        client.addCommandCenterItem({
          id: item.id,
          title: item.title,
          icon: item.icon,
          keywords: item.keywords,
          context: "agent",
          async onSelect(context) {
            await runAgentTitleAction(context, item.action);
          },
        }),
      );
    }
  }

  return () => {
    while (cleanups.length > 0) {
      const dispose = cleanups.pop();
      if (dispose) dispose();
    }
  };
}
