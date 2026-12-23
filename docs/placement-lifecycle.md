# 2.0 工作区、验收与恢复

本文记录 2.0 的执行决策。主规范见 [SPEC](./SPEC.md)，逐项验收见 [ACCEPTANCE](./ACCEPTANCE.md)。[旧版取舍](./worktree-and-sandbox.md)保留了放弃 detached worktree 回写的原因。

## 任务怎样交付

```mermaid
flowchart TD
    A[授权的 Git 根目录] --> P{预检与权限}
    P -->|条件不满足| X[拒绝并说明原因]
    P -->|isolated| S[租用槽位并保存基线 B]
    P -->|shared| D{组合预检发现已有改动}
    D -->|是| H[返回未提交并等待宿主确认]
    H -->|显式提交| L[独占源仓]
    D -->|否| L
    S --> W[Worker 在槽位执行]
    L --> E[Worker 在源仓执行]
    W --> V{检查并收集交付证据}
    E --> V
    V -->|失败或取消| F[记录终态并检查执行器是否停稳]
    V -->|需要宿主复验| U[awaiting-host-verification]
    U -->|未通过| F
    U -->|通过| R[awaiting-host-review]
    V -->|材料齐全且检查通过| R
    R -->|退回| C[保存意见并按任务 ID 续接]
    R -->|共享模式签收| J[持久化审查结论]
    R -->|隔离模式签收| M[进入三方合并]
```

图中包含任务阶段和宿主操作。`state`、`hostAcceptance`、`promotion`、`reviewPersistence` 分别表示任务状态、审查决定、写回结果及决定的保存状态。界面和宿主应分别读取，不能用一个字段推断其余字段。

- 同一授权根可提供多个隔离槽位。槽位占用租约覆盖执行、未确认停稳和待宿主复验阶段，路径操作锁只覆盖对应操作。
- 统一收尾停稳（P0-01）：执行结束、取消、超时、审核故障、撤权或异常退出均先阻断迟到子代理与后续工具调用，并核实根会话与所有后代代理真正停稳后才允许封存、写回、释放租约或接受同节点替代派工。未确认停稳时保留租约与 `stopUnconfirmed: true`，迟到停止确认后幂等释放；重启恢复核对持久化归属与原生实时活动。
- 统一权限与验证：执行策略由单一入口解析为 `restricted`（受限工作区写入）、`auto`（DSH 自动审查，共享模式默认）或 `full`（完全权限：隔离模式默认启用，共享模式仅在 `runtime-policy.json` 对该项目显式授信后启用并可随时撤销）。`verificationConclusion` 统一归纳为五态（通过 / 失败 / 环境阻断 / 部分验证通过宿主确认例外 / 未验证），必过登记计划不可被非阻塞例外豁免。
- 隔离交付用任务 ID 定位 Store 中的基线 B 和封存提交 T；`delegate_result({ taskId, view: "auto" })` 自动按任务冻结模式选择交付视图。验证结果要绑定候选摘要与原计划。原槽位可被复用，不能以当前目录代替历史材料。
- 独立目录不提供操作系统级限制。完全权限 Worker 仍可能越界，需检查越界记录。共享模式由 `SharedPlacement` 独占源仓并记录基线与 `diff.attribution`（区分既有改动与重叠改动），退回审查不会撤销已有编辑。

## 隔离模式签收

```mermaid
flowchart TD
    A[核对候选 T 与审查意图] --> B{有已生效的同一事务}
    B -->|有| J[补记同一签收]
    B -->|无| M[合并 B、当前源仓 O 与 T]
    M -->|三方冲突| C[固定 O 并返回可续接冲突]
    M -->|落盘碰撞| D[先处理源仓碰撞再重试]
    M -->|可合并| V[按原计划和当前授权处理漂移复验]
    V -->|未通过| N[禁止写回]
    V -->|通过或无需复验| P[备份并核对写前指纹]
    P -->|发现并发保存| N
    P -->|一致| W[写回并实测指纹]
    W -->|失败| R{能否安全恢复}
    R -->|能| K[恢复并报告失败]
    R -->|不能| Q[needs-attention 保留现场]
    W -->|applied| J
    J -->|未确认| T[保留事务并重试原决定]
    J -->|saved 且 durable| G[确认签收]
```

隔离模式只写源工作树，不自动暂存或提交。签收成功须同时满足 `promotion.applied === true`、`reviewPersistence.state === "saved"`、`reviewPersistence.durable === true`。共享模式只要求签收决定持久化。

## 维护时从哪里开始

| 变更范围 | 代码入口 | 首选回归 |
|---|---|---|
| 模式、续接和权限上限 | `src/jobs/engine.js`、`src/config/settings.js` | `tests/placement-engine-gates.test.js` |
| 租约、Store 归属和保留期 | `src/workspace/placement/slots.js`、`carry-and-env.js` | `tests/placement-test3.test.js` |
| 封存与候选摘要 | `src/workspace/placement/tree-snapshot.js`、`isolated.js` | `tests/placement-test2.test.js` |
| 合并、备份和恢复 | `src/workspace/placement/promote.js` | `tests/placement-promote.test.js` |
| 多轮终审与重启 | `src/jobs/engine.js`、`history.js`、`execution-control.js` | `tests/placement-m2-managed-run-and-recovery.test.js` |

旧托管运行只读。普通冲突续接需要核对父任务及越界记录。只有 `resumable: true` 可直接走冲突续接。清理记录时再次核对磁盘事务，保留未决写回和无法解释的备份。
