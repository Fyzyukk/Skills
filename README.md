# MI GEMM Skills · Pi

在 Pi 中查 gfx1250 的硬件约束、把 gfx950 的 OPUS GEMM 移到 Wave32，或分析已有的汇编、ATT 和 PMC。**只查资料或算预算不需要 GPU，不会自动开始跑分。**

## 在 Pi 里用

从本仓库根目录或 `MI_Kernel_Agent_claude/` 启动 `pi`，审阅并信任项目资源后即可发现 Skill。已经在该目录运行 Pi 时用 `/reload`。如果在另一个 kernel 工作目录，执行 `pi -e /绝对路径/Skills`，这次运行临时加载本地包，不需要安装或改全局配置。

```text
/skill:mi455-gemm-optimization 把 gfx950 的 256 线程、2×2 wave 的 BF16 GEMM 移到 gfx1250，比较 128/256 线程的 tile 预算
/skill:mi455-gemm-optimization 用 MI450 的普通 OPUS GEMM 说明 IOD-aware 要改哪些地方，只做离线分析
/skill:kernel-wiki 查 gfx1250 的 TDM 双缓冲，为什么 s_wait_tensorcnt 0 不能代替工作组同步？
/skill:mi455-profiling 对照 MI300 带宽报告，解释 gfx1250 的 FETCH_SIZE 与 GL2C_EA_RDREQ_DRAM
/skill:pi-kernel-loop 为 gfx1250 的 MXFP8 GEMM 做任务确认，先不构建、不跑卡
```

| 用途 | 入口 |
|---|---|
| gfx1250 GEMM | [mi455-gemm-optimization](MI_Kernel_Agent_claude/skills/mi455-gemm-optimization/SKILL.md)：架构、预算、WMMA、TDM、同步、LDS、MoE、优化迭代和[出处](MI_Kernel_Agent_claude/skills/mi455-gemm-optimization/references/08-sources.md) |
| gfx1250 性能诊断 | [mi455-profiling](MI_Kernel_Agent_claude/skills/mi455-profiling/SKILL.md)：带宽迁移、ATT/PMC、独立测量 |
| 分架构检索 | [kernel-wiki](MI_Kernel_Agent_claude/skills/kernel-wiki/SKILL.md)：默认仍是 mi355；查新架构请明确 `--arch gfx1250` |
| Pi 优化流程（试行） | [pi-kernel-loop](MI_Kernel_Agent_claude/skills/pi-kernel-loop/SKILL.md) · [启动、恢复和限制](MI_Kernel_Agent_claude/docs/pi-flow.md) |
| 旧目标 | [mi355-gemm-optimization](MI_Kernel_Agent_claude/skills/mi355-gemm-optimization/SKILL.md) · [mi355-profiling](MI_Kernel_Agent_claude/skills/mi355-profiling/SKILL.md) |

Pi 包只列出这六个入口，不加载 Claude Code 的 `/kernel-loop`、hooks 或会话收集工具。`mi355_gemm_optimization_skill` 和 `mi455_gemm_optimization_skill` 都是相对符号链接，分别指向 `MI_Kernel_Agent_claude/skills/` 下的对应 GEMM 目录。Pi 和 Wiki 直接使用内部目录，不需要再加载外部入口。修改任一入口会改到同一份内容；不支持符号链接时，直接使用上表中的实际目录。单独导出时请复制实际目录，而不是只复制链接。

## MI450 普通 GEMM → IOD 阅读顺序

1. [09 普通 OPUS GEMM](MI_Kernel_Agent_claude/skills/mi455-gemm-optimization/references/09-opus-dense-gemm.md)：从预排、K 循环到写回，建立正确基线。
2. [10 Cluster 与 Persistent](MI_Kernel_Agent_claude/skills/mi455-gemm-optimization/references/10-cluster-persistent.md)：区分驻留、分组和任务遍历。
3. [11 IOD-aware](MI_Kernel_Agent_claude/skills/mi455-gemm-optimization/references/11-iod-aware.md)：核实放置前提，再配对调度和读址。
4. [12 IOD 验证](MI_Kernel_Agent_claude/skills/mi455-gemm-optimization/references/12-iod-validation.md)：分别验证数值、实际访存域和无插桩时间。这是条件模型与验收方法，不是已上卡的 IOD kernel。

## 不启动模型的离线复算

在 `Skills/` 目录下运行，使用 Python 3 标准库；二进制分析还需匹配目标的 LLVM。

```bash
s=MI_Kernel_Agent_claude/skills
python3 "$s/kernel-wiki/scripts/query.py" --arch gfx1250 --page '11#3'
python3 "$s/kernel-wiki/scripts/query.py" --arch gfx1250 'symptom: IOD 远端请求占比不降' --top 1
python3 "$s/mi455-gemm-optimization/scripts/iod_model.py" --n 12288 --k 8192 --u 1 --rank 0 --half 0 --kt 1 --phi 0
python3 "$s/kernel-wiki/scripts/query.py" --arch gfx1250 'symptom: TDM 后 s_wait_tensorcnt 等待大' --top 1
python3 "$s/mi455-gemm-optimization/scripts/gemm_roofline.py" resident --threads 256 --vgpr 240 --lds-bytes 27648
python3 "$s/mi455-gemm-optimization/scripts/gemm_roofline.py" lane --dtype bf16 --lane 19
```

`iod_model.py` 示例中，逻辑块 u=1 由 c=4 计算，B 半块偏移 49,152 B。`resident` 算例得到 8 wave/WG、LDS 分配 28 KiB，资源上界 2 WG/WGP；`lane` 显示 lane 19 的 K 为 8..15 和 24..31。以上都是模型推导，不是实测。`gfx1250` 不等于特定 SKU；仅显式选 `--sku mi455x` 才套用整卡产品峰值。

启动实际 kernel 任务前先读 [Agent 约束](MI_Kernel_Agent_claude/AGENTS.md)。Pi 流程由两个不同模型的独立进程串行优化和验证，不提供 OS 隔离或 GPU 独占。采样、付费模型调用和发布各自需要授权。
