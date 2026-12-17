# 08 证据索引与口径

这是一份可离线检索的迁移笔记，不是芯片实测报告。硬件语义按目标 ISA、拓扑按白皮书、具体商品峰值按 SKU、事件按本次工具目录和采集输出分别核实。若与本地 stepping / 勘误冲突，保留两种出处并暂停外推。

## 1. 原始总结（用户仓库中固定的版本）

- [MI355X vs MI455X 架构图解](https://github.com/Fyzyukk/355_1_trans/blob/2a2feb8b083e4b754601d25d13d26dee499ca223/MI355X-vs-MI455X-Architecture.html)：§§01–07 对应这里的 `01`–`05`。下载后用浏览器打开。WG 驻留、lane 和 Roofline 是条件推导。
- [MI300 带宽方法在 MI455X 上的适用性](https://github.com/Fyzyukk/355_1_trans/blob/2a2feb8b083e4b754601d25d13d26dee499ca223/MI300-to-MI455X-Bandwidth.html)：§§01–05 对应 `02` 和 `mi455-profiling` 的迁移表、事件与对照实验。事件名只表示当时环境有定义。
- [AMD Instinct MI300 GPU Memory Bandwidth](https://github.com/Fyzyukk/355_1_trans/blob/2a2feb8b083e4b754601d25d13d26dee499ca223/mi300_gpu_bandwidth.pdf)：p.6 排队模型、图 9 诊断、p.25 例子。保留分析路径，不沿用表 5、7 或附录事件公式。

## 2. 一手资料

| 标记 | 定位 |
|---|---|
| [W5 CDNA 5 White Paper](https://www.amd.com/content/dam/amd/en/documents/products/technologies/cdna/amd-cdna5-whitepaper.pdf) | pp.6–11 WGP、寄存器、L2、HBM、分区；pp.14–15 封装；pp.21–22 MI455X 整卡规格 |
| [I5 CDNA 5 ISA，2026-07-27](https://www.amd.com/content/dam/amd/en/documents/instinct-tech-docs/instruction-set-architectures/amd-instinct-cdna5-instruction-set-architecture.pdf) | §§2.2–3.3 派发与资源，5.6–5.8 等待，7.12 矩阵布局与 hazard，10.7–10.11 搬运，11 LDS |
| [W4 CDNA 4 White Paper](https://www.amd.com/content/dam/amd/en/documents/instinct-tech-docs/white-papers/amd-cdna-4-architecture-whitepaper.pdf) · [I4 ISA](https://www.amd.com/content/dam/amd/en/documents/instinct-tech-docs/instruction-set-architectures/amd-instinct-cdna4-instruction-set-architecture.pdf) | 历史对照：W4 图 1/3/5，I4 §§3.6、7、9.1.9、11 |
| [P4 MI355X](https://www.amd.com/en/products/accelerators/instinct/mi350/mi355x.html) · [P5 MI455X](https://www.amd.com/en/products/accelerators/instinct/mi400/mi455x.html) · [MI450X](https://www.amd.com/en/products/accelerators/instinct/mi400/mi450x.html) | 分 SKU 选稠密峰值。W5 精确到两位的 5.03、20.13、40.26 PFLOP/s 与产品页约数存在舍入差异；本工具采用报告中 P5 的 5、20.1、40.3 |
| [LLVM GCN 特性](https://github.com/llvm/llvm-project/blob/main/llvm/lib/Target/AMDGPU/GCNFeatures.td) · [Clang 内建函数](https://github.com/llvm/llvm-project/blob/main/clang/include/clang/Basic/BuiltinsAMDGPU.td) | 确认当前版本目标能力与类型；上游 main 不等于安装的工具链 |

## 3. 留待验证

这里没有为 gfx1250 假定持续 LDS B/cycle、TA 合并周期、tag 位映射、TDM 延迟、bank 的服务组、生产可用的最佳 tile 或某个计数器必定覆盖 TDM。模型、症状和命令需用已批准的隔离设备、相同工作量、匹配的 code object 和独立计时验证。记录更正时写明来源、旧结论、触发条件、原始证据哈希和待复核状态，不把临时日志或二进制放入 Git。

## 4. MI450 普通 GEMM 与 IOD 专题的证据边界

- [OPUS GEMM 与 IOD 流程图](https://github.com/Fyzyukk/355_1_trans/blob/060d2976c36848c5ea76e6f007e9db976a4de757/MI450-OPUS-GEMM-IOD.html)（[PDF 第 2–3 页](https://github.com/Fyzyukk/355_1_trans/blob/060d2976c36848c5ea76e6f007e9db976a4de757/MI450-OPUS-GEMM-IOD.pdf)）和 [WG / WGP 分组实验](https://github.com/Fyzyukk/355_1_trans/blob/060d2976c36848c5ea76e6f007e9db976a4de757/MI450-WG-Cluster.html)：`09`、`10` 的 A 与 Wᵀ 取数方向、驻留、Persistent 工作量和 Split-K 算例。按 I5 §§2.3、5.6、7.12、10.11 复核语义；假设的 VGPR 数不是某个 CO 的测量值。
- [MI450 IOD 17 图](https://github.com/Fyzyukk/355_1_trans/tree/f08725881a6bc1751968b2410af61d65f2355a98/MI450_IOD_Aware_v2_20261216%202) 与 [逐图解析](https://github.com/Fyzyukk/355_1_trans/blob/060d2976c36848c5ea76e6f007e9db976a4de757/MI450-IOD-Aware.html)：`11`、`12` 及 `scripts/iod_model.py`。图 4–5 为物理 home 和派发假设；7–10 为 B 预排、置换、尾部与偏移；11–12 为 pack 和适用条件；13 为两种不同工作量的报告。I5 描述 HW_ID2 与 Virtual_XCC_ID 字段，不保证图示分区的地址哈希或调度规律。`demo_v1` 的 scale 公式只是教学扩展，不是图中结论。
- ROCm/aiter `1bba3f6fa`：[普通预排](https://github.com/ROCm/aiter/blob/1bba3f6fa03caf95ebc0001ecc570151de82b412/aiter/ops/shuffle.py#L41-L68)、[OPUS API](https://github.com/ROCm/aiter/blob/1bba3f6fa03caf95ebc0001ecc570151de82b412/csrc/include/opus/opus.hpp)（1630–1638、2501–2521、2781–2819、2894–2912）、[Cluster 分工](https://github.com/ROCm/aiter/blob/1bba3f6fa03caf95ebc0001ecc570151de82b412/csrc/opus_gemm/include/gfx1250/opus_gemm_pipeline_a16w16_clusterlaunch_tdm_splitk_ws_gfx1250.cuh#L155-L184) 和 [host 声明](https://github.com/ROCm/aiter/blob/1bba3f6fa03caf95ebc0001ecc570151de82b412/csrc/opus_gemm/codegen/gen_instances_gfx1250.py#L158-L176)。A16W16 用于核对接口与组播方向，不是 FP4 IOD 实现或性能证据。
