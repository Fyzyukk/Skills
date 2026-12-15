# 迭代日志:<kernel family> / <分支>

## 表头(P0 填一次)

| 项 | 值 |
|---|---|
| dtype / scale 格式 | |
| 布局(NT/NN/TT/TN) | |
| B 是否 preshuffle | |
| 目标 shape 集合 | |
| 守护 shape 集合 | 长 K 大 shape / 短 K 大 shape / tiles < CU / 不对齐 / 每种布局各一 |
| 对标基线(后端、kernel 名) | |
| GPU(型号、HIP 设备号) | |
| 满载 SCLK(最慢 XCD) | |
| A/A 噪声 ε | |
| 形态与 tile(P1) | |

## 设计表(P2,每个 tile 一行;每 wave 每 K tile)

| tile | MFMA | copy(LDS-DMA) | DS read | barrier | `vmcnt` | VALU | LDS 字节 | 寄存器 |
|---|---:|---:|---:|---:|---|---:|---:|---:|
| | | | | | | | | |

## 基线

| shape | us | TFLOPS | SCLK×busy | kernel |
|---|---:|---:|---:|---|
| | | | | |

两点拟合:`t_K = ` us,`f = ` us(`f / t_K = `)

## 迭代

每轮一行。无效的也记。

| # | 日期 | 阶段(A–F) | 假设(损失多少、改什么) | 上界 | 改动(commit) | G1 | G2 | 主循环构成的变化 | pipe busy / `t_K` / `f` / LDS 冲突 | 目标 shape Δ | 守护 shape 最差 Δ | 判定 | 备注 |
|---:|---|---|---|---:|---|---|---|---|---|---:|---:|---|---|
| 1 | | | | | | | | | | | | 保留 / 撤回 | |

## 试过无效(单列出来,写进代码注释或 commit message)

| 做法 | 量到的结果 | 为什么认为无效 |
|---|---|---|
| | | |

## 停止时的状态

| 部件 | 指标 | 最终值 | 参考水平 | 差距的解释 |
|---|---|---|---|---|
| 派发 | occupancy / padding | | | |
| 主循环 | SCLK×busy、pipe busy | | | |
| scale | 主循环 VALU / K tile | | | |
| 固定开销 | `f / t_K` | | 4–5 | |
| 回写 | store 条数、`nt` | | | |
| LDS | `SQ_LDS_BANK_CONFLICT` | | TN 基线 | |
| 寄存器 | spill、`vgpr_count` | | 0 / ≤ 512 | |

停止原因:
