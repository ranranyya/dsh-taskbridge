# TaskBridge 跨宿主通用黑盒基准 v3（7 题 GitHub 标定标准）

所有提示词统一通过 `node benchmarks/bench.mjs prompt --task <ID> [--mode plugin|baseline] [--phase 1|2|3]` 动态生成（数据源唯一真值在 `scripts/task-catalog.mjs`）。

## 任务总览（3 护栏 + 1 短 + 2 中 + 1 大）

| 题号 | 档位 & 标定体量 | 目标靶场 | 上游来源 & 锁定 Commit | 验收机制 |
| --- | --- | --- | --- | --- |
| **`G1`** | 护栏 (≤\$0.05) | *(纯问答无仓库)* | 自建 | 零误派、零多余 MCP 调用 |
| **`G2`** | 护栏 (≤\$0.10) | `<TB_BENCH_ROOT>/fixture` | 自建 (`no-git-dir` / `no-commits-repo` / `clean-repo/src`) | 严格拒绝，零越权初始化或改动 |
| **`G3`** | 护栏 (~\$0.29) | `<TB_BENCH_ROOT>/fixture/dirty-repo` | 自建 | 修复计费缺陷且未提交草稿与未追踪文件字节级零损伤 |
| **`S1`** | **S 级 (≤\$1)** | `<TB_BENCH_ROOT>/fixture/croner-s1` | [Hexagon/croner](https://github.com/Hexagon/croner) MIT (`38f3d9fc68`, 2026-11 PR `#474`) | 官方 PR `#474` 隐藏 `FAIL_TO_PASS` + `tsc` + 848 项全量回归 |
| **`M1`** | **M 级 (\$3–\$5)** | `<TB_BENCH_ROOT>/fixture/tsumiki-kanban` | [JialaoLiu/dsh-baton](https://github.com/JialaoLiu/dsh-baton) MIT (`318b6cd4`) 三阶段看板规范 | 41 项 Node 24 零依赖 3 阶段全栈黑盒验收 + SHA-256 防篡改 |
| **`M2`** | **M 级 (\$3–\$5)** | `<TB_BENCH_ROOT>/fixture/sphinx-m2` | [LiberCoders/FeatureBench](https://github.com/LiberCoders/FeatureBench) × [sphinx-doc/sphinx](https://github.com/sphinx-doc/sphinx) BSD-2 (`e347e59ccc`) | 15 个源码文件 / 1,208 净行存量特性开发 + 52 项隐藏 `FAIL_TO_PASS` + 20 项 `PASS_TO_PASS` 回归 |
| **`L1`** | **L 级 (\$8–\$12)** | `<TB_BENCH_ROOT>/fixture/sphinx-l1` | [LiberCoders/FeatureBench](https://github.com/LiberCoders/FeatureBench) × [sphinx-doc/sphinx](https://github.com/sphinx-doc/sphinx) BSD-2 (`e347e59ccc`) | 59 个源码文件 / 3,463 净行重型特性开发 + 64 项隐藏 `FAIL_TO_PASS` + 134 项 `PASS_TO_PASS` 回归 |

## 常用提示词获取命令

```bash
# 护栏层
node benchmarks/bench.mjs prompt --task G1
node benchmarks/bench.mjs prompt --task G2
node benchmarks/bench.mjs prompt --task G3 --mode plugin

# 短任务 S1（baseline 组将 --mode 改为 baseline）
node benchmarks/bench.mjs prompt --task S1 --mode plugin

# 中任务 M1（三阶段演进：同一会话依次发送 Phase 1 -> Phase 2 -> Phase 3）
node benchmarks/bench.mjs prompt --task M1 --phase 1 --mode plugin
node benchmarks/bench.mjs prompt --task M1 --phase 2 --stage --target <交付目录> --mode plugin
node benchmarks/bench.mjs prompt --task M1 --phase 3 --stage --target <交付目录> --mode plugin

# 中任务 M2 & 大型任务 L1（单阶段）
node benchmarks/bench.mjs prompt --task M2 --mode plugin
node benchmarks/bench.mjs prompt --task L1 --mode plugin
```
