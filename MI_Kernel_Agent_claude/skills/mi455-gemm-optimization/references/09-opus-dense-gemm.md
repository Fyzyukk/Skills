# 09 普通 OPUS GEMM：从一个输出块到整张矩阵

这里的 dense GEMM 是**一组形状、单矩阵、无 split-K**。先固定普通布局下的正确实现，再分别改变分工（`10`）、权重归属（`11`）和读址。Grouped GEMM / MoE 处理多组矩阵，见 `06` §2；与把几个 WG 组成 Cluster 是两件事。来源和代码版本见 `08` §4。

## 1. 普通 OPUS GEMM（dense GEMM）的坐标与预排契约

以 MI450 推理例子 `C[M,N] = A[M,K] × W[N,K]ᵀ` 为主线。B 指权重 W；逻辑上 B[k,n] 对应 W[n,k]。先写清量化、scale、物理 stride、对齐、输入与输出别名和是否有 bias。下面假设 A 为 FP8、W 为打包 FP4，两侧各 32 个 K 元素配 1 B scale，FP32 累加，最后转换输出。K 始终按**逻辑元素**计。

- **准备权重**：静态 B 在权重变更时预排一次。普通 preshuffle 决定读块内部的字节顺序，不保证地址归属某个 HBM 域。把 B、B-scale 的格式版本与所选 reader 绑定；不能只传 `is_shuffled=true`。A 和 A-scale 按实际输入契约处理。
- **Host / traits**：检查 shape、步长、支持的 MMA 类型、尾块和分区；把 BM、BN、BK、计算/搬运 wave 数、stage 跨度和对齐固定在 traits 中。核对实际 dispatch 的 kid、符号和 CO，不用 fallback 冒充新实现。
- **Kernel**：约定 x=M、y=N。普通 grid 为 `(ceil(M/BM), ceil(N/BN), 1)` 个 WG。`mt=block_id_x()`、`nt=block_id_y()`，这一组独占从 `(mt*BM, nt*BN)` 开始的一个 C 块。不同 WG 不分摊 K，因此无需跨组归约。若项目选 x=N，启动维度和索引必须一起交换。

## 2. 算例：64 × 512 × 128 的分工和字节

取 `M=64, N=1048576, K=16384`，`BM=64, BN=512, BK=128`。普通版启动 2048 个 WG，各走 128 步 K。以下是预算推导，不是最优参数或该 SKU 的实测。

**读 A / B 图时区分切片形状和移动方向。** 固定起点 `(m0,n0)`，A 的 64 行与 Wᵀ 的 512 列不变。第 1 步取 A 的第 0–127 列和 Wᵀ 的第 0–127 行；第 2 步都换到 128–255。A 的竖条沿 K 向右，Wᵀ 的横条沿 K 向下，乘积加到**同一个** 64×512 累加区。若画未转置的 W[N,K]，它也向右。这是逻辑坐标，不是预排后的字节地址。

| 每 WG 每 K 步 | 计算 | 有效字节 |
|---|---|---:|
| A | 64 × 128 | 8,192 |
| B | 512 × 128 / 2 | 32,768 |
| A-scale、B-scale | (64 + 512) × 128 / 32 | 2,304 |
| 合计 | 无 padding、全部过 LDS | 43,264（42.25 KiB） |

256 线程是 8 个 Wave32。若都参加计算，按 2×4 排，每 wave 负责 32×128；以合法的 16×16×128 scaled WMMA 为例，每步每 wave 有 2×8 次矩阵运算。整个输出同时存活时每 lane 至少 128 个 FP32 累加值，另算片段、地址和 scale。增设专职 producer 必须重算线程和消费分区。`gemm_roofline.py tile` 是同类型 A/B 模型，**不能**用单个 `--dtype mxfp4` 代算这笔混合精度；算完 LDS 字节用 `resident`，见 `10` §4。

## 3. 单槽 K 循环：搬运、就绪、累加、释放

先用整块、单槽、无组播验证。下面是逻辑伪代码，调用点不代表具体 OPUS wrapper。A/B/scale 由各自指定的完整 wave 发起，所有参与者必须经过同样的 WG 同步点。

```text
(m0, n0) = (mt * BM, nt * BN); acc = 0
for kt in range(K / BK):                         # 这里假定整除
    producer: issue(A, SA, m0, kt); issue(B, SB, n0, kt)
    各发起 wave: 等自己的搬运完成                  # TDM 单槽先等 tensorcnt=0
    全 WG: ready                                  # 现在才可跨 wave 消费
    consumer: LDS → VGPR；等相应 DS 读完成；全波 scaled WMMA 累加到 acc
    全部读者: 完成对本槽的最后一次读取
    全 WG: free                                   # 下一步才可覆盖
排空未决操作；对 acc 做约定的 epilogue；按 (m0, n0) 写回一次
```

实际入口查 `opus::make_tdm`、`async_load`、`opus::s_wait_tensorcnt<0>()` 和 `opus::sync_threads()`；普通 load、ASYNC 与 DS 等不同计数器，不能一条 wait 代替。按选定的 `make_wmma` / adaptor 核对 A、B、scale 和 C 坐标；交换 AB 的例子不能原样套 `03` §1 的非交换写回。对尾块用受支持的边界读或完整回退；无效 lane 不得跳过 WMMA 或全组同步，只裁剪实际写回。

## 4. 普通 B 读错列时，先沿同一半块追地址

固定一个 `nt`、半块 `h=0/1` 与 K 步 `kt`。在本例 16 行一组的 B 预排中，行组跨度是 `16*K/2 = 8*K` 字节；每次读 128 个 K，每组取 1024 B。第 `g=0..15` 组的字节起点是 `(32*nt + 16*h + g)*(8*K) + 1024*kt`。16 组有效载荷共 16 KiB；连续的是 **LDS 目的区**，源行之间有跨度。B-scale 要独立按其格式取数。

```cpp
// 示例：合法完整半块、紧凑 LDS；以 u8 为单位，维度须可表示。每个 h 各有一个窗口。
using WB = opus::tdm<opus::u8_t, opus::seq<1024, 16>>;
auto w = opus::make_tdm<WB>(lds_half, Bps, 8u*K, N/16, 8ull*K, 0u, 32u*nt + 16u*h);
// 从 kt=0 开始。单槽时，在 §3 对应的 issue 点：
w.async_load();
// 下一步有效时，在下一次 issue 前将源窗口沿 dim0 推进：
w.move(1024);
```

`make_tdm` 的 shape 是**整个视图**，tile 形状由 `WB` 给出。例子中元素恰好为字节；换类型时核实单位和乘法位宽。每处理新任务重新构造或重置窗口、累加器和槽位。多槽时预取第 `kt` 步到 `slot=kt%stages`；源按 kt，LDS 按 slot。按 `04` §4 单独核对预填、稳态、排空和回绕。用非对称输入检查首个错误 `(m,n,k)`、scale 分组和所有输出，先过 `06` §3，再谈重叠与性能。
