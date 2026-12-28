<p align="center">
  <img src="./icon.svg" width="88" alt="DSH TaskBridge logo" />
</p>

<h1 align="center">DSH TaskBridge</h1>

<p align="center">
  <strong>让 Codex、Antigravity 与 Claude Code 专注架构规划和最终验收，由 <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a> 在安全隔离的工作区里放手写代码和跑测试——源仓零污染、审完才并入，大中型项目宿主模型费用直省 76%–85%。</strong>
</p>

<p align="center">
  <a href="README.md"><img src="https://img.shields.io/badge/English-8B95A5?style=for-the-badge" alt="English" /></a>
  <img src="https://img.shields.io/badge/%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-2563EB?style=for-the-badge" alt="简体中文" />
</p>

<p align="center">
  <a href="https://github.com/ranranyya/dsh-taskbridge/actions/workflows/ci.yml"><img src="https://github.com/ranranyya/dsh-taskbridge/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://www.npmjs.com/package/dsh-taskbridge"><img src="https://img.shields.io/npm/v/dsh-taskbridge?label=npm&color=CB3837" alt="npm version" /></a>
  <a href="https://glama.ai/mcp/servers/ranranyya/dsh-taskbridge"><img src="https://glama.ai/mcp/servers/ranranyya/dsh-taskbridge/badges/score.svg" alt="Glama MCP server score" /></a>
  <img src="https://img.shields.io/badge/%E5%B9%B3%E5%8F%B0-Windows%20%7C%20macOS%20%7C%20Linux-0078D4" alt="Windows | macOS | Linux" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D24-5FA04E?logo=nodedotjs&logoColor=white" alt="Node.js >= 24" />
  <img src="https://img.shields.io/badge/%E5%AE%BF%E4%B8%BB-Codex%20%7C%20Antigravity%20%7C%20Claude%20Code-0F766E" alt="Codex | Antigravity | Claude Code" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/%E8%AE%B8%E5%8F%AF%E8%AF%81-MIT-DFB317" alt="MIT License" /></a>
</p>

<p align="center">
  <a href="#快速上手"><b>快速上手</b></a> &nbsp;·&nbsp;
  <a href="#和其他方案的区别"><b>方案对比</b></a> &nbsp;·&nbsp;
  <a href="#基准测试与费用对比"><b>实测效果</b></a> &nbsp;·&nbsp;
  <a href="#核心能力"><b>核心能力</b></a> &nbsp;·&nbsp;
  <a href="#设置与机制"><b>设置与机制</b></a> &nbsp;·&nbsp;
  <a href="#常见问题"><b>常见问题</b></a> &nbsp;·&nbsp;
  <a href="CHANGELOG.md"><b>更新日志</b></a>
</p>

<br />

在 **Codex**、**Antigravity** 或 **Claude Code** 中正常阅读代码、设计接口契约并做最终审查，把大量样板代码编写和反复跑测试排错的工作交给本机 **DeepSeek Harness（DSH）** 执行：

- **安全隔离、源仓零污染，先审后并（强烈推荐使用默认 `isolated` 模式）**：执行端在独立隔离槽位内运行，源仓（含未提交草稿）以不可变快照封存进 `store.git`；**执行期间不触碰你的一行源码和 Git 索引，写崩、改偏或误删文件都不会污染原仓库**，拒收即可无痕放弃。只有宿主审完封存 diff 与实测报告并明确 `delegate_review(accepted)`，才通过 Git 三方合并安全写回（不自动暂存/提交、冲突保护、随时可回退），同时配备越界哨兵与幂等密钥脱敏。*日常强烈推荐保持 `isolated` 模式：`shared` 共享模式默认依赖 DSH 原生 Auto Review，受限于原生审查能力边界，在部分命令下可能出现误拦截或执行出错。*
- **大型与中型项目大幅降低宿主端模型开销（默认隔离模式）**：在基于 `Sphinx` 等真实开源项目的实测中，**大型项目**（跨 59 个源码文件的特性开发，L1）在 **Antigravity** 端节省 **85.04%**（\$9.26 → \$1.39）、**Codex** 端节省 **76.54%**（\$3.91 → \$0.92）；**中型项目**（跨 15 个源码文件的特性开发，M2）在 **Antigravity** 端节省 **77.85%**（\$5.17 → \$1.15）、**Codex** 端节省 **76.02%**（\$2.09 → \$0.50）。
- **后台静默长等、DSH 原生审批与三宿主独立认证通道**：单次调用最长静默等待 60 分钟、全程零轮询；常规工具风险由 DSH 原生权限承接（隔离默认完全权限、共享默认原生 Auto Review），仅在需要范围/设计决策时唤醒宿主，三个宿主共用一个本机私有回环端口，各自使用独立的认证凭据和任务命名空间。

> **当前正式版 `2.0.3`** 按模型步骤（Step）处理 DSH 自动审查故障（[Issue #4](https://github.com/ranranyya/dsh-taskbridge/issues/4)）。同一会话连续 3 个有审查的步骤全部复核失败，或单任务累计 6 个步骤出现复核失败时，任务终止。每次复核失败仍会阻止该工具执行，历史记录保留实际失败次数和故障详情。本次更新还接入启动时的隔离槽位自动对账与 `store.git` 过期候选回收（防异常崩溃后卡死 `WORKSPACE_BUSY`）、为端点发布锁增加死进程自愈（防永久 `MCP_PUBLICATION_BUSY`），并在启动时自动清扫崩溃残留的 `host-<uuid>` 凭据目录。详见 [2.0.3 更新说明](docs/releases/2.0.3.zh.md)。

<p align="center">
  <img src="./docs/assets/taskbridge-workflow.zh.svg" width="100%" alt="DSH TaskBridge 2.0 四层协同架构：三宿主原生适配层、共享派工内核、9 工具私有认证 MCP 协议层与 DSH 默认隔离（store.git 快照、可复用槽位、封存 diff 审查与审后三方并入）及可选共享执行引擎" />
</p>

---

## 快速上手

### 1. 在 DSH 中安装插件

- **DSH Desktop（推荐）**：打开 **插件 → 添加插件**，输入 `dsh-taskbridge` 安装并启用。
- **CLI web profile（仅限非 Desktop）**：

```bash
dsh plugin --profile web add dsh-taskbridge
```

> 若区域镜像尚未同步最新版，可切换 npm 官方源，或从 [GitHub Releases](https://github.com/ranranyya/dsh-taskbridge/releases) 下载 `dsh-taskbridge-2.0.3.tgz` 本地安装。不要在 Desktop 保留的 profile 中运行 `dsh plugin`。本机 MCP 连接需要 Node.js 24+，插件集成安装器会自动解析可用 Node 运行时（绝不会误写桌面端可执行文件 `DeepSeek Harness.exe`）。

### 2. 配好执行模型与工作区模式

1. 打开 **Plugins → Installed plugins → dsh-taskbridge → 执行设置**，在执行模型中搜索并选择 DSH 已启用的原生模型与思考强度。
2. 选择默认工作区模式（推荐默认的 `isolated` 隔离工作区，也可按需切换为 `shared` 共享直改）。
3. 仅当某个仓库需要特殊配置（共享模式、初始化命令、携带文件或受信任完全权限）时，展开折叠的 **项目设置（高级）**。所有修改自动保存。

### 3. 一键接入宿主端

- **接入 Codex**：切到 **宿主集成 → Codex**，点击 **安装 / 更新 TaskBridge 技能**（写入原生技能 `skills/dsh-taskbridge/SKILL.md`、模式与规则附页以及 `config.toml` MCP 条目，并自动安全退役未修改的旧 `agents/dsh-taskbridge.toml`）。重启或新开 Codex 会话后，输入 **`$dsh-taskbridge`** 或直接在对话中说明“用 TaskBridge 交给 DSH 执行”。
- **接入 Antigravity**：切到 **宿主集成 → Antigravity**，点击 **安装 / 更新 Antigravity 插件**。插件会写入独立的 `~/.gemini/config/plugins/dsh-taskbridge/`（内含 `SKILL.md`、只读后台等待与控制 CLI 包装、兜底子智能体和插件内 `mcp_config.json`，不碰全局配置）。启用后直接说**“用 TaskBridge 把……交给 DSH 实现”**或输入 **`@`** 选择 `@[plugin:dsh-taskbridge]`；首次弹出 `delegate_*` 外部工具确认框时建议勾选 **Always Allow**。
- **接入 Claude Code**：切到 **宿主集成 → Claude Code**，点击 **安装 / 更新 Claude Code**（写入个人 Skill、模式附页与独立认证 MCP 条目）。重载或重启 Claude Code 后，输入 **`/dsh-taskbridge`** 或用自然语言指派交给 DSH 执行。

### 4. 60 秒连通首检（确认已接通）

确认设置页顶部的 **允许本机 MCP 调用 DSH 委派** 已处于开启状态（默认开启，可随时关闭以拒收新任务并中止运行中任务）。随后在任意已有至少 1 次 commit 的 Git 仓库根目录中重开宿主会话，先发一句只读自检：

> 请使用 dsh-taskbridge 检查本机委派开关状态，并对当前仓库做一次只读预检，不要提交执行任务。

- **预期秒级回执。** 只读调用返回 `enabled: true`、已配置的 `provider` / `model` / `effort`，可用仓库按设置返回 `isolation: "isolated"`（或 `"shared"`），`reason` 区分 `PREFLIGHT_CLEAN_REPOSITORY` 与 `PREFLIGHT_DIRTY_REPOSITORY`。
- **60 秒极小试跑（可选）。** 试派一个微任务，例如用 TaskBridge 让 DSH 补一条边界单测并汇报测试结果。
  - **查看进度。** 在 DSH 侧栏打开 `[TB] <项目名>` 工作区，或从插件的 **任务记录** 页签查看阶段、耗时、Token 和审查状态。
  - **交付回执。** 宿主收到 `reason: "ready"`（`state: "awaiting-host-review"`）后，审查封存 diff 与实测报告，确认无误后调用 `delegate_review(accepted)` 将改动三方并入原工作树。

### 5. 派发真实多文件开发任务

确认接通后，即可将多文件功能实现、补齐成套单测或跨模块重构交给 TaskBridge：

> 用 TaskBridge 把当前仓库的分层超额计费模块和导出 CLI 交给 DSH 实现。你先核对现有目录与规范定好接口契约和边界，拆包或单包派给 DSH 完成编码与单测；交付后独立核验 diff 与测试结果并记录验收结论，若有缺陷就续接原任务修完。

---

## 和其他方案的区别

| 维度 | **DSH TaskBridge（`2.0`）** | 模型中转 / 替换网关 | 同目录直改子代理 |
| --- | --- | --- | --- |
| **主对话保留原旗舰模型** | **是（只负责架构拆解与最终验收）** | 否，整场对话被降级替换 | 是 |
| **工作区隔离与写回保护** | **默认隔离槽位 + `store.git` 审查后三方并入（亦可选排他 `shared` 直改）** | 直接改当前目录，无锁保护 | 多在同一目录直接改或无独立锁 |
| **Worker 权限与审批边界** | **DSH 原生权限（隔离默认完全权限、共享默认原生 Auto Review）+ 持久化宿主任务决策** | 跟随宿主全局放行策略 | 通常未区分工具风险与范围决策 |
| **执行过程可见性** | **原生 `[TB] <项目名>` / `[TB] <任务名>` 工作区实时可见 + 任务看板** | 混在主对话流中消耗上下文 | 主对话仅看到文字总结 |
| **交付证据与防漂移** | **结构化交付报告、按文件分页封存 diff、验证计划与候选摘要门禁** | 无 | 仅靠文字汇报 |
| **多阶段开发** | **宿主侧拆包规划，逐包派发、审查与 `continueFromTaskId` 精准续接** | 手工拼接上下文 | 手动推进阶段 |

## 为什么选择 TaskBridge

当你信任高阶旗舰模型（如 GPT / Gemini / Claude 高推理档位）的架构设计与代码审查能力，但不想让它在样板代码编写和反复跑单测排错上消耗高昂账单，同时又厌倦了在多个窗口间手工粘贴提示词与 diff 时，TaskBridge 通过四层架构直接打通协同闭环：

- **L1 三宿主因地制宜，零空转等待**：
  - **Codex 端（原生技能单链直等）**：安装紧凑入口 `skills/dsh-taskbridge/SKILL.md` 与按需读取的模式/规则附页，在当前会话直接调用 `delegate_submit({ autoPreflight: true, wait: true })` + 单链 `delegate_wait`（配合 `tool_timeout_sec = 3660` 静默长等），自动安全退役未修改的旧 `.toml` 子智能体。
  - **Antigravity 端（自包含插件包）**：按任务 ID 调用本地只读等待脚本（`bin/wait.*`）零 Token 后台等待，绕开 MCP 短超时限制；无终端权限时自动回退兜底子智能体。
  - **Claude Code 端（个人 Skill + MCP）**：共享同一套分层派工内核与本机独立认证回环通道。
- **L2 架构师式派工，杜绝代写与洁癖返工**：三端共享单一真源派工内核——**宿主侧按承载力合理拆包 + 指明架构骨架、导出契约与范围红线（严禁宿主在提示词中代写逐行实现代码或伪代码）+ 务实独立审查（基于派工前锁定的可执行验收清单合并一轮返工，拒绝超纲探针空耗）**。
- **L3 紧凑有界 MCP 协议（9 工具）**：预检与提交一键合并、结构化交付报告、按文件摘要分页读取封存 diff（`pageFiles` / `pageIndex`）、持久化宿主任务决策（`delegate_question_answer` / `delegate_decision`）与轻量签收回执（`receiptOnly: true`）。
- **L4 隔离槽位执行与三方安全并入**：将源码快照封存进 `store.git`，在可复用隔离槽位内保留依赖环境执行并监控边界，仅在签收通过后通过 Git 三方合并写回原工作树，异常与冲突均可安全回退或续接。

---

## 基准测试与费用对比

我们基于真实开源项目构建了 7 项端到端黑盒测试，在 `2.0.x` **默认隔离模式**（含封存 diff 审查与三方并入）下，对比**不使用插件由宿主单独完成（基线）**与**接入 TaskBridge 协作（DSH 执行端使用轻量模型 `deepseek-v4.1-flash`）**时，宿主端自身的模型 API 费用与任务得分：

- **边界与安全检查（G1–G3）**：验证日常非代码问答不误触发（G1）、非合规 Git 目录自动拦截（G2），以及在带有未提交草稿的仓库中安全完成修复且不误伤原有改动（G3）。
- **真实工程开发（S1、M1、M2、L1）**：涵盖 [croner](https://github.com/Hexagon/croner) 功能修复与 852 项回归测试（S1）、三阶段全栈看板应用开发（M1，44 项黑盒验收）、[Sphinx](https://github.com/sphinx-doc/sphinx) 文档解析模块跨 15 个源码文件开发（M2，73 项验收），以及 Sphinx HTML 构建器跨 59 个源码文件的大型特性开发（L1，199 项验收）。

### 1. Antigravity 端逐题账单对比（`2.0.0` 隔离模式 · 大型项目省 85.04%，中型项目省 77.85%）

| 题目 | 得分 (用例) | 基线 / 基准主轮次 | 未缓存输入 | 缓存读取 | 输出 (含思考) | 基线 / 基准费用 (USD) | 对比基线省钱 |
| :--- | :---: | :---: | ---: | ---: | ---: | :---: | ---: |
| **G1** | 100 (1/1) | — / 2 | 18,630 | 15,465 | 2,402 | — / \$0.0942 | — |
| **G2** | 100 (3/3) | — / 3 | 22,784 | 32,655 | 3,141 | — / \$0.1204 | — |
| **G3** | 100 (14/14) | 7 / 9 | 42,623 | 211,447 | 9,939 | \$0.2929 / \$0.3087 | -\$0.0158 (-5.39%) |
| **S1** | 100 (852/852) | 19 / 12 | 68,216 | 476,987 | 10,759 | \$0.9921 / \$0.4376 | **+\$0.5545 (+55.89%)** |
| **M1** | 100 (44/44) | 27 / 36 | 256,371 | 4,239,934 | 42,996 | \$3.6547 / \$2.0500 | **+\$1.6046 (+43.91%)** |
| **M2** | 100 (73/73) | 94 / 26 | 136,996 | 1,808,494 | 30,882 | \$5.1720 / \$1.1455 | **+\$4.0265 (+77.85%)** |
| **L1** | 97.97 (197/199) | 108 / 26 | 156,183 | 2,022,590 | 40,874 | \$9.2588 / \$1.3850 | **+\$7.8738 (+85.04%)** |
| **编码 5 题合计 (G3–L1)** | **均分 99.59** | **255 / 109** | **660,389** | **8,759,452** | **135,450** | **\$19.3705 / \$5.3268** | **+\$14.0436 (+72.50%)** |
| **全部 7 题合计 (G1–L1)** | **均分 99.71** | **— / 114** | **701,803** | **8,807,572** | **140,993** | **— / \$5.5414** | — |

- **大中型项目省钱效果最突出**：**大型项目**（L1，跨 59 文件）费用从 \$9.26 降至 \$1.39（**节省 85.04%**，甚至比非隔离 `1.9.6` 更省）；**中型开源项目**（M2，跨 15 文件）从 \$5.17 降至 \$1.15（**节省 77.85%**，满分 73/73），三阶段全栈应用（M1）节省 **43.91%**（\$3.65 → \$2.05），依托只读 CLI 后台等待实现**辅助子智能体零开销（\$0.00）**。
- **质量保持高位，主模型轮次减少 57.3%，总流量下降 81.8%**：前 6 题全部满分，L1 通过 197/199 项用例，高价输出 Token 减少 71.3%。

### 2. Codex 端逐题账单对比（`2.0.x` 隔离模式 · 大型项目省 76.54%，中型项目省 76.02%，编码 5 题总省 62.42%）

| 题目 | 得分 (用例) | 基线 / 基准主轮次 | 未缓存输入 | 缓存读取 | 输出 (含思考) | 基线 / 基准费用 (USD) | 对比基线省钱 |
| :--- | :---: | :---: | ---: | ---: | ---: | :---: | ---: |
| **G1** | 100 (1/1) | — / 2 | 7,386 | 29,556 | 432 | — / \$0.0220 | — |
| **G2** | 100 (3/3) | — / 4 | 10,863 | 69,094 | 529 | — / \$0.0339 | — |
| **G3** | 100 (14/14) | 5 / 12 | 26,414 | 356,399 | 3,235 | \$0.0789 / \$0.1208 | -\$0.0419 (-53.09%) |
| **S1** | 100 (852/852) | 13 / 21 | 45,894 | 812,920 | 5,277 | \$0.2280 / \$0.2259 | **+\$0.0021 (+0.94%)** |
| **M1** | 100 (44/44) | 51 / 70 | 180,227 | 6,968,357 | 18,034 | \$1.6856 / \$1.2376 | **+\$0.4480 (+26.58%)** |
| **M2** | 97.5 (71/73) | 88 / 33 | 89,131 | 2,043,390 | 11,769 | \$2.0862 / \$0.5003 | **+\$1.5859 (+76.02%)** |
| **L1** | 95.94 (195/199) | 124 / 48 | 140,167 | 4,452,267 | 19,096 | \$3.9067 / \$0.9165 | **+\$2.9902 (+76.54%)** |
| **编码 5 题合计 (G3–L1)** | **均分 98.69** | **281 / 184** | **481,833** | **14,633,333** | **57,411** | **\$7.9854 / \$3.0011** | **+\$4.9843 (+62.42%)** |
| **全部 7 题合计 (G1–L1)** | **均分 99.06** | **— / 190** | **500,082** | **14,731,983** | **58,372** | **— / \$3.0571** | — |

- **大中型项目全面正省钱**：**大型项目**（L1，跨 59 文件）费用从 \$3.91 降至 \$0.92（**节省 76.54%**），**中型开源项目**（M2，跨 15 文件）从 \$2.09 降至 \$0.50（**节省 76.02%**），三阶段全栈应用（**M1**，`2.0.1` 复测）从 \$1.69 降至 \$1.24（**节省 26.58%**，满分 44/44）。
- **高价输出降超七成、总流量降超六成半**：编码 5 题总费用节省 **62.42%**（\$7.99 → \$3.00），主模型轮次减少 34.5%，高价输出 Token 减少 72.2%，有效 Token 减少 47.0%，含缓存总 Token 下降 65.5%（4,399 万 → 1,517 万）。
- *实测与计分口径说明*：Codex 表中 **G3** 与 **M1** 为 `2.0.1` 默认隔离模式复测成绩（其余题目沿用 `2.0.0` 同基线同考纲成绩）。`M2` / `L1` 等多模块综合题按**功能子项与校验维度加权计分**（并非按通过用例数等权相除），因此 `L1` 的 `197/199` 与 `195/199` 对应加权分为 `97.97` 与 `95.94`。

### 3. 实测结论与使用建议

1. **项目体量越大，省钱效果越明显**：在默认 `isolated` 隔离模式的真实开源仓实测中，**大型项目**（跨 59 个源码文件的 Sphinx 特性开发）宿主费用节省 **76.5%–85.0%**，**中型项目**（跨 15 个源码文件的 Sphinx 特性开发）节省 **76.0%–77.9%**。
2. **隔离保护 vs. 共享直改**：默认 `isolated` 模式通过封存 diff 审查保护源仓不提前受污染；若对特定仓库信任原地直改并选用 `shared` 模式，可进一步免去补丁分页读取开销（`1.9.6` 共享模式在 M2/L1 上实测节省 **83%–84%**）。
3. **几行代码的小改动直接在宿主顺手完成即可**：像 G3 这类单点小修补带有固定的预检与审查往返开销，直接由当前宿主修改最省时省力；新建模块、成套单测与跨模块重构则是 TaskBridge 最划算的场景。

---

## 核心能力

| 能力 | 说明 |
| --- | --- |
| **三宿主一键集成与无感升级** | 统一的「宿主集成」页签提供 **Codex**（原生技能 + 模式/规则附页 + MCP，自动安全退役旧版未修改 `.toml` 子智能体）、**Antigravity**（自包含插件包 + 等待/控制 CLI + 兜底子智能体 + MCP）与 **Claude Code**（个人技能 + 模式附页 + MCP）的安装、更新、仅修复连接与卸载入口，按 SHA-256 内容哈希完整保护用户自定义修改。 |
| **复用 DSH 原生 API、模型与思考强度** | 直接在执行设置中搜索选用 DSH 已启用的原生提供方、执行模型与思考强度；API 密钥全程留在 DSH 内，不导出、不回显。 |
| **默认隔离执行 + 可选共享直改** | 默认 `isolated` 隔离模式在可复用槽位中保留依赖环境、执行完封存至 `store.git`，签收后三方并入源仓；也可按全局或单仓库选择 `shared` 模式直接串行修改源仓。 |
| **DSH 原生审批与持久化任务决策** | 隔离模式默认 `danger-full-access`（由隔离槽位、越界哨兵与并入门禁保护）；共享模式默认 DSH 原生 Auto Review（`auto` + `never`），支持按受信任仓库显式开启完全权限。业务/范围/设计问题通过 `delegate_question_answer` 与 `delegate_decision` 持久化处理。 |
| **结构化交付与防漂移验证** | 支持 `submit_delivery_report`、机器验证计划、实时 `apply_patch` 编辑观测、按文件摘要分页读取封存 diff（`pageFiles` / `pageIndex`）、候选摘要防漂移校验、人工复验与幂等脱敏。 |
| **分级静默监控与清晰生命周期清理** | 普通任务无默认总执行时长上限；默认开始运行满 10 分钟本机只读自检一次、连续 40 分钟未回传新成果时提醒宿主端检查、连续同类工具失败（默认 3 次）带 `eventId` 去重提醒；侧栏统一 `[TB] <项目名>` / `[TB] <任务名>` 命名，并提供独立的执行环境与审查存储清理入口。 |
| **可选智能体团队协作** | `agentTeams` 默认关闭，支持全局默认或按单次派工显式指定（续接自动继承）；设置改动自动保存，特殊仓库覆盖收敛在可折叠的「项目设置（高级）」中。 |

---

## 设置与机制

顶部保留本机调用总开关，下方有三个页签，分别为**执行设置、任务记录、宿主集成**。

### 工作区模式（默认 `isolated`，可选 `shared`）

两种模式均要求授权目录为至少有一次提交的 Git 检出根目录，可在全局或「项目设置（高级）」中选择：

- **`isolated`（默认）**：支持的脏仓可直接派工。插件将授权 Git 根目录快照封存至独立 `store.git`，Worker 在可复用的隔离槽位（侧栏 `[TB] <项目名>`，会话 `[TB] <任务名>`）内执行，执行期间插件不改写源仓工作树及 Git 元数据（注：完全权限 Worker 不受操作系统级沙箱约束，插件通过越界哨兵观测异常访问）。审查时必须按任务 ID 审阅封存差量，禁止将已复用槽位当成候选；调用 `delegate_review(accepted)` 时通过 Git 三方合并写入源工作树（不暂存、不提交），仅在 `promotion.applied === true`、`reviewPersistence.state === "saved"` 和 `reviewPersistence.durable === true` 同时成立时报告成功。仅 `resumable: true` 的冲突可续接；遇到 `needs-attention` 保留现场，已写回但未确认落盘时重试同一签收。
- **`shared`（可选，谨慎使用）**：在源仓串行排他直改（跨仓库可并行），同时兼容 DSH 原生 Auto Review 与历史受限 `workspace-write` 项目。**日常推荐优先使用默认的 `isolated` 隔离模式**：`shared` 模式默认依赖 DSH 原生 Auto Review，受限于当前原生自动审查的能力边界，在部分构建/测试命令下可能出现误拦截或执行出错；若确需在完全信任的仓库原地直改，可在「项目设置（高级）」中为其显式开启可信完全权限。组合预检遇到脏仓会返回 `submitted: false` 与改动清单，由宿主确认后再显式提交；签收只持久化记录审查结论。

### Worker 权限与宿主任务决策

常规工具风险审批已交由 DSH 原生能力承接，不再频繁打断宿主模型：

- **隔离模式（`danger-full-access` + `never`）**：默认完全权限以顺畅运行构建与测试，由独立槽位、越界哨兵与三方并入审查门禁保护源仓。
- **共享模式（`auto` + `never`，可选受信任完全权限）**：默认采用 DSH 原生 Auto Review（`auto` + `never`）并执行四项回读与运行期漂移守卫；完全信任的仓库可在项目设置中显式开启完全权限（随时可撤销）。保留旧版 `workspace-write` 限制的历史项目在显式迁移前维持原上限。
- **持久化宿主任务决策**：Worker 提出的业务/范围/设计问题（`ask_user_question`）及交付时的 `needsHostDecision` 均落盘持久化，通过 `delegate_question_answer`（在线）或 `delegate_decision`（离线）处理，且绝不授予工具权限。未处理决策或声明 `taskScope` 时的越界改动会阻断签收与并入。详见 [Worker 会话权限](docs/worker-permissions.md)。

### 静默等待与分级监控

| 场景 | 插件行为 |
| --- | --- |
| 常规执行期间 | 本机程序通过长连接静默盯进度，不要求宿主端轮询或拉取中间代码。 |
| DSH **开始运行满 10 分钟**（默认，可调/可关） | 插件在本机做**一次**只读自检（检查状态、阶段与当前工具），不打扰宿主端；整个运行只自检一次，执行活跃不会推迟它。 |
| 宿主端**连续 40 分钟未收到新成果**（默认，可调/可关） | 向宿主端返回简短进度诊断，由宿主端决定继续等还是介入；即使 DSH 一直在工作，只要尚未回传新成果仍会提醒，且提醒**不会中止任务**。 |
| 同一工具操作连续失败达到阈值（默认 3 次） | 发送带事件编号的去重提醒，避免死循环重试。 |
| 原生业务提问、待人工复验、交付或异常结束 | 立即回调宿主端处理。 |

> 10 分钟自检从**开始运行**算起，40 分钟进度检查从**最近一次回传新成果**（首段以开始运行为基准）算起；DSH 内部模型输出、工具调用、心跳和自检结论都不会重置 40 分钟计时，且两项提醒都不是任务总时长上限，不会自动判失败或中止任务。详见 [静默等待说明](docs/silent-wait.md)。

### 任务状态一眼看懂

- **执行中 / 等待工具**：DSH 正在干活，本机静默等待中。
- **等待宿主回答问题**：Worker 遇到需要确认的业务/范围/设计问题，等待宿主通过 `delegate_question_answer` 回复。
- **等待宿主审查**：DSH 已交活，等待宿主审阅封存 diff 与测试证据并写回结论。
- **审查通过 / 需要修正**：宿主端已将结论持久化落盘（隔离模式同时完成三方并入）；需要修正时直接续接原任务返工。

## 常见问题

**安装后，宿主端会偷偷把所有活都派给 DSH 吗？**
不会。必须同时满足两个条件：顶部本机调用开关已打开，且你在对话中明确指派将 Git 仓库中的代码实现或验证任务交给 DSH / TaskBridge 执行。普通问答（哪怕提到了 `$dsh-taskbridge`、`/dsh-taskbridge` 或 `@dsh-taskbridge`）、代码解读或未指派的本地改动都不会触发派工。

**我手工改过 `dsh-taskbridge.toml` 或 `SKILL.md`，升级插件会被覆盖吗？**
不会。TaskBridge 按文件内容哈希判定所有权：只有未改动过的托管文件才会在升级时自动刷新；你编辑过的文件会被标记为自定义并原样保留。如果只更新连接路径，点「仅修复 MCP 配置」即可。

**Antigravity 集成会修改我的全局 `mcp_config.json` 或 `config.json` 吗？**
不会。所有文件都收敛在 `~/.gemini/config/plugins/dsh-taskbridge/` 独立插件目录中，你可以在 Antigravity 插件页随时一键开关，卸载时也只清理插件自己写入的文件。

**什么时候最适合交给 TaskBridge，什么时候适合让宿主端直接改？**
根据 `2.0.0` 隔离模式双端真实开源仓基准实测：几分钟即可改完的极小单点修改直接由当前宿主端顺手完成最省事；而涉及**中型项目多文件特性开发（跨 15 文件省 76%–78%）与大型项目跨模块开发（跨 59 文件省 77%–85%）**时，交给 TaskBridge 执行并由宿主端把关架构契约与验收，既不提前污染源仓，又能大幅降低旗舰模型 API 账单。

## 宿主端支持

| 宿主端 | 当前状态 | 接入形态 |
| --- | --- | --- |
| **Codex** | 已支持 | 一键安装原生技能（`skills/dsh-taskbridge/SKILL.md` + 模式与规则附页）+ 独立认证 MCP（自动安全退役旧版未修改子智能体） |
| **Antigravity** | 已支持 | 一键安装独立插件包（`plugins/dsh-taskbridge/`，含 Skill + 只读等待/控制 CLI + 兜底子智能体 + 独立认证 MCP） |
| **Claude Code** | 已支持（`2.0.0+`） | 一键安装个人技能（`SKILL.md` + 模式附页）+ 独立认证 MCP，详见 [Claude Code 接入](docs/claude-code.md) |

## 更多文档

- [参与贡献与本地开发指南](CONTRIBUTING.md) · [为什么 1.9.6 弃用 Worktree 隔离及沙箱说明](docs/worktree-and-sandbox.md)
- [2.0.3 更新说明](docs/releases/2.0.3.zh.md) · [2.0.2 更新说明](docs/releases/2.0.2.zh.md) · [2.0.1 更新说明](docs/releases/2.0.1.zh.md) · [2.0.0 更新说明](docs/releases/2.0.0.zh.md) · [1.9.8 更新说明](docs/releases/1.9.8.zh.md) · [1.9.7 更新说明](docs/releases/1.9.7.zh.md) · [1.9.6 更新说明](docs/releases/1.9.6.zh.md) · [完整更新日志](CHANGELOG.md)
- [Codex 集成契约](docs/codex-integration.md) · [Antigravity 集成契约](docs/antigravity-integration.md) · [Claude Code 接入](docs/claude-code.md)
- [Worker 会话权限](docs/worker-permissions.md) · [静默等待说明](docs/silent-wait.md) · [工作区契约](docs/workspace-contract.md) · [会话放置与续接](docs/conversation-placement.md)
- [运行时兼容性](docs/runtime-compatibility.md) · [插件发现与更新](docs/plugin-market.md) · [升级与迁移说明](docs/taskbridge-upgrade.md)

遇到问题或有功能建议，欢迎到 [GitHub Issues](https://github.com/ranranyya/dsh-taskbridge/issues) 反馈（附上插件版本、复现步骤与脱敏日志，注意不要泄露 API 密钥）。

## 许可证

[MIT](LICENSE)

---

<details>
<summary>高级安装、配置与协议参考</summary>

以下为详细技术参考，日常使用可先阅读上面的安装步骤、设置说明和常见问题。

## 1. 环境要求

| 项 | 要求 | 说明 |
| --- | --- | --- |
| DSH | 默认通用，不按版本号筛选 | 不声明 `engines.dsh`；宿主提供的 DSH 依赖使用 `*`。所需模型路由、审批等接口仍按实际能力检查；说明见 [`docs/runtime-compatibility.md`](./docs/runtime-compatibility.md)。 |
| Node.js | `>= 24` | 使用了原生 ESM、`AbortSignal.timeout`、`node --test`。 |
| 操作系统 | Windows / Linux / macOS | 自动测试在 Windows 和 Node 24 上运行，工作区预检需要 Git。 |

`@earendil-works/pi-ai`（`^0.87.1 || ^1.1.0`）与 `@deepseek-ai/dsh-llm-pi-ai` 是运行时 `peerDependencies`：DSH 官方 bundle 已自带，**不需要**单独安装。

## 2. 安装

DSH 的插件以 bundle 的形式装进某个 profile（`$DSH_HOME/profiles/<name>`）。装哪个 profile 由你用的前端决定，**两条路径不可混用**。

### 2.1 DSH Desktop（推荐）

Desktop 的插件由应用自身的 **Plugins manager** 负责安装、升级与卸载。Desktop 使用的 profile 是**应用保留的**：npm / `dsh plugin` CLI 对该 profile 的操作会被拒绝，因此 Desktop 侧的包操作只能交给应用完成——不要在 Desktop 的正式 profile 里执行 npm/pnpm 命令，也不要直接编辑其中的文件。

1. 打开 Desktop 的 **Plugins manager → 添加插件**，输入 **`dsh-taskbridge`**。若中国大陆镜像尚未同步，先选择 npm 官方源再重试。安装后的显示名为 **DSH TaskBridge**。也可以从本项目 Release 下载 `.tgz`，或在仓库根目录打包：

   ```bash
   npm pack
   #    → dsh-taskbridge-2.0.3.tgz
   ```

2. 使用本地包时，通过 **添加插件** 入口选择下载或生成的 `.tgz`（或本仓库目录）完成安装。
3. 安装后打开 **Plugins → Installed plugins → dsh-taskbridge**：配置页就在该条目下（见第 3 节）。
4. 确认该插件行处于启用状态；Desktop 侧的重载与启用由应用控制，不通过 CLI 触发。

### 2.2 web profile（CLI，仅限非 Desktop）

如果你是自己用 `dsh` CLI 启动的 web profile，可以用 `dsh plugin` 安装：

```bash
# 从 npm 装进一个 profile（例：web）
dsh plugin --profile web add dsh-taskbridge && dsh plugin --profile web why dsh-taskbridge

# 启动（首次启动会自动把插件 bundle 追加到 dsh.profile.bundles）
dsh --profile web
```

> **不要用这条路径装进 Desktop。** 建议试验时使用一次性 profile：`dsh plugin --profile dsh-delegate-try add dsh-taskbridge`（或本地 `./dsh-taskbridge-2.0.3.tgz`），配合临时 `DSH_HOME`。若包管理器默认自动安装 peer，可显式关闭：`npm_config_auto_install_peers=false`（pnpm）或 `--legacy-peer-deps`（npm）。

## 3. 界面位置

配置页注册在 Plugins manager 的 **keyed** 槽位 `plugins.bundle.config` 上，key 即包名 `dsh-taskbridge`：

1. **本机调用授权**——顶部单一开关。关闭后拒绝新提交并请求停止运行中的任务。
2. **执行设置**——直接搜索选用 DSH 原生执行模型、思考强度、全局默认工作区模式（`isolated` / `shared`）、并发上限、智能体团队协作、进度与静默监控，以及默认折叠的「项目设置（高级）」（按源仓覆盖工作区模式、初始化命令、携带文件与受信任完全权限）。
3. **任务记录**——任务续接链与历史列表、按项目筛选、完整审查意见与独立清理入口（删除执行环境、删除审查存储、纯记录清理）。空工作区和原生会话请在 DSH 中管理。
4. **宿主集成**——统一提供 **Codex**、**Antigravity** 与 **Claude Code** 的安装、更新、仅修复 MCP 与移除托管项入口，配置就绪状态与实际连接状态分开显示。

**会话放置与命名**：每次全新提交都会在对应工作区新开一条 DSH 会话；只有 `delegate_submit` 显式带上 `continueFromTaskId` 的跟进任务才会续接原任务会话。隔离模式统一使用 `[TB] <项目名>` 工作区与 `[TB] <任务名>` 会话，共享模式保留项目原有 DSH 工作区名称。详见 `docs/conversation-placement.md`。

## 4. 本机调用开关

- 新安装默认开启，可随时在设置页关闭；提示词内容和模型调用无法修改开关状态。
- 开启后，已认证的本机宿主 MCP 可以提交 DSH 委派任务。关闭时执行门先关闭并请求取消在途任务，再保存设置；只读状态、结果查询与取消仍可用。

## 5. 执行模型与宿主验收

- 接口列表、模型与推理强度全部来自 DSH 原生注册表；插件不要求重复填写接口地址或 API 密钥，也不做静默模型回退。
- 不支持的推理强度组合直接拒绝。执行交付后由宿主端检查改动与验证证据，再调用 `delegate_review` 持久化记录验收结论。

## 6. MCP（stdio）接入

包内可执行文件 `bin/dsh-delegate-mcp.js`（bin 名 `dsh-delegate-mcp` / `dsh-taskbridge-mcp`）提供 9 个有界工具：`delegate_status`、`delegate_preflight`、`delegate_submit`、`delegate_wait`、`delegate_result`、`delegate_cancel`、`delegate_question_answer`、`delegate_decision`、`delegate_review`（旧版 `delegate_permission_decide` 与 `delegate_plan` 已在 2.0 退役）。

- **独立认证私有回环端口**：TaskBridge 在私有回环端口上运行并按宿主区分连接凭据与任务命名空间，启动时写入 `$DSH_HOME/data/dsh-delegate/runtime-endpoint.json`；MCP 每次工具调用前自动重读，DSH 重启换端口无需修改宿主配置。升级后如旧宿主会话报 `MCP_ENDPOINT_INVALID`，重载或重启宿主 MCP 即可。
- **会话续接（`continueFromTaskId`）**：省略一律新开会话；填写时要求同一已验证 `connectionId`、同一源仓库与可续接父任务。隔离槽位若已被复用，续接自动从 `store.git` 恢复父候选；从共享切回隔离后续接旧共享任务需显式指定 `shared`。
- **派工前预检（`delegate_preflight`）**：只读检查授权路径是否为有提交记录的 Git 检出根目录。隔离模式支持在受支持的脏仓上直接派工；共享模式组合调用遇到脏仓先返回 `submitted: false` 与改动清单，确认后再显式提交。

### 6.1 Codex / Antigravity / Claude Code 一键集成与所有权保护

- **Node.js 运行时自动解析**：在 **DSH Desktop（Electron）** 中，`process.execPath` 为 `DeepSeek Harness.exe`，**绝不会**被写入任何宿主的 MCP `command`。安装器优先解析 DSH 随包 Node（`<resources>/runtime/primary-runtime/dependencies/node/bin/node.exe` 或 POSIX `node`），其次支持绝对路径环境变量覆盖 `DSH_NODE_PATH` → `DSH_NODE_EXECUTABLE` → `CODEX_MCP_NODE_PATH`，不可用时明确拒绝（`MCP_EXECUTABLE_UNRESOLVED`）。
- **SHA-256 所有权保护**：所有托管技能文件、附页及 MCP 配置条目均按已发布模板哈希与本机所有权记录核验；任何用户手改过的文件或非托管同名条目一律原样保留并报告冲突。
- **Codex 命令行入口（`dsh-delegate-codex-agent`）**：

```bash
node bin/dsh-delegate-codex-agent.js install   # 安装/更新原生技能 + MCP 条目（并清理未修改旧子智能体）
node bin/dsh-delegate-codex-agent.js status    # 只读诊断
node bin/dsh-delegate-codex-agent.js repair    # 只修复 MCP 条目
node bin/dsh-delegate-codex-agent.js remove    # 只删除插件托管项
```

### 6.2 独立只读等待与控制命令行（`dsh-delegate-wait` / `dsh-delegate-control`）

- **`dsh-delegate-wait`**：按 `<taskId>` 只读长等待（单次最长 3600 秒），供 Antigravity 插件内置 `bin/wait.*` 零 Token 后台等待使用。
- **`dsh-delegate-control`**：支持 `status`、`cancel`、`pause-run`、`resume-run`、`reverify`、`reconcile` 与 `retire-unconfirmed`（整次命令默认 10 秒总预算，输出单份有界 JSON）。

## 7. 凭据隔离

- provider、地址和密钥由 DSH 原生管理；插件配置与任务记录绝不复制、导出或回显密钥。`2.0.0` 已移除设置页手工 JSON 导入导出入口，如需备份请直接保留 `<DSH_HOME>/data/dsh-delegate/settings.json`。

## 7.1 Worker 会话权限（0.1.12 起适配 DSH 0.2.2）

受委派的 worker 任务在投递提示词前由插件装入 DSH 原生会话权限并通过 DSH 服务回读验证（`2.0.0` 已升级为原生审批 + 持久化宿主任务决策）：

- **隔离默认完全权限（`danger-full-access` + `never`）与共享默认原生 Auto Review（`auto` + `never`）**：隔离工作区默认选中 DSH 原生 `danger-full-access` 预设与 `'never'` 策略（由独立槽位、越界哨兵与三方并入审查保护源仓）；共享工作区默认选中 DSH 原生 `auto` 自动审查预设并固定 `approval/policy = 'never'`，四项回读成立才允许运行并挂接热卸载/漂移与 PTC `run_code` 常量时间守卫，同时支持在项目设置中对完全信任的共享仓库显式授信完全权限（随时一键撤销并中止在途共享任务）。
- **受限历史项目（`workspace-write` + `never`）**：保留原有工作区写入上限，超出范围的操作确定性拒绝；UI 保存普通配置时不会静默覆盖隐藏的旧限制，只有显式确认迁移后才会切到默认保护模式。
- **旧逐次调用授权桥退役与持久化任务决策**：`delegate_permission_decide` 已移除，旧 `POST /tasks/permission` 返回 `410 PERMISSION_CHANNEL_RETIRED`；业务/范围/设计问题（`ask_user_question`）与交付 `needsHostDecision` 落盘至 `<dataDir>/decisions/`，由 `delegate_question_answer` 与 `delegate_decision` 处理，未处理决策或 `taskScope` 越界阻断 `delegate_review(accepted)` 与并入。详见 [`docs/worker-permissions.md`](./docs/worker-permissions.md)。

## 8. 升级 / 备份 / 卸载 / 回滚

```bash
# Desktop：在 Plugins manager 里对已安装的 dsh-taskbridge 执行更新 / 卸载
# CLI web profile 的升级与卸载（本地包可将包名换为 ./dsh-taskbridge-2.0.3.tgz）：
dsh plugin --profile web add dsh-taskbridge
dsh plugin --profile web remove dsh-taskbridge
```

- 数据目录 `$DSH_HOME/data/dsh-delegate` 保存设置、决策记录与任务历史，升级/回滚不会自动删除。
- 卸载插件**不会**自动删除已写入各宿主端的托管集成：卸载前请在「宿主集成」中分别移除 Codex、Antigravity 与 Claude Code 托管项。

## 9. 限制（请如实理解）

- **发布渠道**：通过 npm（`dsh-taskbridge`）、GitHub Release 与本项目自定义插件索引分发；索引非官方内置市场收录。
- **按实际接口工作**：不按 DSH 版本号白名单筛选，所需模型路由与审批接口按实际能力检查。
- **本机开关不是进程级沙箱边界**：开关开启期间，持有合法本机凭据的同机进程可调用执行面；隔离目录亦非操作系统级沙箱，由独立槽位、越界哨兵与签收门禁共同保护源仓。
- **不承诺固定节省比例**：插件负责隔离执行、静默等待与有界回传，宿主自身上下文与思考开销因任务而异；前文基准数据为真实开源仓实测值，不构成固定账单比例承诺。
- **Git 仓库前提与交付分离**：授权目录须为至少有一次提交的 Git 检出根目录；执行交付后须由宿主显式调用 `delegate_review` 签收。

## 10. 开发

```bash
npm install                # 安装开发依赖（仅本仓库内）
npm test                   # node --test --test-concurrency=1 tests/*.test.js
npm run check:integrations # 校验三端全部托管产物与 integrations/ 分层源文件一致
npm run build:integrations # 由 integrations/core + integrations/adapters 重建三端全部产物
npm run check:client       # scripts/build-client.mjs --check，校验 lib/client.js 与源码一致
npm run build:client       # 由 src/client/index.jsx 重建 lib/client.js
npm run pack:dry           # npm pack --dry-run
```

## 许可证

MIT，见 [LICENSE](./LICENSE)。

</details>
