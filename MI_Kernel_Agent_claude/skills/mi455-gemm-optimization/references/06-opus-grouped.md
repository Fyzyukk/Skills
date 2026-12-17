# 06 HIP / OPUS 与 Grouped GEMM 移植清单

以下是迁移步骤，不声称任意 aiter/OPUS 版本已提供某个特定 wrapper。先固定仓库 commit、编译器、target 和对标 kid；查本次 checkout，勿按旧分支的名字拼 builtin。

普通单矩阵 OPUS GEMM 的完整流程见 `09`。**Grouped GEMM** 分组的是不同矩阵问题；**Cluster** 分组的是协作的 WG（`10` §1）。MI450 的 IOD 放置示例（`11`）只处理单矩阵，不能直接用于多专家权重。

## 1. 先保持接口，后改实现

1. 在 host 侧写出逻辑 `A[M,K]·B[K,N]`，逐项列 A/B/D/scale 的字节 stride、连续维、预排契约、batch、split-K、别名和边界。`B[N,K]` 物理存储与 `B[K,N]` 连续维可能相反，不能只看 NT 标签。旧 preshuffle 是数据 ABI，不能悄悄换解释。
2. 独立 gfx1250 traits：`BLOCK_SIZE = 32 × (TM·TN + producers)`，`BM % (TM·WM) == 0`，`BN % (TN·WN) == 0`，`BK % WK == 0`，`BLOCK_SIZE <= 1024`。k-split/分段累加另建映射。分离 `D_IN`、打包单元、`D_ACC`、`D_OUT` 和 scale；用 `static_assert` 校验粒度，字节与元素不混。
3. 在 `__HIP_DEVICE_COMPILE__` / `__gfx1250__` 范围选择目标实现。用 `rg -ni 'wmma|tdm|tensor_load|async|barrier|make_layout|make_tiled_mma'` 查当前 OPUS 头；核实 wave size、返回向量长度、alignment 和副作用。无适配时显式拒绝该实例或写有出处的薄封装，不能走 gfx950 的 AGPR pin、MFMA 或旧 `waitcnt`。不要删除旧目标路径。
4. 先普通 load 的正确版本，再按 `03` 把 load、DS、WMMA 和 epilogue 映射分别做小测试，最后按 `04` 改搬运。核实 exact-kid 的 JIT 或 CO 路由，记录实际 dispatch 符号与 `.co` 哈希；fallback 的速度不算迁移结果。集成、打包和 tuner 见仓库已有 `opus-kernel-integration`。

## 2. Grouped / MoE 的额外风险

- M-grouped：每组起点、长度和 padding 分开。全 wave 同组的 fast path 按 Wave32、有效 lane 和真实行数计数，重查 `ballot`、`popcount`、`readfirstlane` 和 `+=64` 假设。不能跨组借零。空组、1 行、31/32/33、短尾和极端长尾都测；plan、主 kernel、reduce 分开计时，再报端到端。
- K-grouped：每组有独立 K 和 scale 偏移；切分不能重复或漏算，首段初始化 C、后续累加与归约顺序遵守接口。WG barrier 不提供跨 WG 完成；使用明确的归约阶段或经过验证的同步协议。对 plan kernel 的 DS 写、原子和跨 wave 读单独审查 DScnt 与 signal/wait。
- 2D TDM gather/scatter：每条可携 16 个 16-bit 或 8 个 32-bit 行索引，可重复、可乱序；**硬件 OOB 正确性要求非递减索引**（I5 §10.11.3.2）。乱序含无效行要先过滤/走安全路径，不能仅调 EXEC；重复 scatter 目的地址还要解决并发覆盖。和预整理连续 tile 的开销一起比较。

## 3. 正确性优先的最小测试集

- 只激活一个 `(m,k,n)`，用不对称图案和已知 C 验证 A/B 没交换、D 的每个地址只归属一次。覆盖 `k=7,8,15,16,23,24,31`，FP8/MX 再测 32、63/64、127/128 两侧。转置读和预排分别开关。
- M/N/K 分别取 tile 边界 ±1；取 K tile 数 1、stages−1、stages、stages+1、至少两次回绕。若接口允许再测 K=0、空组。非紧密 stride、不同对齐和保护区 sentinel 检查非法写。不要把不能支持的形状从声明的范围中删掉。
- 对照独立高精度参考并模拟相同输入量化、scale、累加和输出规则；纯搬运/排列用 bitwise，数值变化固定 rtol/atol、特殊值策略和误差统计。偶发错误重复多轮、记录首个错误坐标和 stage，先关 overlap 再逐层恢复。未过正确性不比较速度。
