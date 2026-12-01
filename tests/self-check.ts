// Self-check for auto-session-title v0.3.0.
// Node refuses extensionless imports inside server/*.ts, so register a
// resolver before dynamically importing the real modules. Run:
//   node --experimental-strip-types tests/self-check.ts
// @ts-nocheck

import fs, { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";

function needsTypeScriptExtension(specifier: string): boolean {
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) return false;
  const base = specifier.split("/").pop() ?? specifier;
  return !base.includes(".");
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (needsTypeScriptExtension(specifier)) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
});

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-auto-title-test-"));
process.env.PASEO_AUTO_TITLE_DATA_DIR = tempDataDir;

const serverDir = new URL("../server/", import.meta.url);
const binariesMod = await import(new URL("binaries.ts", serverDir).href);
const dateMod = await import(new URL("date-mmdd.ts", serverDir).href);
const contextMod = await import(new URL("context-extract.ts", serverDir).href);
const validatorMod = await import(new URL("validator.ts", serverDir).href);
const summarizerMod = await import(new URL("summarizer.ts", serverDir).href);
const ledgerMod = await import(new URL("ledger.ts", serverDir).href);
const poolMod = await import(new URL("worker-pool.ts", serverDir).href);
const stateMod = await import(new URL("state-store.ts", serverDir).href);
const engineMod = await import(new URL("naming-engine.ts", serverDir).href);
const settingsMod = await import(new URL("../shared/settings.ts", import.meta.url).href);

const { resolveExecutable } = binariesMod;
const { createdAtToMMDD } = dateMod;
const {
  stripWrapperTags,
  extractFirstUserText,
  collectTurns,
  deriveProjectHint,
  buildConversationSnapshot,
  countConfirmationSkip,
  fetchConversationEntries,
} = contextMod;
const {
  validateCandidate,
  isStandardEmojiTitle,
  isLegacyFormatTitle,
  normalizeProjectPrefix,
  isTrivialOnlyText,
  isConfirmationText,
} = validatorMod;
const { parsePiJsonOutput, extractJsonObject, parseModelCandidate } = summarizerMod;
const { recordUsageAttempt, getUsageReport, appendAuditEvent, getRecentAuditEvents } = ledgerMod;
const { createWorkerPool } = poolMod;
const { getAgentState, updateAgentState, __resetStateForTest } = stateMod;
const { createNamingEngine } = engineMod;
const { NAMING_PROMPT, POLICY_VERSION, TYPE_EMOJI, namingSettings } = settingsMod;

let passed = 0;
let failed = 0;
const failures: string[] = [];

function check(name: string, condition: boolean, detail = ""): void {
  if (condition) {
    passed += 1;
    console.log(`PASS ${name}`);
    return;
  }
  failed += 1;
  const message = detail ? `${name} — ${detail}` : name;
  failures.push(message);
  console.error(`FAIL ${message}`);
}

function eq(name: string, actual: unknown, expected: unknown): void {
  const same = Object.is(actual, expected);
  check(name, same, same ? "" : `expected ${JSON.stringify(expected)} got ${JSON.stringify(actual)}`);
}

function throws(name: string, fn: () => unknown): void {
  try {
    fn();
    check(name, false, "expected function to throw");
  } catch {
    check(name, true);
  }
}

try {
  // --- 1. createdAtToMMDD ---
  eq("createdAt 2026-09-03T00:30:00.000Z is 0903", createdAtToMMDD("2026-09-03T00:30:00.000Z"), "0903");
  eq("createdAt 2026-09-02T16:30:00.000Z is 0903", createdAtToMMDD("2026-09-02T16:30:00.000Z"), "0903");
  eq("createdAt 2026-11-09T16:00:00.000Z is 1110", createdAtToMMDD("2026-11-09T16:00:00.000Z"), "1110");
  eq("createdAt empty string is null", createdAtToMMDD(""), null);
  eq("createdAt null is null", createdAtToMMDD(null), null);
  eq("createdAt invalid is null", createdAtToMMDD("not-a-date"), null);

  // --- 2. Settings defaults & v0.2.2 legacy config migration ---
  check(
    "NAMING_PROMPT has {MMDD} and all 8 types + emojis",
    NAMING_PROMPT.includes("{MMDD}") &&
      Object.entries(TYPE_EMOJI).every(([type, emoji]) => NAMING_PROMPT.includes(type) && NAMING_PROMPT.includes(emoji)),
  );
  const defaults = namingSettings.schema.parse({});
  check(
    "settings defaults match v0.3.0 spec",
    defaults.enabled === true &&
      defaults.syncWorkspaceTitle === true &&
      defaults.modelMode === "default" &&
      defaults.fixedModel === "" &&
      defaults.recentTurns === 5 &&
      defaults.maxContextChars === 12000 &&
      defaults.modelTimeoutSeconds === 45 &&
      defaults.maxParallelWorkers === 2,
    JSON.stringify(defaults),
  );
  const migratedSettings = namingSettings.schema.parse({
    idleSeconds: 90,
    modelMode: "fixed",
    fixedModel: "opencode-go/deepseek-v4.1-flash",
    customPrompt: "legacy custom prompt",
    syncWorkspaceTitle: false,
  });
  check(
    "v0.2.2 settings load cleanly without error",
    migratedSettings.modelMode === "fixed" &&
      migratedSettings.fixedModel === "opencode-go/deepseek-v4.1-flash" &&
      migratedSettings.syncWorkspaceTitle === false &&
      migratedSettings.enabled === true,
    JSON.stringify(migratedSettings),
  );

  // --- 3. Portable CLI lookup & no single-user path ---
  const installedFiles = new Set([
    "/usr/local/bin/pi",
    "/opt/homebrew/bin/paseo",
    "/Users/test/.pi/agent/bin/pi",
    "/Users/test/.local/bin/paseo",
    "C:\\Tools\\paseo.exe",
  ]);
  const fakeIsFile = (candidate: string) => installedFiles.has(candidate);

  eq(
    "pi resolves from daemon PATH",
    resolveExecutable({ name: "pi", pathValue: "/usr/bin:/usr/local/bin", home: "/Users/test", platform: "darwin", isFile: fakeIsFile }),
    "/usr/local/bin/pi",
  );
  eq(
    "explicit env override wins over PATH",
    resolveExecutable({ name: "pi", envValue: "/opt/custom/pi", pathValue: "/usr/local/bin", home: "/Users/test", platform: "darwin", isFile: fakeIsFile }),
    "/opt/custom/pi",
  );
  eq(
    "Windows PATH finds .exe",
    resolveExecutable({ name: "paseo", pathValue: "C:\\Windows;C:\\Tools", home: "C:\\Users\\test", platform: "win32", isFile: fakeIsFile }),
    "C:\\Tools\\paseo.exe",
  );
  const configSource = readFileSync(new URL("../server/config.ts", import.meta.url), "utf8");
  check("config.ts has no single-user absolute paths", !configSource.includes("/home/harder") && !configSource.includes("/Users/harder"));

  // --- 4. validateCandidate (all 8 emojis + strict rejects + expectedMmdd pinning) ---
  for (const [kind, emoji] of Object.entries(TYPE_EMOJI)) {
    const out = validateCandidate(
      { action: "rename", title: `${emoji} 0902｜${kind}｜核心模块测试`, reason: "明确目标" },
      "原标题",
    );
    eq(`validateCandidate accepts ${emoji} ${kind}`, out.title, `${emoji} \u00a00902｜${kind}｜核心模块测试`);
  }
  const pinnedDate = validateCandidate(
    { action: "rename", title: "🧩 0903｜功能｜日期钉死测试", reason: "ok" },
    "原标题",
    "1122",
  );
  eq("validateCandidate pins MMDD to expectedMmdd", pinnedDate.title, "🧩 \u00a01122｜功能｜日期钉死测试");
  eq(
    "validateCandidate keep preserves currentTitle",
    validateCandidate({ action: "keep", title: "ignored", reason: "稳定" }, "当前原标题").title,
    "当前原标题",
  );

  for (const bad of [
    "🧩 缺少分隔符",
    "🧩 0902｜功能",
    "🧩 0902|功能|半角竖线",
    "0902｜功能｜缺少图标",
    "🔥 0902｜功能｜不允许图标",
    "🎨 0902｜功能｜图标类型不匹配",
    "🧩 1399｜功能｜无效日期",
    "🧩 0999｜功能｜无效日期",
    "🧩 0902｜其他｜不支持类型",
    "🧩 0902｜功能｜正文含图标 🚀",
    "🧩 0902｜功能｜/Users/harder/secret",
    "🧩 0902｜功能｜C:\\Windows\\System32",
    "🧩 0902｜功能｜https://example.com",
    "🧩 0902｜功能｜test@example.com",
    "🧩 0902｜功能｜sk-secret12345",
    "🧩 0902｜功能 ｜边缘空格",
    "🧩 0902｜功能｜功能",
    "  🧩 0902｜功能｜前后空白",
  ]) {
    throws(`validateCandidate rejects ${bad}`, () =>
      validateCandidate({ action: "rename", title: bad, reason: "bad" }, ""),
    );
  }
  check("isStandardEmojiTitle detects valid title", isStandardEmojiTitle("⚡ \u00a00903｜优化｜批次文字显示"));
  check("isLegacyFormatTitle detects non-emoji title", isLegacyFormatTitle("0903｜优化｜批次文字显示"));

  // --- 5. normalizeProjectPrefix ---
  eq(
    "normalizeProjectPrefix strips matching project hint",
    normalizeProjectPrefix(
      { action: "rename", title: "🐛 0903｜修复｜Kite LMS 邮箱验证过期", reason: "ok" },
      "kite-lms",
    ).title,
    "🐛 0903｜修复｜邮箱验证过期",
  );
  eq(
    "normalizeProjectPrefix preserves cross-project phrase",
    normalizeProjectPrefix(
      { action: "rename", title: "🧩 \u00a00903｜功能｜Kite 与 Maple 校验同步", reason: "ok" },
      "kite",
    ).title,
    "🧩 \u00a00903｜功能｜Kite 与 Maple 校验同步",
  );

  // --- 6. Context extraction, wrapper stripping, snapshot & pagination ---
  eq(
    "stripWrapperTags extracts USER_REQUEST and strips metadata",
    stripWrapperTags("<USER_REQUEST>\n实现会话自动命名\n</USER_REQUEST>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA><SYSTEM_MESSAGE>y</SYSTEM_MESSAGE>"),
    "实现会话自动命名",
  );
  eq("deriveProjectHint ignores Desktop", deriveProjectHint("/Users/example/Desktop"), "");
  eq("deriveProjectHint keeps real project name", deriveProjectHint("/Users/example/work/paseo-auto-session-title"), "paseo-auto-session-title");

  const multiAssistantEntries = [
    { turnId: "t1", seqStart: 1, item: { type: "user_message", text: "<USER_REQUEST>帮我排查 bug</USER_REQUEST>" } },
    { seqStart: 2, item: { type: "assistant_message", text: "中间进展" } },
    { seqStart: 3, item: { type: "assistant_message", text: "最终根因结论" } },
  ];
  const collected = collectTurns(multiAssistantEntries);
  eq("collectTurns groups into 1 turn", collected.length, 1);
  eq("collectTurns keeps latest assistant message", collected[0].messages[1].text, "最终根因结论");

  const snap1 = buildConversationSnapshot({
    turns: collected,
    currentTitle: "旧标题",
    mmdd: "1201",
    cwd: "/Users/example/paseo-auto-session-title",
    projectId: "proj-1",
    recentTurns: 5,
    maxContextChars: 12000,
  });
  const snap2 = buildConversationSnapshot({
    turns: collected,
    currentTitle: "另一个标题不影响对话指纹",
    mmdd: "1201",
    cwd: "/Users/example/paseo-auto-session-title",
    projectId: "proj-1",
    recentTurns: 5,
    maxContextChars: 12000,
  });
  eq("buildConversationSnapshot fingerprint is deterministic", snap1.fingerprint, snap2.fingerprint);

  // Paginated timeline head + tail + tool_call flood
  const fullTimeline = [
    { seqStart: 1, item: { type: "user_message", text: "真正的第一条用户消息FIRST_PROMPT" } },
    { seqStart: 2, item: { type: "assistant_message", text: "第一轮回复" } },
    ...Array.from({ length: 40 }, (_, i) => ({
      seqStart: 3 + i,
      item: { type: "tool_call", name: "bash", detail: { type: "shell", command: "ls" } },
    })),
    { seqStart: 100, item: { type: "user_message", text: "最后一轮最新主题LATEST_TOPIC" } },
    { seqStart: 101, item: { type: "assistant_message", text: "最后一轮结论LATEST_ANSWER" } },
  ];
  const paged = await fetchConversationEntries({
    async refetch(opts = {}) {
      if (opts.direction === "after") {
        return {
          entries: fullTimeline.slice(0, 6),
          hasNewer: true,
          endCursor: { epoch: "e1", seq: 6 },
          agent: { title: "旧标题", createdAt: "2026-11-22T02:00:00.000Z" },
        };
      }
      if (opts.direction === "tail") {
        return {
          entries: fullTimeline.slice(-20),
          hasOlder: true,
          startCursor: { epoch: "e1", seq: 25 },
          agent: { title: "旧标题", createdAt: "2026-11-22T02:00:00.000Z" },
        };
      }
      return { entries: fullTimeline.slice(10, 25), hasOlder: false, startCursor: { epoch: "e1", seq: 10 } };
    },
  });
  eq("fetchConversationEntries extracts first user text", paged.firstUserText, "真正的第一条用户消息FIRST_PROMPT");

  // --- 7. Trivial & confirmation skip ---
  check("isTrivialOnlyText skips hi/ok", isTrivialOnlyText(["hi", "好的！"]));
  check("isTrivialOnlyText does not skip real request", !isTrivialOnlyText(["hi", "排查命名失败"]));
  check("isConfirmationText recognizes 好的！", isConfirmationText("好的！"));

  const baseTurns = [
    { id: "t1", rawUserText: "重构自动命名插件", hasAttachments: false, messages: [{ role: "user", text: "重构自动命名插件" }] },
  ];
  const baseSnap = buildConversationSnapshot({
    turns: baseTurns,
    currentTitle: "⚡ \u00a01201｜优化｜重构自动命名插件",
    mmdd: "1201",
    recentTurns: 5,
    maxContextChars: 12000,
  });
  const confirmTurns = [
    ...baseTurns,
    { id: "t2", rawUserText: "好的！", hasAttachments: false, messages: [{ role: "user", text: "好的！" }] },
  ];
  eq(
    "countConfirmationSkip skips 1st confirmation",
    countConfirmationSkip({
      turns: confirmTurns,
      currentTitle: "⚡ \u00a01201｜优化｜重构自动命名插件",
      mmdd: "1201",
      recentTurns: 5,
      maxContextChars: 12000,
      state: { policyVersion: POLICY_VERSION, lastFingerprint: baseSnap.fingerprint, lastTurnId: "t1", confirmationSkips: 0 },
    }),
    1,
  );
  eq(
    "countConfirmationSkip stops when 3rd confirmation exceeds limit",
    countConfirmationSkip({
      turns: confirmTurns,
      currentTitle: "⚡ \u00a01201｜优化｜重构自动命名插件",
      mmdd: "1201",
      recentTurns: 5,
      maxContextChars: 12000,
      state: { policyVersion: POLICY_VERSION, lastFingerprint: baseSnap.fingerprint, lastTurnId: "t1", confirmationSkips: 2 },
    }),
    0,
  );
  eq(
    "countConfirmationSkip stops on attachments",
    countConfirmationSkip({
      turns: [
        ...baseTurns,
        { id: "t2", rawUserText: "好的", hasAttachments: true, messages: [{ role: "user", text: "好的" }] },
      ],
      currentTitle: "⚡ \u00a01201｜优化｜重构自动命名插件",
      mmdd: "1201",
      recentTurns: 5,
      maxContextChars: 12000,
      state: { policyVersion: POLICY_VERSION, lastFingerprint: baseSnap.fingerprint, lastTurnId: "t1", confirmationSkips: 0 },
    }),
    0,
  );

  // --- 8. parsePiJsonOutput & parseModelCandidate ---
  const piNdjsonSuccess = [
    JSON.stringify({ type: "session", version: 3 }),
    JSON.stringify({
      type: "turn_end",
      message: {
        role: "assistant",
        provider: "opencode-go",
        model: "deepseek-v4.1-flash",
        stopReason: "stop",
        durationMs: 1200,
        usage: { input: 500, output: 40, cacheRead: 100, totalTokens: 640, cost: { total: 0.0002 } },
        content: [
          { type: "thinking", thinking: "ignored internal thought" },
          { type: "text", text: '```json\n{"action":"rename","title":"🧩 1201｜功能｜新增自动命名","reason":"明确目标"}\n```' },
        ],
      },
    }),
  ].join("\n");
  const parsedPi = parsePiJsonOutput(piNdjsonSuccess);
  check(
    "parsePiJsonOutput extracts text, provider, model, and usage",
    parsedPi.ok && parsedPi.provider === "opencode-go" && parsedPi.model === "deepseek-v4.1-flash" && parsedPi.usage.totalTokens === 640 && parsedPi.usage.costTotal === 0.0002,
    JSON.stringify(parsedPi),
  );
  const parsedCandidate = parseModelCandidate(parsedPi.text, { currentTitle: "原标题", mmdd: "1201" });
  eq("parseModelCandidate validates & normalizes emoji spacing", parsedCandidate.title, "🧩 \u00a01201｜功能｜新增自动命名");

  const piNdjsonError = JSON.stringify({
    type: "agent_end",
    messages: [
      {
        role: "assistant",
        provider: "opencode-go",
        model: "hy4-flash-free",
        stopReason: "error",
        errorMessage: "400: Model not included",
        usage: { input: 0, output: 0, totalTokens: 0 },
        content: [],
      },
    ],
  });
  const parsedPiErr = parsePiJsonOutput(piNdjsonError);
  check("parsePiJsonOutput detects stopReason=error on exit 0", !parsedPiErr.ok && parsedPiErr.error.includes("400"));

  const multiObj = extractJsonObject('说明文字 {"ignored":1} 后面 {"action":"keep","title":"a","reason":"ok"}');
  eq("extractJsonObject picks last JSON object", multiObj.action, "keep");

  // --- 9. WorkerPool concurrency limit ---
  const pool = createWorkerPool();
  let currentActive = 0;
  let maxObservedActive = 0;
  await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      pool.runSlot(2, 5000, async () => {
        currentActive += 1;
        maxObservedActive = Math.max(maxObservedActive, currentActive);
        await new Promise((r) => setTimeout(r, 15));
        currentActive -= 1;
        return i;
      }),
    ),
  );
  eq("WorkerPool caps concurrent tasks at limit=2", maxObservedActive, 2);

  // --- 10. NamingEngine end-to-end mocked scenarios ---
  function createMockEnv(initialTitle: string | null = "Initial", createdAt = "2026-12-01T02:00:00.000Z") {
    __resetStateForTest();
    const agents = new Map();
    const workspaces = new Map([["ws-1", { id: "ws-1", name: initialTitle }]]);
    const renameCalls: Array<{ id: string; title: string }> = [];
    const modelCalls: Array<unknown> = [];
    let modelImpl = async () => ({
      candidate: { action: "rename", title: "🧩 \u00a01201｜功能｜自动会话命名", reason: "明确目标" },
      usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
      provider: "opencode-go",
      model: "deepseek-v4.1-flash",
    });

    function addAgent(id: string, title: string | null, turns: Array<{ id: string; user: string; assistant?: string }>) {
      agents.set(id, {
        id,
        title,
        cwd: "/Users/example/work/my-repo",
        workspaceId: "ws-1",
        createdAt,
        archivedAt: null,
        activeTurn: null,
        background: false,
        turns,
      });
    }

    const paseo = {
      agents: {
        async list() {
          return {
            entries: Array.from(agents.values()).map((a) => ({
              agent: { ...a },
              project: { projectKey: "proj-my-repo", projectName: "my-repo" },
            })),
          };
        },
        ref(id: string) {
          return {
            async refresh() {
              const a = agents.get(id);
              if (!a) return null;
              return { agent: { ...a }, project: { projectKey: "proj-my-repo", projectName: "my-repo" } };
            },
            timeline: {
              async refetch(opts = {}) {
                const a = agents.get(id);
                if (!a) return { entries: [] };
                const entries = [];
                a.turns.forEach((t, idx) => {
                  entries.push({ seqStart: idx * 2 + 1, turnId: t.id, item: { type: "user_message", text: t.user } });
                  if (t.assistant) {
                    entries.push({ seqStart: idx * 2 + 2, turnId: t.id, item: { type: "assistant_message", text: t.assistant } });
                  }
                });
                return {
                  entries: opts.direction === "after" ? entries.slice(0, 4) : entries,
                  hasNewer: false,
                  hasOlder: false,
                  agent: { ...a },
                };
              },
            },
          };
        },
      },
      workspaces: {
        ref(id: string) {
          return {
            current: () => workspaces.get(id) ?? null,
            async refresh() {
              return workspaces.get(id) ?? null;
            },
            async setTitle(title: string) {
              const ws = workspaces.get(id);
              if (ws) ws.name = title;
              return { title };
            },
          };
        },
      },
    };

    let sleepCount = 0;
    const engine = createNamingEngine({
      readSettings: async () => namingSettings.schema.parse({}),
      workerPool: createWorkerPool(),
      sleep: async () => {
        sleepCount += 1;
      },
      renameAgent: async (id, title) => {
        renameCalls.push({ id, title });
        const a = agents.get(id);
        if (a) a.title = title;
        return true;
      },
      callModel: async (input) => {
        modelCalls.push(input);
        return modelImpl(input);
      },
    });

    return {
      agents,
      workspaces,
      renameCalls,
      modelCalls,
      paseo,
      engine,
      addAgent,
      getSleepCount: () => sleepCount,
      setModelImpl: (fn) => {
        modelImpl = fn;
      },
    };
  }

  // Scenario A: Turn 1 empty title grace wait -> rename -> confirmation skip -> topic shift -> manual lock
  const env = createMockEnv(null);
  env.addAgent("a1", null, [{ id: "u1", user: "实现自动命名功能", assistant: "好的" }]);
  const r1 = await env.engine.processAgent({ agentId: "a1", paseo: env.paseo, mode: "auto", fromHook: true });
  eq("Scenario 1: Turn 1 renames", r1.status, "renamed");
  eq("Scenario 1: empty title Turn 1 invoked grace wait", env.getSleepCount(), 1);
  eq("Scenario 1: workspace title synced", env.workspaces.get("ws-1").name, "🧩 \u00a01201｜功能｜自动会话命名");
  eq("Scenario 1: pendingTitle cleared after commit", getAgentState("a1").pendingTitle, null);

  // Turn 2 pure confirmation -> 0 model calls
  env.agents.get("a1").turns.push({ id: "u2", user: "好的！", assistant: "继续" });
  const r2 = await env.engine.processAgent({ agentId: "a1", paseo: env.paseo, mode: "auto", fromHook: true });
  eq("Scenario 2: confirmation turn returns kept", r2.status, "kept");
  eq("Scenario 2: confirmation turn makes 0 extra model calls", env.modelCalls.length, 1);

  // Turn 3 multi-turn topic shift -> immediate model update
  env.agents.get("a1").turns.push({ id: "u3", user: "现在改成排查登录失效 bug", assistant: "已定位" });
  env.setModelImpl(async () => ({
    candidate: { action: "rename", title: "🐛 \u00a01201｜修复｜排查登录失效问题", reason: "主线转向修复登录" },
    usage: { totalTokens: 80 },
    provider: "opencode-go",
    model: "deepseek-v4.1-flash",
  }));
  const r3 = await env.engine.processAgent({ agentId: "a1", paseo: env.paseo, mode: "auto", fromHook: true });
  eq("Scenario 3: multi-turn topic shift updates immediately", r3.status, "renamed");
  eq("Scenario 3: updated title reflects new topic", r3.title, "🐛 \u00a01201｜修复｜排查登录失效问题");
  eq("Scenario 3: workspace title updated too", env.workspaces.get("ws-1").name, "🐛 \u00a01201｜修复｜排查登录失效问题");

  // Same turn repeated -> 0 model calls
  const callsBeforeSame = env.modelCalls.length;
  const r4 = await env.engine.processAgent({ agentId: "a1", paseo: env.paseo, mode: "auto", fromHook: true });
  eq("Scenario 4: identical snapshot skips cleanly", r4.status, "unchanged");
  eq("Scenario 4: identical snapshot makes 0 model calls", env.modelCalls.length, callsBeforeSame);

  // Manual external rename -> auto lock
  env.agents.get("a1").title = "我手工改的标题";
  env.agents.get("a1").turns.push({ id: "u4", user: "再加一个统计", assistant: "完成" });
  const r5 = await env.engine.processAgent({ agentId: "a1", paseo: env.paseo, mode: "auto", fromHook: true });
  eq("Scenario 5: manual rename detected", r5.status, "manual_title");
  eq("Scenario 5: session locked after manual rename", getAgentState("a1").locked, true);
  eq("Scenario 5: manual rename makes 0 model calls", env.modelCalls.length, callsBeforeSame);

  // Scenario B: pendingTitle crash recovery + legacy state compatibility
  const envB = createMockEnv("⚡ \u00a01201｜优化｜崩溃恢复测试");
  envB.addAgent("a2", "⚡ \u00a01201｜优化｜崩溃恢复测试", [{ id: "u1", user: "优化启动速度" }]);
  updateAgentState("a2", {
    pendingTitle: "⚡ \u00a01201｜优化｜崩溃恢复测试",
    lastSeenTitle: "Initial",
    lastPluginTitle: null,
  });
  const rb = await envB.engine.processAgent({ agentId: "a2", paseo: envB.paseo, mode: "auto" });
  check("Scenario 6: pendingTitle crash recovery does NOT false-lock", rb.status !== "manual_title" && !getAgentState("a2").locked, rb.status);

  // Scenario 7: Legacy v0.2.2 state.json load compatibility
  const legacyDir = path.join(tempDataDir, "legacy-state-test");
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.writeFileSync(
    path.join(legacyDir, "state.json"),
    JSON.stringify({
      agents: {
        "legacy-1": {
          provisionalTitle: "旧首行标题",
          lastPluginTitle: "1123｜探索｜迁移可行性评估",
          lastSummarizedTurnId: "turn-old",
          locked: true,
          lockReason: "explicit_create_title",
        },
      },
    }),
    "utf8",
  );
  process.env.PASEO_AUTO_TITLE_DATA_DIR = legacyDir;
  const legacyLoaded = getAgentState("legacy-1");
  check(
    "Scenario 7: v0.2.2 state.json preserves locked and lastPluginTitle",
    legacyLoaded.locked === true &&
      legacyLoaded.lockReason === "explicit_create_title" &&
      legacyLoaded.lastPluginTitle === "1123｜探索｜迁移可行性评估" &&
      legacyLoaded.confirmationSkips === 0,
    JSON.stringify(legacyLoaded),
  );
  process.env.PASEO_AUTO_TITLE_DATA_DIR = tempDataDir;

  // Scenario C: pre-write stale_result when title changes during model inference
  const envC = createMockEnv("Initial Title");
  envC.addAgent("a3", "Initial Title", [{ id: "u1", user: "编写项目文档" }]);
  envC.setModelImpl(async () => {
    // Simulate user changing the title while model is thinking
    envC.agents.get("a3").title = "用户推理期间刚改的名字";
    return {
      candidate: { action: "rename", title: "📝 \u00a01201｜文档｜编写项目说明", reason: "文档任务" },
      usage: {},
      provider: "pi",
      model: "default",
    };
  });
  const rc = await envC.engine.processAgent({ agentId: "a3", paseo: envC.paseo, mode: "auto" });
  eq("Scenario 8: pre-write race discards as stale_result", rc.status, "stale_result");
  eq("Scenario 8: stale_result never invokes renameAgent", envC.renameCalls.length, 0);

  // Scenario D: same-project conflict disambiguation & double conflict ambiguous_title
  const envD = createMockEnv("Initial A");
  envD.addAgent("peer-1", "🧩 \u00a01201｜功能｜登录模块", [{ id: "u0", user: "做登录" }]);
  envD.addAgent("a4", "Initial A", [{ id: "u1", user: "做注册与短信验证码" }]);
  let conflictCallIndex = 0;
  envD.setModelImpl(async (input) => {
    conflictCallIndex += 1;
    if (conflictCallIndex === 1) {
      return {
        candidate: { action: "rename", title: "🧩 \u00a01201｜功能｜登录模块", reason: "首轮尝试" },
        usage: { totalTokens: 50 },
        provider: "pi",
        model: "default",
      };
    }
    check(
      "Scenario 9: retry receives conflicting_titles",
      Array.isArray(input.context.conflicting_titles) && input.context.conflicting_titles.includes("🧩 \u00a01201｜功能｜登录模块"),
    );
    return {
      candidate: { action: "rename", title: "🧩 \u00a01201｜功能｜注册短信验证码", reason: "消歧" },
      usage: { totalTokens: 60 },
      provider: "pi",
      model: "default",
    };
  });
  const rd = await envD.engine.processAgent({ agentId: "a4", paseo: envD.paseo, mode: "auto" });
  eq("Scenario 9: disambiguation succeeds", rd.status, "renamed");
  eq("Scenario 9: merged usage sums both attempts", rd.usage.totalTokens, 110);

  // Double conflict -> ambiguous_title
  envD.addAgent("a5", "Initial B", [{ id: "u1", user: "也做登录" }]);
  envD.setModelImpl(async () => ({
    candidate: { action: "rename", title: "🧩 \u00a01201｜功能｜登录模块", reason: "重复" },
    usage: { totalTokens: 40 },
    provider: "pi",
    model: "default",
  }));
  const rd2 = await envD.engine.processAgent({ agentId: "a5", paseo: envD.paseo, mode: "auto" });
  eq("Scenario 9b: persistent conflict yields ambiguous_title", rd2.status, "ambiguous_title");
  eq("Scenario 9b: original title preserved", envD.agents.get("a5").title, "Initial B");

  // Scenario E: single-session preview / lock / apply / unlock / status
  const envE = createMockEnv("Draft Session");
  envE.addAgent("a6", "Draft Session", [{ id: "u1", user: "设计面板布局" }]);
  const prev = await envE.engine.processAgent({ agentId: "a6", paseo: envE.paseo, mode: "preview" });
  eq("Scenario 10: preview returns preview_rename", prev.status, "preview_rename");
  eq("Scenario 10: preview does not rename agent", envE.agents.get("a6").title, "Draft Session");

  const locked = await envE.engine.lockAgentTitle("a6", envE.paseo);
  eq("Scenario 10: lock sets locked=true", locked.locked, true);
  const blockedApply = await envE.engine.processAgent({ agentId: "a6", paseo: envE.paseo, mode: "apply" });
  eq("Scenario 10: apply respects lock", blockedApply.status, "locked");

  const unlocked = await envE.engine.unlockAgentTitle("a6", envE.paseo);
  eq("Scenario 10: unlock clears lock", unlocked.locked, false);
  const applied = await envE.engine.processAgent({ agentId: "a6", paseo: envE.paseo, mode: "apply" });
  eq("Scenario 10: apply succeeds after unlock", applied.status, "renamed");

  const statusRes = await envE.engine.getAgentTitleStatus("a6", envE.paseo);
  eq("Scenario 10: status reports tracked", statusRes.status, "tracked");

  // --- 11. Ledger usage report & audit events ---
  recordUsageAttempt({
    purpose: "naming",
    agentId: "a6",
    provider: "opencode-go",
    model: "deepseek-v4.1-flash",
    status: "completed",
    durationMs: 900,
    usage: { inputTokens: 300, outputTokens: 50, totalTokens: 350, costTotal: 0.001 },
  });
  recordUsageAttempt({
    purpose: "naming",
    agentId: "a6",
    provider: "opencode-go",
    model: "hy4-flash-free",
    status: "process_error",
    durationMs: 200,
    usage: {},
    error: "400",
  });
  const usageReport = getUsageReport(30);
  check(
    "ledger getUsageReport aggregates attempts and tokens",
    usageReport.attempts === 2 &&
      usageReport.completed === 1 &&
      usageReport.failed === 1 &&
      usageReport.totalTokens === 350 &&
      usageReport.byModel.length === 2,
    JSON.stringify(usageReport),
  );
  appendAuditEvent("a6", { status: "renamed", title: "🎨 \u00a01201｜设计｜面板布局", reason: "测试" });
  const recentAudit = getRecentAuditEvents(5);
  check("ledger getRecentAuditEvents returns recorded event", recentAudit.some((e) => e.agentId === "a6" && e.status === "renamed"));

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.error(failures.join("\n"));
    process.exitCode = 1;
  }
} finally {
  fs.rmSync(tempDataDir, { recursive: true, force: true });
}
