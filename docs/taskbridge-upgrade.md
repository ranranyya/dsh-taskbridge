# 从 DSH Delegate／TaskDispatch 升级到 DSH TaskBridge

> test16 移除了侧栏父目录收纳与设置页手工配置导入导出（旧导出文本不再有粘贴入口，回退前请先备份 `<DSH_HOME>/data/dsh-delegate/settings.json`）。升级不会重置总开关、提供方、旧预设或已有项目例外；日常可在「执行设置 → 项目设置（高级）」按已知项目单独配置工作区模式、初始化命令和携带文件，旧项目已有的 `workspace-write` 与并发限制自动保留。已有 `TaskBridge · 派工` 父登记不会被自动删除或认领，如需移除请通过 DSH 原生工作区管理处理。
>
> test15 升级前请先结束旧托管链、备份设置。旧链只读。自建模型请在 DSH 配置后重新选用，并刷新三宿主集成，重载 MCP。旧版遗留的预审脚本不再由插件调用，用户编辑过的文件保留。

## 从 1.9.8 或旧 2.0 测试版升级到 2.0 原生审批版

日常设置已取消全局和项目级「完全权限 / 工作区写入」下拉框与单次自动提权开关，改为仅选择执行模型与工作区放置：
- 新任务默认走隔离工作区并启用完全权限（`danger-full-access + never`，由独立槽位、越界哨兵与三方并入审查保护源仓）；共享模式（原地直改）默认由 DSH 原生实验组件 Auto Review（`auto + never`）逐次审查工具调用，也可在「项目设置（高级）」对完全信任的共享项目按需显式开启完全权限并随时撤销。普通权限不再唤醒宿主或触发 Desktop 弹窗。
- 已配置 `workspace-write` 限制的老项目默认保留该受限沙箱（保存模型、工作区模式、初始化命令或携带文件等设置不会静默放开），且取消了旧版单次自动提权，部分构建命令可能无法继续；如需解除单个项目的旧限制，可在「执行设置 → 项目设置（高级）」选中该项目并通过独立确认入口显式迁移，或使用「恢复全局设置」确认恢复。
- 历史任务记录仍以只读方式展示旧版审批明细；`delegate_permission_decide` 已从常用 MCP 工具目录移除（兼容期内调用返回 `PERMISSION_CHANNEL_RETIRED`，绝不授权），新增低频 `delegate_decision` 用于离线决策待办查询与结案。
- 回退前须先停止新派工、处理或导出 `<DSH_HOME>/data/dsh-delegate/decisions/` 中的未结待办并备份配置，禁止用旧版绕过未结任务继续并入。

## 从 1.9.8 或 2.0 测试版升级到 test6

在「执行设置」检查全局模型、推理强度和工作区模式。旧的项目模型字段保留兼容读取，新任务统一使用当前选择。配置中的 nativeReadApproval 会在重新保存时移除。已核实的普通单文件读取由 TaskBridge 在 DSH 原生审批内自动答复，无法核实的单文件请求拒绝。宿主入口统一移到「宿主集成」。

1. 先核对运行和未决写回，备份设置、任务历史、会话映射、授权和集成配置。使用 Desktop 插件管理页安装本地包。不要手改 Desktop 的依赖目录。
2. 检查模型、总开关和项目权限。1.9.8 的历史任务沿用旧身份。需续接共享会话时显式选共享模式。用户手改的集成文件保留，必要时人工合并。
3. 在所用宿主重载 MCP。出现 `MCP_ENDPOINT_INVALID` 时重启宿主并确认运行版本。原任务结果未确认时先查询任务，切勿重复派发。
4. 回退前处理所有待并入和待补记事务。备份 2.0 数据并用旧包及其升级前备份恢复。1.9.8 无法解释隔离槽位和写回事务。


**1.3.1 起统一使用 DSH TaskBridge，包名为 `dsh-taskbridge`，GitHub 仓库为 `ranranyya/dsh-taskbridge`。** 1.3.0 的旧包名 `dsh-taskdispatch` 只在 GitHub 发布；npm 因其与已有包名过于相似而拒绝注册。此前的 `dsh-delegate` 同样不要与 npm 上他人的包混淆。

## 升级步骤

1. 等待当前任务结束。升级到 1.9.6+ 前，用旧版完成隔离任务的验收与写回，或手动导出工作树内的改动。随后关闭旧插件的本机调用开关。从 `1.9.7` 升级到 `1.9.8`（适配 DSH `0.3.x`）可直接原位更新，原有配置、历史与开关均自动保留。
2. 在 DSH 插件管理中停用并卸载本项目旧 `dsh-delegate` 或 `dsh-taskdispatch` 包。**保留 `<DSH_HOME>/data/dsh-delegate` 数据目录**；DSH 若提供删除数据选项，不要勾选。新旧包不能同时启用。
3. 在“添加插件”中输入 **`dsh-taskbridge`**。中国大陆镜像未同步时改选 npm 官方源。也可安装对应版本的本地包，例如 `dsh-taskbridge-1.9.6.tgz`，或添加本项目固定 Git 提交的自定义索引。不要手动修改 Desktop 保留的 profile。
4. 打开 **DSH TaskBridge** 配置页，核对 API、模型、思考强度和总开关。数据目录与旧版相同；安装前关闭旧开关，避免恢复之前保存的开启状态。
5. 在 **Codex 集成** 中点击“安装 / 更新 TaskBridge 技能”，安装原生技能 `skills/dsh-taskbridge/SKILL.md` 及同目录规则附页并更新 MCP，然后重新加载 Codex。未修改的旧 `agents/dsh-delegate.toml` 与 `agents/dsh-taskbridge.toml` 会在迁移后自动安全移除；用户手动改过的文件原样保留。若同时接入了 **Antigravity**，可在 **Antigravity 集成** 中点击“安装 / 更新 Antigravity 插件”刷新托管插件包、只读等待/控制包装与工作流（已安装且未手动修改的托管文件在 DSH 启动自检时也会原地自动更新）。只需修复连接路径时可使用“仅修复 MCP 配置”。启动自检不会接管其他安装目录。
6. 若添加过旧索引，改用 `https://ranranyya.github.io/dsh-taskbridge/index.json`。

## 保持兼容的技术标识

- 数据与端点：`<DSH_HOME>/data/dsh-delegate`、`runtime-endpoint.json`。
- 环境变量：`DSH_DELEGATE_*`。
- MCP 工具（全套 9 个）：`delegate_status`、`delegate_preflight`、`delegate_submit`、`delegate_wait`、`delegate_question_answer`、`delegate_decision`、`delegate_result`、`delegate_review`、`delegate_cancel`（旧 `delegate_plan` 与 `delegate_permission_decide` 已退役）。
- Codex MCP 条目：`mcp_servers.dsh-delegate`。1.9.0 起 Codex 托管规则改为原生技能 `skills/dsh-taskbridge/SKILL.md` 及同目录附页 `rules-reference-<sha256>.md`（并自动安全退役未修改的旧版 `agents/dsh-taskbridge.toml` / `agents/dsh-delegate.toml`）。
- MCP / 等待 / 控制程序：`bin/dsh-delegate-mcp.js`、`bin/dsh-delegate-wait.js`、`bin/dsh-delegate-control.js`（同时提供 `dsh-taskbridge-*` 同义 bin 入口）。

保留的内部名称不会让安装指向其他 npm 项目。仍存在的旧包入口须证明真实文件、bin 映射及本项目仓库来源。1.3.2 的显式安装/修复也接受本插件目录旁已卸载的 `node_modules/dsh-delegate` 或 `dsh-taskdispatch` 标准入口，前提是原 MCP 配置带托管标记且结构符合插件规则。其他路径、自定义包装器和用户编辑过的智能体文件保留；启动自检不会接管搬家路径。

## 版本差异

1.2.0 完成静默等待中断语义、独立控制通道和既有 Codex 集成升级修复。1.3.0 增加中英文介绍、图标、更名兼容和自定义插件索引。1.3.1 统一为 TaskBridge 并增加 npm 安装渠道。1.3.2 将 Codex 智能体同步更名、新工作区按任务内容命名，并修复旧包卸载后的 MCP 路径迁移；不改变模型选择、等待、审批或审查流程。从 TaskBridge 1.3.1 升到 1.3.2 是同包小版本更新。

更名是包身份迁移，不能称为对旧包的普通原地更新。隔离配置目录中的迁移测试不等于已经在真实 Desktop 完成卸载、安装和重启验收。
### 运行恢复与旧交付复验

每个 TaskBridge 数据目录由一个 DSH 控制器写入。测试或并行运行的控制器需要各自的
DSH 数据目录、Codex 配置目录和 Antigravity 配置目录。

- 用 `dsh-delegate-control pause-run <runId>` 暂停指定运行。保留返回的 `pauseId`，只有
  `stopped: true` 才确认相应 Worker 已停止。用 `resume-run <runId> <pauseId>` 重开该运行。
- 如果提交返回 `submission-unconfirmed`，用 `reconcile <taskId>` 查看已知 Session
  和工作区身份，在 DSH 原生会话里核对是否启动、是否已停止。已有可续接的历史时使用其原任务
  ID 与 SOURCE。核实停机且决定终止不明预约时，用 `retire-unconfirmed <taskId>`，从 stdin
  提交包含 `nativeStopped: true` 和核实依据 `note` 的 JSON。原请求 ID 仍回放原任务。
- 共享交付可用 `reverify <taskId>` 在原会话沙箱内执行验收。从 stdin 提供
  `{"verificationPlan":[{"argv":["node","--test","tests/contract.test.js"],"cwd":"."}]}`。
  检查通过后，终审的 `delegate_review` 必须带回重验回执中的 `candidate`。
  `verificationPlan` 可声明精确的额外文件 `inputs`，以及项目已确认与特定检查无关的
  `unrelatedPaths`。旧托管运行已退役。请重新规划未完成的任务以重新验证各阶段。

