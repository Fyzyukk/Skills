---
name: mi455-gemm-optimization
description: 在 AMD gfx1250 / CDNA 5（MI450 系列、MI455X）上编写、移植、检查或优化 HIP / OPUS GEMM。适合从 gfx950 迁移、Wave32 分工、WMMA / MX scale 布局、TDM 与 ASYNC、LDS bank、跨 wave 同步、寄存器与驻留、Roofline、普通 GEMM、Grouped GEMM、Cluster / Persistent、IOD-aware 放置与读址验证及机器码分析。只做离线推导时不需要 GPU。
---

# gfx1250 GEMM：从一次正确的搬运开始

先分清任务：解释架构、审查源代码、算预算、分析已有文件可以离线完成。若要启动优化任务，先读仓库 `AGENTS.md` 和 `pi-kernel-loop` 的 intake；未取得针对具体版本、设备和预算的批准不构建、不跑 GPU、不启动子进程代理。所有脚本路径相对**本 Skill 目录**。工具用 Python 3 标准库，读二进制另需匹配目标的 LLVM。

**先确认目标。** `gfx1250` 是编译目标，不能据此确定 SKU、分区或频率。若是 `gfx950`，切回 `mi355-gemm-optimization`；比较时分两次查询。`kernel-wiki` 必须显式传 `--arch gfx1250`。不要把这里的文档峰值说成机器实测值。

## 从哪里开始

| 任务 | 读什么 | 需要交付什么 |
|---|---|---|
| 从 MI355X 搬代码 | [01 硬件差异](references/01-hardware-model.md) | 列出失效的 wave、寄存器、同步和访存假设 |
| 定 shape / tile | [02 预算与驻留](references/02-budget.md) | 分开算整卡 Roofline、每阶段字节和每 WGP 的资源上界 |
| 结果错位、想换精度 | [03 WMMA 与 lane](references/03-wmma-layout.md) | A/B/C/D 与 scale 各自的坐标、寄存器、尾部检查 |
| 安排 K 循环 | [04 TDM 与流水线](references/04-pipeline.md) | 每个槽位的 producer、ready、consumer、release 时序 |
| DS 慢、布局要变 | [05 LDS 与 bank](references/05-lds.md) | 同一条指令的实际 lane 地址、padding、寄存器代价 |
| 移植接口、Grouped GEMM / MoE | [06 实现检查单](references/06-opus-grouped.md) | 精确到 kid、物理 stride、分组边界和验证集合 |
| 性能不达标 | [07 优化循环](references/07-optimization-loop.md) | 可证伪的假设、单变量改动、独立验证、[记录](templates/iteration_log.md) |
| 查出处 | [08 证据索引](references/08-sources.md) | 说明是 ISA、白皮书、产品示例、推导还是待测 |
| 写普通 OPUS GEMM | [09 Dense GEMM](references/09-opus-dense-gemm.md) | 从预排、输出坐标和单槽 K 循环到写回，先建立正确基线 |
| 决定哪些 WG 合作、启动多少组 | [10 Cluster 与 Persistent](references/10-cluster-persistent.md) | 区分驻留上限、组播方向和静态遍历步长，检查尾轮、Split-K 覆盖与归约范围 |
| MI450 静态 B 跨域读 | [11 IOD-aware](references/11-iod-aware.md) | 先核实物理条件，再配套 pack、Cluster remap、TDM 读址和逻辑列 |
| 验收 IOD 方案 | [12 IOD 验证](references/12-iod-validation.md) | 分别验证字节和输出、实际本地性、无插桩性能及准备成本 |

## 一个可复算的起点

```bash
python3 scripts/gemm_roofline.py shape --m 8192 --n 8192 --k 8192 --dtype fp8 --sku mi455x
python3 scripts/gemm_roofline.py tile --dtype bf16 --bm 128 --bn 128 --bk 64 --tm 2 --tn 4 --stages 2
python3 scripts/gemm_roofline.py resident --threads 256 --vgpr 240 --lds-bytes 27648
python3 scripts/gemm_roofline.py lane --dtype bf16 --lane 19
python3 scripts/gemm_roofline.py bank --stride-bytes 128 --width 16 --group 8
python3 scripts/iod_model.py --n 12288 --k 8192 --u 1 --rank 0 --half 0 --kt 1 --phi 0
python3 scripts/co_inspect.py path/to/kernel.co --symbol 'gemm' --require-wmma --check-spills
```

第二条是 8 个计算 wave、每阶段 32 KiB 操作数，**不是**测到的最优配置。第三条是另一个独立算例，得到 2 WG/WGP 的资源上界。`--sku mi455x` 是显式采用整卡产品峰值；不传则不猜。`co_inspect.py` 也接受带目标的 LLVM `.s` 和 `llvm-objdump -d` 文本。要分析已有 ATT CSV，见 `scripts/att_summary.py --help`；计数器、抓取约束和计时见同仓 `mi455-profiling`。

## 必须停下来核对的地方

- `iod_model.py` 只复算图示假设下一个 FP4 B 半块的偏移和分工，不验证物理地址、派发、B-scale 或性能。形状、分区或相位不符时使用完整普通路径。
- 旧的 4 wave、256 线程不能同时保留。Wave32 的 256 线程是 8 个 wave；专职搬运 wave 不分摊输出，却占资源。
- WMMA 消费 VGPR，要求全波 EXEC；TDM 不受 EXEC 裁剪。先证实一个 fragment，再加预取和分工。
- 不能把 `s_wait_tensorcnt 0` 当作 WG 屏障，也不能把 barrier 当作所有访存都完成。写回、scale 和尾阶段都要纳入依赖图。
- 不套用 gfx950 的 MFMA 周期、VGPR+AGPR 公式、TA 速率、32-bank 简化模型或 TCC 指标。查不到、未采集和测得 0 分开记录。
