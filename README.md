# Auto Session Title

## 界面预览

重命名后的会话列表（`类型emoji MMDD｜类型｜主题`，手改过的标题自动锁定不再覆盖）：

<img src="assets/session-list.png" width="700" alt="Auto Session Title 重命名后的会话列表" />

设置页（命名模型来源、提取轮数、字符预算、并发上限、历史扫描、运行概览与 Doctor 自检）：

<img src="assets/settings-full.png" width="560" alt="Auto Session Title 设置页" />

## 核心机制

- **每轮结束后自动触发**：主会话完成一轮回复后约 1.2 秒后台评估（首轮空标题额外缓冲 1.5 秒防互相覆盖），多轮对话中主线转向时自动更新标题，不等待长时间空闲。
- **统一标题格式**：`类型emoji  MMDD｜类型｜主题`（日期取自会话 `createdAt` 按 `Asia/Shanghai` 转换，后续不会漂移）：
  - `🧩 功能` · `🎨 设计` · `🐛 修复` · `⚡ 优化` · `🚀 发布` · `🧭 探索` · `📝 文档` · `🔎 研究`
- **零调用跳过与主线稳定**：内容 SHA-256 指纹未变化、同用户轮次重复回调、纯寒暄或最多 2 轮纯确认（如“好的/继续/收到”）直接跳过模型调用；同一主线继续讨论时保持原标题不变。
- **并发、防竞态与重名消歧**：
  - 全局并发槽（默认上限 2）防止批量扫描拉起过多 `pi` 进程；
  - 写入前二次复核（推理期间有新消息、手改或归档则丢弃为 `stale_result`），写入前落盘 `pendingTitle` 并在写后读回核验；
  - 自动检查同项目/同目录活跃会话重名，冲突时带上下文重定向重试一次。
- **手改锁定与单会话命令**：检测到用户手工改名或创建时显式指定标题即永久锁定；在任意会话中使用 `/title preview | apply | lock | unlock | status` 或 `Cmd+K` 命令面板可直接预览、改名或单独锁定/解锁，并在时间线插入状态卡片。
- **可观测与诊断**：基于 `pi -p --mode json` 记录每日 token 与费用账本及单会话审计日志，设置页支持 30 天用量概览与环境/模型一键探针自检（Doctor）。

## 安装与依赖

需要 Paseo `>= 0.15.0`，且 daemon 所在机器上已安装并登录 `pi` CLI。

插件默认从 daemon 的 `PATH` 查找 `pi` 和 `paseo`（兼容 macOS / Linux / Windows 及常见用户安装目录）；如需指定位置，可在 daemon 环境中设置 `PASEO_AUTO_TITLE_PI_BIN` / `PASEO_AUTO_TITLE_PASEO_BIN`。

```bash
paseo plugin install github:pharder56k/paseo-auto-session-title
```

或在本地开发目录安装：

```bash
npm install
paseo plugin install /absolute/path/to/paseo-auto-session-title
```

修改源码后执行：

```bash
npm run typecheck
node --experimental-strip-types tests/self-check.ts
paseo plugin reload auto-session-title
```

## 设置与数据边界

- **设置项**：全局启用开关、同步工作区显示标题、命名模型来源（`pi` 默认 / 跟随会话主模型 / 固定模型）、提取轮数（3–8）、字符预算（3000–20000）、最大并发数（1–6）、单次模型超时（10–120 秒）。
- **发送数据**：仅把首轮目标、最近多轮对话摘录、当前标题和目录提示发送给本机 `pi` CLI 调用的模型服务；不会修改会话内容、项目归属、排序、置顶或归档状态。
- **本地存储**：状态、每日用量账本（`usage/YYYY-MM-DD.jsonl`）与审计日志（`logs/<agentId>.jsonl`）保存在 `~/.paseo/plugin-data/auto-session-title/`，设置保存在 `~/.paseo/plugin-settings/auto-session-title/`。
