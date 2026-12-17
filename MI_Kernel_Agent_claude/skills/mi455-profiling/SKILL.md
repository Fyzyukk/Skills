---
name: mi455-profiling
description: 分析 MI455X / MI450 系列 gfx1250 GEMM 的 ATT、rocprofv3 PMC、带宽、延迟、派发与 IOD 本地性。将 MI300/MI355 的诊断方法迁移到 Wave32、WGP、WMMA 和 TDM，核实候选计数器、测量口径和独立 A/B 验收；不自动启动采集。
---

# gfx1250：先证明量到的是目标 kernel

1. 确认精确 target、SKU/分区、设备映射、kid、dispatch、代码与 binary 哈希、工作量和版本。`gfx950` 改用 `mi355-profiling`。严禁沿用 MI300 的事件公式。
2. 读 [带宽迁移](references/bandwidth-migration.md) 选择**一条**数据路径，列两种机制和最小区分实验；查 [事件口径](references/counters.md)，先验证定义、实例维度和采集兼容性。
3. 按 [采样和验收](references/measurement.md) 分开 correctness、ATT、PMC 和无插桩计时。只看已有材料时无需 GPU。启动任务先做 `pi-kernel-loop` intake，未授权设备与预算时不运行采集或测试。
4. 问题、事实、推断、未决项分开输出：报每个 bucket 的基线/候选时间、波动、资源、可比性与反证。缺一个必要分母就不给占用率或带宽百分比。

MI450 IOD 任务另读 [12 IOD 验证](../mi455-gemm-optimization/references/12-iod-validation.md)。按普通版、配对 pack/reader、再加 remap 做同形状对照。数值正确不证明物理本地性；不能用总 DRAM 请求、L2 命中率或 CPU 模型代替同口径 local / remote 请求数。缺少分类依据时只报可核实的项目。

## 离线工具

路径相对本 Skill。`pmc_plan.py` 只读单设备 `rocprofv3-avail -d DEVICE list --pmc` 存档，**不会**执行 GPU 命令或生成伪读数。第二条读取同一 dispatch 的已核对、归一化 JSON，格式见 [事件口径](references/counters.md)。

```bash
python3 scripts/pmc_plan.py pmc.txt --group wait
python3 scripts/pmc_plan.py pmc.txt --group traffic --values values.json --json
```

在同仓 `mi455-gemm-optimization` 目录下用 `python3 scripts/att_summary.py stats.csv --arch gfx1250 --json` 对**已解码、单次 dispatch** 的逐指令 CSV 做分组。没有逐指令数据、解码器不匹配或捕获为空时停止。不要用 gfx950 的 MFMA 周期填 WMMA。

## 来源与范围

见同仓 `mi455-gemm-optimization/references/08-sources.md` 中的两份报告、W5 和 I5。事件名来自报告 §05 所列的 gfx1250 工具目录，不承诺不同版本同名同义。这里只提供方法、离线检查和采集示例，不是上游私有的 `mi450-*` 采集工具、GPU 锁、时钟控制或性能证明。
