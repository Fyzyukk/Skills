# 01 从 MI355X 到 gfx1250：哪些假设失效

下表左侧是历史对照，右侧是目标。W4/W5、I4/I5、P4/P5 分别指两代白皮书、ISA 和产品页，版本、链接见 `08`。WGP 是硬件，WG 是软件 work-group；不要把 WGP 数乘二当成旧 CU 数。

## 1. 执行单元、wave 与派发

| 单位 | MI355X / gfx950 | MI455X / gfx1250 |
|---|---|---|
| 整卡（未分区） | 8 XCD × 32 活跃 CU | 8 XCD × 2 SE × 16 活跃 WGP |
| 向量通路 | 4 × SIMD16 / CU | 4 × SIMD32 / WGP，4 路标量 |
| wavefront | Wave64 | Wave32，同一 WG 派到一个 WGP |
| wave 槽位上限 | 8/SIMD，32/CU | 16/SIMD，64/WGP |
| 驻留线程槽上限 | 32 × 64 = 2048 | 64 × 32 = 2048 |
| 线程块上限 | 1024 线程，16 wave | 1024 线程，32 wave |
| 矩阵路径 | MFMA | WMMA，稀疏路径 SWMMAC |

SIMD 宽度是向量通路并行的 lane 数，不是数据位宽、WMMA 耗时或同时执行的 wave 数。驻留 ≠ ready ≠ 本周期发射。普通多 wave WG 还有每 WGP 最多 32 WG 的限制；单 wave WG 不占这类 WG barrier 资源，不能靠该 barrier 做同 wave 的数据等待。依据：W5 pp.6,10；I5 §§2.2–2.3、5.6。

**256 线程如何迁移？** 保持 2×2 的计算 wave，可先改成 128 线程；保留 256 线程可比较 2×4 和 4×2。前者每个 A 子块有更多 N 方向读者，后者反过来。若要专职搬运，单独计入线程数和同步参与者，不要让它也写一块 D。实际比较要固定输出 tile、K 和输入布局。

## 2. VGPR、SGPR 和驻留

gfx1250 每 SIMD 按 128 KiB 向量文件建模，4 路合计 512 KiB，**不是**另有一套可叠加的 AGPR。Wave32 的一条向量寄存器占 128 B，静态分配以 16 个 VGPR/lane（2 KiB/wave）为粒度，1..1024 可寻址。用满 1024 仅容一个这样的 wave/SIMD。以最终 code object 的 VGPR 报告为准；动态变化、spill 和实际驻留需另测，见 `02` §3。

指令常规字段直接编码 v0..255；`s_set_vgpr_msb` 可分别设置 dst/src2/src1/src0 高位，影响后续指令。看最终汇编的切换位置，不能凭 `v[0:7]` 判断物理编号。`V_WMMA_LD_SCALE` 及 block-scale 的 scale 源不靠 MSB 扩展；检查低区放置和成对对齐。每 wave 固定的标量存储有 128 个 DWORD 槽，只有 106 个普通 SGPR；D#、地址、循环和掩码要一起预算。依据：I5 §§3.3.1–2、7.12.6.2；W5 p.10。

## 3. LDS bandwidth（带宽）、容量与缓存层次

W5 p.10 说明每时钟每 WGP 的 LDS 读写带宽提高，但该段没有给出可直接用于此 kernel 的持续 B/cycle。64 banks × 4 B 是组织方式，不能据此认定持续带宽；在相同操作宽度、访问模式和并发下另做校准。

- MI355X：160 KiB LDS/CU，独立的 32 KiB L1；8 片 XCD 各 4 MB 局部 L2，另有 256 MB Infinity Cache。不要拿 MI300 算例的 64 KiB 当作 MI355X。
- gfx1250：WGP 的 384 KiB 本地 SRAM 包含 **320 KiB LDS + 64 KiB WGP$**。给 WG 的 LDS 按 2048 B 分配，64 banks × 4 B。384 KiB 不是可申请的 LDS 大小。I4 §11、I5 §§3.3.4、11.1；W5 p.10。
- MI455X：8 XCD + 2 FCD + 2 IOD。L2 在两片 FCD 上，每片 96 MB、27 TB/s，整卡 192 MB、54 TB/s（聚合峰值）；12 栈 HBM4，432 GB、23.3 TB/s。复用窗口要按并发工作集验证。既不能按旧 XCD 的 4 MB 分块，也不能假定某个 WG 独享 192 MB。L2 总量变为 6 倍不等于总缓存 6 倍。

## 4. SKU 与性能口径

`gfx1250` 只指定指令目标。MI450X 与 MI455X 不能混报，前者产品页是 8 栈、288 GB；分区也会改变可用资源。先记录运行时可见设备、SKU、分区、WGP 数、stepping、ROCm 版本、编译目标及实测时钟。工具报告的 “Compute Unit” 字段要结合每单元 SIMD 数和产品文档解释。不要把峰值 2.4 GHz 当满载频率。

整卡稠密产品页示例（P4 → P5，四舍五入）：BF16/FP16 2.5 → 5 PFLOP/s，FP8/MXFP8 5 → 20.1，MXFP6 10.1 → 20.1，MXFP4 10.1 → 40.3。INT8 矩阵不沿用浮点倍率，FP64 也不能套 AI 增幅。`02` 使用这些近似值做比较，非指令延迟、非持续吞吐。外部 UALoE 带宽只用于跨卡通信，不进入单卡 Roofline。
