# 04 Pipeline 排布:让访存藏在计算下面

本页讲怎么排一条 K 循环。所有模板都来自已合并或在审的 PR,文件路径以 `csrc/opus_gemm/include/gfx950/` 为根。

---

## 1. 词汇

| 词 | 含义 |
|---|---|
| K tile | K 方向的一步,`B_K` 个元素(BF16 64、MXFP8 128、MXFP4 256 个 fp4)。三者都是 **128 字节一行** |
| stage | LDS 里的一份 K tile 缓冲。两个 stage 乒乓 |
| half / quadrant | 2×2 排布下 tile 沿 M、N 各切两半:A0/A1、B0/B1;输出四个象限 C00、C10、C01、C11(第一位是 M 半) |
| fragment | 一条 MFMA 的一个操作数(每 lane 16 B 或 32 B),或一个 16×16 的 C 块 |
| copy | global → LDS 的 `buffer_load … lds`(LDS-DMA),不经过 VGPR;每条每 wave 搬 1 KB |
| read | LDS → 寄存器:K-contiguous 用 `ds_read_b128`,转置存储用 `ds_read_b64_tr_b16` / `_tr_b8` |
| retire | 一个操作数寄存器在本 K tile 的最后一条 MFMA 用完 |

## 2. 不变式:三个 K tile 同时在路上

所有大 tile pipeline 都维持同一个状态:

```
K tile t     在寄存器里,正在被 MFMA 消费
K tile t+1   已落在 LDS 的一个 stage 里,正在被 read 进"刚退役"的寄存器
K tile t+2   正在被 copy 进另一个 stage(就是 t 刚读完的那个)
```

#8283 的注释原话:"Ki computes entirely from registers, Ki+1 is read from one LDS slot, and Ki+2 is copied into the other."

为什么是这个深度:

- **全局读要提前 2 个 tile**。一个 256×256 的 K tile 计算约 2048 周期,copy 在 tile t 期间发出、在 tile t+1 的中段才被等,留出一个多 tile 的往返时间。
- **LDS 读只提前 1 个 tile,并且读进原地**。寄存器里只放一份操作数:256×256 时 A、B 各占 64 个 AGPR,累加器占 256 个,再加地址、scale 和临时量,`vgpr_count` 已经是 512,没有地方放第二份。所以 read 必须紧跟在该寄存器的最后一个消费者之后。
- **两个 stage 就够**。stage(t) 在所有 wave 读完 tile t 之后才能被 t+2 覆盖,这个"所有 wave 读完"就是每个 K tile 必须有一个 barrier 的原因。

两个要分开验证的条件:

```
带宽条件:  平均需求 ≤ 可持续供给            (02 §2,256×256 是 32 对 64 B/cycle)
提前量条件: 预取领先时间 ≥ 数据就绪延迟        (ATT:从 copy 发射到依赖它的第一个 read)
```

多缓冲解决的是第二个,不是第一个。

## 3. 模板 A:2×2 象限轮转(2 个 barrier / K tile)

用在 #7933(BF16)、#7979 / #7983(MXFP4)、#8026(MXFP8 1×32)、#8501(BF16 grouped)。

### 3.1 一个 K tile 的四步

象限顺序是 **C10(t) → C01(t) → C11(t) → C00(t+1)**。以 #7933 为例(`opus_gemm_pipeline_a16w16_4wave_gfx950.cuh` 的 `k_tile`):

| 步 | 等待 / barrier | 这一步发出的访存 | 藏在哪个 MFMA 块下面 |
|---|---|---|---|
| B_a | `s_waitcnt lgkmcnt(0)`;`s_barrier` | — | 所有 wave 读完了 stage(t),它可以被覆盖 |
| ① | — | copy A0、B0 of t+2 → stage(t) | **C10(t)** = A1 × B0 |
| B_b | `s_waitcnt vmcnt(VMH)`;`s_barrier` | — | t+1 已落地;刚发的 VMH 条 copy 允许还在飞 |
| ② | — | read B0(t+1);copy A1、B1 of t+2 | **C01(t)** = A0 × B1 |
| ③ | — | read A0(t+1) | **C11(t)** = A1 × B1 |
| ④ | — | read A1(t+1)、B1(t+1) | **C00(t+1)** = A0 × B0 |

每个 K tile:2 个 `s_barrier`、1 条 `lgkmcnt(0)`、1 条**带计数的** `vmcnt`。

### 3.2 为什么是这个顺序

每个半操作数在它的最后一个消费者之后立刻被下一个 tile 的值覆盖:

- B0(t) 最后用于 C10 → 在 C01 期间读入 B0(t+1);
- A0(t) 最后用于 C01 → 在 C11 期间读入 A0(t+1);
- A1(t)、B1(t) 最后用于 C11 → 在 C00(t+1) 期间读入 A1/B1(t+1);
- C00(t+1) 只用 A0、B0,它们此时已经是 t+1 的值。

于是寄存器单缓冲,每一条 read 和 copy 都落在某个 MFMA 块里面,循环体里没有一段"只在搬数据"的时间。

### 3.3 带计数的 `vmcnt` 是关键

B_b 处要等的是"t+1 的 copy 全部完成",而此时刚发出的 t+2 的 copy 应该继续飞。`vmcnt` 按发射顺序计数,所以等到"未完成数 ≤ VMH"就恰好表示 VMH 条之前的全部完成:

```cpp
if constexpr (PREFETCH) s_waitcnt_vmcnt(number<VMH>{});   // the copies just issued may still fly
else s_waitcnt_vmcnt(0_I);
```

`VMH` = 每半 tile 的 copy 条数(A + B)。256×256 的 BF16 / MXFP4 是 8。写成 `vmcnt(0)` 的话预取深度直接退化成 1。

计数的规则:只能数**比目标更晚发射**的 VMEM 操作;load 和 store 共用一个计数器。小 tile 的环形 pipeline 里要保证每步的 VMEM 条数恒定,并且 `(STAGES−1) × 每步条数 ≤ 63`(`vmcnt` 只有 6 位)。

### 3.4 把访存摊到 MFMA 之间

编译器自己的调度不会按你的意图交错,用 `__builtin_amdgcn_sched_group_barrier(mask, count, 0)` 逐组钉住顺序,每段用 `__builtin_amdgcn_sched_barrier(0)` 收尾。mask:

```
0x002 VALU     0x008 MFMA      0x020 VMEM read    0x040 VMEM write
0x100 DS read  0x200 DS write  0x800 LDS DMA
VMEM read 要用 0x820:新的 LLVM 把 buffer_load … lds 归到 LDS DMA
```

这些只约束编译器的排序,不产生硬件停顿。

#7933 的 `sched_gen<SLOTS, DS, CAP, VM>`:每个 slot 放 2 条 MFMA(同一个累加器的 kk=0、1),后面最多 CAP 条 DS read,再放按 ceil 公式均摊的 VMEM。256×256 时每象限 16 个 slot:

| 象限 | 调用 | 含义 |
|---|---|---|
| C10 | `sched_gen<SL, 0, 0, VMH>` | 16 对 MFMA 里均摊 8 条 copy:每 2 对 1 条 |
| C01 | `sched_gen<SL, DSB, 1, VMH>` | 前 8 对各跟 1 条 read,同时均摊 8 条 copy |
| C11 | `sched_gen<SL, DSA, 1, 0>` | 前 8 对各跟 1 条 read |
| C00 | `sched_gen<SL, DSA+DSB, 2, 0>` | 前 8 对各跟 2 条 read |

`DSA = (A_T ? 4 : 2)·E_M`:转置路径每个操作数要 2 条 `ds_read_b64_tr`,所以 read 数翻倍,CAP 要跟着调(#8026 给每种布局一张表,TN:`C00_DS 32 CAP 3`)。

经验规则:

- **DS read 往前放**("2 per MFMA in the first 8, so they land before B_a"),这样 tile 末尾的 `lgkmcnt(0)` 不用真的等。
- **VMEM 均匀摊**。密度:#6696 的 fp8 是每 1–2 条 MFMA 1 条;#7979 的 fp4 是 32 条 MFMA 里 8 条。对应 `02` §2 的"每 32 周期 1 条"。
- 通用的均摊调度够用:#7983 的注释说"Hand-tuned 256 x 256 schedules were measured equal to this and dropped"。
- 调度区内不能有地址计算(`03` §4)。

每个 K tile 的容量估算、各 pipeline 逐条 MFMA 的实际交错序列见 `10-coexecution-details.md`。

### 3.5 循环结构

- **每趟循环做 2 个 K tile**,stage 编号成为编译期常量(#8026 做 4 个,让 scale 的 dword 下标也成为常量)。`#pragma clang loop unroll(disable)`。
- 余下的奇数个 tile 用"只跑一次的循环"处理。控制流要拉直:pin 住的值跨循环出口或分支汇合会丢掉 AGPR 分配。
- **Prologue**:发 tile 0 和 tile 1 的全部 copy;`vmcnt(2·VMH)` 只等 tile 0;barrier;读 tile 0 的四个半操作数;算 C00(0)。
- **Epilogue**:倒数第二个 tile 走不带预取的 `k_tile`(B_b 处 `vmcnt(0)`);最后一个 tile 只有 C10、C01、C11 三个象限,操作数都已在寄存器里,没有任何访存。
- **首个 K tile 不清零累加器**:第一条 MFMA 直接以字面量 C=0 起算(#7979 的 `zc` 实例、#8283 的 `first_k`)。

## 4. 模板 B:逐 MFMA 退役调度(1 个 barrier / K tile)

用在 #6696 的 `4wave_pin_agpr`、#8283 的 blockscale、#8502 的 FP8 grouped。MXFP8 的 16×16×128 一条 MFMA 吃掉整个 K tile(`E_K = 1`),每象限只有 16 条 MFMA,粒度更粗,所以调度细化到单条 MFMA(`schedule_step<Mfmas, Copies, Reads, Valus>`)。

#6696 `pin_agpr` 的一次迭代:

1. **C00**:MFMA[0,1];读 k+1 的 SFA;MFMA[2..4];**`vmcnt(0)` + `lgkmcnt(0)`**(上一轮发的 k+1 的 copy 必须完成);MFMA[5];**`sync_threads()`**(本 tile 唯一的 barrier);MFMA[6,7];然后开始发 k+2 的 copy,每 1–2 条 MFMA 一条。
2. **C10**:继续发 copy;读 k+1 的 SFB;末尾读下一 tile 的 B0 fragment 0(B 的前半已无消费者)。
3. **C01**:发完剩下的 copy;B0 的 fragment 1..3、A0 的 m0..m3 各自在**用它的最后一条 MFMA 之后立刻**读入下一 tile 的值。
4. **C11**:MFMA 按**列优先 / 对角线**顺序跑,让 B1 的各 fragment 尽早退役;最后一个 fragment(A1[3]、B1[3])随最后一条 MFMA 才退役,所以它们的下一份值**提前读进备用寄存器**,最后一条 MFMA 之后再 move 进去。
5. `stage ^= 1`。

和模板 A 的差别:barrier 少一个,但 wait 是 `vmcnt(0)`,在途的只有一个 tile 的 copy(它在迭代 k 里发出,到迭代 k+1 的第 5 条 MFMA 才被等)。#8283 把 wait + barrier 移到 tile 末尾("Finish every wave's Ki+1 reads before its slot holds Ki+3")。

哪个操作数先消费由布局决定:B 是 K-contiguous(NT、TT)时先把 C00/C01 成对交错、消费 A0;B 是转置存储(NN、TN)时镜像,先消费 B0。256×128(只有一个 B 象限)时 B0 喂所有 MFMA,到最后一个象限才退役:先逐行做 C00,再沿对角线做 C10,copy 从第一条 MFMA 开始每条一发。

## 5. 模板 C:1×N 排布、B 直取寄存器(小 M)

用在 #6696 的 `b_vgpr` / `b_vgpr_overlap`、#7387 的 `direct_b`、#7979 的 small 1×4。

- wave 全部沿 N 排(`T_M = 1`),每个 wave 拥有自己的一段列。**B 的每块只被一个 wave 用**,所以绕过 LDS 不会让全局流量翻倍。
- **B:`buffer_load` 直接进 VGPR**,排成一个寄存器环(`BS = B_AHEAD + 1` 份);B 必须已经是 MFMA 的 lane 顺序(preshuffle)。
- **A:LDS-DMA 进一个 NB 级的 LDS 环**,所有 wave 共享,读的时候按 panel。
- 每个 B fragment 被所有 M repeat 复用:"Stream individual B fragments across N, reusing each fragment for all M repeats."

`consume_panel` 的骨架(#6696 `b_vgpr`):

```
s_waitcnt vmcnt(N)        // N 由环的相位在编译期算出:newer_b·2 + newer_a·A_COPIES
s_waitcnt lgkmcnt(0); s_barrier
ds_read scales, A fragments
for 每个 B fragment f:
    发出 B fragment f+BD 的 buffer_load(global → VGPR)
    s_waitcnt vmcnt(newer_b·2 + pending_a)      // 当前 fragment 到齐,更新的 BD 个继续飞
    MR 条 MFMA,复用这个 B fragment
下一个 A stage 的 copy:panel 头部发(b_vgpr),或在第 PUBLISH_A 个 M repeat 之后、MFMA 中间发(b_vgpr_overlap)
```

寄存器预算决定 B 能排多深:

```
REGISTER_BUDGET  = 512(每 CU 1 个工作组)或 256(2 个)
B_REGISTER_ROOM  = budget − MR·NR·4 (C) − (BK/128)·MR·8 (A) − 48
B_MAX_AHEAD      = room / 8 − 1
```

#7979 small 的版本更规整:深度为 D(3/4/6)的环,每步 1 个 barrier + 1 条合并的 `s_waitcnt vmcnt((STAGES−2)·VMEM_STEP) lgkmcnt(0)`,预取深度 = STAGES−1 步;调度是"先放完全部 DS read,然后每条 MFMA 后面跟 1 条 VMEM"。

**短 K 的特化**:K panel 数不超过驻留容量时,所有 A panel 一次性 DMA 进来并一直驻留,不再有环的补充,barrier 也省掉(#7387 `direct_b` 的 ShortK、`staged_b` 的 resident 模式;#6696 `b_vgpr` 的 `__short` 入口)。LDS 用动态大小,host 按 K 传实际字节数。

**块内 K 拆分**(#7979 small 的 `KS` = 2/4):M 很小、K 很长时,让一个工作组里的 wave 各算不同的 K tile,最后通过 LDS 把 fp32 partial 加起来。tuned CSV 里 16×32 的 KS2/KS4 kid 赢了 243 行。

## 6. 模板 D:A fragment 环(M 方向 repeat 多)

用在 #6696 的 `m_repeat`、#7387 的 `staged_b`。`E_M` 大的时候不把 A 的全部 fragment 放进寄存器,只留 `A_RING = min(E_M, 3)` 个,用完一个从 LDS 补一个;B 的 `E_N` 个 fragment 全部在寄存器里。

释放 LDS stage 的时机是"当前 tile 的 A fragment 已全部进过寄存器、而最后几个还有 MFMA 在用"(`m == E_M − A_RING`):此处 `vmcnt(0)`、barrier、发 t+2 的 A+B copy。最后一个 M repeat 里每条 MFMA 后面跟下一 stage 的 B fragment 的 read。

可选的 `defer_next_stage_wait`:释放处不等 `vmcnt(0)`,改到下一 stage 的第一条 read 之前等 `vmcnt(MATRIX_VMEM_INSTRUCTIONS)`,让 t+2 的 copy 盖住最后几条 MFMA。

## 7. barrier 与 wait 的规则

1. **`s_barrier` 只同步各 wave 的程序计数器,不是内存栅栏。** LDS 的写和原子操作是异步的,由 LGKM 计数器跟踪。凡是 barrier 之后别的 wave 要读本 wave 写进 LDS 的数据,barrier 前必须 `s_waitcnt lgkmcnt(0)`;LDS 是由 LDS-DMA 填的,则还要相应的 `vmcnt(n)`。

   #8501 的 plan kernel 漏了这条:`ds_add` / `ds_min` 之后直接 `s_barrier`,约 0.5% 的 launch 里某个 group 的 rows 读到 0,主 kernel 不给它分 tile,输出行没写(1500 次里错 7 次;补上两条 `s_waitcnt_lgkmcnt(0)` 后 nn、nt 各 5000 次 0 错)。这种 race 概率很低,要用上千次 launch 和刁钻的分布(每组行数在 [1, 63] 均匀)才测得出来。

2. **覆盖一个 LDS 区域之前,所有 wave 必须读完它**:先 `lgkmcnt(0)` 再 barrier。模板 A 的 B_a、模板 B 的 tile 末尾、回写时复用区域之前都是这个。
3. **读一个由 LDS-DMA 填的区域之前**:`vmcnt(k)` + barrier,k = 目标之后发出的 VMEM 条数。
4. scale panel 的重填要放在"旧 panel 的读者都完成"的那个 barrier 之后。

## 8. C 的回写与 tile 接缝

**为什么要过 LDS**:一个 wave 的一个 C fragment 只覆盖一行里的 16 列(32 B)。直接按 fragment store,每条 128 B 的缓存行都只被写了一部分。所以把 C 先转成输出类型写进**空闲的操作数 LDS**,再由每个线程读 16 B(8 个 bf16)连续地 store 出去,每条 store 覆盖完整的行段。

- LDS 里 C 的行 stride 取 `B_N + 8` 个元素:一个 fragment 的 16 行在 bank 上错开,staging 的写没有冲突。`B_N = 256` 时 #7979 还加了一个行交换(第 3 位为 1 的行交换每 16 B 块的两半)。
- store 用 non-temporal(aux 2)。
- 整张 tile 放得下就一次 stage(每象限一块区域,不复用);放不下就按象限轮流用两块区域,复用前加 `lgkmcnt(0)` + barrier。只有 256×256 的 fp32 输出放不下(`256 × 264 × 4 > 163840`)。
- 顺序:stage → `lgkmcnt(0)` → barrier → 全部 read 之后再 store("a ds_read is never moved above a buffer_store")。

**边界不用分支**:

- M 尾部:给每个 tile 的 buffer 描述符一个刚好到有效数据末尾的范围。越界的 load 读回 0,越界的 store 被硬件丢弃。
- N 尾部:越界列的 store 偏移设到范围之外(#7933 用 2³¹ 字节:"a larger offset would wrap the 32-bit byte offset";#7979 用 `0x40000000` 个元素)。
- N 不是 16 B 向量的整数倍时,描述符只约束行,向量 store 会溢到下一行:只有最后一列 tile 走逐元素 store 的路径(#7933)。
- **buffer 的范围检查不看 SOFFSET**:需要"越界读 0"的 load,要把完整偏移放进 VGPR 的偏移里(#8283 的 PadM,对齐的 shape 上要付约 0.8%,所以做成单独的变体)。
- 输出超过 4 GiB:每个 tile 用 64 位基址 + 只覆盖本 tile 的 32 位范围。

**持久化 kernel 的接缝**(#7979 / #8026,`tiles > CU` 时用):

- 在最后一个 K tile 的 C10 / C01 下面,预取**下一个输出 tile** 的 K tile 0;C11 下面预取它的 scale panel 0。没有下一个 tile 时给一个空的 buffer 范围,不加分支。
- C 的上半立即 store;下半留在寄存器里(`v_pend_c`),到下一个 tile 的 prologue 的 C00 里再 store。回写阶段因此没有 `vmcnt` 等待。
- 保存预取数据的变量必须活在 tile 循环之外。

## 9. scale 的排布

scale 是最容易漏进主循环的东西。原则:**大块缓存进 LDS panel,边界处才重填;每个 K tile 只做一次很小的读;字节的选择交给 MFMA 的 `op_sel`,不做 VALU**。

| PR | scale 粒度 | 做法 |
|---|---|---|
| #6696 / #8283 | A 1×128、B 128×128 | LDS panel 缓存 16/32/64 个 K128 列,只在 panel 边界重填(64 列 = K 每 8192 一次)。A 的 panel 在重填时做一次 4×4 字节转置(2 条 `mov_dpp` + 2 条 `v_perm`),让每个 lane 的一个 dword 装着它那行 4 个 M repeat 的 scale;MFMA 用 `op_sel_a = mi` 取字节。每个 K tile 只读一对 dword |
| #8026 | A、B 都是 1×32 | 一个 panel 管 8 个 K tile,2 个缓冲,用 LDS-DMA 拷。sfa 和 sfb 的 panel 拷贝分在两个 tile 里发(一条 panel 拷贝碰 64 条缓存行)。转置放在目标寄存器已死的地方:半 0 在 C11 期间、半 1 在 C00(t+1) 期间 |
| #7979 bpreshuffle | 1×32,`e8m0_shuffle` 布局 | panel **原样** LDS-DMA 进 LDS,读 4 B/repeat,两个 dword 用一条 64 位右移对齐,`op_sel = 2·kk`。主循环里没有 `v_perm` |
| #7983 plain | 1×32,行主序 | global → VGPR → 4×4 字节转置(每 panel 每 wave 16 条 VALU)→ `ds_write` → `ds_read_b64`。这是 plain 相对 bpreshuffle 的主要额外代价 |
| small 1×4 | — | 原始 dword 直接进寄存器环,`op_sel` 在编译期选字节,无 LDS、无 VALU |

读得早、用得晚:#7979 在 C01 把 scale 读进 `_next`,到 C11 / C00 才搬进在用的寄存器,"no lgkmcnt wait lands in the main loop"。MFMA 用 tile 开头的快照,k+1 的 scale 在 tile 中段读。

## 10. 排一条新 pipeline 的步骤

1. **算预算**(`scripts/gemm_roofline.py tile`):MFMA 条数、计算周期、copy 条数、read 条数、LDS 字节、寄存器数。LDS ≤ 163840,寄存器 ≤ 512。
2. **选模板**:

   | 情况 | 模板 |
   |---|---|
   | 大 tile、每 K tile 每象限 MFMA ≥ 32(BF16、MXFP4) | A:象限轮转 |
   | 大 tile、每象限 16 条 MFMA(MXFP8 16×16×128) | A(#8026)或 B(#6696 / #8283) |
   | M 小、B 可 preshuffle | C:1×N + B 直取 |
   | M 小、B 不能 preshuffle | C 的 plain 版(B 也走 LDS 环,#7983 small) |
   | E_M 大而寄存器不够 | D:A 环 |

3. **列退役表**:每个操作数寄存器在哪条 MFMA 之后空出来。read 紧跟其后;copy 填进没有 read 的地方。
4. **定 barrier**:哪个 LDS 区域在何时被覆盖、何时被读,套 §7。
5. **写调度**:先用均摊的通用调度;DS read 靠前;VMEM 均匀。
6. **算每条 `vmcnt` 的计数**,写成由 traits 推出的常量,不手填。
7. **prologue / epilogue / 接缝**按 §3.5 和 §8 写。
8. **验证**:先地址级验证布局(`05` §5),再对 torch 参考值;然后反汇编检查(`03` §1),最后 ATT。
