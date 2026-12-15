# 阶段一独立收尾；按需进入阶段二，同一 Evidence Owner 的两种验收侧重 — DRAFT

> 供 [task-loop.md](./task-loop.md) 按需加载。
> 角色权限与产物所有权见 [contracts.md](../roles/contracts.md)；测量方法见 [performance.md](../method/performance.md)。

## 1. 阶段一能独立完成；选择集成时才进入第二阶段

阶段一可交付获批原型、私有 kernel 生成语料或两者，无需 aiter 目标或第二阶段人员；语料的负面与待定样本可在没有加速原型时按独立规则接纳（见 [corpus.md](./corpus.md)）。只有用户另行批准集成时，才进入解决不同问题的第二阶段。原型与集成的失败代价也不同：

| | 阶段一：Kernel 优化与原型 | 阶段二：Kernel 扩展与 aiter 集成 |
|---|---|---|
| 核心问题 | 这个 kernel 本身算得对不对、够不够快 | 放进框架后，**整个支持面**是否仍然正确、且不回退 |
| 代码位置 | prototype playground（如 gcnasm） | aiter 生产仓库 |
| 性能视角 | kernel 级、未插桩、单点最优 | 端到端、调用开销在内、跨形状稳定 |
| 比较基准 | 参考实现 + microbenchmark + roofline | 框架现有实现 + 现网基线 |
| 失败代价 | 浪费优化预算 | **破坏生产** |
| 典型缺陷 | 数值错误、虚假加速、尾部越界 | dispatch 选错、fallback 失效、其他 shape 回退、tuning config 不可移植 |

两个阶段仍有不同的实现负责人；**一个独立 Evidence Owner** 在阶段一侧重数值与候选有效性，在阶段二侧重框架覆盖与回归。它保留两种分离的正确性/计量产物，不用增加两个常驻测试 worker 或第二个 Reviewer。每次提议通过 checkpoint 时由同一个按需 Checkpoint Reviewer 综合审查，见 [checkpoint-review.md](./checkpoint-review.md)。

## 2. 阶段一：Kernel 优化与原型

**实现负责人**：Kernel Implementation Owner（及其 writer workers，每个实验 worktree 一个写入者）。任何实际候选实施前，Architect 先交 [D1–D3 设计卡](../method/kernel-design.md)，Lead 只核完整性/批准范围；实现方在编译后回填设计估算与实际 code-object/执行路径的差异，并[端到端负责 bring-up](../policies/bring-up-and-triage.md)（测试须保证编译通过且能在 GPU 上运行，用自己的逐卡预留，在 bring-up 预算内；golden 确立后还必须在该预留上跑公开 golden 用例、修好失败项并记录所对照的 golden revision，才冻结移交——这是初步 debug，不自判正确性；golden 确立前已冻结或对照旧 revision 的候选退回实现方补做后重新冻结），以 `FROZEN / NEEDS_TRIAGE / FAILED` 退出；golden 确立后 gate FAIL 带公开复现用例先退回实现方初步 debug，在每候选 debug 轮次内调不通的才提交 triage-request 报告 Lead，由 Lead 决定（仅疑似设计问题时才咨询 Architect）。独立 Evidence Owner 而非设计作者出具计时前隐藏 gate 正确性判定与分离的有效计量报告。仅收集现有记录的语料任务不必虚构新 kernel 设计。

**阶段一独立交付物**：原型应提供可复现的正确性与性能证据；语料模式由 Corpus Collector 保真采集并整理原型、失败尝试和适用范围，单独复核并获人类接纳。可只交付其中一类，或两类都交付；不以 aiter 集成成功作为阶段一完成条件。

**选择进入阶段二时追加的设计交付物**：阶段一不只产出一个「跑得快的 kernel」，还需产出**参数化设计**——可支持的 tile 范围、哪些流水行为由模板参数调节、哪些是结构不变量、以及 tuning 搜索空间的剪枝算法，使阶段二扩展尽可能落在 Class A。可以在已接受的阶段一原型之后补齐并验证，但在阶段二授权前必须完成。规范见 [parameterization.md](../method/parameterization.md)。

**独立 Evidence Owner：阶段一执行模式（灵敏度优先）**

- **目标倾向：灵敏度优先。** 宁可多报可疑点，也不放过数值错误与虚假加速。
- **负责正确性判定（golden 确立一次 + 逐候选隐藏 gate）与性能阶段**（见 [bring-up-and-triage](../policies/bring-up-and-triage.md)）：不为每个候选准备测试，不调试或归因正确性失败。
- 负责：
  - 每个冻结 spec revision **确立一次** golden（参考/oracle、比较器、冻结容差、合法域与 V0–V6 套件；公开 golden 用例（原 dev 子集）+ 隐藏 gate 集），与冻结参考实现对拍，覆盖边界、尾部、非对齐、masked、in-place/aliasing、NaN/Inf 等
  - 对每个所记 golden revision 与当前一致的 `FROZEN` 候选在**将被计时的同一冻结代码与二进制**上跑一次隐藏 gate，不是改动中的工作副本；只记 PASS/FAIL 与用例 ID，FAIL 带用例 ID、V 家族、误差类别和公开复现用例（已有公开用例，或经版本化 golden revision 新增的公开用例；不含隐藏值）退回 Implementor，不调查；计时会话内的计时后替换输入（V4）失败同样作废计时并退回 Implementor
  - 防止 writer 通过放宽容差、缩小测试范围或修改参考来「通过」；按 [通用 V0–V6 测试构建标准](../method/verifier-test-construction.md) 在套件中独立控制换盐、分布/layout/动态元数据、压力输入、全部输出元素与计时后替换输入（Graph 路径额外 replay）；实测是否闭合每项，缺项标未验证
  - 用未插桩 benchmark 复核加速是否真实（离散度、held-out 复跑、同环境 baseline）；真实端到端数据不可取得时限制适用范围，不冒充生产验证
- **本阶段不声称已验证**框架 API、dispatch、打包与全支持面回归；正确性与测量分别出证据，若真实端到端输入不可得明确缩小声明范围。

**阶段一出口**：原型路径以 G5 人类批准**精确的 prototype revision/hash**收尾；语料路径以独立抽验后的人类**私有语料接纳**收尾（允许真实负例且不假装有原型加速）。两者均可独立完成；若在 intake 同时承诺两者，缺一项就不能宣称全部完成。

修改 aiter 必须同时具备 G5 原型批准与**针对精确目的地/分支/范围的额外人类集成授权**。单有语料接纳或单有 G5 都不够。

## 3. 阶段二：Kernel 扩展与 aiter 集成

**实现负责人：aiter Integration Owner（专职 worker，与阶段一实现者分离）**

理由：所需技能与关注点不同——移植与扩展、框架约定、dispatch 启发式、构建与打包、向后兼容。让原型作者直接进生产，容易把「在我的 microbenchmark 上最快」的偏好带进框架决策。

职责：

- 将已验收原型移植进 aiter 的目录结构、构建系统与 API 约定
- **扩展支持面**：更多 shape / dtype / layout / 对齐情况，以及必要的 fallback 路径
- 实现或接入 **dispatch 启发式**（何时选这个 kernel，何时退回既有实现）
- 执行 **perftune**：跑 autotune 扫描，生成并固化 tuning config
- 保留已验收原型的核心算法；**偏离原型必须记录 delta 与理由**

约束：

- 属于实现角色家族，可编辑 kernel；在 aiter 中负责 bring-up（同 [bring-up-and-triage](../policies/bring-up-and-triage.md)）；但**不能认证自己的集成**
- 为扩展 shape 支持而修改 kernel（增加 tile、模板参数、特化分支）属于预期内的工作，
  但必须按 [change-classes.md](../policies/change-classes.md) 分级处理
- 发现原型本身需要实质性改动（Class C）时，不得静默修改：回到阶段一开新实验，或请求对新 revision 的 G5 批准

**独立 Evidence Owner：阶段二执行模式（覆盖与回归优先）**

- **目标倾向：覆盖与回归优先。** 关注「在整个支持面上是否安全」，而不是单点是否最快。
- 负责：
  - **调用测试**：从上层框架真实调用路径进入，而不是直接调 kernel
  - **Dispatch 正确性**：在应当选中时选中，在不应当选中时**不**选中；边界条件不落进未定义分支
  - **Fallback 路径**：不支持的 shape/dtype 能正确退回且结果正确
  - **覆盖矩阵**：shape × dtype × layout × 对齐，含框架已声明支持但原型未覆盖的组合；按 [V0–V6](../method/verifier-test-construction.md) 针对实际执行的框架路径重建独立的输入/输出/数值/状态/Graph（适用时）/真实数据证据矩阵，不继承原型旧 seed 或 PASS
  - **回归**：与框架现有实现逐桶比较，确认没有任何桶出现未批准的性能或精度回退
  - **端到端性能**：包含 launch、dispatch 判定、host 侧开销在内的测量
  - **Tuning config 有效性**：config 与其生成环境绑定，换 SKU / 编译器 / runtime 后是否仍然有效
- **不负责**：重新设计 kernel 算法。发现算法级问题应作为发现上报，回流阶段一。

**阶段二出口**：Evidence Owner 的阶段二新正确性与端到端测量证据 → G6 的单次 Checkpoint Reviewer 综合审查 → G7 单独的人类发布/合并授权。

## 4. 同一 Evidence Owner 的分阶段证据矩阵

| | 阶段一：原型、灵敏度优先 | 阶段二：框架集成、覆盖与回归优先 |
|---|---|---|
| 正确性记录 | 冻结参考/私有输入、数值极值/尾部、V0–V6、实际 code object 和符号 | 对新增支持面**重新**跑 V0–V6，通过真实调用路径、双向 dispatch、fallback 与 P0 回归 |
| 测量记录 | 同一 baseline 下的未插桩 kernel/device A/A–A/B、噪声与 held-out | 端到端及全支持面回归，launch/dispatch/host 开销、配置失效范围 |
| 不可宣称 | kernel 结果不代表框架部署已正确 | 不能沿用阶段一旧 seed/PASS，不能以框架调用测试替代新分支的数值验收 |
| 失败含义 | 不可晋级该候选 | 集成不可发布；发现算法变化回流阶段一 |

Evidence Owner 在每个阶段必须独立于**该阶段**的实现者，始终分别提交正确性和测量报告。阶段二可引用阶段一原型证据作为背景，**不能继承验收结论**。阶段二新增结构性分支（Class B）同时需要新分支数值正确性、扩展面覆盖/dispatch 及 P0 回归；由该 Evidence Owner 在一个方案下出具这些不同证据，而非呼叫两个重复测试 worker。Reviewer 对该 checkpoint 的一次综合审查质疑证据充分性与性能归因，但不重复 GPU 工作；见 [change-classes.md](../policies/change-classes.md)。

## 5. 阶段交接产物

若后续另行申请阶段二授权，阶段一向阶段二交付 **integration brief**，不要求在仅有独立 G5/语料接纳时就存在；该 brief 至少包含：

- 已验收 prototype 的精确 revision / build / code-object 哈希
- 冻结的语义契约与数值容差
- 已验证覆盖的 shape/dtype 范围，以及**明确未覆盖**的范围
- kernel 级性能结果（分桶、含离散度）与测量协议
- 算法关键不变量、对齐/尾部假设、已知风险
- roofline / envelope 假设与剩余差距
- 已知的环境依赖（编译器、runtime、时钟条件）
- **参数化设计与扩展包线**：可调轴及取值范围、结构不变量、解析可行性约束、
  预期变更等级、以及明确不预期改动的部分
- **包线验证状态**，分三档标注：已验证性能的范围 / 已验证正确性的范围 / 仅解析可行的范围
- **tuning 过滤算法**及其假设、实例化数量上限与编译体积预算

阶段二不得假设 brief 之外的任何保证。**brief 里写「未覆盖」的组合，就是阶段二必须自己建立证据的地方。**

### Phase-2 接手签收（另行授权之后、首次 aiter 编辑之前）

Lead 冻结 `records/integration-handoff.md`：精确 G5 人类接受与**单独**阶段二授权哈希、playground 原型源码/二进制/每轮 source+prompt+log manifest、aiter destination/base/branch、旧 worktree 释放与新唯一写入者、已验收与未覆盖矩阵、P0 baseline/回归容忍度、参数化包线、Class B/C 回流界限、配置/模型路由/GPU 准入。**Integration Owner** 对 exact brief 与权限返回 `ACK/REQUEST_CHANGE/BLOCKED`，明确接手代码范围、待测新增路径与工作树所有权；**Evidence Owner** 分开返回 `ACK/REQUEST_CHANGE/BLOCKED`，明确阶段二新的 V0–V6、dispatch/fallback/P0、端到端协议及是否能取得批准的真实数据。Lead 在两份具名 session/hash 回执、旧 writer 释放和实际资源对账后才发首个 aiter 编辑包。角色替换需新的回执；Phase-1 PASS 只能作为背景而不能被阶段二继承。Collector 若保留 Phase-1 训练语料，应独立冻结最终 prompt/log/kernel 源码版本，不因进入 Phase-2 丢失负例。

## 6. 阶段二特有的陷阱

- **Tuning config 不可移植。** autotune 结果绑定到具体 SKU、编译器、runtime 与 workload 分布。必须记录生成环境，并在环境变化时重新验证或失效。
- **搜索空间爆炸。** 模板轴一多，笛卡尔积立刻失控。必须应用阶段一设计的过滤算法，并同时受编译时间、二进制体积与 tuning GPU 时间三重预算约束。
- **过滤算法可能剪错。** 它是关于最优解位置的假设。实测最优落在预测区域之外时，回流 Architect 修订，不得就地放宽。
- **Dispatch 启发式是新代码。** 它本身需要正确性测试，而不只是性能测试。选择逻辑的边界条件是常见缺陷来源。
- **局部最优拖累全局。** 新 kernel 在目标桶更快，但抢占了其他桶原本更优的路径，导致整体回退。必须做**全支持面**回归，而不只测目标桶。
- **端到端 ≠ kernel 时间。** 阶段一的加速可能被 launch 开销、dispatch 判定、host 同步吃掉。以端到端口径复核。
- **框架既有基线也会漂移。** 与 aiter 现有实现比较时，基线必须与被测同环境、同 revision。

## 7. 阶段回流

阶段二发现以下情况时（即 Class C），回流阶段一，并**开新实验**而不是就地改：

- 需要改变 kernel 核心算法、数据流、累加顺序或同步结构
- 需要放宽已冻结的语义或数值容差
- 覆盖面扩展要求的改动超出预声明的扩展包线
- 改动实测影响了已验收桶的数值输出或性能（无论作者意图）

共享路径上的**小缺陷修复**走快速通道：重新验证全部已验收桶 + 对 G5 批准追加修订记录，
不需要完整的新优化循环。判据与快速通道细则见 [change-classes.md](../policies/change-classes.md)。

回流不是失败，是有价值的信息。记录为 incident 或新 intent，并说明它使哪些既有证据失效。

## 8. 共享约束

无论哪个阶段：

- 两阶段共用 Evidence Owner 的 GPU/host 资源调度，实现方 bring-up 从同一逐卡调度器取自己的预留：不同已预留空闲 GPU 上的单卡正确性/功能与普通未插桩 benchmark 可并行，同卡串行；**rocprofv3 与多卡测试按节点独占串行**。采集执行者用相同逐设备/节点准入和监控；旧 idle gate 只是节点级探针，不能替代单卡锁
- 实现者不认证自己；正式性能分析需要跨 backend 反驳评审
- 所有性能主张标明代码、二进制、workload、环境、协议与证据
- 预算、停止条件与人类批准门同样适用于阶段二
