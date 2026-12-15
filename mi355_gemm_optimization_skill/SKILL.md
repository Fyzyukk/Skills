---
name: mi355-gemm-optimization
description: MI350 / MI355X (gfx950, CDNA4) 上 OPUS GEMM kernel 的通用优化流程。从硬件参数出发,判断一个 GEMM 是 compute-bound 还是 memory-bound、达到了理论性能的多少,再排 pipeline(计算与访存重叠、预取深度、barrier 与 waitcnt)、消除 LDS bank conflict,并用反汇编 / ATT trace / PMC 定位瓶颈。附 aiter PR #6696 #7387 #7933 #7979 #7983 #8026 #8283 #8501 #8502 的案例和 PR 提交流程。带一套可循环执行的优化流程(每阶段的动作、指标、目标、停止条件)和不需要 GPU 的检查脚本。写、调、review gfx950 的 GEMM pipeline(BF16、MXFP8、MXFP4、grouped),或需要估算 tile 预算、解释某个 kernel 为什么慢时使用。
---

# MI350 / MI355X GEMM 优化流程

一句话:**MFMA 管线每个周期都该在算;所有访存都要在它前面发出、在它下面完成。** 下面的流程就是把这句话拆成可检查的步骤。

## 参考页

| 页 | 什么时候读 |
|---|---|
| [01 硬件模型](references/01-hardware-model.md) | 需要某个硬件数字(CU、LDS、各层带宽、TA、tagram、MFMA 周期) |
| [02 性能核算与 bound 判定](references/02-performance-and-bound.md) | 算跑到了多少、判断被什么卡住、选 tile |
| [03 Trace 与计数器分析](references/03-trace-analysis.md) | 抓 ATT / PMC,或手里有一个症状要找原因 |
| [04 Pipeline 排布](references/04-pipeline-scheduling.md) | 写或改 K 循环;四种模板;barrier / waitcnt 规则 |
| [05 LDS 与 bank conflict](references/05-lds-bank-conflict.md) | LDS 布局、swizzle、冲突判定 |
| [06 优化手段清单](references/06-optimization-catalog.md) | 找"还能做什么";每条带触发条件和量到的效果 |
| [07 PR 案例](references/07-pr-case-studies.md) | 看某个 PR 具体怎么做的 |
| [08 feature 与 PR 流程](references/08-feature-and-pr-workflow.md) | 组织 commit、构建 `.co`、测试、调优、提 PR |
| [**09 优化循环**](references/09-optimization-loop.md) | **要循环地优化一个 kernel 时从这里进**:每个阶段做什么、优化什么、指标、目标、没达标去哪;缺口分解;停止条件 |
| [10 co-execution 细节](references/10-coexecution-details.md) | 一个 K tile 里能放多少 `buffer_load` / `ds_read`、每条 MFMA 后面放什么;四个已发布镜像的逐条序列 |
| [11 grouped GEMM](references/11-grouped-gemm.md) | MoE 训练的 M-grouped / K-grouped:和稠密版的区别、plan kernel、要盯的优化点、循环流程里要改的地方 |
| [12 kernel 的写法(OPUS 风格)](references/12-opus-kernel-writing.md) | 写或 review pipeline 源码:traits / body 八段 / make_layout 四步 / 封装对照表 / 哪些只能直接写 |

工具(`scripts/`,除 `att_summary.py` 的输入外都不需要 GPU):

| 脚本 | 用途 |
|---|---|
| `gemm_roofline.py` | `shape` 判 bound 与 tile 对 CU;`tile` 算每 K tile 预算;`perf` 时间 → TFLOPS 与所需频率;`fit` 两点拟合出每 K tile 时间和固定开销;`bank` LDS bank 模型 |
| `check_build_info.py` | `build_info.json` 的 spill / LDS / 寄存器门禁 |
| `co_inspect.py` | 反汇编 `.co`:主循环的指令构成、barrier 前未等的 LDS 写、循环里不该有的指令;`--sequence` 打印逐条 MFMA 的交错序列 |
| `opus_raw_audit.py` | 列出源码里的 raw builtin / 内联汇编:哪些有 opus 封装应替换、哪些保留并注明原因 |
| `att_summary.py` | rocprofv3 ATT 的逐指令 CSV → MFMA pipe busy、分类 stall(未在真实输出上验证过,首次使用核对它打印的列映射) |

迭代日志模板:`templates/iteration_log.md`。

## 记住这几个数

| 量 | 值 |
|---|---|
| CU | 256(8 XCD × 32);每 CU 4 个 SIMD,共用一条 VMEM |
| CU ↔ L1 | 64 B/cycle/CU |
| LDS 读 | 256 B/cycle/CU;每工作组上限 160 KiB(163840 B) |
| 寄存器 | 每 wave 256 VGPR + 256 AGPR;用满时每 SIMD 1 个 wave |
| 一条 16 B/lane 的全局读 | 每 wave 搬 1 KB;TA 上占 16 周期 |
| MFMA 周期 | fp8 16×16×128:32;fp4 16×16×128:16;bf16 16×16×32:16(LLVM gfx950 调度模型:8 / 4 / 4 pass,1 pass = 4 周期) |
| HBM | 约 8 TB/s |
| 256×256 tile 的每 K tile 预算 | 2048 计算周期;64 KiB 全局读 = 32 B/cycle(屋顶的一半);每 wave 16 条 copy |

## 流程

下面是一遍走完的顺序。要反复迭代时用 `09`:它把每一步写成"做什么 / 优化什么 / 指标 / 目标 / 没达标去哪",并给出每轮怎么挑下一个目标。

### 第 0 步:把问题写下来

dtype 与 scale 格式;A、B 的物理布局(NT / NN / TT / TN,见 `07` 开头的表——B 的 "T" 才是 K-contiguous);B 能不能 preshuffle(权重可以,训练里的激活和梯度不行);目标 shape 的范围;对标的基线。

### 第 1 步:判断 bound,选形态

```bash
python3 scripts/gemm_roofline.py shape --m M --n N --k K --dtype fp8 --sclk-ghz <满载频率>
```

| 结果 | 形态 |
|---|---|
| 整卡 memory-bound(M ≲ 256) | 1×N 排布,B 直接进寄存器并排队,A 共享一份 LDS(`04` §5) |
| compute 侧决定,`tiles > CU` | 256×256,2×2,持久化(`04` §3 / §4) |
| compute 侧决定,`tiles ≤ CU` | `_np`;tiles 远小于 CU 时小 tile 或 split-K(`02` §5) |

大 M 时 CU 层的流量超过 HBM,靠 L2 / LLC 复用成立:A/B 的 load 不要 `nt`,C 的 store 要 `nt`。

### 第 2 步:算 tile 预算

```bash
python3 scripts/gemm_roofline.py tile --bm 256 --bn 256 --bk 128 --dtype fp8
```

检查四样:全局需求对 64 B/cycle;LDS 字节对 163840;寄存器对 512;每 wave 的 VMEM 密度。全局需求 ≥ 屋顶就是 CU 层 memory-bound,换大 tile 或换形态。

### 第 3 步:排 pipeline

不变式(`04` §2):**tile t 在寄存器里算,t+1 从 LDS 读进刚退役的寄存器,t+2 往另一个 LDS stage 拷。**

1. 列退役表:每个操作数寄存器在哪条 MFMA 之后空出来。
2. read 紧跟退役点;copy 填在没有 read 的 MFMA 之间,均匀摊开。
3. 定 barrier:一个 LDS 区域被覆盖前,所有 wave 读完它;被读之前,copy 已落地。
4. 写 wait:barrier 前 `lgkmcnt(0)`;等 copy 用**带计数的** `vmcnt(k)`,k = 目标之后发出的 VMEM 条数。
5. prologue 只等 tile 0;epilogue 最后两个 tile 不再发 copy;首条 MFMA 用 C=0。
6. scale:大块缓存进 LDS panel,每 K tile 只读一个 dword,字节用 `op_sel` 选(`04` §9)。
7. C:过 LDS 拼成整行再 store;边界用 buffer 范围,不用分支(`04` §8)。

### 第 4 步:LDS 布局

K-contiguous 操作数的一个 slot 是 8 行 × 128 B,行号不影响 bank——不处理就是 4 路冲突。用 pad 和源侧的 XOR swizzle 让相邻 8 个 lane 铺满 128 B(`05` §3)。

```bash
python3 scripts/gemm_roofline.py bank --expr "<lane l 的 LDS 字节地址>"
```

模型只用来筛;定论看 `SQ_LDS_BANK_CONFLICT`。

### 第 5 步:反汇编(不用跑就能查)

```bash
python3 scripts/check_build_info.py <family>/build_info.json
python3 scripts/co_inspect.py <kernel>.co --mfma-cycles 32
```

`build_info.json`:spill 为 0;`vgpr_count`、LDS 字节符合预算。`.dis`:主循环里 `s_waitcnt` 只有设计的那几条;MFMA 之间没有 `v_accvgpr` move、地址运算、`s_mov m0`。完整清单见 `03` §1。

### 第 6 步:ATT 和 PMC

```bash
rocprofv3 --att --kernel-include-regex '<符号>' --kernel-iteration-range 5-5 --att-target-cu 1 -d att -- python3 op_tests/<test>.py
rocprofv3 --pmc SQ_LDS_BANK_CONFLICT --kernel-include-regex '<符号>' -d pmc -- python3 op_tests/<test>.py
```

切出主循环,算 MFMA pipe busy;看每个 MFMA 间隔里超出的周期归到哪条指令;对照 `03` §4 的症状表。

### 第 7 步:计时

同一张空闲卡,base 和 head 背靠背;记下满载频率;写清百分比的分母。纯重排的改动先确认输出 bitwise 相同。

### 第 8 步:落地

按 `08` 组织 commit:功能 → API → 不改行为的重构(产物逐字节相同)→ 泛化 → 单独的性能 commit(带计数器)→ 改名 / 独立 family。

## 判定速查

| 看到 | 多半是 | 去哪 |
|---|---|---|
| LDS 读前有不是自己写的 `vmcnt(0)` | 编译器的别名保守 / spill 重载 / 分支合并 | `03` §4 |
| `ds_read_b128` 普遍慢 | bank conflict | `05` |
| `buffer_load` 自己 stall | VMEM 扎堆,TA 回压 | `04` §3.4 |
| barrier 的 stall 大 | wave 之间进度不齐;或 barrier 前等的是 `vmcnt(0)` | `04` §3.3 |
| MFMA 间隔里夹着 move / 地址运算 | pin 丢了 / 调度区里有计算 | `03` §4 |
| 主循环很紧但整体慢 | prologue、回写、tile 接缝;或 tiles 填不满 CU | `04` §8、`02` §5 |
| 小 M 上慢 | 该用 B 直取的 1×N 形态 | `04` §5 |
| 极低概率的错结果 | barrier 前没等 LDS 操作完成 | `04` §7 |

## 用这份 skill 时的纪律

- 带 GHz 的数字先问频率。铭牌 2.4 GHz、PDF 的 1.0 GHz 参考值、满载实测值是三个不同的数。
- 标了"推断"或"模型"的结论(32-bank 的 LDS 模型、每 K tile 的访存容量、M ≈ 200 的 bound 交点),第一次用之前拿 trace 或计数器对一遍。
- 一条优化在某个 PR 上有效,不等于在你的 kernel 上有效:清单里每条都写了触发条件。先确认触发条件成立。
