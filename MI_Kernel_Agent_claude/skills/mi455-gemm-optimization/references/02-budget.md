# 02 算术强度、Tile 和 Occupancy

`python3 scripts/gemm_roofline.py <子命令> --help`。JSON 中 `_bytes` 是字节，KiB 为 1024 B，TFLOP/s 和 TB/s 用十进制。以下都是模型上界或条件推导，不是实测。

## 1. Shape 和整卡 Roofline

稠密 GEMM `D = A×B`，不计激活等额外 FLOP：`F = 2MNK`。假设 A 按行、B 按列在 K 上独立紧密打包，行末补齐整字节，输入各读一次：

```text
payload = (M+N) × ceil(K × input_bits / 8)
scales  = (M+N) × ceil(K / group)     # 仅 MX，A 和 B 各 1 B/组，group=16 或 32
output  = M × N × out_bytes × (1 + read_C)
I       = F / (payload + scales + output)
roof    = min(peak_TFLOPS, I × HBM_TB/s)
TFLOP/s = F / (time_us × 10^6)
```

`--read-c` 假设 C 与 D 同宽。分块重读、缓存热度、压缩、对齐、workspace、额外 scale 或融合输入会改变真实 HBM 字节。`--hbm-bytes` 仅传同一 dispatch、同一边界的已校准流量；不能把请求数当字节。带宽与峰值要同一 SKU/分区。默认不猜产品；`--sku mi455x` 用 P5 的约数，或显式传一对 `--peak-tflops`、`--hbm-tbs`。

BF16 理想交点约 `5000 / 23.3 = 215` FLOP/B；FP8 为 `20100 / 23.3 ≈ 863`。与 MI355X 的 313 和 625 相比，FP8 更需要片上复用。交点右侧也可能受 LDS、指令、派发或延迟限制。用热数据和轮换工作集两组计时检验；不能照搬小 M 的固定切线。

## 2. Tile 的工作量和存储量

`tm × tn` 是**计算 wave** 沿 M、N 的分区，不是线程数；另有可选 `producer_waves`。每个计算 wave 负责 `BM/tm × BN/tn`，它执行的 WMMA 数为 `BM/(tm·wm) × BN/(tn·wn) × BK/wk`，每项必须整除。假定整个输出同时按 FP32 累加，每 lane 累加器为 `BM·BN/(tm·tn·32)` 个 DWORD，未计 A/B、地址、scale、临时变量。拆成多段写回会改变 live range。

示例 BF16 `128×128×64`，2×4 计算 wave，`16×16×32`：每 wave `4×2×2=16` 条 WMMA；每 lane 64 个 FP32 累加器。A、B 各 16 KiB，每阶段共 32 KiB，双缓冲 64 KiB。若各 wave 各读一次自己需要的片段，LDS 数据读约 `4×16 + 2×16 = 96 KiB`，不是 32 KiB。2×2 仅需 128 线程，每 lane 的累加器变为 128；对照时看溢出和 WMMA 间隙。

工具按 A、B 全部过 LDS、各阶段不重叠计空间，`--scale-in-lds` 才让 MX 的 scale 占用每一阶段，`--pad-bytes` 表示 A/B 每行尾部额外字节，`--extra-lds` 是每 WG 的额外常驻量。TDM 跨行 padding、不同的 stage 对齐、epilogue 复用、分段存活、B 直读等，需按**真实偏移和生存期**画图再用 `resident` 重算。`stages=2` 不等于一定有两笔 TDM 同时在途。

## 3. 每 WGP 静态资源上界

```text
w = ceil(threads / 32)
r = ceil(vgpr / 16) × 16                 # 每 lane 分配量
waves_simd = min(16, floor(1024 / r))
groups_regs = floor(4 × waves_simd / w)
L = ceil((fixed_lds + dynamic_lds) / 2048) × 2048
groups_lds = floor(327680 / L)          # L=0 时无此上限
upper = min(floor(64/w), groups_regs, groups_lds, 多 wave WG 上限 32)
```

按静态、同资源用量、均匀派发模型估算，结果非运行时 occupancy；未计额外 named barrier、cluster 放置、前端策略、其他任务和资源碎片。`--threads` 包含专职 wave；非整 wave 的尾 lane 不能参与部分 EXEC 的 WMMA。`--vgpr` 是目标最终编译报告，不是 VGPR+AGPR，不是片段的寄存器数。省略时 tile 模式只给不含 VGPR 的上界。

**复算带宽报告的例子：** 256 线程、240 VGPR、27 KiB LDS ⇒ 8 wave/WG、4 wave/SIMD、16 wave/WGP、LDS 分配 28 KiB（仅按 LDS 可放 11 组），最终上界是 2 WG。若想放 3 组，需每 SIMD 容纳 6 wave，即分配量最多 160；161 会向上取整到 176。先算这一步再决定是否值得压寄存器；若 spill 上升就要测净收益。

## 4. 估算在途量与缺口

同一边界、稳态下 `平均在途字节 ≈ 字节吞吐率 × 按字节加权的停留时间`。按 TB/s、ns 输入时乘 1000 得 B。256 个活跃线程各读 16 B，4×64 和 8×32 的逻辑载荷都是 4 KiB；TDM 改为按每条实际未完成的描述符覆盖字节计。给两代相同延迟和相同带宽利用率，23.3/8≈2.91 是**所需在途字节的比例**，不是预取级数的比例。

派发先算 `ceil(M/BM)·ceil(N/BN)`，结合 batch、分组、split-K 和实际并行 WGP 数。它不是 occupancy。固定 M、N、tile、实际派发路径，换多个整 BK 的 K 长度，拟合 `time ≈ fixed + t_K × (K/BK)`；非线性或换 kernel 时作废。短 K 检查 prologue、尾部和写回，长 K 先找稳态断点。不要把 gfx950 的 2048 周期或旧 TA 上限塞进截距。
