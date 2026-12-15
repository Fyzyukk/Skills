# 角色内并行：任务拆解与 subagent 使用 — DRAFT

> 角色权限见 [contracts.md](../roles/contracts.md)；
> 资源调度约束见同文件第 6 节；阶段划分见 [two-phase.md](../loop/two-phase.md)。

## 1. 两个层级，不要混淆

| | 持久 teammate（按阶段实例化） | 临时 subagent |
|---|---|---|
| 谁能创建 | **只有 Lead** | **每个获批 teammate 都可以在其任务包内创建多个** |
| 生命周期 | 跨任务持续 | 分支探索期间；owner 持续跟踪终态 |
| 拥有权威产物 | 是 | **否**——只产出提案与中间结果 |
| 用途 | 稳定职责边界 | 已分配任务内部的并行扇出 |

「只有 Lead 创建常驻 teammate」约束的是**团队编制**，不是禁止角色并行工作。

**Lead 之外的每个获批 teammate 都可在自己的任务范围内启动多个 subagent**：Planner、Architect、两个阶段的实现者、Independent Evidence Owner、Corpus Collector，以及**以 teammate 身份运行且获准再次委派**的 Checkpoint Reviewer，均先分析可独立的方向、批量规划分支，逐 job 登记后让它们在预算/写入边界内**并行运行**。只有 Lead 可创建持久 teammate；subagent 不因此获得新角色权限或自证资格。

**并行派发不等于等待全部完成才能交接。** 一个独立方向的结果完成、被其派发 teammate 检查并落到该角色拥有的版本化产物后，即可立即通知 Lead 开始该分支的后续任务；其他方向仍可在后台运行。只有依赖所有方向的比较、总报告、阶段门和任务最终结束需要相关结果全部结算。实现与测量角色尤其受益，但此规则适用于所有 teammate。

## 1.1 一次批准后的跨角色候选流水线

G0/G1 **一次**批准目标、权限、模型/数据路由、有限预算和并发上限
（批准前只做 [intake](../loop/task-loop.md#1-intake-first)，不扇出 teammate/subagent）；
有效 G2 baseline 成立后，Lead 在预算内**自动**维护多设计滚动窗口，
而非每轮找人类挑方案。[自动探索](../loop/autonomous-exploration.md)
按 `candidate-id` 把每项工作拆成 Architect 的独立 D1–D3 设计、
Implementor 的唯一 writer/worktree（含该候选的端到端 bring-up：编译通过、
能在 GPU 上运行；golden 确立后还必须完成公开 golden 用例的初步 debug 并记录
golden revision，直到 `FROZEN`/`NEEDS_TRIAGE`/`FAILED`；不判定正确性）、Independent
Evidence Owner 对 golden revision 一致的 `FROZEN` 候选的计时前隐藏 gate 正确性判定与独立未插桩计量三个
**不同权威阶段**（见 [bring-up-and-triage](bring-up-and-triage.md)）。V0–V6
套件按冻结 spec revision **只构建一次**，不按候选重做。多个 candidate 的
设计、实现与 bring-up 可以同时进行；golden 确立后 gate FAIL 带公开复现用例先退回
Implementor 初步 debug（Evidence Owner 记录 FAIL 与公开复现用例、完成其任务并告知 Lead，由 Lead 用
`mi_correctness_debug_round` 在同一 worktree 开 debug 轮与 re-gate 轮），在 debug 轮次内调不通的才写 triage-request 报告 Lead，由 Lead
决定是否需要 Architect（仅疑似设计问题时）。某 candidate writer 对公开 golden 用例（原 dev 子集）的必做初步 debug 结果不是该候选的正确性结论，判定点是
计时前 gate。允许不同设计在不同阶段并行推进，不让慢的 sibling 形成
整批屏障。真实 GPU 执行仍按 §3 的设备/节点队列，**无锁就串行 GPU**。

Lead 检查每个设计卡是否落在已批准 spec/预算、D1–D3 完整且有
可证伪的实现效果；这是**内部自动门**，不是要求人类对每个设计投票。
每轮优化先由 Lead 开方案空间轮（`mi_design_round`），从 Architect 签署的
方案空间图中选候选（`mi_candidate_pipeline` 的 `sketch: "<round>/F<n>"` 为可选来源标注，
给出时须指向已完成轮次中的 `SKETCHED` 族，否则插件拒绝）；
不编造凑数方案，但始终展示已考虑集合，「只有一个可行方案」须列出被否决的族及理由。
Lead 依信息增益、机制差异、负例和资源成本自动选下一批，保留
正确性/held-out 预算；候选完成一个就按依赖释放该候选后续，其他
design/implementation 可以继续。仅 G5/语料接纳/Phase-2/G7 和实质
scope、权限、预算变更需人类。角色与候选数量不是无限的：任务包必须
预置 design/writer/independent-validation 并发上限、每轮最小探索广度（最少族数/不同轴数）与探索预算占比及停止条件。

## 2. fork 还是 fresh：按是否需要独立性决定

| 模式 | 继承调用者上下文 | 适用 |
|---|---|---|
| **fork** | 是 | 扇出执行已有计划的子任务——实现、构建、解码、统计、起草 |
| **fresh** | 否 | **独立性关键的工作** |

**非独立执行任务默认用 fork**：实现、bring-up 调试、确定性日志/计数解码、已批准脚本的 CPU 统计可继承本角色计划与约定。但 Evidence Owner 的套件构建（每个冻结 spec revision 一次）与计时前隐藏 gate 裁决必须独立于被测 writer：不得 fork 作者的设计选择、bring-up 推理或公开 golden 用例初步 debug 结论，也不得把隐藏 gate 输入/种子回传给作者。

**发散探索的 child 不得继承首选方案。** Architect 方案空间轮的探索/红队 child 用 fresh，或 fork 时在任务中明确指派一个轴并写明「只探索本轴；不要回到 <当前首选>」；不带轴指派的默认 fork 会让所有 child 收敛到派发者的首选，扇出等于串行。

**但以下情况必须 fresh，不得 fork：**

- **Checkpoint Reviewer** 对 Planner 提议的 checkpoint 退出做独立判断时
- **Evidence Owner 的计时前隐藏 gate**：不得继承实现者的隐含测试选择/推理链，具名测试执行者接收冻结 spec、冻结套件和精确待计时 binary，而不是 writer 结论

理由很直接：fork 会继承作者的推理链、假设与盲点。一个继承了分析作者上下文的
「评审者」不是独立评审，它只是在复述作者的思路。这会**摧毁独立性保证**，
而且从输出上很难看出来。

独立职能应当收到的是**证据包 + 原始产物路径**，而不是作者的叙述过程。

> 派发时必须记录实际使用的模式。声称做了独立评审但实际用了 fork，属于伪造独立性。

## 3. 硬边界：按设备并行单卡测试，按节点独占 profiler/多卡

CPU 侧的实现、构建、ISA 检查、ATT 解码、PMC 解析、统计和记录仍可并行。**单卡正确性/功能测试以及普通未插桩单卡 benchmark**，在同一节点上有不同的、经证实空闲且已被独占预留的物理 GPU 时可并行；同一 GPU 不可重叠。普通 benchmark 的并行数字只有在共享 host/功耗/缓存/内存/外部租户污染可判定时才能作可比性能主张，必要时串行 held-out 复测。

**rocprofv3（含单卡 PMC/ATT）和多卡测试在涉及的节点上必须互斥串行**，其执行期间该节点没有其他 GPU 作业；AGT/PM/时钟/VMP 等全局态操作还要额外的人类授权。所有提交者共同遵守节点级 shared/exclusive 门和物理 GPU 独占预留，且针对目标 GPU 的 probe/绑定已经验证，才可开放单卡并发。现有采集 wrapper 的 `--require-idle-gpu` 是节点级 `rocm-smi --showpids` 探针、不是单 GPU 探针或锁；不能把节点上另一张卡忙时的 gate 输出当成「目标卡空闲」，也不能关掉它假装 rocprof 安全。没有真实可执行的调度器/锁/逐 GPU 探针就降级为单一受监督串行 owner。细则见 [gpu-scheduling.md](gpu-scheduling.md)。

**任何 GPU 执行都不因为「它在 subagent 里」而绕过调度。** 实现者（及其 writer）用自己在共享逐卡调度器上的单卡预留做 bring-up 编译后上机运行与 gate FAIL 初步 debug，不跑 rocprof/ATT/PMC、不做排序计时；Evidence Owner 或获准测试执行者负责计时前隐藏 gate 与计量，并拥有节点独占的 profiler/多卡作业；两者都先取得对应单卡/节点资源（见 [bring-up-and-triage](bring-up-and-triage.md)）。正确性时间不作性能数字；上机测量由 Evidence Owner 协调。ATT 解码和 PMC 解析等纯 CPU 侧工作不需要占住采集用的 GPU 资源。

## 4. 写入范围纪律

并行扇出时，「每个 worktree 同时只有一个写入者」仍然成立：

- `mi_candidate_pipeline` 为每个候选建一个 git worktree（`<repo>/worktrees/mi/<candidate>`，分支 `mi/<candidate>`）。任务 `write_scopes`（相对 Lead 工作目录）由 [team 插件](../../dsh_plugin/README.md) 对 teammate **及其 subagent** 的文件写入工具（`write`、`edit`）强制执行：writer/debug → 该 worktree + `records/experiments/<candidate>/implementation`；design → `records/experiments/<candidate>/design`；ideation（方案空间轮，`mi_design_round`）→ `records/design-space/<round>`；perf/re-gate（Evidence）→ 仅 `records/experiments/<candidate>/evidence`，Evidence 从不修改 worktree。没有进行中带写入范围任务的 teammate 不能写文件。shell 命令不受插件拦截，按政策也必须留在写入范围内

- 每个实现 subagent 分配**互不重叠**的 worktree 与写入路径
- 两个 subagent 不得写同一文件，也不得写同一权威产物
- 私有构建 / 临时 / 缓存 / 输出目录按 subagent 隔离，避免相互污染
- subagent 产出**提案或中间结果**；合并进权威产物由派发它的角色负责，并标注出处

若两个子任务必然触碰同一文件，它们**不是**可并行任务，应串行安排。

## 5. 预算、追踪与收敛

- 扇出消耗模型预算。任务包应给出**并发上限**与该任务的扇出预算。
- fork 模式下 subagent 默认继承派发者的模型路由；改用其他路由属于配置变更。
- Team **任务板**是权威工作账本（owner、`blocked_by` DAG、ready、CAS revision、`write_scopes`，持久化于 Lead session log）；只有 Lead 创建和指派任务，teammate 只能完成自己的任务、只向 `lead`（及自己的 subagent）发消息，给其他 teammate 的请求经 Lead 转达，工作只派给自己的 subagent；可扇出的 teammate 不再维护角色分支账本文件。每个 child 的 agent ID、分支依赖、范围、checkpoint/input revision、产出位置、预算与真实状态写在其签名分支记录中；活体 child 由 `mi-team:work` 上下文列出，不重复启动仍在跑的分支。见 [team 插件](../../dsh_plugin/README.md)。
- DSH 0.2.1 原生 `subagent` 工具每次调用立即返回，完成以通知送达：独立 child **在同一条消息中一起启动**即并行运行，不要启动一个、等待、再启动下一个；结算无全批次屏障。深度为 Lead 0 → teammate 1 → child 2（profile `subagent.maxDepth` 2）。无需 planned 行、seal 或 launch intent。收到完成通知再处理该分支，不忙轮询。
- **分支完成可先交接；全局收敛才需收齐。** 某分支的后续工作只等其实际依赖，不等同批的所有 sibling；最终跨分支结论、晋升和任务结束必须收集所有相关子任务的终态，或显式取消已不需要的自有子任务并记下原因。
- 某个 subagent 失败、被取消或结果缺口不得静默丢弃：及时告知 Lead 影响范围，不能把该分支或包含它的总体任务标成已完成。
- **存活检查（fork 常静默卡死，且无法被 send_message 寻址）：** subagent 必须在 **10 分钟内**在自己的写入范围写出第一个产物（骨架源码、笔记或检查桩），之后至少每 **15 分钟**有一次文件更新。派发 teammate 按文件 mtime 检查；错过期限先记 `blocked`（原因 `SUSPECT_UNRESPONSIVE`）：派发 teammate 核查**实际 child 状态/产物/租约**并有界催告，只有确认终态/获得自己作业的合法取消权才记 `failed`、停止或接管，绝不因文件 mtime 静默杀掉仍在编写复杂 kernel 的 child。复杂 asm/lane/流水线方案**可以**分派给不同 writer 做跨设计并行，但每个方案仍由一个具名 owner 管理独占 worktree，初期里程碑、D1–D3、代码/构建日志和交接必须落盘；同一方案内部难以切开的写入串行。失败候选在预算内可由 Lead 自动选择另一个已批准方案/路由重试或转给 owner，而不每次请人类挑。只有要改模型路由/权限或超出预算时才请求人类批准。所有角色都要**尽早、频繁落盘**，使被中断的会话可交接。依据：run `stage0-pmc-calib-20260928`（`improvements/proposals/role-fork-liveness.md`）。

## 6. 独立分支的逐项交接（不设全批次屏障）

派发 teammate 在开始扇出前，先核对 `mi-team:work` 上下文（自己的任务、指派任务、活体 child）、任务板、实际子 agent/资源及 Planner checkpoint；仍在跑的 child 丢失或状态无法观察时停止新派发并向 Lead 报告，绝不从 compact 摘要重启。每个探索方向使用全局唯一的 `<不可变-session-id>/<local-id>`，在分支记录中列父任务/实验与任务 ID、目标/checkpoint 版本、输入 revision/hash、写入范围、独立完成检查、预算与依赖，然后开始扇出。只有**无数据依赖、无共享写入**的 CPU 侧工作才直接并行；涉及 GPU 的独立分支要按 [gpu-scheduling.md](gpu-scheduling.md) 取得资源：不同空闲单卡可并行，rocprof 与多卡按节点串行。有依赖的动作在任务 DAG 中明确相连，不能靠相同启动批次推断可并行。

每个 subagent 只返回其方向的提案和证据。其 teammate 不等其他 sibling：在该方向结算时核对输入版本、实际产物与检查及其余 sibling，写一份自己署名的 `records/branches/<branch-id>.md`（或具名角色拥有的同等分支产物），记录 `ready-for-downstream` / `needs-retest` / `failed` / `cancelled`、仍开放的限制和证据路径。`ready-for-downstream` 只允许 Lead 安排**该分支**的独立后续工作，不是正确性/收益认证或最终最佳候选结论。

teammate 随即用 `send_message` 向 Lead 发一条自足的交接：父任务/实验与 branch ID，长期/短期目标及 checkpoint revision，任务 ID、子 agent ID/终态，分支产物路径 + revision/hash（writer/debug 交接必须写明 worktree 路径 + 分支 + commit + hash），已过检查与未覆盖项，其他仍在跑的分支 ID/依赖，以及请求 Lead 安排的下一动作。teammate 在任务范围完成时完成其任务。Lead 将交接与实际子 agent 核对后，在任务板上安排下游（任务描述引用 Planner 的 checkpoint 版本和 teammate 的具名分支记录；blocker 完成后就绪任务自动指派给其 `mi-owner`），再在当前 DAG 中核对预算并给该分支安排构建、独立验证、测量申请或下一实验，不必等同批方向。Planner 的 checkpoint 记录可以引用已完成的分支证据，但不承担每个活体作业的状态；任务板只单向引用 checkpoint，避免双向哈希或双重所有权。消息送达不是批准；Lead 不得用分支提案代替自己的决定、Evidence Owner 的有效计量/正确性双报告或 Checkpoint Reviewer 的唯一退出裁决。

派发 teammate 对剩余 subagent 继续负责。后续结果逐一交接；失败或取消同样及时报告。只有**确实依赖多个分支的汇总**（如 A/B 排名、所有桶覆盖、G3–G7/私有语料接纳、对外最终结论）才等待全部相关分支收敛，或记录撤销和缺失对结论的影响。checkpoint、spec 或环境变化时，Lead 与所有受影响的 owner 对照旧输入，暂停/废弃过期分支而非把旧结果并入新目标。

## 7. 各角色的典型拆解

### Planner

- 互不依赖的 workload 桶语义/边界检查与知识来源核对可并行；Planner 合并进入自己拥有的 spec 与 checkpoint 记录
- 一条独立桶的缺口可先向 Lead 交接供该桶设计，无需等待其他桶；**冻结完整 spec 的 G0/G1** 仍须核齐全部相关桶

### Kernel Implementation Owner

- 多份已通过 Lead 内部 D1–D3/scope/budget 门的**不同设计卡** → 每个 candidate 一个独立 worktree、一个 writer subagent 负责实现 + 构建 + bring-up（编译/上机错误、ASM/errata 检查，直到能在 GPU 上运行；golden 确立后移交前必须对公开 golden 用例完成初步 debug 并记录 golden revision；gate FAIL 退回后用公开复现用例初步 debug），各 writer 并行，在 G0/G1 设定的 bring-up 预算与每候选正确性 debug 轮次内迭代，以 `FROZEN`/`NEEDS_TRIAGE`/`FAILED` 退出；不要求等首个候选测完才开始下一个
- 跨编译选项 / 目标的构建矩阵
- 大量模板实例的移植与样板代码
- 多配置生成代码的检视与对比
- 多实验实现记录的起草

上机测量仍由 Evidence Owner 调度，普通未插桩单卡 benchmark 可用不同的已预留空闲 GPU 并行且监控污染；rocprof/多卡节点独占。实现角色的 bring-up 上机运行与初步 debug 从同一逐卡调度器取得自己的目标 GPU 预留，不把其耗时当测量；无已验证逐卡锁时与 Evidence 作业一起串行。

### Independent Evidence Owner

- golden（参考/oracle、比较器、冻结容差、合法域、V0–V6 套件；公开 golden 用例 + 隐藏 gate 集）按冻结 spec revision **只确立一次**；构建时互不依赖的用例族可交给具名测试执行者并行准备/CPU 校核，隐藏输入仍由 Evidence Owner 控制，不能由各 candidate writer 挑选
- 对每个所记 golden revision 与当前一致的 `FROZEN` 候选只在将被计时的同一 binary 上跑一次隐藏 gate（PASS/FAIL + 用例 ID），FAIL（用例 ID、V 家族、误差类别及公开复现用例，不含隐藏值）记录在自己的 evidence 记录中、完成其 perf/re-gate 任务并告知 Lead，由 Lead 用 `mi_correctness_debug_round` 退回 Implementor 初步 debug；Evidence Owner 不建任务、不改 worktree、不调试、不归因；不为每个候选重做测试（见 [bring-up-and-triage](bring-up-and-triage.md)）
- 多个 capture 的 ATT 解码、不同 PMC CSV 的可观测性检查/解析、统计和离散度计算按不重叠范围并行
- 统一维护**分离**的正确性与测量产物，并核实真实执行路径/证据 hash；不能让某个子执行者自签整项验收

**rocprof 采集按节点独占串行**；普通单卡未插桩 benchmark 仅在不同真实预留空闲 GPU 与可比协议下可并行；原始证据记录设备映射与同时作业。CPU 解码/测试设计并行不制造额外 GPU 插槽。

### Kernel Architect & Performance Analyst

- **方案空间轮（ideation 任务，`mi_design_round` 创建）的扇出协议：** 读完任务里的目标与指派轴后，在**同一条消息**中为每个指派的机制族/轴各启动一个 subagent，外加一个红队 subagent（专门反驳当前首选方案与排序）；探索 child 用 fresh，或 fork 时明确写「只探索本轴；不要回到 <当前首选>」。每个 child 只在本轮目录 `records/design-space/<round>/` 写自己的 `sketch-F<n>.md`（机制、D2-lite 预测、效果范围、风险、kill 条件、可提升/淘汰它的 ATT/PMC 信号、粗成本）；Architect 按 [方案空间模板](../method/design-space.template.md) 合并为 `design-space.md` 并署名，被否决的族连同理由保留。插件在完成时检查广度（默认 ≥ 4 族含否决、≥ 3 个不同轴、≥ 1 个 SKETCHED、Ranking 与 Red-team 节、本轮 ≥ 3 个 subagent）。不等 ATT/PMC：需要 trace 判定的族标 `NEEDS-DIAGNOSIS`，经 Lead 向 Evidence Owner 申请最小判别性采集
- Lead 从方案空间图选中的 sketch（`mi_candidate_pipeline(..., sketch: "<round>/F<n>")`）在 design 任务中**升级为完整 D1–D3 卡**；同一卡内相互独立的 D1（等价性/反例）、D2（逐桶×gfx 资源预测）、D3（数据流/同步 DAG）子分析可分给不同 subagent 并行，Architect 合并署名。多个**不同机制**的卡并行构造；某一卡通过 Lead 内部门即可交 Implementor，不等待别的设计
- 跨主题的知识查询和 ATT/PMC 不同候选的证据分析并行，实际 profiler 作业仍由 Evidence Owner 节点独占排队；ATT/PMC 结果用于剪枝/重排方案族，不阻塞构思
- 参数空间可行性约束的分批核算；已编译候选的机制冲突可立即回流下一批设计
- 回答 Lead 带来的设计问题（Lead 判断某 triage-request——含 debug 轮次耗尽的 gate FAIL——可能是设计问题时才咨询），可按候选并行回答 `IMPL_BUG`（退回 Implementor）或 `DESIGN_FLAW`（新 D1–D3 revision 或拒绝）；不对每个失败做分类，明显实现 bug 不经 Architect；triage 是诊断不是认证，处置由 Lead 决定

### aiter Integration Owner（阶段二）

- 多个模板实例的移植
- 覆盖矩阵测试用例的编写
- 跨配置的构建与体积统计

### Corpus Collector（语料模式）

- 保真抓取仍用脚本按 checkpoint 全员收集，不让模型子 agent 改写原始日志
- 已冻结的互不依赖实验可按样本/技巧卡分配不同 subagent 派生草案；Collector 核验来源与标签后逐卡交 Lead 作后续抽验，语料整体接纳仍等 manifest 与所有相关标签结算

### 按需 Checkpoint Reviewer

- 不同独立 checkpoint 的冻结提案可按获批模型预算拆分；各次判断用 fresh 上下文及原始双证据包，不继承作者推理
- 同一 checkpoint 的 G4/G6 因果审查在**一次** review 中完成，不能再派一名对抗 Reviewer 重复审核；裁决只判断该退出条件，不替代 Evidence Owner 的 GPU/正确性工作
- 某个独立分支可先向 Lead 交接；checkpoint 晋级仍等其全部相关证据和实际作业收敛

## 8. 反模式

- **把「只有 Lead 创建 teammate」理解成不能用 subagent。** 结果是所有工作串行，循环被拖慢。
- **对独立评审或验收使用 fork。** 继承作者上下文即失去独立性，且难以察觉。
- **有空闲卡就直接上机。** 单卡必须确认目标物理 GPU 空闲且已被真实预留；节点级旧探针不能确认哪张卡可用；rocprof/多卡还要节点独占，不靠一次探针替代锁。
- **拿正确性运行的时间当性能数据。** 那不是测量，不得用于排序或晋升主张。
- **把探测失败读成「忙」或「空闲」。** 失败为 `unknown`，暂停资源准入并修复观察路径；不外推未经核实的事故细节。
- **多个 subagent 写同一文件。** 必然冲突；这类任务本就不该并行。
- **让 subagent 直接写权威产物。** 它们产出提案，合并与署名由派发角色负责。
- **无上限扇出。** 预算与并发必须有明确上限。
- **只启动不收敛。** 最终全局结论前仍须收齐相关子任务终态或明确取消；早交接不能掩盖仍在跑的作业。
- **等齐全组才通知 Lead。** 无依赖的单一分支完成后即可核对并发给 Lead，禁止把独立探索人为做成批次屏障。
- **未核对就转发。** 子 agent 提案不是权威结论；所属 teammate 先核实证据和输入版本，Lead 再决定后续授权动作。
- **逐个等待结算或每轮问人类选哪个方案。** 独立设计应批量规划，在同一条消息中一起启动独立 subagent 让子任务并发运行，单个候选就绪即触发其依赖，Lead 在已批准预算内自动回填下一批。
- **Architect 串行设计 / 一次只开一个 child。** 只交一个方案、或启动一个 child 等它结束再启动下一个，都让设计侧并行槽空闲；方案空间轮应在同一条消息中按族/轴扇出并附红队。
- **child 趋同到同一个想法。** 默认 fork 且不指派轴，所有 child 返回首选方案的变体；须用 fresh 或带明确轴指派的 fork，插件要求不同轴数达标。
- **构思等 ATT。** 等节点独占的 profiler 队列再开始画草图会把设计串行化；先出 sketch，需 trace 判定的标 `NEEDS-DIAGNOSIS` 并经 Lead 申请最小判别性采集，ATT/PMC 随后剪枝/重排。
- **只能「一进一出」地补设计。** 等某候选结算才开下一轮设计；Lead 应在 `Design pipeline` 显示设计未领先实现时主动开 `mi_design_round`，保持就绪设计 ≥ 空闲 writer 槽。
- **对静默的 subagent 无限等待或原样重启。** 没有产物就是没有进展；按 §5 存活检查期限判定失败并由 owner 接手。
