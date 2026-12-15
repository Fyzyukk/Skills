# 06 优化手段清单

按"先判断什么 → 再做什么"组织。每条给出触发条件、做法、量到的效果和出处。没有数字的写"无数字",不要当成已证明有效。

细节分别在:pipeline 排布 `04`,LDS `05`,判定方法 `02` / `03`。

---

## A. 形状与派发(先于一切)

| # | 触发条件 | 做法 | 效果 | 出处 |
|---|---|---|---|---|
| A1 | `tiles > CU` | 最大 tile(256×256) | 单位代价最低:R(256×256) 6.7e-8 vs R(128×128) 8.3e-8 us/MAC | #7983 |
| A2 | `tiles ≤ CU` | 一 tile 一 block 的 `_np`,去掉跨 tile 代码 | SGPR spill 10–18(persistent 是 23–28);M ≤ 2048 时调优器常选它 | #7979 |
| A3 | `tiles > CU` | 持久化:grid = min(tiles, CU),预取下一 tile、延迟下半 C | tile 接缝藏进计算 | #7979 #8026 |
| A4 | M、N 整除 tile | `_nob`:去掉边界处理 | #8026 的 DSV4 调优 18 行里 15 行胜出 | #7979 #8026 |
| A5 | `tiles < CU` 且 K 长 | split-K,S ∈ {8,4,2},`tiles·S ≤ CU`、K/S 仍够长 | 填满 CU;#7387 有 7 个 split-K 胜出行,全部 K ≥ 16384 | #7933 #7387 #8026 |
| A6 | M 很小、K 很长 | 块内 K 拆分(wave 各算不同 K tile,LDS 里求和) | 16×32 KS2/KS4 赢 243 行;M=128,N=128,K=423168 上对原 CSV 的 ASM 行 3.48×(两次调优的对比,仅供参考) | #7979 |
| A7 | M ≤ 1024 | 小 tile + `WG_PER_CU = 2` + 短 K 驻留模式 + 动态 LDS | 425 个小 M 行,对被替换的 FlyDSL 行中位数 1.089×、最大 1.28× | #7387 |
| A8 | 每组行数参差(MoE) | 一个 kernel 放 256/192/128 三种行高,按组取最小代价组合(`MIXED_COST = {100, 91, 65}`) | 无端到端数字 | #8501 |
| A9 | workgroup 按 XCD 轮转派发 | tile 排序:4 个 M tile 一带、M 方向最快("blocks share a B tile") | M-grouped +8%,K-grouped +3.5%;带宽 3 或 6 是 −3% | #8501 |
| A10 | M 很大 | GroupM 4/8/16:每个 N 列里先走完一组 M tile;偶数网格下 2×2 光栅 | 无数字;`M ≥ 16384` 时默认选 gm16 | #6696 #8283 |
| A11 | 热点 group 的 K 很长(wgrad) | plan kernel 把长组切成段(≥ 8192 行、≤ 半个 CU 的份额),用 turn 计数器保序累加 | 结果 bit 级可复现;无性能数字 | #8501 |

## B. 访存:让它藏起来、少发、发得稀

| # | 触发条件 | 做法 | 效果 | 出处 |
|---|---|---|---|---|
| B1 | 任何全局读 | 16 B/lane(`dwordx4`),一条搬连续 1 KB | TA 层 64 B/cycle,是 `dwordx2` 的 2 倍 | PDF 表 5 |
| B2 | 操作数要进 LDS | LDS-DMA(`buffer_load … lds`),不经 VGPR | producer 不占寄存器 | 全部 |
| B3 | 预取深度不够 | 两个 LDS stage,copy 提前 2 个 K tile | `04` §2 | 全部 |
| B4 | barrier 处的 `vmcnt(0)` 吃掉预取 | 带计数的 `vmcnt(k)`;小 pipeline 里用编译期算好的精确值 | 刚发的 copy 跨过 barrier 继续飞 | #7933 #7979 #8026 #6696 |
| B5 | 编译器在 LDS 读前插 `vmcnt(0)` | `__restrict__` 函数参数视图 | 无数字(没有它 B4 不成立) | #7933 #7979 #8026 #8501 |
| B6 | VMEM 扎堆 | `sched_group_barrier` 均摊;DS read 靠前 | 手调的 256×256 调度与通用均摊"measured equal" | #7983 |
| B7 | 每次 LDS-DMA 都写 m0 | `async_load_imm`:LDS 偏移进 MUBUF 的 12 位立即数 | 旧写法 4× m0 写、约 2× SGPR spill、慢约 1% | #7983 |
| B8 | M 小、B 可 preshuffle、`T_M = 1` | B 直接 global → VGPR,排队若干份 | #6696 的 b_vgpr CO 对 FlyDSL 中位数 1.106×、最大 1.361× | #6696 #7387 #7979 small |
| B9 | B 是权重 | 离线 preshuffle 成 MFMA lane 顺序(`shuffle_weight(16,16)`);scale 用 `e8m0_shuffle` | LDS 映像 = 全局映像,B 不用 swizzle;scale 原样 DMA、主循环无转置 | #7979 |
| B10 | B 是激活 / 梯度(训练) | **不能** preshuffle:支持 plain B,B 复用 A 的 builder | 功能需要;代价见 `04` §9 的 scale 路径 | #7983 #8283 |
| B11 | scale panel 的拷贝 | sfa / sfb 分在两个 tile 里发 | 一条 panel 拷贝"~5x an A/B copy on the TA" | #8026 |
| B12 | 首个 kernarg 读慢 | 指针之后再算 buffer 大小,kernarg 的 load 合成一轮 | 小 K 上约 0.3 us | #7933 |
| B13 | 短 K | 所有 panel 一次 DMA 进来并驻留,不设环、少 barrier | 属于 A7 的一部分 | #6696 #7387 |
| B14 | C 的 store | 过 LDS 拼成整行段再写,non-temporal | M ≥ 4096 约 1–1.5% | #7983 等 |
| B15 | A/B 的 load | 保持默认缓存策略,不要 `nt` | `nt` 慢 20–25% | #7983 |

## C. 计算:让 MFMA 背靠背

| # | 触发条件 | 做法 | 效果 | 出处 |
|---|---|---|---|---|
| C1 | 大 tile 寄存器吃紧;循环里有 `v_accvgpr` move | 操作数和累加器全部钉到固定 AGPR/VGPR(`[[clang::amdgpu_pin_agpr/vgpr]]`,需要定制 LLVM,所以以 `.co` 发布) | 64 个 kernel 0 spill;主循环 move 76 → 0 | #7933 |
| C2 | pin 的值跨分支/循环出口 | 控制流拉直:每趟 2(或 4)个 K tile、once-loop、`unroll(disable)` | 保住 C1 | #7933 #8026 |
| C3 | pin 经过 copy 丢失 | 作为一个 8 寄存器的值来 pin;或 MFMA 处 `asm volatile("" : "+a"(…))` | 无 AGPR→VGPR 拷贝 | #8026 #8283 |
| C4 | 寄存器只够放一份操作数 | 象限轮转 / 逐 MFMA 退役:原地覆盖 | `04` §3、§4 | 全部 |
| C5 | 最后一个 fragment 随最后一条 MFMA 才退役 | 下一份值提前读进备用寄存器 | tile 末尾的 LGKM 等待不再真等 | #6696 #8283 |
| C6 | C11 的退役顺序 | 列优先 / 对角线顺序跑 MFMA | B1 的 fragment 尽早可覆盖 | #6696 #8283 |
| C7 | 首个 K tile 清零累加器 | 第一条 MFMA 用字面量 C=0 | 省掉这些累加器的单独清零 | #7979 #8283 |
| C8 | scale 的字节选择 | 打包成每 lane 一个 dword,MFMA 的 `op_sel` 选字节 | 主循环里没有 scale 的 VALU | #6696 起全部 |
| C9 | scale 对齐需要两次 32 位移位 | 两个 dword 当一个 64 位值移一次 | scale 读出的 VALU 减半 | #7979 |
| C10 | 调度区里有地址计算 | 读基址提到循环外,循环内只加立即数 | 修掉 NN/TN 256×256 约 10% 的回退 | #7933 |
| C11 | transposed read 用的是内联汇编 | 改用 builtin(`__builtin_amdgcn_ds_read_tr8_b64_v2i32`) | 结果能直接进 AGPR 并参与调度 | #8283 |
| C12 | 转置布局(NN/TT/TN) | 不做转置拷贝:按原存储搬进 LDS,用 `ds_read_b64_tr_*` 读出 MFMA 顺序 | 四种布局共用主循环 | #7933 #8283 #8026 |
| C13 | E_M 大 | A fragment 环(只留 3 个在寄存器) | #6696 m_repeat 对 FlyDSL 中位数 1.083× | #6696 |

## D. LDS

| # | 触发条件 | 做法 | 效果 | 出处 |
|---|---|---|---|---|
| D1 | K-contiguous 操作数的 `ds_read_b128` 冲突 | slot pad 64 + `c ^ (r % 4)`(或不加 pad 的更宽 XOR) | 冲突 18.7M / 35.5M → 2.0M;256×256 NT/NN/TT +1.5–7% | #8283 |
| D2 | 转置读 4 路冲突 | `c ^ (k / 2)` / 窗口置换 | 无数字 | #8283 #8026 #7933 |
| D3 | C staging 冲突 | 行 stride `B_N + 8` | 无数字 | 全部 |
| D4 | LDS 超 160 KiB | scale panel 调小(sp16/32/64);不加 pad 的 swizzle;C 分两块区域轮流 | — | #6696 #8026 #7933 |
| D5 | 想驻留 2 个工作组 | LDS ≤ 80 KiB 的 tile | 调优器把它们加入候选 | #6696 |

## E. 尝试过、没有收益或不能做的

| 做法 | 结果 | 出处 |
|---|---|---|
| split-K 的 256×256 tile | 寄存器不够("86 spilled"),不提供 | #7979 #8026 |
| 手调 256×256 的 MFMA/访存交错 | 与通用均摊持平,删掉 | #7983 |
| A/B 的 load 用 `nt` | 慢 20–25% | #7983 |
| split-K 的 reduce 用 agent-scope fence | 在 gfx950 上会回写/失效整个 L2;改用 sc0 sc1 + relaxed 计数器 | #7979 |
| PadM 作为默认 | 对齐的 shape 上慢约 0.8%,做成单独变体 | #8283 |
| 小 tile 不 pin、提示 2 WG/CU | 后来改回全部 pin + 提示 1:小 tile 的驻留由实际寄存器/LDS 用量决定(128×64 仍是每 SIMD 3 wave) | #7933 |
| 把 TR 读写成每 k 行查偏移表 | 改成一次拷贝覆盖 64/E 个 k 行,swizzle 只依赖 lane 和 wave | #7933 |
| 带宽 3、6 的 tile 排序 | −3%(4 是 +8%) | #8501 |
| 按 group 两次扫描找 tile | G = 896 时 −10%;改成 lane 分段 + wave 前缀和 | #8501 |

## F. 使用顺序

1. A(形状):算 tiles 对 CU、padding、AI。这一步选错,后面全白做。
2. 画出 `04` §2 的不变式,列退役表,定 barrier(B3、C4)。
3. 反汇编清零 spill 和多余的 `vmcnt(0)`(B4、B5、C1–C3)。
4. ATT 看 MFMA 间隔,把超出的归因到具体指令(B6、B7、C5、C10)。
5. PMC 量 LDS 冲突(D1–D3)。
6. scale 和回写(C8、C9、B11、B14)。
7. 最后才是缓存策略和 tile 排序(B15、A9、A10)——它们要在整卡上量,单 CU 的 trace 看不出来。
