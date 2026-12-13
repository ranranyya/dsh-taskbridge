# 为什么 1.9.6 弃用 Git Worktree 隔离及 DSH 原生沙箱限制说明

> **给协作者与贡献者的架构备忘（ADR）**：在 DSH 底层原生沙箱解决下述兼容性问题之前，**请勿将执行引擎改回 `git worktree --detach` + 散装补丁同步（`sync-source`）方案**。2.0 采用下节的独立 Store 与槽位方案。文末 5.2 保留 1.9.6 当时的备选设计，供历史对照。

## 2.0 执行决策

两种模式均要求授权目录为至少有一次提交的 Git 检出根目录，可在全局或项目设置中选择。默认 `isolated` 需要 `danger-full-access`，支持的脏仓可以直接派工。插件在独立 Store 中保存快照，Worker 在可复用的槽位内执行。执行期间插件不改写源仓工作树及 Git 元数据。完全权限 Worker 仍可能越界，独立目录不提供操作系统级限制。

按任务 ID 审查封存差量，禁止将已复用槽位当成候选。签收时三方合并写入源工作树，不暂存、不提交。仅在 `promotion.applied === true`、`reviewPersistence.state === "saved"` 和 `reviewPersistence.durable === true` 同时成立时报告成功。仅 `resumable: true` 的冲突可续接。遇到 `needs-attention` 保留现场，已写回但未确认落盘时重试同一签收。

`shared` 在源仓串行直改，适用于 `workspace-write`。组合预检遇到脏仓会返回 `submitted: false`，确认后再显式提交。该模式签收只记录结论。

独立裸仓和槽位通过 alternates 读取源仓对象。主仓不创建额外 worktree、分支或提交。下文记录旧方案的取舍。

---

## 1. 背景与架构演进

在 `1.9.5` 及更早版本（直至 `1.9.6` 开发中期的封存快照 [`archive-1.9.6-worktree-20261202`](https://github.com/ranranyya/dsh-taskbridge/tree/archive-1.9.6-worktree-20261202)）中，TaskBridge 默认采用 **Git Worktree 隔离树 + 验收后补丁回写**模式：
- 派工时通过 `git worktree add --detach <pinned-commit>` 在插件托管目录下创建独立工作树；
- Worker 在 `workspace-write` 沙箱中修改独立工作树；
- 宿主终审 `accepted` 后，再通过补丁与未跟踪文件同步器将变更写回用户的源仓库。

在基于 `croner`、`Sphinx` 与全栈多阶段项目的真实端到端工程压测中，这套机制暴露出**两层叠加的系统性阻碍**：一层来自 `git worktree` 与受限目录沙箱/项目依赖的天然冲突，另一层来自 DSH Windows 原生 `workspace-write` 沙箱对标准构建和测试工具链的底层拦截。

因此，`1.9.6` 正式版全面切换为**原 Git 仓库串行直改（`isolation: "shared"` + 同仓排他锁 + 跨仓并行）+ Worker 默认完整执行权限（`danger-full-access`，支持全局与按项目三态覆盖，退出自动恢复 `workspace-write`）**。切换后双端 7 题真仓基准测试通过率与宿主账单节省率（`65%–75%`）均达到最佳水平。

---

## 2. 第一层阻碍：`git worktree` 与沙箱边界及构建环境的冲突

1. **链接工作树的 `.git` 元数据位于沙箱根目录之外**
   `git worktree add` 生成的独立工作树中，根目录下的 `.git` 并非目录，而是一个指向主仓库内部 `.git/worktrees/<id>` 的指针文件（`gitdir: <source-repo>/.git/worktrees/<id>`）。当受限沙箱仅放行当前工作树目录的写入权限时，任何需要写 Git 索引、锁文件或引用的命令都会跨出当前工作树边界而受阻。
2. **独立工作树缺失未跟踪的工具链与本地依赖**
   真实工程的 `node_modules`、Python `.venv`、预编译二进制与本地缓存均为 `.gitignore` 未跟踪目录，`git worktree` 检出后天然缺失这些环境。Worker 要么无法直接运行 `npm test` / `pytest` / `tsc`，要么被迫在临时工作树中重复拉取依赖或维护脆弱的目录联接。
3. **散装补丁回写与多阶段状态链复杂度极高**
   在不污染用户分支的前提下维护 detached worktree，需要额外维护 1,600+ 行的工作树生命周期管理（`worktrees.js`）、二进制/重命名/未跟踪文件幂等回写与冲突预检（`sync-source.js`）以及多阶段 `reuseWorktreeFromTaskId` 传递链，同时还会在 DSH 侧栏产生临时工作区条目。

---

## 3. 第二层阻碍：DSH Windows 原生 `workspace-write` 沙箱的四项底层阻塞

即便切回原仓库共享目录（消除第 2 节中的 worktree 依赖缺失问题），只要 Worker 或交付后复验运行在 DSH Windows 原生 `workspace-write` 沙箱（实测基线：Windows `win32/x64`、DSH `0.2.2-rc.5`、内置 Node `24.21.0` 与 Python `3.12.14`/`3.12.15`）下，标准测试套件仍会遭遇以下四项确定性阻塞：

### 阻塞 1：拒绝带 `stdio: 'pipe'` 的子进程创建（`spawn EPERM` / errno `-4048`）

在 Windows `workspace-write` 沙箱内，受控变量探针显示：

| 子进程调用方式 | 沙箱内表现 |
| --- | :---: |
| `spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'inherit' })` | 正常退出 `0` |
| `spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })` | 正常退出 `0` |
| `spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: ['ignore', 'pipe', 'pipe'] })` | `Error: spawn EPERM` (`-4048`) |
| `spawnSync(process.execPath, ['-v'])` / `execFileSync('git', ['--version'])` | `Error: spawn EPERM` |

- **影响面**：Node.js 24 原生 `node --test` 默认通过管道派生子进程加载每一个测试文件；绝大多数 Web/CLI 集成测试也需要通过 `pipe` 捕获被测子进程输出，导致 `npm test` 在启动阶段即报 `spawn EPERM`。
- **最小复现（在 DSH Windows `workspace-write` 沙箱内执行）**：
  ```powershell
  node -e "const cp = require('node:child_process'); const r = cp.spawnSync(process.execPath, ['-e', 'console.log(42)'], { encoding: 'utf8' }); if (r.error || r.status !== 0 || r.stdout.trim() !== '42') { console.error(r.error || r); process.exit(1); } console.log('PIPE_SPAWN_OK');"
  ```

### 阻塞 2：CPython 3.12+ `mode=0o700` 受保护 DACL 剥离沙箱 SID，触发 `pytest` `WinError 5`

- **机理**：从 CPython `3.12.4` 起，Windows 上的 `os.mkdir(path, mode=0o700)` 与 `tempfile.mkdtemp()` 会向 `CreateDirectoryW` 显式传入带 `SE_DACL_PROTECTED` 的自定义 DACL（仅授予 `SYSTEM`、`Administrators` 与 `OWNER RIGHTS`，阻断父目录 ACE 继承）。这会直接剥离 DSH 沙箱挂在工作区根目录上的受限令牌 SID（`S-1-4-*:(OI)(CI)(W,D,DC)`）。
- **现象**：`pytest` 创建 `.pytest_cache` 或 `tmp_path`（`0o700`）后，**同一进程紧接着调用 `os.scandir` 立即抛出 `PermissionError: [WinError 5] 拒绝访问`**；当临时根目录不可写时，`tempfile.gettempdir()` 还会回退到仓库工作目录产生大量探针残留。
- **最小复现（在 DSH Windows `workspace-write` 沙箱内执行）**：
  ```powershell
  python -c "import os, pathlib, shutil, tempfile; d = tempfile.mkdtemp(prefix='dsh_repro_'); p = pathlib.Path(d) / 'sub700'; p.mkdir(mode=0o700); list(os.scandir(p)); (p / 'a.txt').write_text('ok', encoding='utf-8'); assert (p / 'a.txt').read_text(encoding='utf-8') == 'ok'; shutil.rmtree(d); print('PY312_0700_OK')"
  ```

### 阻塞 3：根目录 `Everyone:(CI)(DENY)(DC)` 与 `0o700` 子目录形成删除死锁

工作区根目录被沙箱挂载 `Everyone:(CI)(DENY)(DC)`（拒绝删除子项）后，若普通父目录内含 `0o700` 受保护子目录（其自身 DACL 不含沙箱受限 SID 的 `DELETE` 权限），父目录的 `FILE_DELETE_CHILD` 与子项自身的 `DELETE` 两条删除路径同时被封死，导致沙箱内 `shutil.rmtree` 报 `WinError 5` 并在仓库内遗留无法自清的孤儿目录。

### 阻塞 4：非系统盘目录偶发前置授权失败 `SetNamedSecurityInfoW failed (Win32 5)`

在部分非系统盘新建的目录上，DSH `sandbox-local` 的 `windows-acl` `grantWrite` 前置授权阶段偶发 `SetNamedSecurityInfoW failed (Win32 5)`，导致命令在启动前即告失败。

---

## 4. `1.9.6` 的现行方案与安全防线

为让真实项目构建与测试套件顺畅闭环，同时守住可审计边界，`1.9.6` 采用以下组合设计：

1. **原 Git 仓库串行直改 + 跨仓并行**：任务直接在授权的 Git 检出根目录执行（保留项目原生 DSH 工作区名称），同一仓库根通过进程内互斥锁严格排队串行，不同检出目录之间正常并行；若你需要单机同时跑两个同项目任务，直接新建第二个独立 `git clone` 即可。
2. **脏仓显式确认**：`delegate_submit({ autoPreflight: true })` 遇到未提交改动不会盲目开跑，而是先返回 `submitted: false` 与改动路径清单，由宿主核实安全后再显式提交。
3. **默认完全权限 + 按项目三态覆盖 + 退出自动复原**：新任务默认使用 `danger-full-access`（运行期强制校验已挂载原生 `ask` 审批桥，任务结束或异常中止时自动恢复为 `workspace-write`），同时在 DSH 设置页保留「全局切换」与「按 Git 根目录三态覆盖（继承 / 工作区写入 / 完全权限）」。
4. **候选快照防漂移与测试真实性校验**：通过固定起始 commit 基线对比（`captureBaseline` / `captureDiff`）、敏感路径字面量排除、`verificationPlan` 与候选内容 SHA-256 摘要校验，确保宿主签收的代码与测试证据严格对应。

详见 [共享工作区契约](./workspace-contract.md) 与 [Worker 会话权限](./worker-permissions.md)。

---

## 5. 历史封存位置与 `2.0+` 隔离模式重启准则

### 5.1 查阅 `1.9.6` 退役前的完整 `worktree` 实现

完整的隔离工作树与回写实现已封存在本仓库的只读 Git 标签 [`archive-1.9.6-worktree-20261202`](https://github.com/ranranyya/dsh-taskbridge/tree/archive-1.9.6-worktree-20261202)（提交 `828dbf5`）中，核心模块包括：
- `src/workspace/worktrees.js`（833 行）：detached Git worktree 创建、所有权标记、路径逃逸防护与孤儿清理；
- `src/workspace/sync-source.js`（839 行）：worktree → source 补丁回写、重命名/二进制/未跟踪文件同步与冲突预检；
- `tests/source-sync.test.js` 等配套隔离与同步测试套件。

克隆本仓库并拉取标签后即可随时对照：

```bash
git fetch origin tag archive-1.9.6-worktree-20261202
git show archive-1.9.6-worktree-20261202:src/workspace/worktrees.js
```

### 5.2 历史备选方案（已由本文开头的 2.0 执行决策取代）

若后续版本（如 `2.0+`）考虑重新引入同仓并行隔离，须满足以下前提与设计转型：
1. **上游前置条件**：DSH 原生沙箱已修复管道子进程（`stdio: 'pipe'`）、CPython `0o700` 受限令牌兼容及跨链接工作树 `.git` 元数据访问，或仅在显式授权的适当权限模式下运行；
2. **定位改为可选 Opt-in**：保持「原仓直改（`shared`）」作为最轻量、零环境缺失的默认模式，仅在用户明确需要同仓多任务并发时按需开启隔离模式；
3. **用标准 Git 分支工作流替代散装补丁同步**：采用**命名临时/特性分支 + 任务完成提交到该分支 + 宿主审查后通过标准 `git merge` / PR 合入**，不再维护脆弱的 detached worktree 文件级补丁搬运器。
