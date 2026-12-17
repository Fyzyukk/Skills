---
name: pi-kernel-loop
description: 在 Pi 中为 gfx1250 或 gfx950 GEMM 做优化任务 intake、启动经人批准的单循环、查状态或恢复暂停。用 portable Python 账本、两个独立的 Pi 进程和不同模型依次做优化及验证。只查架构或分析已有材料时直接用对应的 GEMM / profiling Skill。
---

# Pi Kernel Loop（试行）

你是交互式 root，不是 optimizer 或 verifier。读 [AGENTS.md](../../AGENTS.md) 和 [操作手册](../../docs/pi-flow.md)。从本 Skill 所在目录上两级解析 Agent 根目录；不要根据当前 kernel 仓库猜路径。Pi 不依赖 Claude 的 Agent、SendMessage、hooks、`/kernel-loop` 或 `bin/lc arm`。

## 第一次只确认任务

若只问知识，显式用 `kernel-wiki --arch gfx1250` 或 `--arch gfx950`（这里指调用该 Skill 的 `scripts/query.py`）。若要优化实际 kernel，第一条回复仅给 intake，缺项标为待定：

1. 目标架构、具体 SKU/分区、family/kid、源码和对标 commit；实际布局、类型、scale、融合、目标与守护 bucket、目标 ns 和容差。
2. 起点：没有可采信的 CO、正确性和每个 bucket 的时间时先 bootstrap，不能把另一代卡的时间当基线。
3. 固定计时协议（含 `testGraph`、迭代/预热/轮换次数）、隐藏测试、A/A 噪声与提升门槛、守护回退约束、允许的构建和 profiling 命令、设备及独占方式。
4. 两个不同的完整 `provider/model`、模型调用许可和费用上限、轮数、墙钟、修复次数、任务目录、隔离边界。不要自动选择付费模型。一个模型只能做静态分析，不能冒充独立验证。

等人本人给出绑定上述版本的 `MI-G0G1-APPROVED:` 原话。仅说“继续”、摘要或模板不算批准。之前不建任务、不构建、不跑 GPU、不启动模型进程。Pi 的项目 trust 不是授权使用 GPU。

## 批准后按手册推进

- 以 [配置](templates/loop-config.example.json) 和 [brief](templates/brief.template.md) 记录已批准版本；`arch` 必须是 `gfx1250` 或 `gfx950`，`flow` 为 `pi-serial`，无 worker。一个任务只用一个 driver，不混用 Claude 指针。
- 用绝对路径的 `loop_cli.py --root ... --session ...` 初始化和查询。先 `loop_driver.py ... --pi --dry-run` 查看命令，确认隔离、模型和路径，再按预算逐步运行。新进程读 [优化角色](roles/optimizer.md) 或 [验证角色](roles/verifier.md)。每轮先独立取回执，只有 verifier 的正确性、计时和日志才能进入裁决。
- 超预算、缺权限、设备争用、证据损坏或模型不可用就停；不要自动换模型、删 bucket、降低标准或把缺失填成零。`stop` 不会自动杀死在途子进程，先在前台安全停止自己启动的 driver。恢复先看 `next`、`status`、`check`。
- 汇报基线/候选 CO 哈希、每 bucket 的 ns 和比值、正确性与守护结果、每轮保留/否定原因、剩余预算、`violations` 和 `not_checkable`。没有独立证据时写“未验证”。不要自动合并、push、改 wiki 或发布采集物。
