# 11 Grouped GEMM:和稠密 GEMM 的区别、优化时要盯的点

对象:#8501(BF16)和 #8502(FP8 blockscale)的 MoE 训练用 grouped GEMM。接口对齐 DeepGEMM。

一句话:**tile 内部的 pipeline 和稠密版完全一样,不一样的全在"tile 从哪来"。** 所以 `04`、`05`、`10` 的规则照用;这一页只讲多出来的部分。

---

## 1. 它算的是什么

每个 expert 一个 GEMM,expert 之间行数参差:

| 入口 | 用途 | 形状 | 参差的维 | 布局 |
|---|---|---|---|---|
| `m_grouped_*_gemm_nt_contiguous(a, b, d, grouped_layout)` | 前向 `Y_g = X_g W[g]ᵀ` | a `[M,K]`,b `[G,N,K]`,d `[M,N]` | M(每组的 token 数) | NT |
| `m_grouped_*_gemm_nn_contiguous(...)` | dgrad `dX_g = dY_g W[g]` | b 读成 `[G,K,N]` | M | NN |
| `m_grouped_*_gemm_nt_masked(a, b, d, masked_m, expected_m)` | 推理 decode | a `[G,max_m,K]` | M | NT |
| `k_grouped_*_gemm_tn_contiguous(a, b, d, grouped_layout, c=None)` | wgrad `dW[g] += dY_gᵀ X_g` | a `[R,M]`,b `[R,N]`,d `[G,M,N]` | **K**(每组的行数) | TN |

- **M-grouped**:`grouped_layout` 是 int32 `[M]`,每行所属的组号,padding 行为 −1;每组从 128 的倍数行开始。
- **K-grouped**:`grouped_layout` 是 int32 `[G]`,每组的行数;组 g 的行从"前面各组行数向上取整到 128 之和"开始。输出可以是 bf16,也可以是 fp32 的读-改-写累加。
- NN 在 Python 侧就是传 `b.transpose(1, 2)` 这个视图,host 从 stride 判断出 B 的存储方式,选 `_nn` 或 `_nt` 镜像。

## 2. 和稠密 GEMM 的区别

| 方面 | 稠密 | grouped |
|---|---|---|
| launch | 1 个 kernel | **2 个**:plan kernel(1 个工作组、1024 线程)+ 主 kernel。masked 变体没有 plan |
| 工作组 → tile | `wgid` 直接除出 (行, 列) | 每个 block 先**查表**:自己属于哪个 (group, M tile, N tile) |
| grid 大小 | 精确的 tile 数 | tile 数的**上界**;多出来的 block 进来就退出 |
| 参差的边界 | M / N 的尾部 | 每个 group 都有自己的尾部;K-grouped 连 K 的循环次数都是每 tile 不同 |
| tile 行高 | 一个 kernel 一种 | BF16 M-grouped:一个 kernel 里放 256 / 192 / 128 三种 body,按组挑 |
| tile 顺序 | N 最快 / GroupM | 4 个 M tile 一带、M 最快 |
| 输出 | 覆盖写 | K-grouped fp32:读-改-写,且要**保序** |
| 地址范围 | 整个矩阵一个 32 位范围 | G 个 B 矩阵、很长的 M:每 tile 64 位基址 + 只覆盖本 tile 的 32 位范围 |
| split-K | host 决定 S | K-grouped:plan kernel 把长组切成段 |
| 选 kid | tuned CSV / 启发式 | Python 里按 N 直接选(`b_n = 256 if n >= 256 else 128`),不走 CSV |
| 正确性的难点 | 布局、边界 | **并发**:plan kernel 的 LDS 同步、段之间的顺序、跨 XCD 的可见性 |

tile 内部:#8501 的 commit message 写的是"The grouped tile body reuses the dense body text except the tile / view setup and the wgrad epilogue"。layout、swizzle、`sched_gen`、pin、MFMA helper 原样来自 #7933;#8502 的 tile body 来自稠密的 MXFP8 1×128 pipeline。

## 3. plan kernel

### 3.1 M-grouped:统计每组的行数和首行

输入 `grouped_layout[M]`,输出 `rows[G]`、`first[G]`(G ≤ 4096)。

- LDS 上两个数组 `s_rows`、`s_first`,初始化为 0 和 M;barrier。
- 1024 个线程跨步扫所有行。一个 wave 的 64 行如果全属于同一组(`ballot_w64(g != readfirstlane(g)) == 0`),只由 lane 0 做一次 `fetch_add(64)` 和 `fetch_min`;否则每个有效 lane 各加 1。
- barrier;写出 `rows[g]`、`first[g]`。
- 组在 layout 里的出现顺序随意:首行是用 min 找的。

### 3.2 K-grouped:前缀和 + 切段

- 每线程一个组,用 Hillis-Steele 前缀和(每一步过一次 LDS、两个 barrier)算出每组的行偏移 `off_g` 和它的第一个整段的下标。
- 输出工作项表 `{group, row0, rows, seg | nseg << 16}`:前面是所有整段(按组排),后面每组一项余段。**段 s 的 grid 槽位排在 s+1 之前**,后面保序要用到。
- 段长由 Python 算:`seg = min(max(rows·tiles // (cu_num·2) // 128·128, 8192), cap)`——一段不超过半个 CU 的工作量,至少 8192 行。bf16 输出不做读-改-写,所以不切段。
- 越界保护:段长超过 32 位偏移能表示的范围直接 `__builtin_trap()`。

### 3.3 plan kernel 的规则(出过 bug)

plan kernel 全是"写 LDS → barrier → 别的线程读"。**每个 barrier 前都要 `s_waitcnt_lgkmcnt(0)`**:barrier 只同步程序计数器,LDS 的写和原子操作可能还没完成。

- #8501 的 M-grouped 漏过:约 0.5% 的 launch 里某组的 rows 读成 0,主 kernel 不给它分 tile,输出行没写。修复是两个 barrier 前各加一条 wait(`727805246`)。
- `scripts/co_inspect.py` 在已发布镜像上仍然标出:#8502 的 M-grouped plan(没带上这个修复)、两个 PR 的 K-grouped plan(前缀和每一步的 `ds_write_b32 ×2 → s_barrier`,共 10 处)。详见 `09` §8。

写新的 plan kernel 时把 `co_inspect.py <image>.co --symbol '_plan$'` 的退出码当门禁。

## 4. 主 kernel:每个 block 怎么找到自己的 tile

### 4.1 M-grouped

每个工作组进来先算"我是第几个 tile、属于哪组":

1. `c = ceil(G / 64)`,lane `l` 负责组 `[l·c, l·c + c)`,把这些组的 tile 数加起来;
2. wave 内做一次前缀和(6 步 `ds_bpermute`),得到每个 lane 的累计 tile 数;总数在 lane 63;
3. `wgid ≥ tiles·tiles_n` 的 block 直接返回;
4. 用 `ctz(ballot(t < 累计))` 找到 tile 落在哪个 lane,再在那个 lane 的 `c` 个组里用第二次前缀和定位。

这是改过一版的:原先"每步扫 64 个组、扫两遍",每个 block 每 64 个组要两次相互依赖的 load,**G = 896 时慢 10%**。

host 的 grid 上界:contiguous 是 `(chunks + G + 1) / 2`(chunks = M / 128);masked 是 `G·ceil(max_m / 256)`。上界成立依赖一个不变式——**每组的 tile 数 ≤ ceil(rows / 256)**——混合行高的代价表改了要重新验证它。

### 4.2 混合行高(BF16 M-grouped)

一个 kernel 里三个 body(256 / 192 / 128 行,同一个 B_N 和布局,共用一块按最大的算的 LDS)。每组挑代价最小的组合:

```cpp
constexpr int MIXED_COST[3] = {100, 91, 65};   // 256 / 192 / 128 行 tile 的运行时间,以 256 为 100
```

例:2176 行 → 8 个 256 + 1 个 128;146 行 → 1 个 192;64 行 → 1 个 128。

- 192 行的 tile 只在 A 是 K-contiguous 时可用(E_M = 3,转置读的 swizzle 需要 2 的幂)。
- 三个 body 用 `if / else if / else` 分派,每个 body 各自跑到底:pin 住的值不能跨分支。
- 实测的代价范围:192 行是 87–96,128 行是 62–73。192 行不便宜多少,因为它读 B 的次数和 256 行一样。

#8502 没有混合行高:每组 `ceil(rows / 256)` 个 256 行的 tile。

### 4.3 tile 的排列顺序

```cpp
constexpr int MIXED_BAND = 4;   // 4 个 M tile 一带,M 方向最快
```

工作组是按 XCD 轮转派发的。4 个 M tile 一带、带内 M 最快,使一个 B tile 被这一带的 tile 连续使用,同时每个 XCD 在跨 N tile 时留着同一块 A。

实测:M-grouped 比"N 最快"快 8%,K-grouped 快 3.5%。带宽 2 或 4 都行;**3 或 6 反而慢 3%**,K-grouped 用 8 慢 1%。

### 4.4 参差的边界:全部用 buffer 范围

不用 mask、不用分支。每个 tile 给 A、B、C 各建一个视图:64 位基址,范围刚好到有效数据结束。

- M-grouped:A 的范围是 `rows_in · stride_a`,`rows_in = min(m_end − row, B_M)`。越界的 load 读回 0,越界的 store 被丢弃。
- K-grouped:A / B 的范围止于本段的最后一行;循环次数 `loops = max(2, ceil(k_rows / B_K))`(BF16 的 pipeline 至少要 2 个 K tile),超出的行读回 0。空组就是用两个全 0 的 K tile 算出 C = 0。
- FP8 的 K-grouped 把**完整偏移**放进参与范围检查的操作数里(范围检查不看 SOFFSET),这样 K 方向的越界才拦得住。
- N 的尾部(BF16 M-grouped):和稠密版一样,越界列的 store 偏移设到 2³¹ 字节;N 不是向量宽度的倍数时最后一列 tile 走逐元素路径。
- contiguous 布局下,组内对齐到 128 的 padding 行也会被算、被写(`m_end` 是对齐后的末尾)。

### 4.5 K-grouped:读-改-写与保序

fp32 输出时每个段的 tile 都要 `C += …`。两个问题:

1. **读谁**:段 0 读 `src`(可选的 `c`;没有就给范围 0,读回 0),后面的段读 C 自己。
2. **顺序**:同一个 (group, tile) 的各段必须按段号依次累加,结果才 bit 级可复现。做法是每个 (group, tile) 一个 `turn` 计数器:
   - thread 0 自旋:`while (atomic_load(turn) != seg) s_sleep(2)`,然后 acquire fence;
   - 写完 C 之后 release fence、barrier,thread 0 把 `turn` 置为 `seg + 1`。
   - 段 s−1 的槽位排在前面、先被派发,所以不会出现"前一段在等后一段"。
   - fence 的作用:wave 0 自旋结束后的 acquire fence 会失效本 CU 的 L1 和别的 XCD 可能改过的 L2 行;其他 wave 在随后的 barrier 之后才读 C。

读-改-写的 source load 在把 C stage 进 LDS **之前**就发出去,用 staging 的时间盖住它的延迟。

原地 `+=`(`c` 和 `d` 是同一块内存)时空组整个跳过。

## 5. 优化时要盯的点(按影响排)

| # | 盯什么 | 为什么 | 怎么量 | 参考 |
|---|---|---|---|---|
| 1 | **空 block 和查表的代价** | launch 的是上界,每个 block 都要先查表;组多、每组行少时这部分占比高 | `rows` 很小的分布("tiny":每组 [1, 63] 行)上的总时间;ATT 里主 kernel 开头到第一条 MFMA 的周期 | 旧查表 G = 896 时 −10% |
| 2 | **tile 行高的组合** | 短组用 256 行的 tile 是浪费 | 每组 padding 后的行数 / 实际行数;`MIXED_COST` 是否还是实测值 | 100 / 91 / 65 |
| 3 | **tile 顺序** | L2 里 B 的复用 | band = 2 / 4 / 8 对"N 最快"的整卡计时 | +8% / +3.5% |
| 4 | **热点组**(K-grouped) | 一个 expert 的行数远多于别人时,它的 tile 在少数 CU 上串行 | "one_group"和 zipf 分布上的时间;段长和 CU 数的关系 | 段 ≥ 8192 行,≤ 半个 CU 的份额 |
| 5 | **读-改-写的等待** | 自旋等 `turn`、fence 失效缓存 | 段数多的 shape 上 epilogue 的周期;`s_sleep` 的次数 | 无数字 |
| 6 | **plan kernel 的占比** | 它是串行前置,组少、矩阵小时不可忽略 | 两个 kernel 各自的时间(`rocprofv3 --kernel-trace --stats`) | plan 路径对"host 传 ks"0.99× |
| 7 | **epilogue 的 spill** | thread id 活过整个主循环会 spill(256×256 bf16 K-grouped) | `check_build_info.py`;做法是在 epilogue 里用不透明掩码的 `mbcnt` 重算 | — |
| 8 | **tile 内部** | 和稠密版相同 | `co_inspect.py --sequence` 对稠密版的序列(`10` §2) | 应当一致 |

第 8 条可以直接验证:grouped 镜像的最内层循环,指令构成应和对应的稠密镜像相同。实测 #8502 M-grouped 256×256 NT 的主循环(每趟 2 个 K tile)是 128 MFMA、32 LDS-DMA、72 DS read,与 #8283 稠密 NT 一致。

## 6. 循环流程里要改的地方(对 `09`)

- **P0 的 shape 集合换成"分布集合"**。#8501 开发时用的五种 token 分布:balanced、deepgemm、zipf、one_group、tiny;形状来自 GLM-5.3 / Kimi-K3(例:G = 32,fc1 4096×6144;G = 112;G = 896)。守护集合要包含 tiny 和 one_group。
- **G1 加一条**:`co_inspect.py <image>.co --symbol '_plan$'` 无隐患。
- **G2 加三条**:
  - padding 行填 NaN,检查有效行不受影响;
  - 同一输入跑上千次(#8501 的 bug 是 1500 次里 7 次),结果逐次相同;
  - K-grouped fp32:切段和不切段的结果 bit 相同。
- **缺口分解多一项**:`T = plan + 空 block 与查表 + 各 tile 的时间`。前两项在稠密版里没有;先用 tiny 分布把它们量出来。
- **阶段 F(整卡层)的变量换成**:band 宽度、`MIXED_COST`、段长的两个常数(`_SEG_SHARE = 2`、`_SEG_MIN = 8192`)。
- **停止条件**:tile 内部达到稠密版的水平之后,剩下的都在派发层;再优化 tile body 没有意义。

## 7. BF16 版和 FP8 版的差别

| | #8501 BF16 | #8502 FP8 blockscale |
|---|---|---|
| MFMA / B_K | 16×16×32 / 64 | 16×16×128 / 128 |
| tile body 的模板 | A(2 个 barrier / K tile) | B(1 个 barrier / K tile) |
| tile | m_grouped 256×256、256×128;k_grouped 4 种 | m_grouped 256×256、256×128;k_grouped 256×256 |
| 混合行高 | 有(256 / 192 / 128) | 无 |
| N | 任意(有尾部路径) | 必须整除 B_N |
| scale | 无 | M-grouped:A 1×128、B 128×128;K-grouped:A、B 都是 128×1(沿行方向) |
| scale panel | — | LDS 里缓存 64 个 K128 列(B scale 按列时 32 个) |
| LDS(256×256) | 135168 / 139264(fp32 输出) | 152064 / 151552 |
| 镜像数 | 12 | 6 |
| 测试 | 开发时有 714 行的测试,从 PR 里拿掉了 | PR 里没有测试文件 |
| plan kernel 的 wait | M-grouped 已修;K-grouped 未动 | M-grouped、K-grouped 都未修 |

最后两行是这两个 PR 目前最该补的:测试和 plan kernel 的 wait。
