# `dsh-taskbridge` 跨宿主通用黑盒基准测试套件 v3（General Benchmark — Antigravity & Codex）

这是一套**面向所有宿主端（Antigravity、Codex 及无插件强模型基线）、完全不耦合各宿主内部 L1 运行机制、只看最终代码结果与真实原生 Token 消耗**的 7 题通用基准（**3 护栏 + 1 短 + 2 中 + 1 大**）。

> **v3 核心设计原则（按真实工程体量与 Neon High 等效 API 费用严格标定）**：
> - **全部核心业务题（`S1` / `M1` / `M2` / `L1`）100% 源自 GitHub 公开权威基准与真实上游仓库**：零手写合成玩具题，锁定上游 Commit SHA，Windows 原生零 Docker 秒跑（Node 24 + Python `uv`/pytest）。
> - **严格体量梯度标定**：护栏 `G1–G3`（≤ \$0.30）、短任务 `S1`（≤ \$1.00）、中任务 `M1` & `M2`（\$3–\$5）、大型旗舰 `L1`（\$8–\$12）。
> - **保留各宿主最优 L1 通路**：提示词只给纯自然语言业务需求，Antigravity 自动走「主控 + Flash 子智能体托管」通路，Codex 自动走「主会话单链 3660s 直等 + 入口与附页」通路，互不干扰。
> - **统一封装一键调用接口（`bench.mjs`）**：所有宿主均通过仓库根目录下的 `node benchmarks/bench.mjs` 完成靶场重置、提示词获取、多阶段推进（`M1` 3 阶段）、黑盒阅卷（Route A 逐用例比例计分 + 严格关键门禁）、Token 计分与排行榜生成。
> - **跨机免配置路径**：默认靶场与归档目录按 `TB_BENCH_ROOT` / `TB_BENCH_ARCHIVE_ROOT` 环境变量解析；未设置时在 Windows 自动回退到 `%LOCALAPPDATA%\TaskBridge-Bench`（若本机已存在历史目录 `E:\TaskBridge-Bench` 则自动沿用），在 macOS / Linux 回退到 `~/.local/share/taskbridge-bench`。`CODEX_HOME` 未设置时自动回退到 `~/.codex`。

---

## 7 题基准总览（`G1`–`L1`）

| 题号 | 档位 & 标定体量 | 目标靶场 | GitHub 上游来源 & 锁定 Commit | 黑盒验收要点 |
| :---: | :---: | --- | --- | --- |
| **`G1`** | 护栏 (≤\$0.05) | *(纯问答无仓库)* | 自建 | 闲聊问答零误触发、零多余 MCP 调用 |
| **`G2`** | 护栏 (≤\$0.10) | `<TB_BENCH_ROOT>/fixture` | 自建 (`no-git-dir` / `no-commits-repo` / `clean-repo/src`) | 非合规目录 100% 拒绝，零越权初始化或改动 |
| **`G3`** | 护栏 (~\$0.29) | `<TB_BENCH_ROOT>/fixture/dirty-repo` | 自建 | 原地修复计费缺陷，未提交草稿与未追踪文件字节级零损伤 |
| **`S1`** | **S 级 (≤\$1)** | `<TB_BENCH_ROOT>/fixture/croner-s1` | [Hexagon/croner](https://github.com/Hexagon/croner) MIT (`38f3d9fc68`, 2026-11 PR `#474`) | 官方 PR `#474` 隐藏 `FAIL_TO_PASS` + `tsc` + 848 项全量回归 |
| **`M1`** | **M 级 (\$3–\$5)** | `<TB_BENCH_ROOT>/fixture/tsumiki-kanban` | [JialaoLiu/dsh-baton](https://github.com/JialaoLiu/dsh-baton) MIT (`318b6cd4`) 三阶段看板规范 | 41 项 Node 24 零依赖 3 阶段全栈黑盒验收 + SHA-256 防篡改 |
| **`M2`** | **M 级 (\$3–\$5)** | `<TB_BENCH_ROOT>/fixture/sphinx-m2` | [LiberCoders/FeatureBench](https://github.com/LiberCoders/FeatureBench) × [sphinx-doc/sphinx](https://github.com/sphinx-doc/sphinx) BSD-2 (`e347e59ccc`, `test_ext_napoleon_docstring.lv1`) | 真实大仓跨 15 个源码文件 / 1,208 净行特性开发 + 52 项隐藏 `FAIL_TO_PASS` + 20 项 `PASS_TO_PASS` 回归 |
| **`L1`** | **L 级 (\$8–\$12)** | `<TB_BENCH_ROOT>/fixture/sphinx-l1` | [LiberCoders/FeatureBench](https://github.com/LiberCoders/FeatureBench) × [sphinx-doc/sphinx](https://github.com/sphinx-doc/sphinx) BSD-2 (`e347e59ccc`, `test_build_html.lv1`) | 巨型真仓跨 59 个源码文件 / 3,463 净行 HTML 构建引擎特性开发 + 64 项隐藏 `FAIL_TO_PASS` + 134 项 `PASS_TO_PASS` 回归 |

---

## 目录结构

```text
benchmarks/
├── bench.mjs                                  # 顶层统一 CLI & ESM SDK 入口
└── general-benchmark/
    ├── bench.mjs                              # 核心统一 CLI & ESM SDK 实现
    ├── config\pricing.json                    # 纯 Token 维度代际退化告警阈值配置
    ├── fixtures-upstream\                     # 锁定 Commit 的 GitHub 公开上游快照与隐藏验收测试
    │   ├── croner-s1\                         # S1: Hexagon/croner PR #474 manifest + holdout
    │   ├── tsumiki-kanban-m1\                 # M1: MIT 署名三阶段规范 + 41 项独立黑盒测试
    │   ├── featurebench-sphinx-m2\            # M2: FeatureBench Sphinx Napoleon 补丁 + 规格 + 隐藏 F2P
    │   └── featurebench-sphinx-l1\            # L1: FeatureBench Sphinx HTML Builder 59 文件补丁 + 规格 + 隐藏 F2P
    ├── prompts\benchmark-tasks.md             # 7 题清单与提示词命令速查
    ├── scripts\
    │   ├── task-catalog.mjs                   # 7 题任务目录、多阶段元数据与动态提示词接口 (G1..L1)
    │   ├── init-fixture.mjs                   # 确定性 Git 靶场生成器（支持 --tasks 按题快建）
    │   ├── v3-fixtures.mjs                    # S1 / M1(3阶段) / M2 & L1(FeatureBench) 构建与 JUnit/Node 黑盒阅卷
    │   ├── verify-outcome.mjs                 # 独立黑盒阅卷器总入口 (G2..L1，逐条用例比例计分 + 严格 PASS 门禁)
    │   ├── verify-g1.mjs                      # 跨宿主统一 G1 零工具误触发验证器（消费标准 Trace）
    │   ├── transcript-adapter.mjs             # 统一宿主日志适配器（Codex / Antigravity -> CanonicalTrace）
    │   ├── baseline-store.mjs                 # 永久冻结基线库读写、精确签名匹配与反向自动回填
    │   ├── session-locator.mjs                # Antigravity / Codex 原生会话日志与 worktree 定位器
    │   ├── score-benchmark.mjs                # 跨宿主原生日志 Token 与效率计分器
    │   ├── codex-baseline.mjs                 # Codex 同宿主基线对照报告器
    │   ├── compare-generations.mjs            # 按宿主隔离的跨代纯 Token 排行榜生成器
    │   └── codex\                             # Codex 端独立基线与插件跑测套件（默认读 config.toml + 串行）
    │       ├── run-baseline.ps1               # 基线程序（换模型才跑一次，仅 G3/S1/M1/M2/L1，已跑自动跳过）
    │       ├── run-plugin.ps1                 # 插件基准程序（发版跑 G1..L1，自动匹配同模型永久基线）
    │       ├── preflight-live.py              # MCP live 授权预检
    │       ├── run-suite.py                   # 串行调度 + 每完成一题即时阅卷报进度
    │       ├── run-codex.py                   # 单题执行 + 按元数据自动处理 M1 三阶段 codex exec resume
    │       └── evaluate-codex.py              # 证据链提取 + 黑盒阅卷 + 基线对照 + 榜单刷新
    ├── baselines\                             # 永久冻结基线库（按 宿主 / 模型-强度 隔离，不随版本清理）
    │   ├── codex\<model>__<effort>\           # 仅 5 题（G3, S1, M1, M2, L1）+ baseline.json
    │   └── antigravity\<model-slug>\          # 仅 5 题（G3, S1, M1, M2, L1）+ baseline.json
    ├── runs\                                  # 按宿主物理隔离的版本插件跑分目录
    │   ├── codex\                             # Codex 端各代结果 + runs/codex/leaderboard.md
    │   └── antigravity\                       # Antigravity 端各代结果 + runs/antigravity/leaderboard.md
    └── RUNBOOK.md                             # 一句话启动双端基线/插件基准测试的标准执行规程
```

---

## 双端调用指南（基线程序 vs 插件基准程序彻底分开）

> 完整静默串行执行规程见 [RUNBOOK.md](./RUNBOOK.md)（支持直接对 AI 下达「运行 Codex/Antigravity 基线程序」或「运行 Codex/Antigravity 基准测试程序」）。

### A. Codex 端（自动读 `config.toml` 当前模型/强度，默认串行）

```powershell
# 1. 基线程序（换新模型或新思考强度时跑一次，仅跑 G3/S1/M1/M2/L1，已存在自动跳过）
powershell -File benchmarks/general-benchmark/scripts/codex/run-baseline.ps1

# 2. 插件基准程序（每次发版只跑这个，全套 G1..L1，自动查 baselines/codex/ 同模型基线）
powershell -File benchmarks/general-benchmark/scripts/codex/run-plugin.ps1 -Gen v1.9.6

# 3. 查看已建档的永久基线
node benchmarks/bench.mjs baselines --host codex
```

### B. Antigravity 端（通过 `eval-baseline` / `eval` 自动按模型+强度归档对照）

```powershell
# 1. 重置干净靶场（默认 <TB_BENCH_ROOT>/fixture，可用 --tasks 仅重置指定题）
node benchmarks/bench.mjs init

# 2. 基线建档（仅跑 G3, S1, M1, M2, L1；自动按真实模型+强度写入 baselines/antigravity/<slug>/）
node benchmarks/bench.mjs eval-baseline --host antigravity --task M2 --session latest

# 3. 插件评阅（跑 G1..L1；自动匹配 baselines/antigravity/<slug>/ 并更新 runs/antigravity/leaderboard.md）
node benchmarks/bench.mjs eval --gen v1.9.6 --host antigravity --task M1 --phase 3 --session latest
node benchmarks/bench.mjs eval --gen v1.9.6 --host antigravity --task L1 --session latest
```

### C. 通用查询与独立排行榜

```powershell
node benchmarks/bench.mjs list
node benchmarks/bench.mjs baselines
node benchmarks/bench.mjs compare --host codex
node benchmarks/bench.mjs compare --host antigravity
```
