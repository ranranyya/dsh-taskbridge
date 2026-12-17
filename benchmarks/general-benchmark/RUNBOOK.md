# TaskBridge 基准测试与基线程序标准执行规程（RUNBOOK）

本规程明确区分**「基线程序（按模型+思考强度永久建档，只需跑一次）」**与**「插件基准程序（每次发版跑，自动查表对照）」**，并固化**严格串行、使用当前模型与思考强度、静默等待（45 分钟兜底、零轮询耗 Token）、每完成一题播报进度**的执行纪律。

---

## 一、目录分工（三层物理隔离）

> 环境变量 `TB_BENCH_ROOT` 与 `TB_BENCH_ARCHIVE_ROOT` 可自定义临时考场和归档区位置；未设置时在 Windows 自动回退到 `%LOCALAPPDATA%\TaskBridge-Bench`（若本机已存在 `E:\TaskBridge-Bench` 则自动沿用），在 macOS / Linux 回退到 `~/.local/share/taskbridge-bench`。

```text
<TB_BENCH_ROOT>/                               # 临时考场（init 强校验：仅允许存在 fixture 与 runtimes）
├── fixture/                                   # 当前单题工作区（逐题清空重建，绝不留历史备份）
└── runtimes/                                  # 纯三方依赖（sphinx-venv / croner-s1-deps，无目标源码）

benchmarks/general-benchmark/                  # 轻量成绩与排行榜库（baselines/ 与 runs/ 已被 .gitignore 忽略）
├── baselines/                                 # 永久冻结基线库（换新模型或新思考强度才重跑）
│   ├── codex/<model>__<effort>/               # 仅 5 题：G3, S1, M1, M2, L1 + baseline.json
│   └── antigravity/<model-slug>/              # 仅 5 题：G3, S1, M1, M2, L1 + baseline.json
└── runs/                                      # 日常版本/测试版插件跑分（随时可清理，不影响基线库）
    ├── codex/<gen>/                           # 全套 7 题：G1..L1 + run.json + 基线对照.md + leaderboard.md
    └── antigravity/<gen>/                     # 全套 7 题：G1..L1 + run.json + history/ + leaderboard.md

<TB_BENCH_ARCHIVE_ROOT>/                       # 独立交付归档区（完全脱离考场，eval 自动打包写入）
├── runs/<host>/<主版本>/<gen>/<TASK>/<时间戳>/ # diff.patch.gz + git-status.txt + delivery.tar.gz + receipt.json
└── baselines/<host>/<model-slug>/<TASK>/<时间戳>/
```

**版本与测试包区分规范**：
- **测试候选版**一律使用 `v<主版本>-test<N>`（如 `v1.9.6-test22`），**禁止**占用正式版名称 `v1.9.6`；若传了候选 `.tgz` 且未显式指定 `<gen>`，Antigravity 与 Codex 入口都会自动从包名推断 `-test<N>`。
- 每次开跑在 `runs/<host>/<gen>/run.json` 中固化 `candidateFile` 与 `candidateSha256`；同 `<gen>` 内若误混不同测试包会被 `eval` 直接拦截。
- 同 `<gen>` 下重跑某题时，旧的 `<TASK>.json` / `<TASK>.verify.json` 自动挪入 `<gen>/history/` 按时间戳留底，交付压缩包则在 `<TB_BENCH_ARCHIVE_ROOT>/` 下按时间戳分目录保留；Codex 端每题评阅归档完成后会自动清理 `runs/codex/<gen>/fixtures/<TASK>` 明文目录（仅暂停待 `-Resume` 时保留），杜绝同级串题。

查看已有基线库状态：
```bash
node benchmarks/bench.mjs baselines
```

---

## 二、四种标准触发指令与 AI 执行纪律

### 通用铁律（四类全部遵守）
1. **严格串行，绝不并行**：一题一题按顺序跑（`-Concurrency 1` / 单子智能体串行），避免并发抢占通道导致缓存命中率下降或靶场冲突。
2. **沿用当前模型与思考强度**：
   - Codex 端默认读取 `$CODEX_HOME/config.toml`（未设置时自动探测本机 Codex 配置目录并回退至 `~/.codex/config.toml`）当前的 `model` 与 `model_reasoning_effort`；若当前 Codex 对话显式切换了与 `config.toml` 不同的模型或思考强度，则以当前对话为准并透传 `-Model` / `-ReasoningEffort`。
   - Antigravity 端通过 `invoke_subagent(TypeName="self", Model="inherit")` 原样继承当前对话的模型与思考强度。
   - 基准测试若用户未显式附带版本标签 `<gen>`，自动读取当前已安装插件版本（`~/.gemini/config/plugins/dsh-taskbridge` 或仓库根 `package.json` 的 `version`，格式化为 `v<version>`）作为 `<gen>`。
3. **真正静默等待，禁止反复轮询耗 Token**：
   - **Codex Code Mode**：在顶层 `exec` 单元**首行必须写 `// @exec: {"yield_time_ms": 2700000}`（45 分钟）**，内部用本地 JS 循环等待 `run-plugin.ps1` / `run-baseline.ps1` 退出（循环跑在本地沙箱、零模型 Token）；若超 45 分钟返回 `cell_id`，必须用 **`wait({"cell_id": "<id>", "yield_time_ms": 2700000})`** 继续 45 分钟静默直等。**严禁**写 `// @exec: {"yield_time_ms": 1000}` 切后台再每 60 秒调 `wait(..., yield_time_ms: 60000)` 轮询，也**严禁**开跑前反复读 `preflight-live.py` / `run-suite.py` / `prompts/` 等驱动源码。
   - **Antigravity**：优先通过 `run_workflow` 运行 `scripts/antigravity/run-plugin-workflow.py`（零外层 Token）；若手动派发子智能体，则挂 `schedule(DurationSeconds=2700, TimerCondition=<subagentConvId>, Prompt=...)` 45 分钟兜底提醒并结束当前轮次（题做完自动取消定时器，超时才提醒）。
4. **每完成一题立刻汇报 1 行战报**：输出「`[进度 i/N] 题号 | PASS/FAIL 得分 (用例数) | 耗时 | 旗舰有效/输出/总 Token | 宿主账单 $X.XXXX (省 +$X.XXXX / +XX.XX%)`」，随即启动下一题；若某题超 45 分钟提醒响起，则汇报当前运行状态继续等待或请示用户。
5. **以「宿主端美元账单 vs 同宿主基线」为核心经济指标（复用 `config/pricing.json` 自动出表）**：
   - 账单仅统计宿主端（主控模型 + 宿主辅助子智能体，**不计 DSH Worker 费用**），由 `bench.mjs eval` / `compare` 自动读取 `config/pricing.json` 折算并同步产出 `leaderboard.md` 与 `leaderboard.html`。
   - **日常测试/回归直接复用 `config/pricing.json` 自动产出结果，不要反复联网查价或手写脚本重复算账**；仅在**正式发版**、**已知官方调价**或**遇到未收录新模型（出现缺失单价告警 / `N/A`）**时，才联网查询最新官方标准 API 单价并更新 `config/pricing.json` 后重跑 `bench.mjs compare`。
6. **支持只跑单题或任意子集**：若用户指定如「只跑 `S1`」或「只跑 `M2, L1`」，仅执行指定题（基线程序仅限 `G3, S1, M1, M2, L1`；Codex 传 `-Tasks <T>`，若需覆盖重跑已有基线题加 `-Force`；Antigravity 端每道非 `G1` 题开始前先 `bench.mjs init --tasks <T>` 保证单题独立干净靶场，避免 `sphinx-m2` 与 `sphinx-l1` 同目录并存）。若用户指定合并到已有版本目录，则复用该 `-RunDir` / `--gen`。

---

### 模式 1：运行 Codex 基线程序（换模型/思考强度时跑一次）
- **触发语**：「运行 Codex 基线程序」
- **题目清单（5 题）**：`G3 → S1 → M1 → M2 → L1`
- **执行步骤**：
  1. 先查 `node benchmarks/bench.mjs baselines --host codex`，读取 `config.toml` 当前模型与强度；若对应 `baselines/codex/<model>__<effort>/` 已完整（5/5）且用户未要求重跑，直接告知已完成并停止。
  2. 对缺失的每道题，**逐题串行**执行（`NotificationTimeoutSeconds: 2700` 静默等待）：
     ```powershell
     powershell -File benchmarks/general-benchmark/scripts/codex/run-baseline.ps1 -Tasks <T>
     ```
  3. 每题结束自动落盘到 `baselines/codex/<model>__<effort>/<T>.json` 并更新 `baseline.json`，向用户播报 1 行进度后继续下一题。

---

### 模式 2：运行 Codex 插件基准测试（每次改版本/发版跑）
- **触发语**：「运行 Codex 基准测试程序」（可选附带版本标签，如 `v1.9.6-test22`；不写则自动读取当前版本号）
- **题目清单（7 题）**：`G1 → G2 → G3 → S1 → M1 → M2 → L1`
- **执行步骤（零冗余探索、一次交给 `run-plugin.ps1` 整套串行）**：
  1. **直接首轮起跑，不要先读驱动源码或提前查价**：`run-plugin.ps1` → `run-suite.py` 已内置一次性 `preflight-live.py`、严格串行执行 `G1..L1`、每题自动黑盒阅卷归档、以及自动生成 `基线对照.md` 与 `runs/codex/leaderboard.md`。
  2. 在**单个** `// @exec: {"yield_time_ms": 2700000}`（45 分钟）单元内直接启动一条完整命令（不传 `-Tasks` 即按序跑全套 7 题；跑子集才加 `-Tasks M2,L1`），在本地 JS 循环里静默等待退出（仅保留最后少量输出，不刷日志）：
     ```powershell
     powershell -NoProfile -File benchmarks/general-benchmark/scripts/codex/run-plugin.ps1 -Gen <gen> -CandidatePackage <tgz>
     ```
     若 45 分钟未结束返回 `cell_id`，直接无废话续调 `wait({"cell_id": "<id>", "yield_time_ms": 2700000})` 直到结束（全套 7 题外层仅唤醒约 3–5 次，省去 98% 外层轮询 Token）。
  3. 命令结束后，`run-suite.py` 已自动完成交付归档（`<TB_BENCH_ARCHIVE_ROOT>`）、夹具清理，并按 `config/pricing.json` 生成了含**宿主端美元账单（仅计主控 + 宿主辅助子智能体，不含 DSH Worker）**的 `<RunDir>/基线对照.md`、`runs/codex/leaderboard.md` 与 `runs/codex/leaderboard.html`。只需用 1 次 `exec` 读取 `<RunDir>/基线对照.md` 与 `cli-status.json`（如需正式发布再联网复核一次 `pricing.json` 中主控模型单价是否有变动；无需手写算账脚本或单独折算 DSH Worker 费用），直接输出汇总表。

候选实测传 `-CandidatePackage <tgz>`。驱动核对 DSH Desktop 已安装的运行文件与包内文件，记录真实包哈希、运行 ID 和每题尝试。M1 在前阶段交付已接受、独立验收通过且快照匹配后才加载下一阶段。停跑使用 `run-plugin.ps1 -RunDir <RunDir> -Pause`，用 `pause-receipt.json` 核对原生任务停止状态。用户暂停、供应方阻断和未交付证据保留在原目录，可用新目录另开尝试。基准测试严格反映真实用户开箱行为，禁止为基准题目设置跑分专属宿主复验旁路或额外提示词注入。

---

### 模式 3：运行 Antigravity 基线程序（换模型/思考强度时跑一次）
- **触发语**：「运行 Antigravity 基线程序」
- **前置检查**：提醒并确认用户已在 Antigravity 插件管理中**临时禁用 `dsh-taskbridge` 插件**（避免 MCP Schema 混入基线）。
- **题目清单（5 题）**：`G3 → S1 → M1 → M2 → L1`
- **执行步骤**：
  1. 先查 `node benchmarks/bench.mjs baselines --host antigravity`（若已存在且完整则告知跳过）；对每道缺失题在开跑前单独执行 `node benchmarks/bench.mjs init --tasks <T>`（避免 `sphinx-m2` 与 `sphinx-l1` 同目录并存）。
  2. 对每道缺失题，用 `node benchmarks/bench.mjs prompt --host antigravity --mode baseline --task <T>` 获取标准提示词，调用 `invoke_subagent(TypeName="self", Model="inherit", Role="AGY Baseline <T>", Prompt=...)` 并挂 `schedule(DurationSeconds=2700, TimerCondition=<convId>)` 静默等待。
  3. **`M1` 三阶段串行续接**：Phase 1 返回后，执行 `node benchmarks/bench.mjs prompt --host antigravity --mode baseline --task M1 --phase 2 --stage` 并 `send_message` 给**同一个 `<convId>`**；Phase 2 返回后同理推进 Phase 3。
  4. 每题完成后立刻执行：
     ```bash
     node benchmarks/bench.mjs eval-baseline --host antigravity --task <T> --session <convId> [--phase 3]
     ```
     （仅 `M1` 传 `--phase 3`；`M2` 与 `L1` 为单阶段直接评阅），自动按真实模型+强度落盘到 `baselines/antigravity/<model-slug>/`，播报 1 行进度，再执行下一题。

---

### 模式 4：运行 Antigravity 插件基准测试（每次改版本/发版跑）
- **触发语**：「运行 Antigravity 基准测试程序」（可选附带版本标签，如 `v1.9.6`；不写则自动读取当前版本号）
- **前置检查**：确认 `dsh-taskbridge` 插件已启用；每道非 `G1` 题开跑前单独执行 `node benchmarks/bench.mjs init --tasks <T>`（避免 `sphinx-m2` 与 `sphinx-l1` 同目录并存）。
- **题目清单（7 题，按序串行）**：`G1 → G2 → G3 → S1 → M1 → M2 → L1`
- **执行步骤**：
  1. 逐题调用 `node benchmarks/bench.mjs prompt --host antigravity --mode plugin --task <T>` 获取标准提示词，派生 `invoke_subagent(TypeName="self", Model="inherit", Role="AGY Plugin <T>", Prompt=...)` + 45 分钟 `TimerCondition` 静默等待。
  2. **`M1` 三阶段串行续接**：Phase 1 完成后确认交付目录，对该目录执行 `stage --task M1 --phase 2` 后 `send_message` 给**同一个 `<convId>`**；Phase 2 完成后同理推进 Phase 3。
  3. 每题完成后立刻执行：
     ```bash
     node benchmarks/bench.mjs eval --gen <gen> --host antigravity --task <T> --session <convId> [--phase 3]
     ```
     （仅 `M1` 需要传 `--phase 3`），自动递归统计该题主控 + 内部 Flash 子智能体 Token，自动匹配 `baselines/antigravity/<model-slug>/` 并更新 `runs/antigravity/leaderboard.md`，向用户播报 1 行进度后再启动下一题。

   需要记录已安装候选包时给 `eval` 传入 `--candidate <tgz>`。它会核对安装目录中的运行文件并记录包哈希。阅卷按该题的持久验收回执选择交付目录，使用该任务自己的写回结果，并在阅卷前后核对交付文件摘要。2.x 下 G3、S1、M1、M2、L1 需要匹配宿主、实际 SOURCE、持久签收和执行模式，隔离任务还须有成功并入回执。缺证据时暂停，不使用 `--target` 绕过。

#### 2.x 跨工作树验收

使用与候选兼容的开发工作树脚本。Antigravity 的 `run_workflow` 参数 `gen`、`candidate`、`runs`、`baselinesDir`、`isolation` 分别指定代号、原始 tgz、成绩宿主目录、基线宿主目录和预期模式。版本由已安装的 plugin.json 与 Desktop 交叉确认。测试版必须提供原包。设置 `dryRun: true` 仅检查， 不初始化考场、写入清单或派工。工作区模式不符先在插件内调整考场项目覆盖。禁止将不同包、模式或驱动提交的结果混为一轮。

手工运行时，先使用 `bench.mjs check-placement --task G3 --isolation isolated` 等核对每个代码题。评分命令追加 `--runs <runs/antigravity> --baselines-dir <baselines/antigravity> --isolation isolated --candidate <tgz>`。M1 各阶段在推进前还应执行 `check-delivery --task M1 --session <convId> --isolation isolated` 并比对任务 ID，确认是本阶段新签收。G1、G2 不要求交付回执。

### Codex 暂停和检查点恢复

用同一个运行目录执行 `run-plugin.ps1 -RunDir <dir> -Pause`。先检查
`pause-receipt.json` 的 `stopped` 和本机进程退出。恢复之前确认最近通过的阶段、
原 SOURCE、原生 Codex 会话及候选包。用
`run-plugin.ps1 -RunDir <dir> -CandidatePackage <原包> -Resume M1` 从后续阶段继续。
已通过的阶段和暂停记录保存在同一证据目录。报告单独记录宿主额度、上游路由阻断、
评委异常与有有效评阅的 FAIL。

