# 11 MI450 IOD-aware：权重放置、任务重映射与 TDM 读址

目标是减少**同一张卡**上读静态 B 时的跨域请求，不是跨 GPU 通信。先有 `09` 的正确版本和 `10` §3 的普通调度，再一起核对 pack、reader 与逻辑输出。以下是 MI450 图 4–12 的条件模型（`08` §4），**不是 gfx1250 ISA 保证**。不能因型号相似就应用到 MI455X、其他分区或 MoE。

## 1. 先判断适用性：home、物理基址和容量

本例只覆盖 SPX/NPS1 图示、单矩阵、一个 M tile、无 split-K、无专家偏移，FP4 B、BN=512、BK=128、1×4 沿 N。N 是 2048 的正倍数，K 为不小于 256 的 2 的幂（确保 `KT=K/128` 为偶数）。这里的 AID 是计算侧，home 是物理地址所属的 HBM 域，不是某个 stack 编号。

图示假设 `H(PA)=PA[14] XOR PA[17] XOR PA[20] XOR PA[23] XOR PA[26]`，PA 为物理字节地址。对齐的 16 KiB 内 home 不变；一个对齐的 32 KiB 地址对的两半 home 必然相反，**不是永远前半为 0**。只有物理映射连续、物理基址按 128 MiB 对齐并核实相位，才可用相对偏移代替 PA 的低 27 位。指针是虚拟地址；contiguous、分配成功或地址看起来对齐都不足以证明这些条件。

图示要求每个放置视图至少 128 MiB。奇数个逻辑簇任务的末块也要预留配对跨度：`Np=ceil(N/4096)*4096`，B 视图容量至少 `max(128 MiB, Np*K/2 B)`。用足够宽的整数做溢出和区间检查。另放置 scale 时独立检查其分配与布局。不能验证前提时，**生产路径回退到普通 pack + 普通 reader + 普通调度**；不要把旧 reader 接到新格式。

## 2. IOD 放置与 B_offset：先按逻辑权重找地址

`u` 是 2048 列的大块；簇内 rank `r=0..3`，`nt=4*u+r` 是 512 列块。`h=0/1` 选半块，`kt=0..KT-1` 选 K 步。每半块为 `256*128/2=16384 B`。对 `09` §4 的普通布局，收集分散的 16 个 1 KiB 行组，保持组内顺序，紧排到同一个 16 KiB 块。先独立 gather 校对，再考虑融合到权重加载时的 preshuffle；不是每次 forward 再 pack，也不需要复制两份 B。

```text
# 非负整数；// 为整除，^ 为异或。q 编号 32 KiB 对，目标来自 nt，绝不来自当前硬件 AID。
lu = (nt // 8)*4 + nt % 4
q  = lu*(2*KT) + 4*(kt//2) + 2*h + (kt%2)
target = (nt >> 2) & 1                      # 等于 u & 1
flip = ((q>>2) ^ (q>>5) ^ (q>>8) ^ (q>>11)) & 1
side = target ^ flip
B_offset = (2*q + side) * 16384             # 64 位字节偏移
```

推导：`off=(q<<15) | (side<<14)`，代入图示 home 得 `H(off)=side XOR flip=target`。以 h=0、nt=0 与 4 为例，kt=1 分别在 32、48 KiB；kt=2 分别在 144、128 KiB，前后次序翻转。按目标域固定选低地址会读错。写入端和读取端必须使用同一版本，验证端另用独立参考。

## 3. Cluster remap：先置换，再判界

沿用 `10` §3 的 64 个执行簇。图示派发假设 `x=(c+φ)&7`，XCC 0–3 属 AID 0、4–7 属 AID 1。`φ=(-PIPE-4*QUEUE)&7` 只是来自 HW_ID2 的**候选**，不是硬件接口承诺。要在同一 launch/分区交叉核对 `Virtual_XCC_ID` 与实际归属。每组 8 个 c 需用公共相位，每簇所有成员必须得到同一 u；把各 WG 自报的 ID 直接代入可能重复或漏算。

```text
x  = (c + phi) & 7
u0 = (c & ~7) | ((x & 3) << 1) | (x >> 2)
for u = u0; u < N/2048; u += 64:
    nt = 4*u + r; n0 = nt*512
    # 读 B、scale、bias 和写 C 都用逻辑 n0。A 仍按原任务契约读取。
```

每 8 个 c 先旋转，再把 x 的高位移到低位，是双射。加 64 保持奇偶；`u&1=x>>2` 只在上述派发模型成立时代表本地性。φ=0 时前八个起点为 `0,2,4,6,1,3,5,7`。U=6 若先截 `c<6` 就漏掉 c=6 负责的 u=5；U=65 还要执行第二轮。改变 S、分组方向、M 分块或 split-K 后要重证覆盖、归属和写回，不能照抄 `+64`。

## 4. OPUS 读者：紧凑窗口和 B-scale 必须配对

针对 `11` §2 的条件模型，B 的行距从 `8*K` 字节变为 1024 B。只给旧窗口换基址不够。满块、紧凑 LDS、无 B 组播的示意如下，API 以 `08` §4 指定的版本为准。不能把它当作完整 kernel。

```cpp
using WB = opus::tdm<opus::u8_t, opus::seq<1024, 16>>;
auto win = opus::make_tdm<WB>(0u, B_iod, 1024u, 16u, 1024ull);
const auto proto = win.make_descriptor();  // 固定的完整半块模板，不对它 move
// 仅在指定的整条 producer wave 中，按真实预取 kt 发起：
for (unsigned h=0; h<2; ++h) {
    auto d = proto;
    d.set_global_addr(base_bytes + b_offset(nt, h, kt, K/128));
    d.set_lds_addr(lds_stage_bytes + h*16384u);
    WB::async_load(d);
}
```

`base_bytes` 是 64 位整数基址，`lds_stage_bytes` 是本槽 LDS 绝对字节地址。`kt` 不是 `slot`；补地址不会重新计算 OOB clamp。仅发完整合法的预取。若有 pad、异步写回、组播或多槽，重算目的布局、发射数、等待、ready/free 和排空，见 `04` §2、`04` §4。LDS 最终字节及 pitch 一致时才可沿用消费与 WMMA。

**B-scale** 每半块为 `256*128/32=1024 B`，1 KiB 不是 home 粒度。首版只放置 B，保留旧 scale 布局及其 reader；原图没有给出完整 scale 子块公式。若用教学版 `demo_v1`，可令 `P(q,t)` 为 §2 中选定 16 KiB 块的偏移，则 `SB_offset=P(q//16,target)+(q%16)*1024`，容量至少 `max(128 MiB, Np*K/32 B)`；要同时实现并核对独立的 pack、读者和相位。这不是原 PPT 或 aiter 的 ABI。
