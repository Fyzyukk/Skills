# 提案：估算先于实现、代码生成检查与公平对比（记录）

> 状态：**已按人类直接指示落地，未经冻结基线评估**（2026-11-05）。按 [rsi-loop](../../docs/rsi-loop.md)，常规路径应是「证据 → 提案 → 对冻结基线评估 → 接纳」；
> 这次由人类明确要求「都做，同时也直接改 kernel wiki」，所以本文件只记录动机、改动和尚待评估的假设，**不代表已被评估接纳**。

## 动机证据

- 外部参考：sgl-project/sglang 的 `.agents/skills/add-jit-kernel/performance-cuda.md`（NVIDIA B200 上的 CUDA JIT kernel 性能手册；外部内容，只借方法，不借数值）。
- 本仓库真实会话里的症状：
  - optimizer 的方案只有自由文本的 `expected_effect`，没有「下界」和「实测与下界的差距」，无法在写代码前淘汰注定更差的设计；
  - 一次任务里出现「跨会话噪声大于差异」，没有同会话交错 A/B；
  - 出现过「实际运行的并不是想测的版本」（路径或派发）；
  - codegen 类论断（如 pin VGPR、等待位置）只在个别任务里临时要求 ISA 证明；
  - `perftest(testGraph=True)` 只累加设备 kernel 时间，不含间隙，替换多个算子的方案需要整链对比。

## 改动

1. **引擎**（`dsh_plugin/`，DSH 插件、`loop-cli`、`loop-driver` 共用同一校验）：
   - `analyze` 每个方案须带 `estimate`（桶类别、关键路径、最忙资源、`bound_ns`/`bound_basis`、对基线的判断、`implement`/`drop`）或 `estimate_unavailable`；`drop` 的方案会被记录但不能交接或验证；全部被丢弃需 `no_implementable_route`，该轮按无收益结算。
   - 交接的每个冻结候选须带 `codegen`（寄存器、scratch/spill、LDS、occupancy、访存宽度、等待位置、ISA 转储）或 `codegen_unavailable`；bootstrap round 0 豁免。
   - 验证者的 VALID 证据须带 `fair_comparison`（交错 A/B、实际运行路径与 code object hash、派发选择、冷缓存轮换、降频、profiler 关闭、整链对比、状态漂移）和 `bound_check`。
   - `estimate_policy`：新 loop 默认 `required`；缺该字段的旧状态按 `optional` 兼容。
   - brief、进度记录、`check`、文档与测试同步。
2. **kernel-wiki**（`skills/kernel-wiki/**`，11 页，均为 `experimental` 方法级）：
   - common：`common-method-estimate-before-implementing`、`common-method-fair-variant-comparison`、`common-method-fix-ladder`；
   - mi350 与 mi400 各：`-method-wait-vs-contention`、`-method-isa-codegen-checklist`、`-reference-rates`、`-method-estimate-worksheet`；
   - 只用语料里已有的事实，缺的数据保持 unknown 并给出微基准协议；**没有任何 NVIDIA 数值**；provenance 注明「外部评审提炼，未在本硬件验证」。

## 尚待评估的假设（接纳前不应当作结论）

- 方案级估算能在写代码前淘汰足够多的劣质方向，而不会把好方向误丢（需要在真实任务里统计 drop 的事后正确率）。
- `fair_comparison` 和 `codegen` 的必填项带来的额外成本（对话轮数、花费）低于它避免的误判。
- 这些方法页确实被 optimizer 检索并用到（看 `mi_wiki` 回执和估算字段的质量），而不是被填成固定的 `unknown`。
- 参考速率页中的 unknown 项需要用我们自己的微基准实测后才有价值；在那之前它们只是待办清单。

## 已知局限

- 引擎只校验形状、引用的页是否被该 actor 本轮读过、产物是否存在和哈希；**不校验论断是否为真**（`fair_comparison` 里的 done、`checked_by` 是否真的读了 ISA、wiki 页是否支持该下界）。
- wiki 测试套件里有 19 个与本次无关的既有失败（mi450 渲染基线漂移等），我没有顺手改它们。
- 检索：纯 `reference rates` 这样的泛词可能排不到前三，按 id 取页或用 `--tag method` 更可靠。
