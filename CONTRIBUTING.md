# 参与贡献与本地开发指南（Contributing Guide）

欢迎一起迭代 **DSH TaskBridge**！本文档整理了从零克隆仓库、理解四层架构、本地构建跑测、打包进 DSH 真机联调到提交 Pull Request 的完整说明，确保你（以及你使用的 Codex / Antigravity / Claude Code 等 AI 助手）拉下代码即可无障碍开工。

---

## 1. 环境要求与快速起步

- **Node.js `>= 24`**（与 DSH 运行时对齐，使用原生 ESM、`AbortSignal.timeout` 与内置 `node --test`）
- **Git**（工作区预检、基线审计与部分测试套件依赖 Git，首次在干净环境跑测试前请确保已配置 `git config user.name` 与 `user.email`）
- **DeepSeek Harness（DSH）Desktop 或 CLI**（仅在需要装包做端到端真机联调时使用；纯跑单测与构建校验无需启动 DSH）

本仓库所有依赖（含 `@deepseek-ai/dsh-*` 开发依赖）均发布在公开的官方 npm 源上，无需任何私有仓库凭据：

```bash
git clone https://github.com/ranranyya/dsh-taskbridge.git
cd dsh-taskbridge
npm ci
npm test
```

---

## 2. 四层架构与目录速览

```text
.
├── bin/                        # L3 可执行入口：MCP stdio 服务、只读长等待 CLI、运行控制 CLI、Codex 安装 CLI
├── integrations/               # L1 & L2 宿主集成规则（单一真源）
│   ├── core/                   #   L2 跨宿主共享派工内核（触发红线、拆包理念、状态机、务实审查、托管预审）
│   ├── adapters/               #   L1 各宿主薄适配壳（Codex 原生技能/附页、Antigravity 技能/子智能体/工作流）
│   └── targets/                #   构建产物（由 npm run build:integrations 自动生成，严禁手改）
├── src/
│   ├── index.js / version.js   # DSH 插件主入口（路由挂载、能力探测、启动自检刷新）
│   ├── auth/                   # 回环地址围栏、同源校验与本机开关门禁
│   ├── config/                 # 设置 schema 校验、脱敏规则、持久化存储与配置预设
│   ├── credentials/            # DSH 原生凭据只读桥接（绝不向外暴露密钥明文）
│   ├── model/                  # 原生模型目录同步、推理强度校验、连通性探测与路由绑定
│   ├── workspace/              # Git 预检、共享工作区互斥、隔离槽位、候选封存与签收写回
│   ├── runtime/                # 原生 Agent 驱动、沙箱策略写入与回读、单次审批桥、提问通道与交付验证
│   ├── jobs/                   # L4 任务引擎、多阶段 start-run 协调器、静默监控、结构化交付报告、历史与联动清理
│   ├── http/                   # 用户配置平面（UI 路由）与本机执行平面（/dsh-delegate/x/*）
│   ├── mcp/                    # L3 11 个有界 delegate_* 工具协议、长连接等待器、续接鉴权与预审协议
│   ├── codex/                  # Codex 原生技能 + TOML 结构化 MCP 安装器与所有权哈希迁移
│   ├── antigravity/            # Antigravity 独立插件包安装器、CLI 包装脚本与所有权账本
│   └── client/                 # DSH 插件设置页前端源码（React + JSX，构建输出至 lib/client.js）
├── lib/                        # 前端打包产物（lib/client.js 及类型声明）
├── scripts/                    # 构建与校验脚本（build-client、build-integrations、build-plugin-market 等）
├── benchmarks/                 # 7 题跨宿主端到端基准测试与黑盒阅卷套件（G1..L1，本地 runs/baselines 已 .gitignore）
├── docs/                       # 架构规范、各子系统契约与版本更新说明
└── tests/                      # 基于 node:test 的自动化单测、集成测试与打包白名单门禁
```

核心契约建议优先阅读：
- [分层集成规范](integrations/README.md)
- [跨宿主 7 题端到端基准测试使用说明](benchmarks/README.md) · [基准执行规程](benchmarks/general-benchmark/RUNBOOK.md)
- [为什么 1.9.6 弃用 Git Worktree 隔离及 DSH 沙箱限制说明](docs/worktree-and-sandbox.md)
- [双模式工作区契约](docs/workspace-contract.md) · [任务生命周期](docs/placement-lifecycle.md) · [Worker 会话权限](docs/worker-permissions.md) · [静默等待说明](docs/silent-wait.md)
- [Codex 集成契约](docs/codex-integration.md) · [Antigravity 集成契约](docs/antigravity-integration.md) · [Claude 2.0 接入规划](docs/claude-code.md)

---

## 3. 常用开发与检查命令

提交代码前，请确保与 GitHub Actions CI（[`.github/workflows/ci.yml`](.github/workflows/ci.yml)）一致的以下检查全部通过：

```bash
# 1. 修改 integrations/core/ 或 integrations/adapters/ 后重新组装双端模板并校验字节同步
npm run build:integrations
npm run check:integrations

# 2. 修改 src/client/** 后重新打包前端 bundle 并校验同步
npm run build:client
npm run check:client

# 3. 运行全量测试套件（默认并发度 1，与 CI 门禁一致）
npm test

# 4. 校验 npm 发布包文件白名单、敏感路径拦截与体积预算
npm run pack:dry
```

跑单个测试文件快速迭代时可直接执行：

```bash
node --test tests/mcp.test.js
```

---

## 4. 四条必须遵守的维护红线（防踩坑必读）

1. **宿主集成单一真源**：修改派工规则、提示词或工作流时，只允许编辑 `integrations/core/` 与 `integrations/adapters/`，然后运行 `npm run build:integrations`。**严禁直接手改 `integrations/targets/**`**，也不要在仓库根目录重建旧版 `codex/` 或 `antigravity/` 目录（`tests/integrations-layering.test.js` 会逐字节校验）。
2. **前端产物保持同步**：修改 `src/client/**` 中的任何 `.js` / `.jsx` 文件后，必须运行 `npm run build:client` 更新 `lib/client.js`（CI 中的 `npm run check:client` 会拦截未同步产物）。
3. **安装器模板哈希铁律（极易踩坑）**：在本地打 `test` / `preview` 候选测试包反复安装验证时，**严禁**向 `src/codex/installer.js` 或 `src/antigravity/installer.js` 的已知发布模板列表中追加临时测试包哈希！本机连续覆盖安装测试包直接依赖 `$DSH_HOME/data/dsh-delegate/*-ownership` 自动记录的所有权摘要即可无损刷新；只有**正式公开发布**的版本才允许在下一版升级时登记正式版模板哈希。
4. **按 2.0 工作区契约开发**　默认 `isolated` 模式要求 `danger-full-access`，以独立 Store 保存基线与候选，槽位执行后由宿主审查，签收时三方合并。`shared` 在源仓独占执行，兼容 `workspace-write`。禁止自动提权、静默切换模式或恢复旧版 detached worktree 补丁同步。详见[架构决策](docs/worktree-and-sandbox.md)。

---

## 5. 本地打包进 DSH 真机联调

制作带版本号的测试包时，按[候选包构建说明](docs/candidate-builds.md)从已提交的源码生成独立快照。保留开发分支的正式版基础版本号。

仅需按当前清单版本本地联调时，运行以下命令。

```bash
npm pack
# 生成 dsh-taskbridge-<version>.tgz
```

根据你使用的 DSH 形态选择对应安装方式（**两条路径切勿混用**）：

- **方式 A：DSH Desktop（推荐日常联调）**
  1. 打开 DSH Desktop → **Plugins → Add plugin**（若已安装也可在插件管理页更新本地包），选择刚生成的 `.tgz` 安装并确保插件处于启用状态；
  2. 进入 **Plugins → Installed plugins → dsh-taskbridge**，在对应宿主集成页签点击「安装 / 更新」将最新技能和 MCP 配置同步到本机 Codex 或 Antigravity，重开宿主对话即可实测。
  > 注意：Desktop 的正式 profile 受应用自身保护，请勿在命令行用 `dsh plugin` 或 `npm`/`pnpm` 直接修改 Desktop 的保留 profile。

- **方式 B：DSH CLI 一次性隔离 Profile（适合干净环境回归）**
  使用独立的临时 `DSH_HOME` 和测试 profile，零污染验证安装、启停与卸载：
  ```bash
  dsh plugin --profile taskbridge-dev add ./dsh-taskbridge-1.9.7.tgz
  dsh --profile taskbridge-dev
  ```

---

## 6. 仓库卫生与 Pull Request 规范

- **锁文件与根目录整洁**：仅维护 `package-lock.json`（请勿提交 `pnpm-lock.yaml` 或 `yarn.lock`）；请勿在仓库根目录遗留 `.probe-*` 临时探针、`.log` 日志或个人交接草稿。
- **隐私与本机路径脱敏**：任何源码、文档与测试夹具中严禁出现真实 API 密钥、Token 或个人机器绝对用户路径（如 `C:\Users\<name>\...`），`tests/package.test.js` 会对发布清单做强制正则扫描。
- **版本发布与基准跑分说明**：
  - 日常功能迭代、UI 优化、Bug 修复与新宿主适配（如 `2.0` Claude Code 支持）只需在 PR 中确保 `check:integrations`、`check:client`、`npm test` 与 `pack:dry` 全绿，不要在功能 PR 中自行修改 `package.json` 发布版本号。
  - 若改动涉及 `integrations/core/` 核心提示词、拆包策略或等待机制，可直接使用仓库自带的 [`benchmarks/`](benchmarks/README.md) 跑单题或全套 7 题黑盒端到端基准自测（支持 `TB_BENCH_ROOT` / `TB_BENCH_ARCHIVE_ROOT` / `CODEX_HOME` 自定义路径；本地生成的 `runs/` 与 `baselines/` 已被 `.gitignore` 忽略，不会污染 `git status`）：
    ```bash
    node benchmarks/bench.mjs list
    node benchmarks/bench.mjs init --tasks S1
    ```
