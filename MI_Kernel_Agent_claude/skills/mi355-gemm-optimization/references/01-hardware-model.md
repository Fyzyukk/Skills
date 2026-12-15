# 01 硬件模型:MI350 / MI355X(gfx950, CDNA4)

本页只放**做 GEMM 预算时会用到的数**。每个数都标了来源;两份来源口径不同的地方并列给出,不要混用。

来源缩写:

- **[PDF]** `355_1_trans/mi300_gpu_bandwidth.pdf`(Xiaomin Lu, 2024-06,《AMD Instinct MI300 GPU Memory Bandwidth》),表 2/3/4 及第 3、4 章。逐节笔记见同目录 `mi300_gpu_bandwidth_section_notes.md`、`..._chapter3_notes.md`、`..._chapter4_notes.md`。
- **[HTML]** `355_1_trans/mi355x_theoretical_bandwidth.html`(MI355X 结构与各层理论带宽图,结构取自 CDNA4 白皮书,接口宽度沿用 PDF)。
- **[代码]** 各 PR 的 traits、pipeline 注释、`build_info.json`、tuned CSV。
- **[LLVM]** LLVM AMDGPU 后端的 gfx950 调度模型(MFMA 的 pass 数)。
- **[推断]** 由上面的数推出来、没有直接出处的结论;用之前抓一次 trace 核对。

---

## 1. 结构参数

| 项 | MI350(PDF 表 2) | MI355X(HTML) | 备注 |
|---|---|---|---|
| XCD 数 | 8 | 8(2 IOD × 4) | |
| SE / XCD | 4 | 4 | 每个 SE 一个 SPI |
| CU / XCD | 32 | 36 物理 / 32 活跃 | |
| 总 CU | 256 | 256 | tuned CSV 的 `cu_num=256` |
| SIMD / CU | 4 | 4 | 4 个 SIMD **共用一条 VMEM** |
| wave 大小 | 64 线程 | 64 | |
| 每 SIMD wave slot | 8 | — | 每 CU 最多 32 wave |
| VGPR / SIMD | 512,粒度 16(表 4) | — | 表 4 是 MI300 的值;gfx950 上 256 VGPR + 256 AGPR 的 kernel `vgpr_count=512` 时每 SIMD 只能驻留 1 个 wave [代码] |
| SGPR / SIMD | 112,粒度 8 | — | |
| LDS / CU | **128 KB** | **160 KB** | kernel 里的硬上限按 160 KiB:`static_assert(LDS_BYTES <= 163840)` [代码] |
| LDS 端口 | 双口 SRAM,每口一对 SIMD 共用,**128 B/cycle/口** → 256 B/cycle/CU | 读 256 B/cycle/CU | |
| vL1D(TCP) | 32 KB = 4 tagram × 64 行 × 128 B | 32 KB | |
| L2(TCC) | 4 MB / XCD,16 通道,128 set × 16 way,128 B 行 | 同,全卡 32 MB | |
| LLC(Infinity Cache) | 256 MB,128 通道,64 B 行 | 256 MB(4 组 × 32 MB / IOD) | 非一致性 |
| HBM | 8 stack HBM3 | 8 × 36 GB HBM3E = 288 GB | |
| 参考 SCLK | **1.0 GHz**(表 2 脚注:reference only) | **峰值 2.4 GHz** | 见 §4,实跑频率远低于 2.4 |

SQ 每周期最多发 5 类指令(VALU、SALU/SMEM、LDS、branch、VMEM 各一条管线)。VALU 和 VMEM 的发射节奏是 **4 cycle/条**,SALU/SMEM/branch 是 1 cycle/条 [PDF §2.1]。这就是"计算和访存可以重叠"的硬件基础:MFMA 占 VALU 管线时,`buffer_load` 走 VMEM、`ds_read` 走 LDS,互不占对方的发射槽。

## 2. 各层理论带宽(沿路径取最小值)

`SoC_BW = min{CU_BW, XCD_BW, LLC_BW, HBM_BW}` [PDF 式 1]

| 层级 | 接口宽度 | MI350 @1.0 GHz [PDF 表 3] | MI355X @2.4 GHz [HTML] |
|---|---|---|---|
| CU ↔ vL1D | 64 B/cycle/CU | 64 GB/s/CU;256 CU 汇总 16.384 TB/s | 153.6 GB/s/CU;汇总 39.32 TB/s |
| LDS 读 | 256 B/cycle/CU | — | 614.4 GB/s/CU |
| vL1D ↔ L2 | 读 128 / 写 64 B/cycle | — | 307.2 / 153.6 GB/s/L1 |
| L2 内部 | 16 通道 × 读 128 / 写 64 B/cycle | 读 2048 / 写 1024 B/cycle/XCD | 读 4.9152 / 写 2.4576 TB/s/XCD |
| XCD → Fabric | 16 × 64 = 1024 B/cycle/XCD | 1.024 TB/s/XCD;汇总 8.192 TB/s | 2.4576 TB/s/XCD;汇总 19.66 TB/s |
| LLC | 128 × 64 B/cycle | — | 10.24 TB/s(假设 LLC 时钟 1.25 GHz) |
| HBM | — | 8.192 TB/s(正文写 8.1) | 8.00 TB/s(官方产品峰值) |
| **SoC** | | **8.192 TB/s** | **8.00 TB/s** |

换算:`B/cycle × GHz = GB/s`。每 CU 的 64 B/cycle 是**访存指令能拿到的硬顶**,和整机 HBM 是两回事:8 TB/s 均摊到 256 CU 只有 ~31 GB/s/CU。

L2 仲裁有效率 [PDF 表 10]:读约 90%;写 MI350 约 75% → 768/32 = 24 B/cycle/CU。笔记提醒这列是 PDF 所列型号的参数,用到 MI355X 前要核对。

## 3. 访存指令粒度(TA 层)

TA 每周期向 TCP 送 4 个地址。`dwordx2/x4` 不能做 TA 地址合并,一条 64 线程指令的地址要 16 cycle 才送完 [PDF 表 5]:

| 指令 | 每 wave 字节 | TA 处理 | 该环节每 CU 上限 |
|---|---:|---:|---:|
| `buffer_load_dword` 未合并 | 256 B | 16 cyc | 16 B/cycle |
| `buffer_load_dword` 合并 | 256 B | 4 cyc | 64 B/cycle |
| `buffer_load_dwordx2` | 512 B | 16 cyc | 32 B/cycle |
| `buffer_load_dwordx4` | 1024 B | 16 cyc | **64 B/cycle** |

结论:GEMM 的全局读一律用 16 B/lane(`dwordx4` / `b128`),一条指令搬 1 KB。本库所有 pipeline 的 `VEC_A = VEC_B = 16 字节` 就是这个原因。

未合并指令以 4 cyc/条进 TA、却要 16 cyc/条才出得去:连续约 12 条的突发就会把 TA 缓冲填满并回压 CU [PDF §3.3]。所以 VMEM 必须**摊开发**,不能在一个点上连发。各 PR 的实际密度见 `04-pipeline-scheduling.md`。

## 4. vL1D tagram 映射(全局地址的"bank")

4 个 tagram,每个每周期查一次。默认(flat 指令、或 buffer 指令未开 swizzle、或非 2 的幂 stride)用 `VA[8:7]` 位翻转后选 tagram,连续 128 B 行依次落到 `0,2,1,3`。**周期性相隔 512 B 的地址永远落在同一个 tagram**,既串行化查找,又会在其他 tagram 还空时耗尽这一组的 64 行 [PDF §3.4.3,表 7]。

buffer 指令开 cache swizzle 且 stride 为 256 B–8 KB 的 2 的幂时改用 stride 对齐后的地址位,再与 `VA[7]` 异或。规律:n-KB swizzle 下,步长 4n-KB 的顺序访问仍会热点。

其他 L1 关键数:输入 FIFO 命令/地址/数据 = 10/6/4;UTCL1 探测 2 次/cycle;L1→L2 发请求 1 次/cycle;LFIFO 704 项(`dwordx4` 读可表示 352 条缓存行);RFIFO 64。

## 5. 前端派发

- CPC 按 chunk 把工作组轮转给 XCD,SPI 派发速度 4 cycle/wave。模型给出 `WG < #XCD` 时前端供给不足:8-XCD 机器上**每工作组少于 8 wave 会碰到 CPC 派发界限** [PDF §3.1.1]。本库主力 kernel 是 4 wave/工作组,所以靠持久化(persistent)和长 wave 寿命规避,而不是靠增大工作组。
- wave slot 补位周期 `T_p = 总CU × 目标驻留wave / 每工作组wave`;wave 寿命 `T_s < T_p` 时受派发限制。
- 工作组按 XCD 轮转派发这一点可以利用:相邻 workgroup id 落在不同 XCD,所以 tile 的排列顺序决定每个 XCD 的 L2 里留着哪块 A / B(见 `06` 的 band ordering)。
- 每 CU 带宽模型:`BW_CU = min{ W_o × n × R / (T_d + T_s), 64 } B/cycle`。

## 6. 计算侧:MFMA 吞吐

PDF 只讲访存,不给 MFMA 的周期数。出处是 LLVM AMDGPU 后端的 gfx950 调度模型(`llvm/lib/Target/AMDGPU/SISchedule.td`,`SIDPGFX950FullSpeedModel`;本机 `/root/llvm-project`,即构建 `.co` 用的那套 pin 工具链的源码)。MFMA 按 **pass** 计,1 pass = 4 个周期(VALU 的发射节奏):

```
V_MFMA_.32_16X16X32                         -> Write4PassMAI      // bf16 / f16 16×16×32
V_MFMA(_SCALE)?_.32_16X16X128_F8F6F4        -> 任一操作数是 f8:Write8PassMAI;否则 Write4PassMAI
// "If either matrix format is f8, the instruction takes 2x as many cycles."
```

| MFMA | 每条 FLOP(2·M·N·K) | pass | 占管线周期 | 每 SIMD 每周期 | 每 CU 每周期 | 2.4 GHz 下 256 CU |
|---|---:|---:|---:|---:|---:|---:|
| `v_mfma_scale_f32_16x16x128_f8f6f4`,**fp8** | 65536 | 8 | **32** | 2048 | 8192 | 5.03 PF |
| 同一条指令,**fp4 / fp6** | 65536 | 4 | **16** | 4096 | 16384 | 10.07 PF |
| `v_mfma_f32_16x16x32_bf16` | 16384 | 4 | **16** | 1024 | 4096 | 2.52 PF |

为什么 bf16 的 16×16×32 也是 16 周期:它一条只覆盖 K=32,而 fp8 / fp4 那条覆盖 K=128。按每周期处理的 K 算,fp4 是 8、fp8 是 4、bf16 是 2;乘上元素位宽(4 / 8 / 16 bit)都是每周期 32 bit。三者的峰值 FLOPS 因此是 4 : 2 : 1。

旁证(都与上表一致):

- #6696 调优器的代价模型按 `E_M·E_N·32` 计 fp8 的 MFMA 周期。
- #7979 的 tuned CSV 里 MXFP4 实测到 5031.93 TFLOPS;若 fp4 是 32 周期,这要求 2.4 GHz 且管线 100% 占用。
- 已发布镜像里 copy 的间隔:BF16 和 MXFP4 都是每 4 条 MFMA 1 条,MXFP8 是每 2 条 1 条——同一个 64 周期(`10` §2)。

这是编译器的调度模型,不是在硅片上量的;要确认就抓一次 ATT 看相邻 MFMA 的 issue 间隔。

峰值 FLOPS = `256 CU × 每CU每周期FLOP × SCLK`:fp8 `2.097 PF/GHz`,fp4 `4.194 PF/GHz`,bf16 `1.049 PF/GHz`。

**频率不是常数。** PDF 表 2 的脚注写明频率是参考值、实际运行频率会变;HTML 的 2.4 GHz 是峰值。所以"达到理论峰值的百分之几"必须说清分母用的是哪个频率。建议在计时的同时采样满载 SCLK(`rocm-smi --showclocks`),再算当前频率下的模型峰值。

## 7. 寄存器与 LDS 预算(4-wave、256 线程工作组)

- 每 wave 可用 256 VGPR + 256 AGPR。大 tile 把 A/B 操作数钉在 AGPR 0..127、C 累加器钉在 AGPR 128..255 和 VGPR 128..255,VGPR 0..127 留给地址、scale、临时量。256×256 tile 用满 512(`vgpr_count=512`),此时每 SIMD 1 wave、每 CU 1 工作组。
- LDS 160 KiB 封顶。256×256 MXFP4:A 69632 + B 69632 + scale 24576 = **163840**,正好用尽 [代码 #7979]。
- 静态驻留上限 = `min(VGPR 允许, LDS 允许, wave slot)`。PDF §4.2.5 的算法:`每SIMD wave数 = floor(512 / 每wave寄存器)`,`每CU工作组数 = floor(LDS容量 / 每工作组LDS)`。

## 8. 用这些数时的三条纪律

1. 接口宽度(64 / 128 / 256 / 1024 B/cycle)可以直接用;带 GHz 的 TB/s 数字先确认是哪个频率算的。
2. PDF 里的 FIFO 深度、仲裁效率、64 KB LDS 例子是 2024 年文档针对 MI300 的模型,笔记里多处标注"用于 MI355X 前需核对"。本页已把 MI350 列与 MI300 列分开。
3. PDF 自身有四处笔误(MI300A 总 CU、第 23 页 TCP 写成 256 KB、第 29 页平均寿命公式的分子等),见 `mi300_gpu_bandwidth_section_notes.md` 末尾。
