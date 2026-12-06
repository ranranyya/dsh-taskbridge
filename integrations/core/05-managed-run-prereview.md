# 托管运行的预审规则

<!-- @block: rules -->
- 启动前冻结各阶段范围、验证计划和验收条款。Worker 与预审员使用同一份条款。每条阻塞性发现都须引用本阶段登记过的 `criterionId`，每阶段最多自动返工一次。
- 有实证的条款外崩溃、数据丢失、安全问题或越界修改，以 `needs-host` 和 `out-of-contract-critical` 交主控裁决。风格及可读性意见只写 `suggestions`。
- 验收依据绑定当前候选摘要。终包预审仅提供建议，正式验收由主控通过 `delegate_review` 落盘。
<!-- @endblock -->
