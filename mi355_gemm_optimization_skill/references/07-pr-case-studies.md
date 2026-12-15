# 07 PR 案例

九个 PR,按"面对什么问题 → 判断了什么 → 怎么排 pipeline → 量到什么"写。路径以 aiter 仓库为根;pipeline / traits 在 `csrc/opus_gemm/include/gfx950/`。

本地分支在 `/root/workspace/pr<编号>_*`;#6696、#7387 已合并(`14c32f73d`、`369ed44de`)。

| PR | 内容 | 模板(`04`) | 发布形式 |
|---|---|---|---|
| #6696 | MXFP8 1×128 blockscale,bpreshuffle,M > 1024 | B / C / D | `.co` + JIT |
| #7387 | 同上,M ≤ 1024 | C / D 的小 tile 版 | JIT |
| #7933 | BF16 NT/NN/TT/TN | A | `.co` |
| #7979 | MXFP4 NT,bpreshuffle | A + C(small) | `.co` + JIT |
| #7983 | MXFP4 NT,plain | A + C 的 plain 版 | `.co` + JIT |
| #8283 | MXFP8 1×128 blockscale,NT/NN/TT/TN,plain B | B | `.co` |
| #8026 | MXFP8 1×32,NT/NN/TT/TN + NT bpreshuffle | A | `.co` |
| #8501 | BF16 grouped(MoE 训练) | A + plan kernel | `.co` |
| #8502 | FP8 blockscale grouped | B + plan kernel | `.co` |

---

## 布局命名(所有 PR 共用,容易记反)

逻辑上 `C[M,N] = A[M,K] · B[N,K]ᵀ`。第一个字母说 A,第二个说 B:

| 布局 | A 的存储 | B 的存储 | K-contiguous 的操作数 | LDS 读 |
|---|---|---|---|---|
| NT | `[M,K]` | `[N,K]` | A、B | 都是 `ds_read_b128` |
| NN | `[M,K]` | `[K,N]` | A | A b128,B 转置读 |
| TT | `[K,M]` | `[N,K]` | B | A 转置读,B b128 |
| TN | `[K,M]` | `[K,N]` | 无 | 都是转置读 |

不对称:A 的 "N" 是 K-contiguous,B 的 **"T"** 才是 K-contiguous。traits 里的 `B_T` 为真表示 B 存成 `[K,N]`,对应的布局字母是 "N"。调用方传逻辑视图 `XQ [M,K]`、`WQ [N,K]`,存储方式从 stride 读出;传转置**视图**,不要拷贝。

`N/T` 和 `ds_read_tr` 是两回事:前者是矩阵的物理朝向,后者是 LDS 到寄存器的重排手段。

---

## #6696 — MXFP8 blockscale bpreshuffle,M > 1024

**问题**:FP8 E4M3 × FP8 → BF16,A scale 1×128、B scale 128×128,E8M0。B 是 preshuffle 过的权重。要覆盖 M 从 1088 到 65536 的各种 shape。

**判断**:一种 pipeline 覆盖不了——大 tile 在 M 大时最省,但 tile 数填不满 CU 时要小 tile,而小 tile 的访存压力更大。于是做了三条 pipeline,让调优器逐 shape 选:

| pipeline | 排布 | 特点 |
|---|---|---|
| `4wave_pin_agpr` | 256×256×128,2×2 | 全部 pin;2 个 LDS stage,pad 32;逐 MFMA 退役调度;1 个 barrier / K tile。只能 `.co` |
| `b_vgpr` / `b_vgpr_overlap` | 1×N(WN ∈ {1,2,4,8}) | B 直接进 VGPR 环;A 走 XOR swizzle 的 LDS 环;`s_waitcnt` 的计数全部是编译期精确值 |
| `m_repeat` | WaveM × 2 | A fragment 环(3 个);两个乒乓 stage |

**scale**:scaled MFMA(`mfma_scale_f32_16x16x128_f8f6f4`)直接吃 E8M0,不做乘法。A 的 scale 在 panel 重填时做一次 4×4 字节转置,每 lane 一个 dword 装 4 个 M repeat 的 scale,`op_sel` 取字节。panel 缓存 16/32/64 个 K128 列。

**调优器的候选筛选**(这是本 PR 的另一半工作):候选从 shape 和资源算出来,只测一遍。

- CU 供给:tile 数对 CU 数;`grid < CU/2` 的几何不进主候选。
- A fragment 驻留:`(BK/128)·(BM/16) ≥ 16` 时 A 不能全部在寄存器里,只留一个最便宜的这类 tile。
- 双驻留:最小 LDS ≤ 80 KiB 的 m_repeat tile(一个 CU 可驻留两个工作组)。
- B 队列:保留"刚好 ≥ 全 A 驻留量"的队列深度。
- 每个合法几何至少留一个低 LDS 的基线;其余用对 trait 值的贪心覆盖。

421 个 shape 上平均 430.7 个候选,已存的 338 个最优配置全部落在候选内。

**结果**(tuned CSV,gfx950 / 256 CU):352 行换成 OPUS,对被替换的 FlyDSL 行中位数 1.057×、几何平均 1.074×、最大 1.361×。按 pipeline:b_vgpr CO 中位数 1.106×,m_repeat 1.083×,pin_agpr 1.026×。最高吞吐 2991.91 TFLOPS(M=49152, N=7168, K=16384,pin_agpr)。

**坑**:

- CO 的入口缓存要同时按镜像和符号作 key(一个镜像里有普通和 `__short` 两个符号)。
- 把 shape 相关的 stride 烤进去的 CO(`STATIC_N`)只对列出的 shape 有效,launcher 要强制检查。
- Clang 22 会在某些没用到的 JIT 几何上崩,从生成参数里剪掉但保留现存的 kernel id。
- `hip_flag_checker` 会**静默丢弃**编译器不认的 flag,所以 pin kernel 必须走 `.co`,并用 `-Werror=ignored-attributes` 构建。

## #7387 — 同一算子,M ≤ 1024

**判断**:M 小时 256×256 / 4–8 wave 的 tile 给不出足够多的工作组去填 256 个 CU,K 循环又短,prologue / epilogue 和 LDS 的交接占了大头。

**做法**:

- `direct_b`:`b_vgpr` 的小 M 版。B 直接进 VGPR,以整个 K panel 为单位排队;A 的 LDS 环 2–8 级;scale 原始字节 DMA 进 LDS,每条 MFMA 读一个字节。
- `staged_b`:`m_repeat` 的小 M 版,A、B 都过 LDS;tile 小到 16×16 单 wave。
- 短 K 驻留模式:K panel 数不超过容量时全部 A panel 一次进来,不设环。`s_waitcnt` 需要立即数,所以对 panel 数做 `readfirstlane` 后在 `static_for` 里选常量。
- 动态 LDS:`extern __shared__`,host 按 K 传字节数。
- split-K ∈ {1,2,4}:grid.z 选 K 分区;fp32 partial 直接写进调用方的 workspace(Python 里 `torch.empty`),复用 A16W16 的 reduce kernel。
- 每 CU 2 个工作组(`WG_PER_CU = 2`),寄存器预算减半到 256。

**结果**:425 个 M ≤ 1024 的行换成 OPUS,中位数 1.089×、最大 1.280×。`direct_b` 约 206 行,`staged_b` 约 112 行;#6696 的 pipeline 也赢了一部分小 M shape。只有 7 个胜出行用了 split-K,全部 K ≥ 16384。

---

## #7933 — BF16 四种布局

**问题**:BF16 × BF16 → BF16,NT 之外还要 NN / TT / TN(训练的 dgrad / wgrad 会把激活和梯度当 B 传进来)。

**判断与设计**:

- 不做转置拷贝。每个操作数按自己的存储独立走两条路径之一:K-contiguous 用 1 条 `ds_read_b128` / 操作数,M/N-contiguous 用 2 条 `ds_read_b64_tr_b16`。四种布局共用主循环,只有 layout builder 和 read 条数不同。
- 256×256 需要 64 + 64 个操作数寄存器和 256 个累加器寄存器,不 pin 就有 move 和 spill → 全部 pin,`.co` 发布。64 个镜像 0 spill。
- pipeline 是模板 A 的参考实现:`k_tile` 里 C10 | C01 | C11 | C00(t+1),`sched_gen` 均摊。8 种 tile(B_M、B_N ∈ {64,128,256},不含 64×64)× direct / split-K workspace × 4 布局。
- LDS 不加 pad,swizzle 全在全局读一侧。

**排查出来的问题**:

| 现象 | 原因 | 修法 | 效果 |
|---|---|---|---|
| NN/TN 256×256 慢约 10% | TR16 读的地址计算留在调度区里,`sched_group_barrier` 不再交错("C01 bunched them") | 每 lane 的 `[e][h]` 读基址在循环外算一次 | 回退消失 |
| LDS 读前有 `vmcnt(0)` | 编译器分不清 LDS 读和在途 LDS-DMA | `__restrict__` 函数参数视图 | B_b 只需 `vmcnt(VMH)` |
| 主循环有 `v_accvgpr` move | 部分 tile 没 pin | 全部 pin,A、B、C 依次打包 | move 76 → 0;对旧镜像性能中位数 1.000 |
| 小 K 上慢 | kernarg 的 load 被分成两轮 | buffer 大小在指针之后内联计算 | 约 0.3 us |
| 奇数 N 时 C 写到下一行 | 描述符只约束行 | 只有最后一列 tile 走逐元素 store | 正确性 |

**kid 选择**:先写了一个凭直觉的规则(0.65 × CU、K ≥ 2048 才 split),再用 234 个 shape × 4 布局的全量扫描重新拟合:0.55 × CU、`K/S ≥ 1024`、单 tile 已达 1.25 × CU 时不 split。5 折交叉验证对逐 shape 最优几何平均 1.046(旧规则 1.049),最差 1.40×(旧 1.57×)。

---

## #7979 — MXFP4 NT,bpreshuffle

**问题**:fp4x2(一个字节两个 FP4)+ 1×32 的 E8M0 scale → BF16。对标现有的 ASM / CK kernel。

**主 pipeline**(2×2,256 线程,`.co`):模板 A。每 K tile(256 个 fp4 = 128 B)每 wave 128 条 MFMA。tile 6 种:256×256、256×128、128×256、128×128、192×256、256×192。变体:无后缀 = 持久化,`_np`,`_sk`(split-K,块内 reduce),`_nob`。

关键点:

- **scale 的 `op_sel` 设计**:问题归结为"怎么让每 lane 一个 dword 里正好装着 MFMA 要的 4 个指数字节"。bpreshuffle 下 scale 是 `e8m0_shuffle` 布局,panel 原样 LDS-DMA,读出后一次 64 位移位,`op_sel = 2·kk`。主循环没有 `v_perm`。
- **持久化接缝**:最后一个 K tile 下面预取下一输出 tile 的 K tile 0 和 scale panel 0;C 的下半延迟到下一 tile 的 prologue。
- **LDS 正好 163840**:A 69632 + B 69632(stride 1088)+ scale 24576。
- **split-K 在 kernel 内 reduce**:partial 用 sc0 sc1 store 到 workspace;thread 0 对每 tile 的计数器做 relaxed device-scope `fetch_add`;最后到的 block 把其余 S−1 份读回来求和写 C。256×256 不提供 split-K(86 个 spill)。

**small pipeline**(1×4,JIT,不 pin):模板 C。A 走 STAGES 深的 LDS-DMA 环,B 和原始 scale dword 走 STAGES 深的**寄存器环**。可选块内 K 拆分 KS ∈ {1,2,4}。

**结果**(tuned CSV):HEAD 上 1464 行里 563 行是 OPUS。相对合并基的 CSV:中位数 1.251×、最大 3.479×(两边来自不同的调优轮次,仅作参考)。M ≤ 64 几乎全是 small kid;M > 2048 是 256×256 的 `_nob` / 持久化 / `_np`。大 shape 最高 5031.93 TFLOPS(M=12416, N=11136, K=12544,对 ASM 160×256 的 4534.45)。

**坑**:`_nob` 的行会被"padded M 查表"拿去服务更小的不对齐的 M → 运行时换成有边界处理的孪生 kernel。> 2³¹ 元素的操作数 → 64 位 tile 基址 + 每 tile 的 32 位范围。split-K 的计数器块每次 launch 都要清零(workspace 可能是新的 `torch.empty`)。

## #7983 — MXFP4 NT,plain(不 shuffle)

**问题**:输入是普通行主序(Triton `gemm_afp4wfp4` 的接口),不能要求 preshuffle。

**与 #7979 的差别**:

- 主 pipeline 里 B 当成 A 处理(8 行 × 128 B 的 chunk,拷贝和读两侧都做 XOR swizzle)。**B 在两种布局下都过 LDS**;preshuffle 在主 pipeline 里省掉的只是 B 的 swizzle。
- **真正的代价在 scale**:global → VGPR → 每个 lane 四元组内的 4×4 字节转置(每 dword 2 条 `mov_dpp` + 2 条 `v_perm`,每 panel 每 wave 16 条 VALU)→ `ds_write` → `ds_read_b64`。转置在 tile t 取、tile t+1 存,安排在 prologue 和 C11 里盖住延迟。
- small pipeline 里 B 也要走 LDS 环,scale 用每个环周期一个 LDS panel。
- 没有 tuned CSV,用代价模型启发式选 kid(`02` §5)。

**量到的**:`async_load_imm` 约 1%;C 的 `nt` store 在 M ≥ 4096 约 1–1.5%;A/B 用 `nt` 慢 20–25%;手调调度与通用均摊持平。两个 PR 之间没有同一轮的 bpreshuffle 对 plain 计时。

---

## #8283 — MXFP8 1×128 blockscale,四种布局,plain B

**问题**:把 #6696 的 NT bpreshuffle 扩到 NN / TT / TN,并且 B 不能要求 shuffle(训练)。

**设计**:模板 B。256×256 和 256×128 两种 tile;变体 PadM(`_pm1`,M 只需整除 16)、GroupM 4/8/16。40 个 kid(每种布局 10 个),全部 0 spill。

- 操作数的消费顺序跟布局走:B 是 K-contiguous 时先消费 A0,否则镜像先消费 B0。
- 转置读用 builtin 而不是 opus 的内联汇编 `tr_load`,结果才能直接进 AGPR、参与调度。
- B 的拷贝按 pass 建 layout、tile 偏移放 SOFFSET,让 B 的 buffer resource 留在 SGPR,消掉 TN GroupM / TT PadM 里的 waterfall loop。
- PadM 要让范围检查看到完整偏移(检查不看 SOFFSET),对齐 shape 上慢约 0.8%,所以单独成变体。

**bank conflict**(本 PR 最有代表性的一步,详见 `05` §3):B 改成 plain 之后在 NT / TT 下变成 K-contiguous,`SQ_LDS_BANK_CONFLICT` 按 K-contiguous 操作数的个数线性上升(TN 2.0M、NN/TT 18.7M、NT 35.5M)。用 reader 地址的微基准选出 pad 64 + `c ^ (r % 4)`,四种布局都回到 2.0M,256×256 的 NT/NN/TT 快 1.5–7%。

## #8026 — MXFP8 1×32,四种布局 + NT bpreshuffle

**问题**:标准 MXFP8(每行每 32 个 K 一个 scale),A、B 的 scale 都是行主序。

**设计**:模板 A(与 #8283 同一个不变式,但 K 循环相位错开一个象限,2 个 barrier、带计数的 `vmcnt(8)`)。tile ∈ {256,192,128}²;变体 `nob` / `np` / 持久化 / `sk`。68 + 17 个镜像,kargs 112 B,K 需整除 256。

- 16×16×128 的 lane 组 `g = lane/16` 持有 K 的 `[32g, 32g+32)`,所以一个 lane 的 K 跨度正好是一个 1×32 scale 组:scale 是"每 lane 一个"。读出来是行主序,要做 4×4 转置(`permlane16_swap` + `v_perm` + `permlane32_swap` + `v_perm`),放在目标寄存器已死的时刻。
- 每趟循环 4 个 K tile:stage、panel 奇偶、scale 的 dword 下标都成为编译期常量,一次 16 B 的 scale 读服务 4 个 tile。
- LDS 不加 pad,256×256 正好 163840。
- 256×256 的 NN/TN 会因为 E_N 个活的读偏移而 spill → "operand e reads at nn_rb ^ (32 e)",只留一个活偏移。

**结果**:DSV4 的 tuned CSV(1×32,M ≥ 1024)18 行全部由 OPUS bpreshuffle kid 胜出,对之前的 FlyDSL 最优 1.01–1.16×,最高 2895.41 TFLOPS(M=16384, N=7168, K=16384)。没有 split-K 或持久化 kid 赢下任何一行;256×256 `nob` 赢了 15 行。

**记录在案的不完美**:`256x256_np_nt` 有 2 个 VGPR spill;持久化 kid 有 2–10 个 SGPR spill。

---

## #8501 — BF16 grouped GEMM(MoE 训练)

**问题**:DeepGEMM 的接口。每个 expert 一个 GEMM:

```
fwd    Y_g  = X_g W[g]ᵀ      m_grouped … nt_contiguous     M 方向参差
dgrad  dX_g = dY_g W[g]      m_grouped … nn_contiguous
wgrad  dW[g] += dY_gᵀ X_g    k_grouped … tn_contiguous     K 方向参差,fp32 累加
```

**设计**:tile body 直接沿用 #7933 的稠密 pipeline(layout、swizzle、`sched_gen`、pin 都不变),改的只有 tile 坐标和 buffer 视图的来源。分组用两次 launch:

1. **plan kernel**(1 个工作组,1024 线程):M-grouped 统计每组的行数和首行(LDS 上的 `ds_add` / `ds_min`);K-grouped 用 Hillis-Steele 前缀和算偏移,并把长组切成段。
2. **主 kernel**:每个工作组一个 (group, M tile, N tile)。launch 的是 tile 数的上界,多余的 block 立即退出。每个 block 用 wave 前缀和(6 步 `ds_bpermute`)找到自己的 tile。

参差的边界全部用**每 tile 的 buffer 范围**处理,不用 mask。

**量到的**:tile 排序带宽 4:M-grouped +8%、K-grouped +3.5%。混合行高的代价 100 / 91 / 65。plan kernel 路径对原先传 `ks` 的路径 0.99×,对旧的只传 layout 的路径 1.04×。按组两次扫描的旧查找在 G = 896 时 −10%。

**bug**(`727805246`):plan kernel 的 `ds_add` / `ds_min` 之后直接 `s_barrier`,没有 `s_waitcnt lgkmcnt(0)`。约 0.5% 的 launch 里某个 group 的 rows 读成 0,它的输出行没写。修法是两个 barrier 前各加一条 wait;修后 nn、nt 各 5000 次 launch 0 错。规则见 `04` §7。

## #8502 — FP8 blockscale grouped

#8501 的 FP8 版:MFMA 16×16×128,`B_K = 128`,E8M0 scale 不 shuffle;M-grouped 的 A scale 1×128、B scale 128×128,K-grouped(wgrad)两边都是 128×1。tile 只有 256×256 和 256×128,没有混合行高。tile body 是模板 B(每 K tile 1 个 barrier),分组机制抄自 #8501。

**待处理**(用 `scripts/co_inspect.py` 在已发布的镜像上确认过,见 `09` §8):

- M-grouped 的 4 个镜像里,plan kernel 是 `ds_write2st64_b32 → s_barrier` 和 `ds_add_u32 + ds_min_i32 → s_barrier`,中间没有 `s_waitcnt lgkmcnt(0)`。这就是 #8501 在 `727805246` 修掉的 race;源码在 `opus_gemm_pipeline_a8w8_blockscale_grouped_gfx950.cuh` 的 `m_grouped_plan_body`(第 489、505 行)。照 #8501 补两条 wait 并重建镜像。
- K-grouped 的 plan kernel(本 PR 2 个镜像、#8501 8 个镜像)在前缀和的每一步都是 `ds_write_b32 ×2 → s_barrier → 其他线程 ds_read`,共 10 处。#8501 的修复没有动它。写法和修复前的 M-grouped 同类,建议一并补上。
