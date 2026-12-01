import type { PluginHookContext } from "@getpaseo/plugin/server";
import { POLICY_VERSION, type NamingSettingsValues } from "../shared/settings";
import { FIRST_TURN_GRACE_MS, PLUGIN_ID } from "./config";
import {
  buildConversationSnapshot,
  collectTurns,
  countConfirmationSkip,
  fetchConversationEntries,
  type AgentSnapshotLike,
  type TimelineHandleLike,
} from "./context-extract";
import { createdAtToMMDD } from "./date-mmdd";
import { appendAuditEvent, type UsageTokens } from "./ledger";
import { renameAgent as defaultRenameAgent } from "./renamer";
import { getAgentState, listAgentStates, updateAgentState, type AgentState } from "./state-store";
import {
  generateTitleWithRetries,
  mergeUsage,
  type GenerateTitleInput,
  type GenerateTitleResult,
} from "./summarizer";
import { validateCandidate, type CandidateOutput } from "./validator";
import type { WorkerPool } from "./worker-pool";

export type PaseoLike = PluginHookContext["paseo"];

export interface EngineResult {
  ok: boolean;
  action: "preview" | "apply" | "lock" | "unlock" | "status";
  status: string;
  title: string | null;
  previousTitle?: string | null;
  candidateTitle?: string | null;
  reason?: string;
  locked: boolean;
  lockReason?: string | null;
  provider?: string;
  model?: string;
  usage?: UsageTokens;
  error?: string;
}

export interface NamingEngineDeps {
  readSettings: () => Promise<NamingSettingsValues>;
  workerPool: WorkerPool;
  renameAgent?: (agentId: string, title: string) => Promise<boolean>;
  callModel?: (input: GenerateTitleInput) => Promise<GenerateTitleResult>;
  syncWorkspaceTitle?: (
    paseo: PaseoLike,
    workspaceId: string | null | undefined,
    title: string,
  ) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
}

class ModelSkippedError extends Error {
  readonly status: string;
  constructor(status: string, message?: string) {
    super(message ?? status);
    this.status = status;
  }
}

export function modelArgsFor(
  values: Pick<NamingSettingsValues, "modelMode" | "fixedModel">,
  snapshot: AgentSnapshotLike,
): string[] {
  if (values.modelMode === "follow-agent") {
    const model = snapshot.model ?? snapshot.runtimeInfo?.model;
    return model ? ["--model", model] : [];
  }
  if (values.modelMode === "fixed" && values.fixedModel.trim()) {
    return ["--model", values.fixedModel.trim()];
  }
  return [];
}

export async function defaultSyncWorkspaceTitle(
  paseo: PaseoLike,
  workspaceId: string | null | undefined,
  title: string,
): Promise<void> {
  if (!workspaceId || !title) return;
  try {
    const handle = paseo.workspaces.ref(workspaceId);
    const snapshot = await handle.refresh();
    const current = snapshot?.name ?? handle.current()?.name ?? null;
    if (current === title) return;
    await handle.setTitle(title);
    console.log(`[${PLUGIN_ID}] 工作区标题已同步 workspace=${workspaceId} -> ${title}`);
  } catch (error) {
    console.error(`[${PLUGIN_ID}] 工作区标题同步失败 workspace=${workspaceId}`, error);
  }
}

export function createNamingEngine(deps: NamingEngineDeps) {
  const renameFn = deps.renameAgent ?? defaultRenameAgent;
  const callModelFn = deps.callModel ?? generateTitleWithRetries;
  const syncWorkspaceFn = deps.syncWorkspaceTitle ?? defaultSyncWorkspaceTitle;
  const sleepFn =
    deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  async function loadAgentContext(
    paseo: PaseoLike,
    agentId: string,
    recentTurns: number,
  ): Promise<{
    snapshot: AgentSnapshotLike | null;
    projectKey: string | null;
    entries: Awaited<ReturnType<typeof fetchConversationEntries>>["entries"];
  }> {
    const handle = paseo.agents.ref(agentId);
    const [fetched, refreshed] = await Promise.all([
      fetchConversationEntries(handle.timeline as unknown as TimelineHandleLike, {
        recentMessagesLimit: Math.max(8, recentTurns * 2),
      }),
      handle.refresh().catch(() => null),
    ]);

    const snapshot =
      (refreshed?.agent as unknown as AgentSnapshotLike | null) ?? fetched.agent ?? null;
    const projectKey = refreshed?.project?.projectKey ?? null;
    return {
      snapshot,
      projectKey,
      entries: fetched.entries,
    };
  }

  async function collectConflictingTitles(
    paseo: PaseoLike,
    agentId: string,
    candidateTitle: string,
    scopeKey: string,
    projectKey: string | null,
    cwd: string | null | undefined,
  ): Promise<string[]> {
    const conflicts = new Set<string>();

    try {
      const listed = await paseo.agents.list();
      for (const entry of listed.entries ?? []) {
        const peer = entry.agent;
        if (!peer || peer.id === agentId || peer.archivedAt || peer.background || peer.internal) {
          continue;
        }
        const peerTitle = peer.title ?? "";
        if (!peerTitle || peerTitle !== candidateTitle) continue;
        const peerProjectKey = entry.project?.projectKey ?? null;
        const sameProject =
          (projectKey && peerProjectKey && projectKey === peerProjectKey) ||
          (!projectKey && cwd && peer.cwd === cwd);
        if (sameProject) {
          conflicts.add(peerTitle);
        }
      }
    } catch {
      // ignore list errors; fall back to local state store
    }

    for (const { agentId: peerId, state } of listAgentStates()) {
      if (peerId === agentId) continue;
      if (scopeKey && state.scopeKey && state.scopeKey !== scopeKey) continue;
      if (state.lastSeenTitle === candidateTitle) {
        conflicts.add(candidateTitle);
      }
    }

    return Array.from(conflicts).sort();
  }

  function detectManualRename(
    state: AgentState,
    currentTitle: string | null,
  ): string | null {
    if (!currentTitle) return null;
    const established = Boolean(state.lastFingerprint || state.lastPluginTitle);
    if (established) {
      if (state.lastSeenTitle !== null && currentTitle !== state.lastSeenTitle) {
        return "user_renamed";
      }
      if (state.lastPluginTitle && currentTitle !== state.lastPluginTitle) {
        return "user_renamed";
      }
      return null;
    }
    if (state.provisionalTitle !== null && currentTitle !== state.provisionalTitle) {
      return "user_renamed_before_first_summary";
    }
    return null;
  }

  async function runModelGuarded(
    agentId: string,
    settings: NamingSettingsValues,
    input: Omit<GenerateTitleInput, "timeoutMs" | "beforeModel">,
    mode: "auto" | "preview" | "apply",
    force: boolean,
    paseo: PaseoLike,
  ): Promise<GenerateTitleResult> {
    const beforeModel = async () => {
      const freshSettings = await deps.readSettings();
      if (mode === "auto" && !freshSettings.enabled) {
        throw new ModelSkippedError("disabled", "自动命名已暂停");
      }
      const latestState = getAgentState(agentId);
      if (latestState.locked && !(mode === "auto" && force) && mode !== "preview") {
        throw new ModelSkippedError("locked", "会话标题已锁定");
      }
      const refreshed = await paseo.agents.ref(agentId).refresh().catch(() => null);
      if (refreshed?.agent?.archivedAt) {
        throw new ModelSkippedError("archived", "会话已归档");
      }
    };

    return deps.workerPool.runSlot(
      settings.maxParallelWorkers,
      settings.modelTimeoutSeconds * 1000,
      async (remainingMs) => {
        await beforeModel();
        return callModelFn({
          ...input,
          timeoutMs: remainingMs,
          beforeModel,
        });
      },
    );
  }

  async function processAgent(params: {
    agentId: string;
    paseo: PaseoLike;
    mode: "auto" | "preview" | "apply";
    force?: boolean;
    fromHook?: boolean;
    fallbackTitle?: string | null;
    fallbackCwd?: string | null;
  }): Promise<EngineResult> {
    const { agentId, paseo, mode } = params;
    const force = params.force === true;
    const actionKind = mode === "preview" ? "preview" : "apply";

    const initialSettings = await deps.readSettings();
    if (mode === "auto" && !initialSettings.enabled) {
      return {
        ok: false,
        action: actionKind,
        status: "disabled",
        title: params.fallbackTitle ?? null,
        locked: getAgentState(agentId).locked,
        lockReason: getAgentState(agentId).lockReason,
        reason: "全局自动命名已暂停",
      };
    }

    return deps.workerPool.withAgentLock(agentId, async () => {
      try {
        const settings = await deps.readSettings();
        if (mode === "auto" && !settings.enabled) {
          return {
            ok: false,
            action: actionKind,
            status: "disabled",
            title: params.fallbackTitle ?? null,
            locked: getAgentState(agentId).locked,
            lockReason: getAgentState(agentId).lockReason,
            reason: "全局自动命名已暂停",
          };
        }

        let state = getAgentState(agentId);
        let loaded = await loadAgentContext(paseo, agentId, settings.recentTurns);
        let snapshot = loaded.snapshot;
        if (!snapshot) {
          return {
            ok: false,
            action: actionKind,
            status: "not_found",
            title: params.fallbackTitle ?? null,
            locked: state.locked,
            lockReason: state.lockReason,
            error: "未找到会话快照",
          };
        }
        if (snapshot.archivedAt || snapshot.background || snapshot.internal) {
          return {
            ok: false,
            action: actionKind,
            status: snapshot.archivedAt ? "archived" : "background_skipped",
            title: snapshot.title ?? null,
            locked: state.locked,
            lockReason: state.lockReason,
          };
        }
        if (mode === "auto" && !force && snapshot.activeTurn) {
          return {
            ok: false,
            action: actionKind,
            status: "active_turn",
            title: snapshot.title ?? null,
            locked: state.locked,
            lockReason: state.lockReason,
          };
        }

        // 对齐 oil-agy-title：首轮刚结束且尚未写入初始标题时，稍等再读一次防止与客户端初始标题互相覆盖
        if (params.fromHook && !snapshot.title && collectTurns(loaded.entries).length <= 1) {
          await sleepFn(FIRST_TURN_GRACE_MS);
          const retried = await loadAgentContext(paseo, agentId, settings.recentTurns);
          if (retried.snapshot) {
            if (
              retried.snapshot.archivedAt ||
              retried.snapshot.background ||
              retried.snapshot.internal
            ) {
              return {
                ok: false,
                action: actionKind,
                status: retried.snapshot.archivedAt ? "archived" : "background_skipped",
                title: retried.snapshot.title ?? null,
                locked: state.locked,
                lockReason: state.lockReason,
              };
            }
            if (mode === "auto" && !force && retried.snapshot.activeTurn) {
              return {
                ok: false,
                action: actionKind,
                status: "active_turn",
                title: retried.snapshot.title ?? null,
                locked: state.locked,
                lockReason: state.lockReason,
              };
            }
            loaded = retried;
            snapshot = retried.snapshot;
          }
        }

        const currentTitle = snapshot.title ?? params.fallbackTitle ?? null;

        // 1) pendingTitle 崩溃恢复：若上次写入已生效但进程中途退出，补齐基线而不误锁
        if (state.pendingTitle && currentTitle && state.pendingTitle === currentTitle) {
          state = updateAgentState(agentId, {
            lastSeenTitle: currentTitle,
            lastPluginTitle: currentTitle,
            pendingTitle: null,
          });
        }

        // 2) 自愈：若尚未建立任何基线却被误判在首次改名前手改，自动恢复解锁
        const established = Boolean(state.lastFingerprint || state.lastPluginTitle);
        if (
          state.locked &&
          state.lockReason === "user_renamed_before_first_summary" &&
          !established
        ) {
          state = updateAgentState(agentId, {
            locked: false,
            lockReason: null,
          });
          appendAuditEvent(agentId, { status: "initial_baseline_recovered" });
        }

        // 3) 锁定检查
        if (state.locked && !force && mode !== "preview") {
          return {
            ok: false,
            action: actionKind,
            status: "locked",
            title: currentTitle,
            previousTitle: currentTitle,
            locked: true,
            lockReason: state.lockReason,
            reason: "当前会话标题已锁定，请先解锁后再应用命名",
          };
        }

        // 4) 自动模式下检测用户手工改名并自动锁定
        if (mode === "auto" && !force) {
          const lockReason = detectManualRename(state, currentTitle);
          if (lockReason) {
            state = updateAgentState(agentId, {
              locked: true,
              lockReason,
              lastSeenTitle: currentTitle,
              pendingTitle: null,
            });
            appendAuditEvent(agentId, {
              status: "manual_title",
              title: currentTitle,
              reason: lockReason,
            });
            console.log(`[${PLUGIN_ID}] 检测到用户手改，永久锁定 agent=${agentId} (${lockReason})`);
            return {
              ok: false,
              action: actionKind,
              status: "manual_title",
              title: currentTitle,
              previousTitle: currentTitle,
              locked: true,
              lockReason,
              reason: "检测到用户手动改名，已自动锁定",
            };
          }
        }

        const mmdd = createdAtToMMDD(snapshot.createdAt);
        if (!mmdd) {
          return {
            ok: false,
            action: actionKind,
            status: "invalid_created_at",
            title: currentTitle,
            locked: state.locked,
            lockReason: state.lockReason,
            error: "会话 createdAt 无效",
          };
        }

        const turns = collectTurns(loaded.entries);
        const cwd = snapshot.cwd ?? params.fallbackCwd ?? null;
        const snap = buildConversationSnapshot({
          turns,
          currentTitle,
          mmdd,
          cwd,
          projectId: loaded.projectKey,
          recentTurns: settings.recentTurns,
          maxContextChars: settings.maxContextChars,
        });

        if (!snap.hasMessages) {
          return {
            ok: false,
            action: actionKind,
            status: "empty",
            title: currentTitle,
            locked: state.locked,
            lockReason: state.lockReason,
            reason: "暂无可用用户消息",
          };
        }

        // 5) 自动模式去重：指纹一致 / 同用户轮次已合规
        if (mode === "auto" && !force) {
          if (state.lastFingerprint === snap.fingerprint) {
            if (state.lastPluginTitle && settings.syncWorkspaceTitle) {
              await syncWorkspaceFn(paseo, snapshot.workspaceId, state.lastPluginTitle);
            }
            return {
              ok: true,
              action: actionKind,
              status: "unchanged",
              title: currentTitle,
              previousTitle: currentTitle,
              locked: state.locked,
              lockReason: state.lockReason,
              reason: "对话与策略指纹未变化",
            };
          }

          if (
            state.policyVersion === POLICY_VERSION &&
            state.lastTurnId === snap.latestId &&
            currentTitle
          ) {
            try {
              validateCandidate({ action: "rename", title: currentTitle, reason: "" }, currentTitle);
              updateAgentState(agentId, { lastFingerprint: snap.fingerprint });
              return {
                ok: true,
                action: actionKind,
                status: "unchanged",
                title: currentTitle,
                previousTitle: currentTitle,
                locked: state.locked,
                lockReason: state.lockReason,
                reason: "同一用户轮次已有合规标题",
              };
            } catch {
              // existing title is not compliant; continue to model
            }
          }
        }

        if (!state.provisionalTitle && currentTitle) {
          state = updateAgentState(agentId, { provisionalTitle: currentTitle });
        }

        // 6) 纯确认零调用跳过（仅自动模式）
        const skippedConfirmCount =
          mode === "auto" && !force
            ? countConfirmationSkip({
                turns,
                currentTitle,
                mmdd,
                cwd,
                projectId: loaded.projectKey,
                recentTurns: settings.recentTurns,
                maxContextChars: settings.maxContextChars,
                state,
              })
            : 0;

        let candidate: CandidateOutput;
        let usage: UsageTokens = {};
        let provider = "pi";
        let model = "default";
        let skipReason: string | undefined;

        const modelArgs = modelArgsFor(settings, snapshot);

        if (skippedConfirmCount > 0) {
          candidate = {
            action: "keep",
            title: currentTitle ?? "",
            reason: "新增内容仅为确认，保留稳定标题",
          };
          skipReason = "confirmation_only";
        } else {
          const gen = await runModelGuarded(
            agentId,
            settings,
            {
              agentId,
              context: snap.context,
              mmdd,
              modelArgs,
              purpose: mode === "preview" ? "preview" : "naming",
            },
            mode,
            force,
            paseo,
          );
          candidate = gen.candidate;
          usage = gen.usage;
          provider = gen.provider;
          model = gen.model;
          if (gen.skippedTrivial) skipReason = "trivial_only";
        }

        // 7) 同项目重名检测与定向消歧重试
        if (candidate.action === "rename" && candidate.title !== (currentTitle ?? "")) {
          const conflicts = await collectConflictingTitles(
            paseo,
            agentId,
            candidate.title,
            snap.scopeKey,
            loaded.projectKey,
            cwd,
          );
          if (conflicts.length > 0) {
            const retryGen = await runModelGuarded(
              agentId,
              settings,
              {
                agentId,
                context: {
                  ...snap.context,
                  conflicting_titles: conflicts,
                  naming_feedback:
                    "候选与已有会话重名。请用对话里真实的项目、模块或内容主题区分；无法区分就 keep，不编造编号。",
                },
                mmdd,
                modelArgs,
                purpose: "conflict_retry",
              },
              mode,
              force,
              paseo,
            );
            candidate = retryGen.candidate;
            usage = mergeUsage(usage, retryGen.usage);
            provider = retryGen.provider;
            model = retryGen.model;

            if (candidate.action === "rename") {
              const secondConflicts = await collectConflictingTitles(
                paseo,
                agentId,
                candidate.title,
                snap.scopeKey,
                loaded.projectKey,
                cwd,
              );
              if (secondConflicts.length > 0) {
                appendAuditEvent(agentId, {
                  status: "ambiguous_title",
                  title: currentTitle,
                  previousTitle: currentTitle,
                  reason: `与同项目会话重名（${candidate.title}）`,
                  provider,
                  model,
                });
                return {
                  ok: false,
                  action: actionKind,
                  status: "ambiguous_title",
                  title: currentTitle,
                  previousTitle: currentTitle,
                  candidateTitle: candidate.title,
                  reason: "与同项目现有标题冲突且重试后仍无法区分，保留原名",
                  locked: state.locked,
                  lockReason: state.lockReason,
                  provider,
                  model,
                  usage,
                };
              }
            }
          }
        }

        // 8) Preview 模式直接返回候选，不写状态不改名
        if (mode === "preview") {
          return {
            ok: true,
            action: "preview",
            status: candidate.action === "rename" ? "preview_rename" : "preview_keep",
            title: currentTitle,
            previousTitle: currentTitle,
            candidateTitle: candidate.title,
            reason: candidate.reason,
            locked: state.locked,
            lockReason: state.lockReason,
            provider,
            model,
            usage,
          };
        }

        // 9) 写前二次复核（防止模型推理期间用户手改、发新消息、暂停或归档）
        const postSettings = await deps.readSettings();
        if (mode === "auto" && !postSettings.enabled) {
          return {
            ok: false,
            action: actionKind,
            status: "disabled",
            title: currentTitle,
            locked: state.locked,
            lockReason: state.lockReason,
          };
        }
        const postState = getAgentState(agentId);
        if (postState.locked && !force) {
          return {
            ok: false,
            action: actionKind,
            status: "locked",
            title: currentTitle,
            locked: true,
            lockReason: postState.lockReason,
          };
        }

        const postLoaded = await loadAgentContext(paseo, agentId, postSettings.recentTurns);
        if (!postLoaded.snapshot || postLoaded.snapshot.archivedAt) {
          return {
            ok: false,
            action: actionKind,
            status: "archived",
            title: currentTitle,
            locked: postState.locked,
            lockReason: postState.lockReason,
          };
        }
        if (mode === "auto" && !force && postLoaded.snapshot.activeTurn) {
          appendAuditEvent(agentId, {
            status: "stale_result",
            title: currentTitle,
            reason: "推理期间开始了新一轮对话",
          });
          return {
            ok: false,
            action: actionKind,
            status: "stale_result",
            title: postLoaded.snapshot.title ?? currentTitle,
            locked: postState.locked,
            lockReason: postState.lockReason,
            reason: "模型运行期间开始了新轮次，已丢弃旧结果",
          };
        }

        const postTitle = postLoaded.snapshot.title ?? null;
        const postTurns = collectTurns(postLoaded.entries);
        const postSnap = buildConversationSnapshot({
          turns: postTurns,
          currentTitle: postTitle,
          mmdd,
          cwd: postLoaded.snapshot.cwd ?? cwd,
          projectId: postLoaded.projectKey,
          recentTurns: postSettings.recentTurns,
          maxContextChars: postSettings.maxContextChars,
        });

        if (postTitle !== currentTitle || postSnap.fingerprint !== snap.fingerprint) {
          appendAuditEvent(agentId, {
            status: "stale_result",
            title: postTitle,
            reason: "推理期间会话内容或标题已变更",
          });
          return {
            ok: false,
            action: actionKind,
            status: "stale_result",
            title: postTitle,
            previousTitle: currentTitle,
            locked: postState.locked,
            lockReason: postState.lockReason,
            reason: "模型运行期间会话标题或对话已变更，已丢弃旧结果",
          };
        }

        const nowSec = Math.floor(Date.now() / 1000);
        const nextConfirmationSkips =
          skippedConfirmCount > 0 ? postState.confirmationSkips + skippedConfirmCount : 0;

        if (candidate.action === "rename" && candidate.title !== (currentTitle ?? "")) {
          // 先落盘 pendingTitle，再执行外部改名；即便中途崩溃下次也可安全自愈
          updateAgentState(agentId, {
            pendingTitle: candidate.title,
            lastSeenTitle: currentTitle,
            lastTurnId: snap.latestId,
            scopeKey: snap.scopeKey,
            policyVersion: POLICY_VERSION,
            confirmationSkips: nextConfirmationSkips,
            updatedAt: nowSec,
          });

          const ok = await renameFn(agentId, candidate.title);
          if (!ok) {
            updateAgentState(agentId, { pendingTitle: null });
            appendAuditEvent(agentId, {
              status: "rename_failed",
              title: currentTitle,
              previousTitle: currentTitle,
              reason: `改名命令失败（目标：${candidate.title}）`,
              provider,
              model,
            });
            return {
              ok: false,
              action: actionKind,
              status: "rename_failed",
              title: currentTitle,
              previousTitle: currentTitle,
              candidateTitle: candidate.title,
              locked: postState.locked,
              lockReason: postState.lockReason,
              provider,
              model,
              usage,
              error: "执行 paseo agent update 失败",
            };
          }

          // 写后读回核验
          const verified = await paseo.agents.ref(agentId).refresh().catch(() => null);
          const verifiedTitle = verified?.agent?.title;
          if (typeof verifiedTitle === "string" && verifiedTitle !== candidate.title) {
            updateAgentState(agentId, {
              pendingTitle: null,
              lastSeenTitle: verifiedTitle,
            });
            appendAuditEvent(agentId, {
              status: "verify_mismatch",
              title: verifiedTitle,
              previousTitle: currentTitle,
              reason: `期望 ${candidate.title}，读回 ${verifiedTitle}`,
            });
            return {
              ok: false,
              action: actionKind,
              status: "verify_mismatch",
              title: verifiedTitle,
              previousTitle: currentTitle,
              candidateTitle: candidate.title,
              locked: postState.locked,
              lockReason: postState.lockReason,
              error: "标题写入后读回核验不一致",
            };
          }

          updateAgentState(agentId, {
            locked: false,
            lockReason: null,
            pendingTitle: null,
            lastPluginTitle: candidate.title,
            lastSeenTitle: candidate.title,
            lastFingerprint: snap.fingerprint,
            lastTurnId: snap.latestId,
            scopeKey: snap.scopeKey,
            policyVersion: POLICY_VERSION,
            confirmationSkips: 0,
            updatedAt: nowSec,
          });

          if (postSettings.syncWorkspaceTitle) {
            await syncWorkspaceFn(paseo, postLoaded.snapshot.workspaceId, candidate.title);
          }

          appendAuditEvent(agentId, {
            status: "renamed",
            title: candidate.title,
            previousTitle: currentTitle,
            reason: candidate.reason,
            provider,
            model,
          });

          return {
            ok: true,
            action: actionKind,
            status: "renamed",
            title: candidate.title,
            previousTitle: currentTitle,
            candidateTitle: candidate.title,
            reason: candidate.reason,
            locked: false,
            lockReason: null,
            provider,
            model,
            usage,
          };
        }

        // keep 分支：更新指纹和基线，不调用 renameFn
        updateAgentState(agentId, {
          locked: false,
          lockReason: null,
          pendingTitle: null,
          lastSeenTitle: currentTitle,
          lastFingerprint: snap.fingerprint,
          lastTurnId: snap.latestId,
          scopeKey: snap.scopeKey,
          policyVersion: POLICY_VERSION,
          confirmationSkips: nextConfirmationSkips,
          updatedAt: nowSec,
        });

        if (
          postSettings.syncWorkspaceTitle &&
          currentTitle &&
          postState.lastPluginTitle === currentTitle
        ) {
          await syncWorkspaceFn(paseo, postLoaded.snapshot.workspaceId, currentTitle);
        }

        appendAuditEvent(agentId, {
          status: "kept",
          title: currentTitle,
          previousTitle: currentTitle,
          reason: candidate.reason,
          ...(skipReason ? { skipReason } : {}),
          provider,
          model,
        });

        return {
          ok: true,
          action: actionKind,
          status: "kept",
          title: currentTitle,
          previousTitle: currentTitle,
          candidateTitle: currentTitle,
          reason: candidate.reason,
          locked: false,
          lockReason: null,
          provider,
          model,
          usage,
        };
      } catch (error) {
        if (error instanceof ModelSkippedError) {
          return {
            ok: false,
            action: actionKind,
            status: error.status,
            title: params.fallbackTitle ?? null,
            locked: getAgentState(agentId).locked,
            lockReason: getAgentState(agentId).lockReason,
            reason: error.message,
          };
        }
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[${PLUGIN_ID}] 命名失败 agent=${agentId}:`, error);
        appendAuditEvent(agentId, {
          status: "error",
          reason: message.slice(0, 240),
        });
        return {
          ok: false,
          action: actionKind,
          status: "error",
          title: params.fallbackTitle ?? null,
          locked: getAgentState(agentId).locked,
          lockReason: getAgentState(agentId).lockReason,
          error: message.slice(0, 240),
        };
      }
    });
  }

  async function lockAgentTitle(agentId: string, paseo: PaseoLike): Promise<EngineResult> {
    return deps.workerPool.withAgentLock(agentId, async () => {
      const refreshed = await paseo.agents.ref(agentId).refresh().catch(() => null);
      const currentTitle = refreshed?.agent?.title ?? null;
      updateAgentState(agentId, {
        locked: true,
        lockReason: "user_locked",
        lastSeenTitle: currentTitle,
        pendingTitle: null,
        lastFingerprint: null,
        updatedAt: Math.floor(Date.now() / 1000),
      });
      appendAuditEvent(agentId, {
        status: "locked",
        title: currentTitle,
        reason: "用户手动锁定",
      });
      return {
        ok: true,
        action: "lock",
        status: "locked",
        title: currentTitle,
        locked: true,
        lockReason: "user_locked",
        reason: "已锁定当前会话标题，不再自动修改",
      };
    });
  }

  async function unlockAgentTitle(agentId: string, paseo: PaseoLike): Promise<EngineResult> {
    return deps.workerPool.withAgentLock(agentId, async () => {
      const refreshed = await paseo.agents.ref(agentId).refresh().catch(() => null);
      const currentTitle = refreshed?.agent?.title ?? null;
      updateAgentState(agentId, {
        locked: false,
        lockReason: null,
        lastSeenTitle: currentTitle,
        provisionalTitle: currentTitle,
        pendingTitle: null,
        lastFingerprint: null,
        lastTurnId: null,
        confirmationSkips: 0,
        updatedAt: Math.floor(Date.now() / 1000),
      });
      appendAuditEvent(agentId, {
        status: "unlocked",
        title: currentTitle,
        reason: "用户手动解锁",
      });
      return {
        ok: true,
        action: "unlock",
        status: "unlocked",
        title: currentTitle,
        locked: false,
        lockReason: null,
        reason: "已解锁当前会话标题，下次自动触发或手动 apply 时将重新命名",
      };
    });
  }

  async function getAgentTitleStatus(agentId: string, paseo: PaseoLike): Promise<EngineResult> {
    const state = getAgentState(agentId);
    const refreshed = await paseo.agents.ref(agentId).refresh().catch(() => null);
    const currentTitle = refreshed?.agent?.title ?? state.lastSeenTitle ?? null;
    return {
      ok: true,
      action: "status",
      status: state.locked ? "locked" : state.lastPluginTitle ? "tracked" : "untracked",
      title: currentTitle,
      previousTitle: state.lastPluginTitle,
      locked: state.locked,
      lockReason: state.lockReason,
      reason: state.locked
        ? `已锁定（${state.lockReason ?? "manual"}）`
        : state.lastPluginTitle
          ? "自动命名跟踪中"
          : "尚未自动命名",
    };
  }

  return {
    processAgent,
    lockAgentTitle,
    unlockAgentTitle,
    getAgentTitleStatus,
  };
}
