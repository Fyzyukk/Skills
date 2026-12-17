# 10 WG / WGP、Cluster 与 Persistent：三个独立的选择

从 `09` 的普通 OPUS GEMM 出发：一个 WG 算多大？哪些 WG 值得合作？启动多少组、每组算几个任务？这三个问题不应共用一个参数。硬件语义见 I5 §2.3、§10，代码与分块算例见 `08` §4。

## 1. 先区分 WG、WGP 与工作组簇

| 名称 | 本例 | 不代表什么 |
|---|---|---|
| WG / TG | 软件线程块，256 线程、8 个 Wave32，算一个 64×512 输出块 | 不是整卡 WG 数 |
| WGP | 单个 WG 所在的硬件单元，静态驻留上限记作 R 个 WG/WGP | R 不是循环步长 |
| Cluster | 无簇内 split-K 时，`CM×CN` 个等尺寸 WG 协作，大小 `G=CM*CN` | 不是 Grouped GEMM，也不是一块共享 LDS |
| Persistent | 启动 `P` 个 WG，让同一批执行者循环遍历逻辑任务 | 不要求 Cluster，不是硬件驻留保证 |

一个硬件 Cluster 的 WG 在同一 SE 的不同 WGP 上，最多 16 个；一个 WGP 可同时承载不同 Cluster 的 WG。1×1 按普通 WG 看，不依赖 Cluster barrier。`c` 是 **grid 中的逻辑簇序号**，不是 SE 内的物理 Cluster_ID、WGP 编号或 vXCC。不要从编号推断固定的物理位置。

## 2. Cluster 组播：沿 N 共享 A，沿 M 共享 B

固定 x=M、y=N。一个 `CM×CN` 簇覆盖 `CM*BM × CN*BN`，本地坐标 `(rm,rn)` 对应全局 tile `(cm*CM+rm, cn*CN+rn)`。沿 N 的成员共用同一片 A；沿 M 的成员共用同一片 B。1×4 覆盖 64×2048，四个 WG 读相同 A、各读不同 B。2×2 是两个复用方向，不是四个 WG 全读同一片 A/B。

- 核对 host 启动声明和 device 定义的 `__cluster_dims__(CM,CN,1)` 一致，grid 按 WG 计并补齐完整簇。`opus::cluster_id_y()` 已是簇坐标，`opus::cluster_workgroup_id_y()` 是簇内 rank，不能再除以 CN。
- 有复用才试 multicast。核对同批请求的源、尺寸、掩码与时序。以固定版本 OPUS 为例，A 可用 `opus::tdm_traits::peers_along_y<CM,CN>()`，B 对应 `peers_along_x`。单成员方向不启用组播。各 WG 仍有自己的 LDS 和完成依赖；不能只让一个 WG 发、其他 WG 无条件读自己的槽。
- 不完整尾簇不能让部分成员提前退出而其余成员仍等集体操作。首版可分开处理尾部或回退普通 WG。先对照相同走位的非组播版，测流量和时间；缓存复用、请求不匹配或额外同步都可能抵消收益。见 `04` §5。

## 3. Persistent 静态遍历与漏块检查

令 `T_M=ceil(M/BM)`、`T_N=ceil(N/BN)` 表示**输出 tile 数**，不是计算 wave 的排布。逻辑簇数 `U=ceil(T_M/CM)*ceil(T_N/CN)`。实际启动 P 个 WG，P 必须为 G 的正整数倍。共 `S=P/G` 个执行簇。普通静态遍历对 `c=0..S-1` 分别执行 `u=c, c+S, ... < U`。每个合法 u 唯一地分解为 `c=u%S`、`t=u//S`，不整除时各簇工作量相差至多一次。多维时先写清展平顺序再还原 `(cm,cn)`。

```text
# 限定一个 M tile，1×4，x=M、y=N。N 为 2048 的正整数倍，单矩阵、无 split-K。
P = 256 WG；grid = (1,256,1)；G = 4；S = 64；U = N/2048
c = cluster_id_y(); r = cluster_workgroup_id_y()
for u = c; u < U; u += S:
    nt = 4*u + r; n0 = nt*512
    重置窗口、累加器与同步状态；完成这块的全部 K 步；写回 n0 对应列
    确认本块的未决操作已排空后进入下一块
```

N=1,048,576 时，2048 个 WG tile 组成 512 个逻辑簇任务。64 个执行簇各做 8 次，c=1 依次取 1、65、…、449；每次再做 128 个 K 步（K=16,384）。**外层步长 64 来自 S，不来自 Wave32、BK、R 或 WGP 数。** IOD 示例只重排起点，见 `11` §3；不能对任意 S 直接套用该 8 路置换。

## 4. 驻留预算与消融顺序

沿用 `09` §2，假设 240 VGPR/lane，无额外 LDS，双缓冲 `43264*2=86528 B`，按 2 KiB 向上取整到 86 KiB。LDS 允许 3 WG；每 SIMD 的寄存器容纳 4 wave，每 WGP 共 16 wave，故 8 wave/WG 时 **R ≤ 2**。四阶段占 169 KiB、分配 170 KiB，LDS 上限变成 1 WG。用实际 CO 资源替换假设，见 `02` §3：

```bash
python3 scripts/gemm_roofline.py resident --threads 256 --vgpr 240 --lds-bytes 86528
python3 scripts/gemm_roofline.py resident --threads 256 --vgpr 240 --lds-bytes 173056
```

R 是上界，不能据此断言已驻留两层。先固定 tile 和数值做普通 WG → 相同逻辑分块的 Cluster（不组播）→ 只启用匹配的组播 → 固定分组再改 P。每步分开记录实际派发、尾部、等待、资源、外部请求和无插桩时间。若只想测试 Persistent，可从 G=1 开始，完全不打开 Cluster。

## 5. Cluster 方向怎么选：先看 tile 网格，再看复用

`BM×BN` 是单 WG 的输出形状；`CM×CN` 是 WG 的排列。M=BM=64 时只有一行有效 WG，若想复用输入，先试沿 N 的 1×2 或 1×4；这不是硬件只能沿 N 的限制。反过来 N=BN 时可沿 M 排 2×1 或 4×1。两轴都足够时比较 2×2、2×4、4×2、4×4；保留无簇基线。把非整除、空 WG、可用簇数和同步开销算进去。

假设每步每 WG 需要 a 字节 A 和 b 字节 B，整簇无尾部、无簇内切 K、两边完全组播，平均每 WG 的唯一输入是 `a/CN + b/CM`。a 大优先试增加 CN，b 大优先试增加 CM。这是复用的理想模型，不是 HBM 流量。只有实际也组播的 scale 才一起折算。

## 6. AITER 读配置：先规范成 CM × CN × CK

以下仅对应 ROCm/aiter `1bba3f6fa`，不是全机最优规则。一个簇的 WG 数为 `CM*CN*CK`，落在同一 SE 的不同 WGP 上，最多 16 个。CK 是**同簇** K 分片数，不是所有 splitK；1×1×1 表示普通 WG。不要把 wave 分区当作 Cluster。

- **BF16 OPUS**：`_c4x1` 指 M 排 4 个 WG，`_w2x2` 是 WG 内 wave 排布。`splitk_cluster_tdm_ws` 无硬件簇；`splitk_clusterlaunch_tdm_ws` 的 K 在 grid.z，不乘到簇里。另有 `skfuse`，x 是切 K、y 是 N，需单独解码。见 [codegen](https://github.com/ROCm/aiter/blob/1bba3f6fa03caf95ebc0001ecc570151de82b412/csrc/opus_gemm/codegen/gen_instances_gfx1250.py#L150-L189)。
- **FlyDSL**：`_cm2_cn4` 是 M×N，`mw/nw` 是 wave。普通 FP8 和 MXFP8 通用路径的 1×1 不表示 compute 路径也不开簇。MXFP8 compute 需按实际 M 校正 CM，且只在 `_fsk` 生效时算入 K；[A4W4 通用版](https://github.com/ROCm/aiter/blob/1bba3f6fa03caf95ebc0001ecc570151de82b412/aiter/ops/flydsl/kernels/gemm_a4w4_gfx1250.py#L517-L542) 则直接把 split_k 放在簇的 z 轴。例：`sk4_cm1_cn4` 对应 1×4×4，16 个 WG 只算 4 个输出 tile。
- **ASM**：此版 F8GEMM 和 F4GEMM 以 `cluster_x=N, cluster_y=M` 计。F8GEMM 的 `64x512_4x1` 是 1×4，`256x256_4x2` 是 2×4。前者是 [M≤64 时的默认候选](https://github.com/ROCm/aiter/blob/1bba3f6fa03caf95ebc0001ecc570151de82b412/csrc/py_itfs_cu/asm_mxfp8fp4gemm.cu#L132-L138)，不表示已启用 IOD。F4GEMM 的 [256×256 Persistent 路径](https://github.com/ROCm/aiter/blob/1bba3f6fa03caf95ebc0001ecc570151de82b412/csrc/py_itfs_cu/asm_f4gemm.cu#L116-L143) 按 tile 数整除关系动态缩小两轴，不能只看文件名。

## 7. Persistent 并行度：输出够不够分，尾轮有多空？

先按 §3 区分 **U 个任务**与 **S 个执行簇**。无补位、无 Split-K 且任务等重时，`U ≥ S` 就能分满首轮；第 c 簇执行 `U//S + (c < U%S)` 次。最忙的簇做 `ceil(U/S)` 次，理想静态分配的填充率为 `U / (ceil(U/S)*S)`（U、S 均为正）。例如 257 个独立 tile 分给 256 个 WG，只有一个 WG 领第二块。这个比值不是 occupancy、实测利用率或加速比；补位、排队、变长 K 和动态取任务需另算。

仍取 §3 的 1×4×1、2048 个输出块、K/BK=128。每轮每个 WG 负责一个 C 块，**外层换块，内层累加**：

| 启动 P（WG） | 执行簇 S | 每簇任务数 U/S | 每 WG 总 BK 步数 |
|---:|---:|---:|---:|
| 256 | 64 | 512/64 = 8 | 8×128 = 1024 |
| 512 | 128 | 512/128 = 4 | 4×128 = 512 |

总步数都是 `2048×128`。256 个可用 WGP、R=2 只是让 P=512 成为候选，不强制启动第二层；若 R=1，多发的 WG 还要排队。固定工作量比较 P 和资源瓶颈，别按步数推断耗时。

## 8. Split-K 与沿 K 组簇：分工和归约不是两次切分

K 是否很大、M/N/K 是否整除都不能单独决定要不要切。先对照不切 K 和缩小输出 tile 的方案。若有效输出不足或尾轮失衡，且每份 K 仍够长，再尝试 Split-K；对照需含归约、临时读写和同步成本。

- **切分**：设总分片数 F=4。一个输出块有 128 个 BK 步，4 个 WG 各算 32 步，得到同一块 C 的 4 份部分和。一般情况要逐项验证 K 段无缺口、无重叠，最后一段的 K 尾正确。
- **不沿 K 组簇（CK=1）**：可将部分和写入工作区，再由独立 kernel 归约。M/N 方向仍可分组复用输入。单个簇的屏障不能等待其他簇。
- **沿 K 组簇（CK=F）**：把上述 4 份放进同一簇，并非再切 4 次。按 M×N×K 记，1×4×4 是 16 个 WG 算 4 块 C。各 K 平面沿 N 复用 A；相同输出的 4 份在簇内归约。AITER [A4W4 的实现](https://github.com/ROCm/aiter/blob/1bba3f6fa03caf95ebc0001ecc570151de82b412/aiter/ops/flydsl/kernels/splitk_fused_epilogue_gfx1250.py#L40-L53)按行分担归约，仍有临时读写，不能把簇内同步当成免费求和。

若 CK 只覆盖部分分片，还要合并簇间结果。按 `(输出块, K 分片)` 检查覆盖；每个输出只在归约后做一次 bias、非线性与最终转换，核对累加精度与顺序。`11` 的 IOD 示例固定 F=CK=1，不可直接复用变更分片后的调度或地址公式。
