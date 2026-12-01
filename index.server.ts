import crypto from "node:crypto";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  agentActionRpc,
  doctorRpc,
  namingSettings,
  overviewRpc,
  scanRpc,
  TITLE_CARD_KIND,
  type NamingSettingsValues,
  type TitleCardData,
} from "./shared/settings";
import { checkBinaryVersion } from "./server/binaries";
import { getDataDir, PASEO_BIN, PI_BIN, PLUGIN_ID, SETTLE_DELAY_MS } from "./server/config";
import { getRecentAuditEvents, getUsageReport } from "./server/ledger";
import { createNamingEngine, modelArgsFor } from "./server/naming-engine";
import { getAgentState, listAgentStates, updateAgentState } from "./server/state-store";
import { probePiHealth } from "./server/summarizer";
import { createWorkerPool } from "./server/worker-pool";

const DEFAULT_SETTINGS_FALLBACK: NamingSettingsValues = namingSettings.schema.parse({});

export default function contribute(server: PluginServerContext) {
  console.log(`[${PLUGIN_ID}] 外部命令 pi=${PI_BIN} paseo=${PASEO_BIN}`);
  const settings = server.registerSettings(namingSettings);
  const workerPool = createWorkerPool();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const explicitInitialTitles = new Set<string>();

  async function readSettings(): Promise<NamingSettingsValues> {
    const result = await settings.read();
    return result.status === "ready"
      ? (result.values as NamingSettingsValues)
      : DEFAULT_SETTINGS_FALLBACK;
  }

  const engine = createNamingEngine({
    readSettings,
    workerPool,
  });

  function cancel(agentId: string): void {
    const timer = timers.get(agentId);
    if (timer) {
      clearTimeout(timer);
      timers.delete(agentId);
    }
  }

  server.handle(scanRpc, async (input, context) => {
    const currentSettings = await readSettings();
    const listed = await context.paseo.agents.list();
    const allEntries = listed.entries ?? [];
    const ids = input.agentIds?.length ? new Set(input.agentIds) : null;
    const entries = ids ? allEntries.filter((entry) => ids.has(entry.agent.id)) : allEntries;
    const force = input.force === true || ids !== null;

    if (!currentSettings.enabled && !force) {
      return { scanned: allEntries.length, scheduled: 0, skippedDisabled: true };
    }

    let scheduled = 0;
    for (const entry of entries) {
      const agent = entry.agent;
      if (agent.archivedAt || agent.background || agent.internal) continue;
      const state = getAgentState(agent.id);
      if (state.locked && !force) continue;
      if (force) {
        updateAgentState(agent.id, {
          locked: false,
          lockReason: null,
          provisionalTitle: null,
          lastPluginTitle: null,
          lastSeenTitle: agent.title ?? null,
          pendingTitle: null,
          lastTurnId: null,
          lastFingerprint: null,
          confirmationSkips: 0,
        });
      }

      const id = agent.id;
      const title = agent.title ?? null;
      const cwd = agent.cwd ?? null;
      cancel(id);
      const timer = setTimeout(() => {
        timers.delete(id);
        void engine.processAgent({
          agentId: id,
          paseo: context.paseo,
          mode: "auto",
          force,
          fallbackTitle: title,
          fallbackCwd: cwd,
        });
      }, 200 + scheduled * 80);
      timers.set(id, timer);
      scheduled += 1;
    }
    console.log(
      `[${PLUGIN_ID}] 扫描已有会话：共 ${allEntries.length}，选中 ${entries.length}，安排 ${scheduled}`,
    );
    return { scanned: allEntries.length, scheduled, skippedDisabled: false };
  });

  server.handle(agentActionRpc, async (input, context) => {
    cancel(input.agentId);

    let result;
    if (input.action === "lock") {
      result = await engine.lockAgentTitle(input.agentId, context.paseo);
    } else if (input.action === "unlock") {
      result = await engine.unlockAgentTitle(input.agentId, context.paseo);
    } else if (input.action === "status") {
      result = await engine.getAgentTitleStatus(input.agentId, context.paseo);
    } else {
      result = await engine.processAgent({
        agentId: input.agentId,
        paseo: context.paseo,
        mode: input.action === "preview" ? "preview" : "apply",
      });
    }

    if (input.appendTimeline) {
      const cardData: TitleCardData = {
        action: result.action,
        status: result.status,
        title: result.title,
        previousTitle: result.previousTitle,
        candidateTitle: result.candidateTitle,
        reason: result.reason,
        locked: result.locked,
        lockReason: result.lockReason,
        provider: result.provider,
        model: result.model,
        totalTokens: result.usage?.totalTokens,
        error: result.error,
      };
      try {
        await context.paseo.agents.ref(input.agentId).timeline.append({
          id: crypto.randomUUID(),
          type: "plugin",
          kind: TITLE_CARD_KIND,
          version: 1,
          data: cardData,
        });
      } catch (error) {
        console.error(`[${PLUGIN_ID}] 写入 timeline 卡片失败 agent=${input.agentId}`, error);
      }
    }

    return result;
  });

  server.handle(overviewRpc, async (input) => {
    const currentSettings = await readSettings();
    const states = listAgentStates();
    const pool = workerPool.stats();
    const usage = getUsageReport(input.days ?? 30);
    const recentEvents = getRecentAuditEvents(8).map((ev) => ({
      time: ev.time,
      agentId: ev.agentId,
      status: ev.status,
      title: ev.title,
      reason: ev.reason,
    }));

    return {
      enabled: currentSettings.enabled,
      trackedAgents: states.length,
      lockedAgents: states.filter((entry) => entry.state.locked).length,
      activeWorkers: pool.active,
      queuedWorkers: pool.queued,
      usage,
      recentEvents,
    };
  });

  server.handle(doctorRpc, async (input) => {
    const rawSettings = await settings.read();
    const currentSettings =
      rawSettings.status === "ready"
        ? (rawSettings.values as NamingSettingsValues)
        : DEFAULT_SETTINGS_FALLBACK;

    const [piCheck, paseoCheck] = await Promise.all([
      checkBinaryVersion(PI_BIN, ["--version"], 5_000),
      checkBinaryVersion(PASEO_BIN, ["--version"], 5_000),
    ]);

    let probe:
      | {
          ok: boolean;
          provider?: string;
          model?: string;
          durationMs: number;
          error?: string;
        }
      | undefined;

    if (input.probeModel && piCheck.found) {
      const args = modelArgsFor(
        {
          modelMode: currentSettings.modelMode === "follow-agent" ? "default" : currentSettings.modelMode,
          fixedModel: currentSettings.fixedModel,
        },
        {},
      );
      probe = await probePiHealth(args, Math.min(25_000, currentSettings.modelTimeoutSeconds * 1000));
    }

    return {
      piBin: PI_BIN,
      piFound: piCheck.found,
      piVersion: piCheck.version,
      paseoBin: PASEO_BIN,
      paseoFound: paseoCheck.found,
      paseoVersion: paseoCheck.version,
      dataDir: getDataDir(),
      settingsReady: rawSettings.status === "ready",
      ...(probe
        ? {
            probeOk: probe.ok,
            probeProvider: probe.provider,
            probeModel: probe.model,
            probeDurationMs: probe.durationMs,
            probeError: probe.error,
          }
        : {}),
    };
  });

  const offCreate = server.addHook("agent.create.before", async ({ request }) => {
    const explicit =
      typeof request.config.title === "string" && request.config.title.trim().length > 0
        ? request.config.title.trim()
        : null;
    if (explicit) {
      explicitInitialTitles.add(explicit);
    }
    return undefined;
  });

  const offCreated = server.addHook("agent.create.after", async ({ agent }) => {
    if (agent.background || agent.parentAgentId) return;
    const title = typeof agent.title === "string" ? agent.title.trim() : "";
    if (title && explicitInitialTitles.has(title)) {
      explicitInitialTitles.delete(title);
      updateAgentState(agent.id, {
        locked: true,
        lockReason: "explicit_create_title",
        provisionalTitle: title,
        lastSeenTitle: title,
        updatedAt: Math.floor(Date.now() / 1000),
      });
      console.log(`[${PLUGIN_ID}] 创建时显式指定了标题，永久锁定 agent=${agent.id}`);
    }
  });

  const offBefore = server.addHook("agent.turn.before", async ({ agent }) => {
    cancel(agent.id);
    if (agent.background || agent.parentAgentId) return;
    let state = getAgentState(agent.id);
    if (state.locked) return;

    const currentTitle = agent.title ?? null;
    if (state.pendingTitle && currentTitle && state.pendingTitle === currentTitle) {
      state = updateAgentState(agent.id, {
        lastSeenTitle: currentTitle,
        lastPluginTitle: currentTitle,
        pendingTitle: null,
      });
    }

    const established = Boolean(state.lastFingerprint || state.lastPluginTitle);
    if (established && currentTitle) {
      if (
        (state.lastSeenTitle !== null && currentTitle !== state.lastSeenTitle) ||
        (state.lastPluginTitle && currentTitle !== state.lastPluginTitle)
      ) {
        updateAgentState(agent.id, {
          locked: true,
          lockReason: "user_renamed",
          lastSeenTitle: currentTitle,
          pendingTitle: null,
          updatedAt: Math.floor(Date.now() / 1000),
        });
        console.log(`[${PLUGIN_ID}] 新一轮开始前检测到用户手改，永久锁定 agent=${agent.id}`);
        return;
      }
    } else if (
      !established &&
      state.provisionalTitle !== null &&
      currentTitle &&
      currentTitle !== state.provisionalTitle
    ) {
      updateAgentState(agent.id, {
        locked: true,
        lockReason: "user_renamed_before_first_summary",
        lastSeenTitle: currentTitle,
        pendingTitle: null,
        updatedAt: Math.floor(Date.now() / 1000),
      });
      console.log(`[${PLUGIN_ID}] 首次定稿前检测到用户手改，永久锁定 agent=${agent.id}`);
      return;
    }

    if (state.provisionalTitle === null && currentTitle) {
      updateAgentState(agent.id, {
        provisionalTitle: currentTitle,
        lastSeenTitle: state.lastSeenTitle ?? currentTitle,
      });
    }
  });

  const offAfter = server.addHook(
    "agent.turn.after",
    async ({ agent, outcome }, context) => {
      if (outcome.kind !== "completed" || agent.background || agent.parentAgentId) return;
      cancel(agent.id);
      const values = await readSettings();
      if (!values.enabled) return;

      const paseo = context.paseo;
      const title = agent.title ?? null;
      const cwd = agent.cwd ?? null;
      const id = agent.id;

      const timer = setTimeout(() => {
        timers.delete(id);
        void engine.processAgent({
          agentId: id,
          paseo,
          mode: "auto",
          fromHook: true,
          fallbackTitle: title,
          fallbackCwd: cwd,
        });
      }, SETTLE_DELAY_MS);
      timers.set(id, timer);
    },
  );

  const offArchive = server.addHook("agent.archive.after", async ({ agent }) => {
    cancel(agent.id);
  });

  return () => {
    offCreate();
    offCreated();
    offBefore();
    offAfter();
    offArchive();
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
  };
}
