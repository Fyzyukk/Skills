# 08 做一个 feature、提一个 PR 的流程

从九个 PR 的 commit 序列里归纳出来的顺序。核心只有一条:**每个 commit 只做一类事,并且在 commit message 里写明它用什么证明了自己**——功能 commit 给测试结果,重构 commit 给"产物逐字节相同",性能 commit 给改前改后的计数器。

---

## 1. 一个 kernel family 由哪些东西组成

| 层 | 文件(以 aiter 仓库为根) | 内容 |
|---|---|---|
| traits + kargs | `csrc/opus_gemm/include/gfx950/opus_gemm_traits_<name>_gfx950.cuh` | tile、wave 排布、MFMA 形状、LDS 字节、每半 tile 的 copy/read 条数、`static_assert` 的预算;kernarg 结构体 |
| pipeline | `…/opus_gemm_pipeline_<name>_gfx950.cuh` | layout builder、`k_tile`、prologue / 主循环 / epilogue、回写 |
| manifest | `csrc/opus_gemm/gen_co/co_kernels_gfx950_<family>.json` | 每个 kid:tile、wave 排布、变体、traits 参数、device flags。registry 和 `build_co.py` 都读它 |
| 镜像 | `csrc/opus_gemm/gen_co/gfx950/<family>/*.co` + `build_info.json` | 预编译的 code object;sha256、VGPR/SGPR/AGPR、spill、LDS、kernarg 大小、工具链 |
| registry | `csrc/opus_gemm/opus_gemm_common.py` | kid 表、名字、`supports_shape`;镜像缺失的 kid 会被丢掉 |
| host codegen | `csrc/opus_gemm/gen_instances.py`、`codegen/gen_instances_gfx950.py` | 每个 kid 的 launcher(填 kargs、算 grid、launch)、kid dispatch 表 |
| loader | `…/opus_co_launch_gfx950.cuh` | `co_kernel(symbol, image, co_dir)`、`opus_co_launch_gfx950<KARGS_BYTES>`;缓存 key 含目录、镜像、符号 |
| C++ 入口 | `csrc/opus_gemm/opus_gemm.cu`(或独立 `.cu`)、`csrc/include/rocm_ops.hpp`、`csrc/pybind/opus_gemm_pybind.cu` | 形状 / stride / dtype 检查,按 kid 派发 |
| Python | `aiter/ops/opus/gemm_op_<dtype>.py`、`dispatch.py`、`policy.py` | 公开 API、kid 选择、split-K 计划、workspace 分配 |
| 调优 | `csrc/<op>/…_tune.py`、`aiter/configs/**/*_tuned_gemm.csv` | 候选生成、实测、写回 CSV |
| 测试 | `op_tests/test_*.py` | 对 torch 参考值 |

### `.co` 的构建

```bash
python3 csrc/opus_gemm/gen_co/build_co.py --arch gfx950 --family <family> \
        --llvm-bin <pin 工具链>/bin --fail-on-spill
```

- 用到 `[[clang::amdgpu_pin_agpr/vgpr]]` 的 pipeline 必须用带 pin 补丁的 LLVM 离线构建(记录在 `build_info.json`:`clang version 24.0.0git`)。pipeline 头文件里对缺少该属性直接 `#error`。运行时只 JIT host 侧的 launcher。
- 每个镜像一个 stub TU:实例化 traits,`extern "C" __global__ __launch_bounds__(256, 1)` 的入口调用 body。flags:`-x hip --offload-arch=gfx950 --cuda-device-only -D__HIPCC_RTC__ -O3 -cuid=<symbol>`。**`-cuid` 固定,重建才能逐字节复现。**
- 构建时的门禁:`kernarg_segment_size` 等于 host ABI;VGPR spill 报警或失败;pin 检查(MFMA 的 A/B 在 AGPR 且由 `ds_read*` 填充);#8283 的 40 个镜像要求 0 spill、0 scratch。
- `hip_flag_checker` 会静默丢掉编译器不认的 flag——pin kernel 不能走普通 JIT 路径,并且构建要加 `-Werror=ignored-attributes`。

### 名字就是配置

`opus_gemm_gfx950_<tag>_<BLOCK>x<B_M>x<B_N>x<B_K>_<T_M>x<T_N>_<W_M>x<W_N>x<W_K>_<scale 组>_<变体>_<布局>`

launcher 符号 = ELF 入口 = `.co` 文件名。常见后缀:`_np` 一 tile 一 block;`_nob` 无边界处理;`_sk` split-K;`_ws` split-K workspace;`_pm1` PadM;`_gm4/8/16` GroupM;`_f32` fp32 输出;`_nt/_nn/_tt/_tn` 布局。**kid 编号一旦发布不要挪动**,去掉一组时保留其余的 id(#6696:"Fixed group bases preserve the original IDs when a group is removed")。

---

## 2. commit 的顺序

以 #8283 → #8026 这一串为范本(10 个 commit),其他 PR 是它的子集。

| 步 | 做什么 | 这一步的证明 | 例 |
|---|---|---|---|
| 1 | **功能先落地**:pipeline + traits + 镜像 + 最小测试。尽量复用已有的 kargs、launcher family、manifest,别的都不动 | 所有 kid 对 torch 参考值通过;0 spill | `8673a9761` |
| 2 | **Python API + kid 选择**,加进默认编译集合,补全测试 | 全新构建上端到端可用 | `f21bea205`、`2762338b9` |
| 3 | **不改行为的重构**:合并重复的 host 参数模板、把"方向"从 kernel 名的正则改成 manifest 字段 | 生成的源码逐字节相同;重建的 `.co` 反汇编相同 | `615eff1da`、`5d6a33813` |
| 4 | **功能泛化**:B 从 shuffle 改 plain、加第四种布局。因为第 3 步已经把方向做成参数,这一步才便宜 | 重建镜像;测试扩到全部布局 | `64e959dba` |
| 5 | **单独的性能 commit**:只改 LDS 布局 | 改前改后的 `SQ_LDS_BANK_CONFLICT` 和耗时 | `0a2630c20` |
| 6 | **改名 / 搬目录,不重建**:自己的 manifest、CO 目录、头文件名 | "moved, not rebuilt; rebuilding … gives identical disassembly" | `498287f2e` |
| 7 | **family 独立**:自己的 family 名、kid 空间、C++ 入口 | 回退第 2 步里为了借用旧 family 做的临时改动 | `59451372a` |
| 8 | 在此基础上叠下一个 feature | 同 1–2 | `ae1093e9b` |

几条从其他 PR 来的补充:

- **和依赖的 PR 解耦**(#8501 `5dee027f1`):开发时带着 #7933 的 pipeline 文件当依赖;提 PR 前把用到的 helper 拷进自己的 namespace、删掉带来的文件。证明:反汇编相同。
- **接口对齐放在功能之后**(#8501 `f766e34d1`、`e4b4f3fb5`):先用自己方便的参数(`ks`)跑通,再改成 DeepGEMM 的签名,并给出改前改后的相对性能(0.99× / 1.04×)。
- **bug 修复单独一个 commit,带复现统计**(#8501 `727805246`:1500 次里 7 次错 → 5000 次 0 错)。
- **不属于本 PR 的修复拆出去**(#7933 把 reduce 的奇数 N bias 修复加了又撤,"to be submitted separately")。
- **哪些 commit 重建了镜像要写清楚**。#8283 里只有 1、4、5 三步重建;3、6、7 明确声明二进制不变。
- 先凭直觉写 kid 选择规则,**之后用全量扫描重新拟合**并交叉验证(#7933 `ba34c6582` → `b90b8ffe8`)。

---

## 3. 每一步要判断什么

### 写 pipeline 之前

- [ ] 接口对标谁(aiter 现有算子 / DeepGEMM / Triton)?输入能不能要求 preshuffle?训练场景(B 是激活或梯度)不能。
- [ ] 形状约束:K 的倍数(BF16 64、MXFP8 128 或 256、MXFP4 256)、N 的倍数、M 是否任意;> 2³¹ 元素和 > 4 GiB 输出怎么办。
- [ ] `scripts/gemm_roofline.py shape`:目标 shape 落在哪种 bound(`02` §3)。决定要不要 small pipeline、split-K、持久化。
- [ ] `scripts/gemm_roofline.py tile`:LDS ≤ 163840、寄存器 ≤ 512。
- [ ] 选模板(`04` §10)。

### pipeline 写完

- [ ] 0 spill;`s_waitcnt` 的条数和计数是设计值(`03` §1)。
- [ ] 每个 barrier 前有该有的 `lgkmcnt(0)` / `vmcnt(k)`(`04` §7)。
- [ ] 所有预算是 `static_assert`,所有计数由 traits 推出。
- [ ] 注释只留解释**为什么**的(这个顺序为什么成立、这条 wait 为什么是这个计数、量到过什么)。#6696 和 #8501 都有专门删冗余注释的 commit,不如一开始就不写。

### 测试

- [ ] 每个 kid × 每种布局至少一个 shape,对 torch 的 fp32 参考值(参考值用**未 shuffle** 的操作数算)。
- [ ] 边界:M / N 不整除 tile;N 不是向量宽度的倍数;跨 scale panel 的 K;最短的 K(只走 prologue + epilogue);split-K 的每个 S;> 4 GiB 输出。
- [ ] 输出预先填 NaN 哨兵,检查没写到和写多了的地方。
- [ ] 拒绝路径:错误布局的 kid、非稠密的 stride、不满足倍数的 shape、workspace 超界——必须报错而不是算出垃圾。
- [ ] 有并发/同步逻辑的(plan kernel、split-K 计数器、turn 计数器):上千次 launch + 刁钻分布。
- [ ] 测试写法遵循仓库的 `aiter-op-test` skill。

### 性能

- [ ] base 与 head 同卡背靠背(`validate-kernel-pr` skill)。
- [ ] ATT 看主循环的 MFMA 间隔;PMC 看 LDS 冲突。
- [ ] 结论写进 commit message 或代码注释,带数字和测试 shape。**没带来收益的尝试也写一句**(例:"Hand-tuned 256 x 256 schedules were measured equal to this and dropped"),免得后人重走。

### 调优与 CSV

- [ ] 候选先按 shape 和资源筛(`02` §5),再实测一遍;不要全量笛卡尔积。
- [ ] 只在**严格更快**时替换已有行;其余行逐字节保留;精度变化只限于 OPUS 行(#6696)。
- [ ] 合并 main 时两边都重调过的 shape 取 `us` 小的那行(#7979)。
- [ ] 通过"padded M 查表"命中的行:确认 kid 真的支持原始的 M,否则忽略该行或换孪生 kernel(#6696、#7979)。
- [ ] CSV 的重复 shape 检查见仓库的 `aiter-config-shape` skill。

---

## 4. 合并 main 时常冲突的地方

多个 opus PR 并行时,下面这些共享文件各自都在改:`opus_gemm_common.py`、`gen_co/build_co.py`、`opus_co_launch_gfx950.cuh`、`opus_gemm_arch_gfx950.cuh`、`aiter/ops/opus/dispatch.py`、`csrc/include/rocm_ops.hpp`、`gen_instances.py`。

- loader 的接口已经泛化成 `co_kernel(symbol, image, co_dir)` + `opus_co_launch_gfx950<KARGS_BYTES>`;新 family 用它,不要再加一份。
- `build_co.py` 的 `_default_co_output_dir(arch, offload_arch)` 要保持不带 family 也能调(main 的 `test_opus_co_builder.py` 这么用;#7933、#7979、#7983 各补过一次)。
- split-K reduce 的 TU 是按 kid 名里的 `_splitk_` 检测 arch 的,名字里要带上;`gen_instances.py` 的 reduce 分桶保持 main 的写法(#7933 `5c6ce8489`)。
- 合并后重建全部 `.co`,确认逐字节相同再提交。

---

## 5. PR 描述里该有的东西

1. 加了什么:dtype、布局、scale 格式、tile、变体、kid 范围、镜像数。
2. 约束:K / N / M 的倍数、不支持的情形(例:256×256 无 split-K)。
3. pipeline 一段话:几个 stage、预取深度、每 K tile 几个 barrier、scale 怎么走。
4. 资源:LDS 字节、`vgpr_count`、spill 数(应为 0;不为 0 的逐个列出)。
5. 性能:对谁比、哪些 shape、同卡背靠背的数字;调优表里赢了多少行、中位数和最大加速比。
6. 验证:跑了哪些测试、哪些 commit 重建了镜像、重构的产物一致性。
7. 已知问题和没做的事。
