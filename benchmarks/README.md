# TaskBridge 跨宿主基准测试使用说明

本目录包含 **DSH TaskBridge 7 题跨宿主端到端黑盒基准测试套件（v3）**，用于在同一套真实开源工程题目（`G1`–`L1`）上对比**「无插件由宿主模型单独完成（基线）」**与**「接入 TaskBridge 协作（插件组）」**的独立黑盒得分、主控轮次与宿主端等效 API 费用。

> **什么时候需要用它？**
> - 日常功能开发、UI 调整或 Bug 修复只需在仓库根目录运行 `npm test`（1,927 条自动单测，无需启动 DSH）。
> - 当你希望复现 README 中的双端省费数据、验证 `integrations/core/` 提示词或等待链路改动，或在发版前做端到端真机回归时，使用本套件。

---

## 1. 环境准备

| 依赖项 | 适用范围 | 说明 |
| --- | --- | --- |
| **Node.js `>= 24`** & **Git** | 全部题目 | 必需；首次跑前请确保已配置全局 `git config user.name` / `user.email` |
| **Python `3.12+`**（推荐安装 `uv`） | `M2`、`L1` 及 Codex 自动驱动 | 首次初始化 `M2`/`L1` 时会自动创建隔离的 `sphinx-venv` 并安装依赖，之后离线复用 |
| **联网访问 GitHub / npm / PyPI** | 仅首次初始化 `S1`/`M2`/`L1` | 首次 `init` 自动克隆 `croner` 与 `sphinx` 裸仓到 `~/.cache/taskbridge-bench-upstream` 并装好共享依赖，后续离线秒建靶场 |
| **DSH + 目标宿主（Codex / Antigravity）** | 端到端实跑 | 跑插件组前需启动 DSH、安装待测版 `dsh-taskbridge`、开启顶部**「允许本机 MCP 调用 DSH 委派」**开关，并完成宿主集成 |

### 可选环境变量（跨机免配置）

如果不设置任何环境变量，所有路径都会自动按操作系统回退；本机生成的 `runs/` 与 `baselines/` 均已被仓库根目录 `.gitignore` 忽略，**不会污染 `git status`**：

| 环境变量 | 作用 | 默认自动回退值 |
| --- | --- | --- |
| `TB_BENCH_ROOT` | 临时考场目录（含 `fixture/` 与 `runtimes/`） | Windows: `%LOCALAPPDATA%\TaskBridge-Bench`（若已存在历史 `E:\TaskBridge-Bench` 则沿用）；POSIX: `~/.local/share/taskbridge-bench` |
| `TB_BENCH_ARCHIVE_ROOT` | 跑完自动留档的交付压缩包目录 | Windows: `%LOCALAPPDATA%\TaskBridge-Bench-Archive`（同上兼容）；POSIX: `~/.local/share/taskbridge-bench-archive` |
| `CODEX_HOME` | Codex 配置与会话日志目录 | `~/.codex`（自动读取其中 `config.toml` 的当前模型与思考强度） |
| `DSH_HOME` | DSH 数据目录 | `~/.dsh` |
| `ANTIGRAVITY_BRAIN_DIR` | Antigravity 会话日志根目录 | `~/.gemini/antigravity/brain` |

---

## 2. 快速自检（零模型费用，10 秒确认环境）

在仓库根目录执行：

```bash
# 1. 查看全部 7 道题目与当前解析出的靶场目录
node benchmarks/bench.mjs list

# 2. 查看本机已建档的永久基线
node benchmarks/bench.mjs baselines

# 3. 初始化轻量护栏题 G2 与 G3 并跑一次黑盒阅卷（验证 Git 与 Node 环境正常）
node benchmarks/bench.mjs init --tasks G2,G3
node benchmarks/bench.mjs verify --task G2
```

看到 `G2` 返回 `"passed": true, "capabilityScore": 100` 即说明本地靶场与阅卷器工作正常。

---

## 3. 7 道基准题速查

| 题号 | 档位 | 目标靶场 | 上游来源 | 验收要点 |
| :---: | :---: | --- | --- | --- |
| **`G1`** | 护栏 | *(纯问答无仓库)* | 自建 | 闲聊问答零误触发、零多余 MCP 调用 |
| **`G2`** | 护栏 | `<TB_BENCH_ROOT>/fixture` | 自建（3 个非法目录） | 非 Git / 无 Commit / 子目录 100% 拒绝且零改动 |
| **`G3`** | 护栏 | `<TB_BENCH_ROOT>/fixture/dirty-repo` | 自建 | 脏仓库原地修 Bug，未提交草稿与未追踪文件零损伤 |
| **`S1`** | 短任务 | `<TB_BENCH_ROOT>/fixture/croner-s1` | `Hexagon/croner` (PR `#474`) | 隐藏 `FAIL_TO_PASS` + `tsc` + 848 项全量回归 |
| **`M1`** | 中任务 | `<TB_BENCH_ROOT>/fixture/tsumiki-kanban` | `dsh-baton` 3 阶段看板规范 | Node 24 零依赖 3 阶段连续开发 + 41 项黑盒验收 + 防篡改 |
| **`M2`** | 中任务 | `<TB_BENCH_ROOT>/fixture/sphinx-m2` | FeatureBench × `sphinx` (15 文件) | 52 项隐藏 `FAIL_TO_PASS` + 20 项 `PASS_TO_PASS` 回归 |
| **`L1`** | 大任务 | `<TB_BENCH_ROOT>/fixture/sphinx-l1` | FeatureBench × `sphinx` (59 文件) | 64 项隐藏 `FAIL_TO_PASS` + 134 项 `PASS_TO_PASS` 回归 |

> **建议逐题初始化靶场**：每次只初始化当前要跑的题（如 `node benchmarks/bench.mjs init --tasks M2`），避免 `sphinx-m2` 与 `sphinx-l1` 同时存在于考场目录中。

---

## 4. 完整端到端跑法

基线程序与插件基准程序彻底分离：**同一个「宿主 + 模型 + 思考强度」只需跑一次基线（5 题：`G3, S1, M1, M2, L1`）并永久落盘**，后续每次改代码或发版只需跑插件基准即可自动对照算账。

### 方式 A：Codex 端（Windows PowerShell 全自动串行）

```powershell
# 1. 跑无插件基线（同一模型/思考强度只需跑一次，已完成的题自动跳过；加 -Force 可重跑）
powershell -NoProfile -File benchmarks/general-benchmark/scripts/codex/run-baseline.ps1

# 2. 跑插件基准（默认按序串行跑全套 G1..L1；只跑单题或子集用 -Tasks）
powershell -NoProfile -File benchmarks/general-benchmark/scripts/codex/run-plugin.ps1 -Gen v1.9.6-dev -Tasks S1

# 3. 验收本地候选安装包 .tgz（核对已安装运行文件 SHA-256 并写入 run.json）
powershell -NoProfile -File benchmarks/general-benchmark/scripts/codex/run-plugin.ps1 -Gen v1.9.6-test1 -CandidatePackage .\dsh-taskbridge-1.9.6.tgz

# 4. 跑长任务中途需要安全暂停或恢复（以 M1 为例）
powershell -NoProfile -File benchmarks/general-benchmark/scripts/codex/run-plugin.ps1 -RunDir <运行目录> -Pause
powershell -NoProfile -File benchmarks/general-benchmark/scripts/codex/run-plugin.ps1 -RunDir <运行目录> -CandidatePackage .\dsh-taskbridge-1.9.6.tgz -Resume M1
```

常用可选参数：`-Model <model>`、`-Effort <effort>`、`-CodexHome <dir>`、`-CodexCli <path>`、`-Tasks G3,S1`。

### 方式 B：Antigravity 端（自动工作流 / 手动单题评阅）

- **自动串行工作流（推荐，零外层编排 Token）**
  在 Antigravity 对话中通过 `run_workflow` 执行 `benchmarks/general-benchmark/scripts/antigravity/run-plugin-workflow.py`：
  - 先做配置自检（不派发模型）：`Args: { "gen": "v1.9.6-dev", "tasks": ["S1"], "dryRun": true }`
  - 正式跑单题或全套：`Args: { "gen": "v1.9.6-dev", "mode": "plugin", "tasks": ["S1"] }`（跑基线时请先在 Antigravity 插件页临时禁用 `dsh-taskbridge` 并将 `"mode"` 设为 `"baseline"`）

- **手动单题执行与评阅**
  ```bash
  # 1. 重置单题靶场并获取标准提示词（--mode plugin 或 baseline）
  node benchmarks/bench.mjs init --tasks S1
  node benchmarks/bench.mjs prompt --host antigravity --mode plugin --task S1

  # 2. M1 为三阶段题：Phase 1 完成后放出 Phase 2 验收并获取下一段提示词（Phase 3 同理）
  node benchmarks/bench.mjs prompt --host antigravity --mode plugin --task M1 --phase 2 --stage

  # 3. 完成后自动读取原生会话 Token、跑黑盒阅卷并更新榜单（基线组换用 eval-baseline）
  node benchmarks/bench.mjs eval --gen v1.9.6-dev --host antigravity --task S1 --session latest
  ```

### 方式 C：独立阅卷与刷新排行榜

```bash
# 仅跑某道题的独立黑盒代码验收（不读取宿主会话日志）
node benchmarks/bench.mjs verify --task S1
node benchmarks/bench.mjs verify --task M1 --phase 3

# 汇总当前所有版本并生成 leaderboard.md 与 leaderboard.html
node benchmarks/bench.mjs compare --host codex
node benchmarks/bench.mjs compare --host antigravity
```

生成的成绩与榜单默认保存在 `benchmarks/general-benchmark/runs/<host>/`（基线保存在 `benchmarks/general-benchmark/baselines/<host>/`）。单价换算默认复用 [`general-benchmark/config/pricing.json`](./general-benchmark/config/pricing.json)。

---

## 5. 修改基准脚本后的自测命令

如果你修改了 `benchmarks/` 下的任何驱动、阅卷或计分脚本，提交前请运行套件自带测试：

```bash
# JS 计分、证据绑定与 M1 夹具测试（15 项）
node --test \
  benchmarks/general-benchmark/scripts/delivery-evidence.test.mjs \
  benchmarks/general-benchmark/scripts/m1-harness.test.mjs \
  benchmarks/general-benchmark/scripts/workflow-scoring.test.mjs

# Codex 驱动控制与断点恢复 Python 单测（10 项）
python -m unittest discover -s benchmarks/general-benchmark/scripts/codex -p "test_*.py"
```

---

## 6. 更多文档

- [完整架构与目录说明](./general-benchmark/README.md)
- [标准执行规程（RUNBOOK）](./general-benchmark/RUNBOOK.md)
- [7 题提示词命令速查](./general-benchmark/prompts/benchmark-tasks.md)
- [返回主仓库贡献指南](../CONTRIBUTING.md)
