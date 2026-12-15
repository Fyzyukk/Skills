# 02 性能核算与 bound 判定

先回答两个问题,再动 kernel:**现在跑到了多少**、**被什么卡住**。本页的公式都可以用 `scripts/gemm_roofline.py` 直接算。

标注约定:**[PDF]** MI300 带宽白皮书;**[代码]** PR 的代码、注释、commit message、CSV;**[模型]** 由 `01-hardware-model.md` 的参数推出来的,用之前要拿 trace / PMC 对一次。

---

## 1. 达到的性能怎么算

### 1.1 时间 → TFLOPS

```
TFLOPS = 2·M·N·K·batch / t
bw(CSV 列) = 2·(M·K + N·K + M·N) / t
```

aiter tuned CSV 的 `tflops`、`bw` 两列就是这两个式子,应能由 `us` 列复算出来。

### 1.2 百分比的分母

```
模型峰值 = 256 CU × 每CU每周期FLOP × SCLK
```

fp8 为 `2.097 PF/GHz`,fp4 为 `4.194 PF/GHz`,bf16 为 `1.049 PF/GHz`(MFMA 周期 32 / 16 / 16,出处见 `01` §6)。SCLK 用**计时时采样到的满载频率**,不要用 2.4 GHz 的峰值,也不要用 PDF 的 1.0 GHz 参考值。报告里写明分母。

反过来用:一个实测 TFLOPS 除以 `PF/GHz` 得到"至少需要的频率 × 管线占用率"。#6696 的 2991.91 TFLOPS(fp8)对应 1.43 GHz·占用率。

### 1.3 trace 侧的等价指标:MFMA pipe busy

```
MFMA pipe busy = 主循环里的 MFMA 条数 × MFMA 周期 / 主循环实际周期
```

实际周期从 ATT 的逐指令 latency 求和得到(`03-trace-analysis.md`)。它和 1.2 的比值应该对得上;对不上说明抓到的 CU 不具代表性,或者时间花在主循环之外(prologue、回写、tile 间隙)。

### 1.4 计时纪律

- base 和 head 在**同一张锁定的空闲 GPU 上背靠背**跑(仓库的 `validate-kernel-pr` skill 就是这么要求的);不同卡之间不比绝对值。
- 纯重排类的改动,先验证输出与原 kernel **bitwise 相同**(同种子,`torch.equal`),再比时间 [代码:`docs/isa_kernel_optimization.md` Step 6]。
- 确认测的配置真的派发到了你改的 kernel(`LoadKernel` 日志行 / `--kernel-trace` 的符号名)。
- ATT 插桩下的耗时只做诊断,不当 benchmark。

---

## 2. 一个 tile 的预算(写 pipeline 之前先算)

对 tile `B_M × B_N × B_K`、`T_M × T_N` 个 wave、MFMA `W_M × W_N × W_K`:

```
每 wave 每 K tile 的 MFMA 数 = (B_M / T_M / W_M) × (B_N / T_N / W_N) × (B_K / W_K)
计算周期 compute_cyc       = MFMA 数 × MFMA 周期           # 每个 wave 占一个 SIMD,墙钟不叠加
全局字节(唯一)            = (B_M + B_N) × B_K × 每元素字节
全局需求 BW_global         = 全局字节 / compute_cyc        # 对比 64 B/cycle/CU
VMEM 条数                  = 全局字节 / 1024               # 每条 16 B/lane 的指令搬 1 KB
LDS 读字节                 ≈ T_N × A字节 + T_M × B字节     # 每块操作数被另一维的 wave 各读一遍
LDS 需求 BW_lds            = LDS 读字节 / compute_cyc      # 对比 256 B/cycle/CU
```

三种 dtype 的主力 tile 算出来是同一组数 [模型]:

| kernel | tile | MFMA/wave/K tile | compute_cyc | 全局字节 | BW_global | VMEM 条 | BW_lds |
|---|---|---:|---:|---:|---:|---:|---:|
| MXFP8 | 256×256×128 | 64 | 64×32 = 2048 | 64 KiB | **32 B/cyc** | 64 | 64 B/cyc |
| MXFP4 | 256×256×256(fp4 元素) | 128 | 128×16 = 2048 | 64 KiB | **32 B/cyc** | 64 | 64 B/cyc |
| BF16 | 256×256×64 | 128 | 128×16 = 2048 | 64 KiB | **32 B/cyc** | 64 | 64 B/cyc |

MFMA 条数和 VMEM 条数与代码一致:#6696 pin_agpr "64 MFMA per wave per K128 tile"、"every wave need 16 buffer_load_dwordx4";#7979 "128 MFMAs per K tile per wave"、每半 tile `BUFFER_A = BUFFER_B = 4`。

读法:

- **256×256 tile 的全局需求是 CU–L1 通路(64 B/cycle)的一半**,LDS 读需求是 256 B/cycle 的 1/4。带宽上有余量,剩下的问题是**延迟隐藏**和**指令发射密度**。
- VMEM 64 条 / 2048 周期 = 整个 CU 每 32 周期 1 条;TA 每条要 16 周期 [PDF],理论占用 50%。摊到每个 wave 上是 **fp8 每 4 条 MFMA 配 1 条 VMEM、fp4 每 8 条配 1 条**。这是平均值;4 个 wave 在同一时刻各连发 8 条必然在 TA 上排队,所以要摊开。
- tile 缩小时需求按 `(B_M + B_N) / (B_M × B_N)` 涨:128×128 的 BW_global = **64 B/cyc**,正好顶到 CU–L1 屋顶;再小就在 CU 层 memory-bound。与实测一致的旁证 [代码]:#7983 拟合出的单位代价 R(256×256) = 6.7e-8、R(128×128) = 8.3e-8 us/MAC;#8501 的 `MIXED_COST = {100, 91, 65}`(192 行的 tile 要花 256 行 tile 91% 的时间)。

---

## 3. 判定 bound:三层各问一次

### 3.1 整卡层(HBM / LLC):算术强度

```
唯一字节 U = (M·K + N·K)·b_in + M·N·b_out
AI        = 2·M·N·K / U                         [FLOP/byte]
Roofline  = min( 计算峰值 , AI × SoC_BW )        SoC_BW ≈ 8 TB/s [PDF/HTML]
```

`N ≫ M` 时 `AI ≈ 2M / b_in`。把计算峰值取 1.5–1.7 GHz 下的模型值,交点在 **M ≈ 200 上下** [模型]:

- **M 小(≲ 256)**:B 的流量 `N·K·b_in` 主导,整卡层 memory-bound。目标是把 B 的带宽喂满。对应的 pipeline 形态见 `04` §4:B 不过 LDS、直接 global→VGPR 并排队若干份,A 很小、一份 LDS-DMA 给所有 wave 共享,C 直接从寄存器写出。#7387 的 `direct_b`、#7979 的 small 1×4 pipeline 都是这个形态:#7979 的 tuned CSV 里 M ≤ 64 的 OPUS 行几乎全是 small kid,#7387 的 425 个小 M 胜出行里 `direct_b` 约占 206 个。
- **M 大**:AI 很高,HBM 不是瓶颈。但每个 tile 都要重读 A 和 B:CU 层流量是 `256 CU × 32 B/cyc × SCLK`,在 1.0 GHz 就已经等于 HBM 的 8 TB/s,频率更高时超过它。**大 M 的 GEMM 靠 L2 / LLC 复用才成立**,所以破坏跨 CU 复用的做法很贵(§4)。

### 3.2 CU 层:tile 需求对屋顶

用 §2 的 `BW_global` 对 64、`BW_lds` 对 256、VMEM 密度对 TA。贴近屋顶 → 换大 tile;tile 数填不满 CU → 换小 tile 或 split-K(§5)。

#6696 的 b_vgpr traits 里有一个现成的判据:

```
MEMORY_HEAVY = (BM + BN) * BK >= 64 * KS * MR * NR * 32
               // "Compare operand traffic with the work performed by the MFMA tile"
```

左边是这个 tile 的操作数字节,右边是 `64 B/cycle × MFMA 条数 × 32 周期`——正是"全局需求 ≥ CU–L1 屋顶"。为真时调度偏向访存(更深的 B 队列、分段读 A)。

### 3.3 wave 层:时间花在哪(trace 判定)

PDF §4.2 把 wave 寿命拆成 `依赖等待 + 发射等待 + 执行`,给出四种 bound:

| 类型 | 证据 | 做什么 |
|---|---|---|
| **compute-bound** | MFMA pipe busy 高;`SQ_WAIT_INST_VALU` 高且计算管线利用高 | 删 VALU(scale 转置、`v_perm`、清零、AGPR↔VGPR move),别去省访存 |
| **memory-latency-bound** | `s_waitcnt vmcnt` 的 stall 大;带宽低而在途请求少;依赖等待占比高 | 加预取深度、把 `vmcnt(0)` 换成带计数的等待、早发射 |
| **memory-bandwidth-bound** | 外部带宽超过参考上限约 80% 且 `TCC_TAG_STALL_RATE` 明显;或 `SQ_VMEM_*_STALL_RATE`、`TCP_TA_ADDR_STALL_RATE` 高 | 降 VMEM 密度、减少一条指令碰到的缓存行数、查 tagram 热点 |
| **dispatch-bound** | 驻留 wave 少;`SPI_RA_*_FULL_CSN` 与静态资源算出的上限吻合;tiles < CU 数 | 持久化 kernel、split-K、小 tile、降 VGPR/LDS 占用 |

排查顺序 [PDF 图 9]:先测 FLOPS 和接口流量 → L2/SoC 是否回压 L1(`TCP_TCR_TCP_STALL_RATE`,示例阈值约 10%)→ TA/TCP/UTCL1 → wave 时间分布 → SPI 资源。10% / 80% 是 PDF 的示例值,不是硬阈值。

---

## 4. 缓存策略的结论(来自 PR 代码注释)

| 位置 | 结论 | 数字 | 出处 |
|---|---|---|---|
| C 的 store | 用 non-temporal(aux 2):C 只写一次不再读,否则会把别的 block 还要用的 A/B 行挤出 L2 | M ≥ 4096 时约 1–1.5% | #7983 pipeline 注释 |
| A/B 的 load | **不要** `nt` | 慢 20–25% | 同上 |
| split-K 的 partial | sc0 sc1(aux 17,system-coherent,绕过非一致性 L2)+ relaxed device-scope 计数器;"No agent-scope fences (on gfx950 they write back / invalidate the whole L2)" | — | #7979 |
| scale panel 的 load | "touches 64 cache lines, ~5x an A/B copy on the TA":字节少但碰的行多。把 sfa/sfb 的 panel 拷贝拆到两个 K tile 里发 | — | #8026 |
| 缓存 aux 作为调优维度 | A/B 的 `ca`/`cb` ∈ {0,1,17}、store aux 2 或 17;C 能放进 L2(`M·N·2 ≤ 32 MiB`)时某些短 K 配置改用 17 | 逐 shape 调 | #6696 |

对应的硬件依据 [PDF §3.4.1 / §3.5.1]:non-temporal 读在 L1 强制 miss 并尽快回收,在 L2 走 Streaming(可命中但不刷新年龄);system scope 走 Bypass。

通用规则:**L1/TA 的代价按"一条指令碰到多少缓存行"计,不按字节计**。布局要让一条 16 B/lane 的指令落在连续的 1 KB 上。

---

## 5. tile 与 CU 的匹配

256 个 CU;4-wave 大 tile 用满 512 个寄存器时每 CU 只驻留 1 个工作组。记 `tiles = ceil(M/B_M) × ceil(N/B_N)`。

- `tiles > CU`:用最大的 tile。此时持久化 kernel(grid = min(tiles, CU),block b 依次做 tile b, b+grid, …)可以把 tile 间的启动/收尾藏到计算下面。
- `tiles ≤ CU`:持久化的跨 tile 代码纯属负担,用一 tile 一 block 的 `_np`。
- `tiles < CU`:CU 闲着。三个办法:换小 tile(tile 数 ×4,但单位代价更高);split-K(grid ×S,代价是 fp32 partial 的写回和 reduce);小 M 专用 pipeline。
- M、N 都整除 tile 时用去掉边界处理的 `_nob`(#7983 的启发式给它 0.3% 的偏好;#8026 的 DSV4 调优里 18 行有 15 行是 256×256 `nob` 胜出)。

各 PR 的选择规则(都是对实测拟合出来的):

| PR | 规则 | 拟合质量 |
|---|---|---|
| #7933 BF16 | 取 `tiles·split ≥ 0.55·CU` 的最大 tile;split S ∈ {8,4,2} 需 `tiles·S ≤ CU` 且 `K/S ≥ 1024`;有 tile 单独就能到 1.25·CU 时全部不 split | 234 shape × 4 布局,5 折交叉验证:对逐 shape 最优的几何平均 1.046,最差 1.40× |
| #8026 MXFP8 1×32 | 取 tile 数超过 CU 一半的最大 tile;`tiles < CU` 且 `K ≥ 4096` 时选能填最多 CU 的 split-K kid | — |
| #8283 MXFP8 1×128 | `N % 256 == 0 且 M·N > 2048²` 用 256×256,否则 256×128("more tiles to fill the CUs");`M ≥ 16384` 用 GroupM 16 | — |
| #7983 MXFP4 plain | `.co`:`3.2 us + rounds·B_M·B_N·K·R(tile)·(1 + 0.5·util)`;small:`2.0 us + rounds·(B_M+B_N)·K·S(tile)`;取小者 | 遗憾度平均 1.003,最大 1.06 |
| #6696 调优器 | `cost = 0.25·(padding−1) + 0.25·max(0, 1−occupancy) + 0.1·(ceil(occ)/occ − 1) + 8/B_M + 8/B_N`,先筛候选再实测 | 421 个 shape 平均 430.7 个候选,338 个已存最优全部保留 |

padding 也算代价:M 不整除 tile 时多算的行是纯浪费。#8501 的做法是一个 kernel 里放 256/192/128 三种行高的 body,按组挑代价最小的组合。
