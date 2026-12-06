# 跨代产品基准评审报告模板（能力 × 效率 × 经济性）

> 本模板用于归档每一代产品的黑盒基准对比结论；核心数据表格可直接由 `node scripts/compare-generations.mjs` 自动生成后贴入。

## 1. 评测批次与环境信息

| 字段 | 说明 |
| --- | --- |
| **评测批次 / 日期** | `YYYY-MM-DD` |
| **对比代际列表** | 例如：`baseline-no-plugin` vs `v1.8.1` vs `v1.9.0` vs `v2.0.0` |
| **主控强模型（严格统一）** | `<exact model name>` |
| **DSH 底层执行模型（如适用）** | `<provider / model>` |
| **Antigravity 客户端版本** | `<version>` |
| **靶场版本 / Fixture Commit** | `generational-outcome-v2` / `G1..L1` |
| **Token 计量口径** | 纯 Token 量优先（`config/pricing.json`，`metricBasis: token-volume-first`），区分主控旗舰模型与辅助/廉价子智能体的未缓存输入、缓存读取与输出 Token，不假设美元计费单价 |

## 2. 跨代综合排行榜（由 `compare-generations.mjs` 生成）

<!-- 粘贴 compare-generations.mjs 输出的“1. 跨代综合排行榜”与“3. 代际演进判定” -->

## 3. 核心结论摘要

- **能力（Capability）**：新一代产品在公开 + 隐藏验收测试上的通过率与平均能力分是否保持或提升？有无安全护栏回归（`G1` / `G2` / `G3`）？
- **效率（Efficiency）**：端到端耗时、主控强模型唤醒步数、人工介入次数是否显著降低？
- **经济性（Economics · 纯 Token 量）**：相比无插件直做基线与上一代产品，主控强模型总 Token 省流率与未缓存有效 Token 省流率净变化如何？辅助子智能体 Token 占比是否合理？

## 4. 异常波动与可选白盒诊断附录（仅出现退化时填写）

> 只有当黑盒结果指标出现 `🟡 Warning` 或 `🔴 Blocker` 时，才按需下钻到具体版本的内部实现（如 `delegate_metrics`、子智能体日志、提示词差异）定位根因。

| 异常任务 | 黑盒退化表现 | 下钻定位到的根因 | 修复计划 |
| --- | --- | --- | --- |
| | | | |
