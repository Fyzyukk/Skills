# 角色、产物与阶段门契约 — DRAFT

> 这是拟议契约，不是 scheduler、锁、agent 定义、已安装 skill 或授权。
> 上层流程见 [task-loop.md](../loop/task-loop.md)；方法学见 [performance.md](../method/performance.md)；
> 阶段一/二 Evidence Owner 不同覆盖见 [two-phase.md](../loop/two-phase.md)；checkpoint 单次独立审查见 [checkpoint-review.md](../loop/checkpoint-review.md)；
> 阶段二修改 kernel 的分级规则见 [change-classes.md](../policies/change-classes.md)；
> 角色内任务拆解与 subagent 并行见 [parallelism.md](../policies/parallelism.md)。
> 下列路径是未来的逻辑产物，本包未创建它们。

## 1. 权威与运行时映射

运行配置把常驻**逻辑角色**映射到经验证的运行时身份。DSH 原生 Agent Teams、Claude Code 子代理定义和其他适配器需要不同映射：

- `AGENTS.md` — 支持它的工具中的仓库指令
- `.claude/agents/*.md` — 特定适配器的子代理定义
- `SKILL.md` — 可发现、按需加载的过程知识
- 通用 `agent.md` — **没有**跨工具自动加载语义

以上都不能单独构成 GPU 隔离或权限强制。

人类批准范围、语义验收、预算、provider/数据路由，以及集成前的精确 prototype。Lead **记录**该授权，不能自行生成。评审通过是证据，不是人类批准。

任务板状态只是调度状态；私有版本化产物及其批准记录才是语义事实。恢复时对照实际作业、租约、文件与哈希核对两者；**不得从已完成的任务卡或旧聊天推断出新的批准。**

## 2. 逻辑角色（按阶段与交付目标激活）

| 角色 | 拥有 / 产出 | 不得做 |
|---|---|---|
| Orchestrator lead | 状态、DAG、优先级、run config、预算、gate 记录、任务包、决策、best-known 索引与综合；**在 Team 任务板上建立并维护跨角色任务（`mi_candidate_pipeline` 或带 `mi-owner:`/`mi-stage:`/`mi-candidate:` 标签的 `team_task_create`），登记每个分支、`blocked_by` 依赖与 owner；**人类 G0/G1 批准前只做 [intake](../loop/task-loop.md#1-intake-first)，不建 team、不建任务、不委派、不建 worktree（会话带 `MI-INTAKE` 时由插件强制，直到人类本人发出 `MI-G0G1-APPROVED: <精确 revision/hash>`）；从不把 agent/teammate/转发消息或摘要当作批准**；G2 之后每轮优化先用 `mi_design_round` 开方案空间轮，从签署的方案空间图中选不同机制的候选并记录理由（`mi_candidate_pipeline` 的 `sketch: "<round>/F<n>"` 为可选来源标注，给出时须指向已完成轮次中的 `SKETCHED` 族，否则插件拒绝）；按 `mi-team:work` 的 `Design pipeline` 行**主动补设计**，设计未领先实现时立即开下一轮，保持就绪设计 ≥ 空闲 writer 槽，不等候选结算；只有 Lead 建任务与指派（插件拒绝 teammate 的建任务/认领/改派等操作）；gate FAIL 后用 `mi_correctness_debug_round` 开 debug 轮与 re-gate 轮，轮次耗尽时该工具拒绝、转 Lead triage，见 [team 插件](../../dsh_plugin/README.md)**；每轮及派发/恢复任务前读取并核对 Planner 的 goal、checkpoint 索引、当前记录和自己的 `mi-team:work` 上下文/任务板；将长期与短期目标连同版本和证据发给执行者；只有 Lead 将获批长期目标设置到运行时 goal | 修改 kernel、代替独立职能认证、自签人类批准、依据聊天扩大范围、凭旧聊天或 goal objective 猜测当前 checkpoint；把明显的实现 bug 转给 Architect；（Lead 是正确性 triage 的第一接收人，决定退回 Implementor、请 Architect 判断设计、问 Planner/Evidence 或停止，但不标记候选正确） |
| Planner | intent、语义 spec、workload 桶与分布、参考实现与验收建议；**拥有并持续维护 `records/goal.md` 长期目标、`records/checkpoints.md` 当前短期目标/索引及每个 checkpoint 的状态记录**；结果改变下一决策时先更新索引并交付给 Lead；经 lead 合并提交用户问题；**知识检索（见 §2.1）：拆解前按目标 arch 查询 kernel-wiki，plan 中列出引用页 id + confidence 与 wiki 已登记的来源冲突/未闭合项** | 私自更改已验收的目标/容差/参考、直接操纵运行时 goal、分派硬件工作、绕过 lead 改验收、把状态记录写成叙述而不是已试方案与其效果 |
| Kernel Architect & Performance Analyst | 数据流与设计；**拥有方案空间轮（ideation 任务）与其 sketch：在同一条消息中按指派的机制族/轴各启一个 subagent（fresh，或带「只探索本轴」指派的 fork）外加一个红队 subagent，合并为 `records/design-space/<round>/design-space.md`（[模板](../method/design-space.template.md)）并署名；完成受插件广度门约束（默认 ≥ 4 族含否决、≥ 3 个不同轴、≥ 1 SKETCHED、Ranking/Red-team、≥ 3 个 subagent）；不等 ATT/PMC，需 trace 判定的族标 `NEEDS-DIAGNOSIS`；不编造凑数方案，但「只有一个可行方案」须列出被否决族及理由**；**Lead 选中的 sketch 才升级为完整卡：每个实际候选在开工前提交 [D1–D3 Design 卡](../method/kernel-design.md)：数学/数值等价与反例、按 workload×gfx 的计算/流量/寄存器/LDS/occupancy 资源预测、producer→consumer/同步与尾部 DAG**；需要阶段二时另补**参数化设计（可调轴、结构不变量、可行性约束、扩展包线）**和**tuning 过滤算法及其审计**；假设、roofline/envelope 假设、采集需求、分析与置信度；**已有可运行 baseline 的优化诊断遵循 [ATT-first](../method/att-first-diagnosis.md)：PC/执行路径/局部 stall → 竞争解释 → 针对性同架构 PMC → wiki 约束 → 可证伪的 Implementor 改动；trace 缺失/不可解释须明确降级和适用限制，不能杜撰观察**；**知识依据（见 §2.1）：每份设计含 kernel-wiki basis 表，冲突项改设计或写成由采集闭合的显式关系；分析报告对照 wiki 标注"闭合/推翻/仍开放"**；**仅当 Lead 判断某个正确性失败可能是设计问题时被请来：回答 `IMPL_BUG`（附指向，退回 Implementor）或 `DESIGN_FLAW`（新 D1–D3 revision 或拒绝）（见 [bring-up-and-triage](../policies/bring-up-and-triage.md)）** | 修改 kernel、把 triage 当作正确性认证、把假设当既成事实、把解析排序当作测量结果、批准自己的正式报告、**把未经 kernel-wiki 核对的硬件参数写成设计前提** |
| Kernel Implementation Owner（阶段一） | prototype kernel 代码与实现/构建清单；在 lead 批准的容量内分配互不重叠的 writer worktree；**拆解任务并以 subagent 并行实现/构建/自测**；**只在 Lead 已检查 D1–D3 卡且设计无未解决语义变更后实现；[负责 bring-up](../policies/bring-up-and-triage.md)：自行解决编译/构建、上机崩溃/挂起/错误路径，在自己的单卡 GPU 预留上反复运行，**测试须保证编译通过且能在 GPU 上运行；拿到 golden 构建方式后，还须对公开 golden 用例初步 debug 完，才冻结并交给其他 teammate**；正确性不由自己判定；Evidence gate FAIL 带公开复现用例退回时（Lead 开的 debug 任务，同一 worktree）同样先自行初步 debug，在 debug 轮次内调不通、或 bring-up 预算内解决不了的问题写 triage-request **报告 Lead**，由 Lead 统筹判断是否需要 Design 参与**；**按 gfx950/gfx1250 分开执行编译后 ASM/code-object 效果与安全诊断，并回填 Design 资源/时序预测差异：对照 A/B 预声明的 opcode、wait/barrier、寄存器/溢出、LDS、实际分派路径及 PMC 假设；引用同代 wiki（见 §2.1 和 `agent/method/asm-diagnostics.md` — internal, not published）** | 修改冻结 golden（参考/容差/比较器/公开用例）以通过、读取隐藏 gate 集、自称结果已正确、在源码变动中测量、认证自己的实现、允许重叠写入者、让 subagent 跳过逐卡/节点资源门自行上机、跑 rocprof/ATT/PMC 或把 bring-up 耗时当测量、在 G5 前改 aiter |
| aiter Integration Owner（阶段二，专职） | aiter 内的移植、支持面扩展（tile/模板实例/特化分支，按变更分级）、dispatch 启发式、tuning config、构建集成与 integration delta 记录 | 认证自己的集成、自述某改动属 Class A 而不出具证据、跳过已验收桶回归、静默改变已验收算法或语义、把未验证的 tuning config 当作可移植结论 |
| Independent Evidence Owner（两阶段共用；**正确性判定 + 性能优化阶段**） | **与本阶段 Implementor 分离**；每个冻结 spec revision **确立一次 golden**（参考/oracle、比较器、容差、V0–V6 套件），分公开 golden 用例与隐藏 gate 集（见 [bring-up-and-triage](../policies/bring-up-and-triage.md)）；对每个 `FROZEN` 候选在**将被计时的同一 binary** 上跑一次隐藏 gate 判定正确性，FAIL 的用例 ID、V 家族、误差类别和公开复现用例记录在 `records/experiments/<candidate>/evidence` 中，完成其 perf/re-gate 任务并告知 Lead，由 Lead 以 `mi_correctness_debug_round` 退回 Implementor，不建任务、不调试、不归因、不泄露隐藏值；只读候选 worktree、只写 evidence 记录范围；拥有 baseline、未插桩 A/A–A/B、held-out、ATT/PMC 与数据质量报告；`reviews/correctness.md`（gate 结果）与 `measurement.md` 分开签署；拥有节点独占的 profiler/多卡资源与计时协议，与 Implementor bring-up 共用逐卡调度器；按 Architect 的 ATT-first 请求取窄 PMC，核实 `*-pmc-*` 绑定、单位、归一化、窗口和聚合；拒收未 `FROZEN` 的候选 | 修改 kernel 或候选 worktree、自行创建 debug/re-gate 任务、批准自己的实现、为每个候选重做测试或调试其正确性、向作者泄露隐藏 gate 输入、让 writer 选择验收集/放宽参考、把 gate PASS 当作收益或把无效计时称为负例、编造 counter、把 idle 探针当锁或放弃 rocprof/多卡节点独占 |
| Corpus Collector（阶段一语料模式；按 checkpoint 工作） | 保真归档全员 session 日志与清单；从已冻结任务/测量/评审记录整理正例、负例、待定样本与适用范围，维护私有跨任务技巧候选索引及语料 manifest，提交来源/哈希/分类/保留记录供独立抽验；checkpoint 处理完、Lead ACK 且 raw 备份/引用核对后可按获准政策预览并审计清理过期派生 JSONL，不触碰原始 DSH/raw、Implementor prompt/kernel source；不负责 GPU 采集 | 改 kernel、改写或经模型转述原始日志当训练轨迹、自签正确性或收益标签、把未验证经验写成通用事实、向未批准的 provider 或公开位置输出内部材料 |

**所有已实例化的 teammate 均可在获批任务包、模型路由、扇出/费用预算及写入范围内并行委派多个 subagent**，不只 Implementation 或 Evidence Owner；Lead 才能创建新的常驻 teammate，也只有 Lead 创建和指派 Team 任务：teammate 只能完成（`complete`）自己的任务，只向 `lead`（及自己的 subagent）发消息，给其他 teammate 的请求经 Lead 转达，工作只派给**自己的** subagent（[team 插件](../../dsh_plugin/README.md)强制执行）；文件写入工具（`write`/`edit`）对 teammate 及其 subagent 只在其进行中任务的 `write_scopes` 内放行（writer/debug：候选 worktree + implementation 记录；design：design 记录；ideation：`records/design-space/<round>`；perf/re-gate：仅 evidence 记录），shell 命令按政策同样留在范围内。Team **任务板**是权威工作账本：teammate 用原生 `subagent` 工具扇出，每次调用立即返回、完成以通知送达，同一条消息中的多个调用即并行（深度 Lead 0 → teammate 1 → child 2）；不再需要角色分支账本文件、seal 或 launch intent。角色每轮先核对注入的 `mi-team:work` 上下文（自己的任务、指派给它的任务、活体 child）、Planner checkpoint 及实际子 agent；缺失/失配时停止新派发并报告 Lead。独立分支完成一个，派发角色校验证据并写自己拥有的签名产物，随即把**任务/branch/子 agent/checkpoint 身份及记录/证据路径**交给 Lead，并在任务范围完成时完成其任务；Lead 验证后决定下游，其他 sibling 继续。该角色对尚在跑、失败或取消的子任务始终负责；对全局比较、阶段门与完成结论仍须等相关终态。见 [branches.md](../loop/branches.md) 与 [parallelism.md](../policies/parallelism.md)。

**授权后的自动探索是默认工作方式。** G0/G1 一次确定 spec、模型/数据路由、有限预算（含每候选 bring-up 尝试/时长上限）、Architect 设计并发、每轮最小探索广度（最少族数/不同轴数）与探索预算占比、Implementor writer/worktree 并发、Evidence Owner 性能评估并发及 GPU 资源策略。G0/G1 须由人类本人以 `MI-G0G1-APPROVED: <精确 revision/hash>` 批准，此前只做 intake；G2 baseline 成立后，Lead 按[自动多设计流水线](../loop/autonomous-exploration.md)进入循环，每轮先开方案空间轮，再从方案空间图中自行选不同机制的候选、核对每份 D1–D3 并在预算内滚动派发；Architect 并行设计，各 writer 同时实现并自行 bring-up **不同候选**，做到编译通过、能在 GPU 上运行，并在 golden 确立后完成公开 golden 用例的初步 debug，才交给其他 teammate；Evidence Owner 只接 `FROZEN` 候选，用隐藏 gate 判定正确性后做性能评估；gate FAIL 由 Evidence Owner 记录并告知 Lead、Lead 用 `mi_correctness_debug_round` 先退回 Implementor 初步 debug，调不通的报告 Lead，由 Lead 判断是否需要 Design，按实际 GPU 锁排队。一个设计准备好即可交实现，一个候选冻结即可交 Evidence Owner，不以全批次或每轮人类投票为屏障。每个 candidate 的 Design/Implementation/正确性/测量身份、source/build/code-object SHA 与状态留在 Lead 实验 manifest、任务板和各角色签名分支记录；实现者不得验收自己的版本。人类只决定 G0/G1、精确 G5、独立语料接纳、Phase-2 授权、G7 或材料性 spec/权限/预算变化；Review 是独立 checkpoint 模型判断，不是每轮人工。无已验证 GPU 调度器时仅 GPU 作业串行，CPU 设计/构建仍可并行。

### 2.0 长程目标的维护与逐轮交接

Planner 按 [checkpoints.md](../loop/checkpoints.md) 维护 `records/goal.md`（引用获批 spec 的可检验长期终点）和 `records/checkpoints.md`（版本化列表、运行中唯一当前 checkpoint、可检验短期目标、退出条件与最近记录；终止时记录停止理由）。每次 checkpoint 转移或结果改变下一步时，Planner 先更新记录与索引，再把 revision/hash 和对目标的影响交给 Lead。Planner 不得把探索中的旁支或新的验收标准悄悄写入长期目标；实质变化需人类批准。

Lead 在**每个 continuation round 开始**及**每次派发或恢复任务前**读取两份 Planner 当前文件、所指向的 checkpoint 记录和 `mi-team:work` 上下文/任务板，核对已批准的长期目标、短期目标、全部开放任务与实际子 agent/资源。Lead 负责用长期目标设置运行时 goal（objective 是锚，不是状态容器），并将两条目标原文、当前 checkpoint ID/退出条件、文件 revision/hash 以及任务与短期目标的关系交给每个执行者。每个分支派发、结果早交接和下游任务决定先落到任务板；任务描述引用 Planner checkpoint 的精确版本，不让 Planner 在 checkpoint 中重复维护每个活体子任务。checkpoint 更新后，Lead 核对旧 checkpoint 的所有开放分支，给每名**受影响 session** 发送带版本的新交接，收齐其逐分支 `checkpoint-acks`，并与任务板及实际 child/资源状态对账，才推进相关依赖；inactive 不算已确认，无关分支可以继续；缺失、过期或不可访问时暂停相关新派发，请 Planner 核对，而非凭聊天补写。详见 [branches.md](../loop/branches.md)。

### 2.1 kernel-wiki 检索是角色能力，不是可选参考

每个常驻角色都具备并必须使用 kernel-wiki 检索能力（`skills/kernel-wiki`）。命令在技能根目录执行：

```bash
python scripts/query.py "<主题>" --arch <mi300|mi350|mi400|common> --json --limit 10
python scripts/get_page.py <page-id>            # 需要来源时加 --follow-sources
python scripts/bottleneck_pmc.py <瓶颈或别名> --json              # MI350：瓶颈→PMC→手段
python scripts/bottleneck_pmc.py --arch mi450 <瓶颈> --json       # MI450/gfx1250
python scripts/check_gfx1250_errata.py <kernel.dis> --stepping a0 # gfx1250：反汇编对照 errata
```

| 角色 | 何时 | 至少查什么 | 产物中必须出现 |
|---|---|---|---|
| Planner | intake / 拆解前 | 目标 arch 的 index 页与涉及的硬件/计数器页 | plan 的引用页 id + confidence；wiki 已登记的来源冲突与未闭合项 |
| Architect | 设计前、分析时 | 已可执行 baseline 的 ATT PC/动态路径及竞争假设，再核对相关 `*-arch-*`、`*-isa-*`、`*-pmc-*`；按假设申请最小有效 PMC（无 ATT 时显式原因） | 设计的 ATT→PMC 诊断行与 **kernel-wiki basis** 表：页 id / confidence / 所用结论 / 一致 · CONFLICT · wiki 未覆盖；CONFLICT 要么改设计，要么变成由采集闭合的显式关系；分析报告逐条标注闭合 / 推翻 / 仍开放 |
| Implementation | 设计前及每次编译后、移交测量前 | gfx950 查询 `mi350-isa-mfma-layouts` / waitcnt / 寄存器页；gfx1250 查询 `mi450-isa-a0-errata` §0 / WMMA / TDM / named barrier；不得跨架构补洞 | 实现记录含 A/B 预声明效果表、**实际发射** `.s`/带编码反汇编与 code-object 哈希、指令/等待/资源差异、no-op/未触发及运行时不可静态证明项；gfx1250 附 `check_gfx1250_errata.py` 的 stepping-scoped 扫描结果；差异交 Architect/Lead 定性 |
| Evidence Owner（计量分区） | 计算派生指标前 | `*-pmc-*`（单位、归一化、窗口、实例聚合） | 每个派生指标结论旁的页 id + confidence |
| Corpus Collector | 语料和跨任务技巧卡派生时，而非保真抓取时 | 候选所属 arch 的现有 pattern/technique 页及冲突记录 | 每张候选卡标注引用页 id/confidence、适用范围、证据差异；不得把源述或模型概括写成实测收益 |

规则：
- 带 `inferred` 或来源冲突标记的 wiki 结论只作输入，不作事实。
- 按 `--arch` 取页；不同代际的结论不得互相补洞（`common` 页除外）。
- 检索结果与测量冲突时，**测量胜出**；冲突写入报告的 map/wiki feedback，由知识层按 [改进循环](../../docs/rsi-loop.md) 修订，角色不得直接编辑 wiki。
- Lead 的任务包与角色启动 prompt 必须写明该角色的检索职责与 arch 过滤；缺 basis 节的设计/记录不通过对应阶段门。

来源：改进提案 `improvements/proposals/role-kernel-wiki-query.md`（run `stage0-pmc-calib-20260928` 的动机证据与评估）。

**只有实现角色家族**（阶段一的 Kernel Implementation Owner 与阶段二的 aiter Integration Owner）可以编辑 kernel。被委派的 writer worker 拥有互不重叠的实验 worktree/revision，每个 worktree/revision 同时恰好一个写入者——**不是全局一个写入者**。所有权转移需显式释放、记录继任者，并在测量前建立新的冻结 revision。

### 实现到测量的移交闸门

**移交门槛是「编译通过、能在 GPU 上运行」；Implementor 拿到 golden（参考实现与公开 golden 用例的构建方式）之后，还必须先对公开 golden 用例完成初步 debug 再移交。正确性由 Evidence Owner（逐候选隐藏 gate）或 Checkpoint Reviewer（checkpoint 退出）判定，Implementor 的 golden 自检只是 debug，不是正确性结论。** 编译、构建、上机和公开 golden 用例的问题都在 Implementor 内部闭环，不在 teammate 之间来回传递。隐藏 gate 失败也**先退回 Implementor 初步 debug**；在 debug 预算内调不通的才报告 Lead，由 Lead 统筹判断是退回、请 Design 参与、问 Planner/Evidence 还是停止（[bring-up-and-triage](../policies/bring-up-and-triage.md)）。

Implementation Owner 在移交前必须自行完成，并把结果附在 `records/experiments/<id>/implementation.md` 中：

1. **编译通过**，记录工具链版本与完整构建命令；编译告警若被忽略，说明理由。
2. **GPU 运行通过**：在自己的单卡预留上，对声明的 shape 能正常 launch 并完成，无崩溃、挂起、page fault、非法指令，输出已写出；记录实际分派的符号与执行路径。这一项**不判定结果是否正确**。
3. **公开 golden 初步 debug 通过**（golden 确立后必做）：用 Evidence Owner 冻结的 golden 参考、比较器与公开用例，在自己的单卡预留上跑通并修复失败，记录所用 golden revision 与结果；不得修改 golden。golden 尚未确立时此项标 `N/A (golden 未确立)`，候选在 golden 确立后须回到 Implementor 补做再重新冻结。此项是 debug，不是正确性结论。
4. **编译后 ASM 效果契约审查**（所有目标架构）：冻结 A-without/B-with 的 source、headers、compiler flags、`.s`/disassembly、code object 与设备目标；逐项核对真正被编译的目标 opcode、作用范围、wait/barrier、VGPR/AGPR/SGPR/LDS/spill，并另用 trace/独立测试证实实际执行路径。若该 A/B 声称可沉淀为 agent primitive，先在两份哈希绑定的 `.s` 上用 `agent/method/asm_effect_check.py` 核查预声明的 opcode 差异（它不检验正确性、hazard 或性能）。若两臂生成同一路径、优化未触发或出现新增资源/同步副作用，标 `no-op` / `unexercised` / `wrong-lowering`，不得把其测量当优化 primitive 的正/负证据；独立评审前自查不是认证。按 `agent/method/asm-diagnostics.md` — internal, not published 区分 gfx950 MFMA/wave64 与 gfx1250 WMMA/TDM/wave32。
5. **ISA errata 扫描通过**（目标为 gfx1250/MI450 时）：对**实际发射的反汇编**运行
   `skills/kernel-wiki/scripts/check_gfx1250_errata.py`，无 FAIL。这一项与前四项**不可互相替代**：
   前三项证明「能编译、能在 GPU 上跑、通过公开 golden 用例」，本项拦的是**当前跑对、换个输入/调度就损坏数据**的硬件约束
   （例如 clause 内的 scaled `WMMA_F8F6F4`），以及**编译器静默引入的性能损失**
   （`VOP3PX2` 的 `SRC2` 字段）。Evidence Owner 的正确性 gate 也看不见这两类问题。
   报告中的 WARN 与 INFO 逐条说明处置；检查器覆盖不到的运行时规则（clause 内 `EXEC != 0` 等）
   写明如何由构造保证。依据见 `mi450-isa-a0-errata` (`skills/kernel-wiki/wiki/mi400/mi450-isa-a0-errata.md` — internal, not published) §0。

移交包里给出：候选 revision 与 code object 哈希、上述适用五项的实际命令与输出位置、架构/stepping、A/B 编译后效果或明确的未触发诊断、已知未覆盖项，以及**建议测量什么**（而不是替测量方下结论）。针对当前 ABI/精度/layout，已有 Opus 家族先做覆盖对比，不按文件名重复移植。

Implementor 对收到的 D1–D3 卡先回复 `ACCEPT/REQUEST_CHANGE/BLOCKED` 及 design SHA；Lead 只对 `ACCEPT` 派修改代码。移交 Evidence Owner 时 Implementor 完成 writer 任务并向 Lead 报告 **worktree 路径 + 分支 + commit** 与 hash，连同每轮 manifest 提交候选身份指纹（spec/source+headers/flags/build/code object/actual symbol+dispatch/workload/目标 gfx）及 A/B 源码/编译原件。Evidence Owner 对**精确指纹**回复 `RECEIVED/REJECTED/NEEDS_REBUILD` 与原因，先跑一次隐藏 gate（结果记入 correctness），PASS 才做计时并单独签 measurement；gate FAIL 连同用例 ID、V 家族、误差类别和**公开复现用例**记入 evidence 记录、完成任务并告知 Lead，由 Lead 用 `mi_correctness_debug_round` 退回 Implementor 初步 debug（同一 worktree），Evidence Owner 不建任务、不调查原因、不泄露隐藏值；Implementor 在 debug 轮次内调不通的再报告 Lead；拒收缺少编译/GPU 运行证据的候选，记为移交失败而非测量失败。源码、二进制、dispatch、环境或协议变化触发 Lead 给 Architect/Evidence Owner/Collector 的旧→新哈希失效通知与逐 owner ACK；旧测试/ATT/时长不能自动继承。这个区别决定了改进循环该改实现还是改测量。

### 上机分级：单卡可并行，rocprof/多卡节点独占

只有真正空闲且有排他预留的**不同物理 GPU**可以执行多个单卡任务；同一 GPU 上测试仍排他。rocprofv3 的单卡 PMC/ATT 也按**节点**独占，任何多卡测试同样如此。正确性运行只产出通过/失败，其时间不是性能数字；普通单卡未插桩 benchmark 可在经验证无污染的条件下跨空闲 GPU 并行：

| | 单卡正确性/功能 | 单卡未插桩 benchmark | rocprofv3 或多卡测试 |
|---|---|---|---|
| 谁执行 | 实现者 GPU 运行与 golden 确立后的初步 debug（用自己的逐卡预留）；正确性判定（计时前隐藏 gate）由 Evidence Owner | Evidence Owner 调度 | Evidence Owner 或具名获准执行者，仍由其统一协调 |
| 产出 | 通过/失败 | 分 GPU 数字及离散度 | 采集证据或多卡正确性/性能 |
| 资源前提 | 目标卡逐设备 idle 确认 + 排他预留 + 节点 shared 准入 | 同左，且全程监控污染/共享负载 | 节点 exclusive 预留、所需设备及额外全局态授权 |
| 并发 | 可与不同卡的单卡测试并行 | 可与不同卡的单卡测试并行，收益主张须验证可比性 | 本节点与任何 GPU 作业互斥串行 |
| 可否改全局状态 | 否 | 否 | 按单独授权，不因独占自动获批 |

**旧采集 idle gate 不提供逐卡空闲判定。** `pmc_run.sh` / `att_run.sh` 的可选 `--require-idle-gpu` (`REQUIRE_IDLE_GPU=1`) 运行 `rocm-smi --showpids`，仅在输出 `No KFD PIDs currently running` 时放行，实际是**节点级**探针：当 GPU 0 忙而 GPU 1 空闲，它既不能证明 GPU 1 可用，也不能当作 GPU 1 的锁。该 gate 有三态：`0` 节点探测到无 KFD PID、`1` 仍忙、`3` 探针失败；探针失败既不是空闲也不是普通忙碌。曾有探针缺失和卡死造成长时间误等待，因此不能猜测结果或关掉 rocprof gate 来实现并发。

要开放单卡并行，先有所有提交者共同遵守的**节点 shared/exclusive 准入 + 按物理 GPU 排他预留 + 经验证逐设备 idle 探针和设备绑定**；这套机制当前不由 `AGENTS.md`、JSON 账本或旧 wrapper 自动实现。rocprofv3 与多卡作业持节点 exclusive，单卡作业在不同的已预留空闲 GPU 上持节点 shared；若调度器/锁或设备映射尚未实现并验证，降级为单一受监督的串行 owner，不宣称已具备多卡并发。探针只是时点检查，不是锁；外部租户可能中途上机，测量方应全程监控并把无法排除污染的数字判无效。见 [gpu-scheduling.md](../policies/gpu-scheduling.md)。

**正确性运行中观察到的任何时间都不是测量。** 它可以承载「快得离谱说明算错了」这类正确性信号，但不得用于候选排序或晋升。要数字就按未插桩、获授权的单卡测量协议与实际 GPU/同时作业记录执行；不确定可比性时串行 held-out 重测。

实现角色在正确性运行中**仍然不得**：修改时钟/电压/寄存器/VMP 或任何全局状态、终止他人作业、在源码变动中测量、认证自己的实现。
两条边界不变：**自测不是验收**。实现方的编译/GPU 运行结果及对公开 golden 的自查都不是正确性结论，不替代 Evidence Owner 的隐藏 gate，也不得覆盖或削弱冻结的 golden（参考、容差、比较器、公开用例）。**在源码变动中不得测量**：冻结 revision 后再进入正确性判定与测量；debug 后的新 binary 是新身份，旧 gate/计时结果不继承。
两个实现负责人**分属不同阶段、不同仓库**：阶段一在 prototype playground，阶段二在 aiter。没有 G5 原型批准和针对阶段二的独立人类集成授权，aiter 不得被修改；阶段二发现原型需实质改动时回流阶段一开新实验，不得就地改写已验收算法。

其他角色通过任务包提交变更请求。Verifier 可以拥有独立的 acceptance 测试套件，这不等于 kernel 编辑权。Implementation Owner 可拥有非验收性质的开发测试，但不能覆盖 verifier 测试或冻结的参考/容差。

### 成员失效与替换

teammate 名字**永久占用**：不可删除、不可复用。路由选错、成员卡死或角色不可用时，唯一干净的出路是**替换**——以同一名字派发一名新成员，旧成员被取代。被取代者保留自己的 id、对话、路由与结果留在 roster 上作为历史，而名字与成员名额移交替代者：纠正一条路由**不消耗第二个名字，也不消耗第二个名额**。另起一个名字重新拉起是永久性浪费，不是替换。

**替换前必须先让目标真正停下。** 仍在启动中或正在运行的成员会被拒绝：先中断，再等它结束。这与 §6 的租约纪律同源——**未知不是空闲**，「没有响应」不构成「已经停止」的证据。

**随替换自动转移的只有进行中的任务。** 被取代者持有的每一项进行中任务在同一步移交替代者并被报告；此后按该名字的指派同样落到替代者身上。**已完成的任务不转移**，它保留做完它的那位成员——这与保留被取代那一行是同一个理由：「这活是谁、在哪条路由上做的」必须事后可查。

**替换不释放任何资源。** GPU/host 租约、worktree 写入权与冻结 revision 的所有权都不随成员移交：§2 的所有权转移仍需显式释放并记录继任者，§6 的租约仍需核实权威所有权。替换一个仍持有租约的成员，会把租约留在一个永远不会再运行的成员名下——**先释放，再替换**。

**替代者不携带前任的任何记忆。** 它接手了哪些任务、已建立哪些证据、当前 gate 处于什么状态，都必须由派发者显式交代；不得假设它「接着做」。

**替换改变了该角色的已确认路由，因此必须回到 `records/run-config.md`**：更新解析后的 provider/backend/model 与确认状态，重新取得用户确认。该表的 `fallback` 列登记的正是「本角色不可用时允许降级到哪条已批准路由」——**未在该列预先确认的路由不得用于替换**。

**替换不使已完成的证据自动失效**：批准绑定精确字节/revision 与动作范围。**但进行中的 gate 是例外**——若替换 Checkpoint Reviewer 或 Evidence Owner，旧提案的未完成复核/正在生成的正确性与测量证据不得由新人沿用旧身份签署；Lead 记录新 model/backend、接手原始证据/未闭合项，要求新 owner 从具名 checkpoint 或新 case 重新独立核验。必要时作废旧提案重审，或取得限定精确 revision 的人类豁免。**不得以「同名即同角色」掩盖评审身份的更换。**

## 3. 一个 Evidence Owner + 一个按 checkpoint 调用的 Reviewer

**Independent Evidence Owner** 是一个逻辑负责人，**负责正确性判定和性能优化阶段**，不是把正确性和性能混成一个分数。它与本阶段 Implementor 分离，每个冻结 spec revision 确立一次 golden（参考/oracle、比较器、容差、公开 golden 用例 + 隐藏 gate 集），对每个 `FROZEN` 候选只跑一次计时前隐藏 gate；**不做逐候选测试准备、正确性调试或失败归因**——FAIL 带公开复现用例告知 Lead，由 Lead 以 `mi_correctness_debug_round` 退回 Implementor 初步 debug，调不通的由 Lead triage（[bring-up-and-triage](../policies/bring-up-and-triage.md)）。同时拥有 profiler/多卡资源、未插桩测量协议与数据质量。可分别委派具名测试/采集执行者（不额外赋予他们晋升权），但 **`reviews/correctness.md` 与 `measurement.md` 保持分开的身份、证据、结论、失效条件**。代码作者的开发自测不是这两份证据。执行任何 GPU 工作仍需真实逐卡/节点准入；内部合并岗位不是第二张 GPU 的锁。

- **阶段一灵敏度优先**：独立参考、合法域/数值边界/尾部、exact code-object 和执行路径、D1 等价反例、V0–V6 及未插桩 A/A–A/B；不把原型报告说成框架 dispatch/生产验收。
- **阶段二覆盖/回归优先**：在实际框架调用与更大 shape×dtype×layout 支持面，独立重建 V0–V6，验证应选/不应选的 dispatch、fallback、旧桶回归、端到端收益与 tuning 环境；阶段一 PASS 可引用为背景，**不能继承为本阶段 PASS**。结构性新分支必须同时满足新的数值正确性和整个集成面的覆盖/回归，**由同一 Evidence Owner 提交两方面证据，而非两个重复的测试角色**。算法改写仍按 Class C 返回阶段一，不由 Evidence Owner 变更 spec。

按[通用 V0–V6 测试构建标准](../method/verifier-test-construction.md)及[私有测试计划模板](../method/verifier-test-plan.template.md)产出独立证据：合法域/输出、隐藏换盐/动态布局、极端值、逐元素及非有限值/未写输出比较器负控制、同一计时 binary 的输入更换/有 Graph 才做 replay、真实端到端 holdout（可获得时）和身份绑定。任一必需家族缺失不能标全域 PASS，真实数据缺失不得声称生产分布已验证。Evidence Owner 可对 D1–D3 提出独立反例，设计论证不是正确性认证；其测量数字亦不得从 profiler 时间排名。此处是职责契约，**不是已安装的 secret test service 或 GPU 调度器**。

**Checkpoint Reviewer（按需独立职能，也是唯一的 G4/G6 对抗性审查者）**：对 Planner 冻结的 checkpoint `PROPOSED_MET` 做**一次**新鲜上下文综合复核（完整流程见 [checkpoint-review.md](../loop/checkpoint-review.md)）。它核对原始证据、Evidence Owner 两个报告、Architect 的因果解释与该 checkpoint 所依赖的实际分支状态，提出 `ACCEPT / NEEDS_EVIDENCE / REJECT / REVIEW_UNAVAILABLE`；不复测 GPU、不重算自造“权威性能”、不改 spec/测试/任务板。G4/G6 所需对抗性分析**在同一 checkpoint 审查中完成，不另请一个重复 Reviewer**。Reviewer 必须独立于被审 Implementor、Architect、Evidence Owner、Collector，使用实际获准且与分析作者不同的 backend/model；`fork` 作者上下文不算独立。若无可获授权的独立路线，停止相应正式门，或取得限于精确 revision 的人类豁免，不能假装换一个名字就是独立评审。初步诊断可廉价批量检查，只有提出晋级的 checkpoint 要作完整审查。

Reviewer 的 `ACCEPT` 只认可**既定退出条件得到足够支持**，并不替代 Planner 对 checkpoint 状态的更新、Lead 的后续调度或 G5/G7 人类批准；对私有语料只能支持请求人类另行接纳。此职能既非永久新 teammate，也非一套覆盖现有 Evidence Owner 的平行测试体系。

### 阶段一 Corpus Collector：保真采集 + 跨任务沉淀

阶段一若以**私有 kernel 生成语料**为交付物，Corpus Collector 是明确的逻辑角色，不再是「可有可无的日志抓取者」。只有原型目标、没有语料目标的运行，不必创建该成员；跨任务沉淀由已有 Collector 承担，不额外增设 Knowledge Curator。为节省成本它按 checkpoint/收尾事件工作，不必每轮保持模型忙碌；是否占一个 teammate roster 槽位由获批的运行配置确定。

**保真采集与语义整理严格分步。** 采集时按需加载 `skills/session-collect`，只调用脚本并记录 manifest，不将原始日志经模型重写后冒充轨迹。使用全员默认模式：从 Lead 的持久 roster 收集 inactive 和被替换成员，按 role/session 各存一份；不从 `list_agents` 构造 roster、不靠 `--member` 选择「看起来有用」的子集。活体抓取标记未完成，成员结束后补抓。采集信号只带 checkpoint ID；Collector 自行读取记录和脚本产物。

整理时依据**冻结的** spec、代码/二进制哈希、checkpoint、正确性、测量、独立评审与 Lead 决定，派生可追溯正例、负例和待定样本，保留适用架构/workload、反例及原始来源。语料/技巧卡由 Collector 维护；Architect 可校核硬件和优化机制，但不能代替 Collector 的跨任务目录责任。Evidence Owner 的正确性/计量双报告与一次 Checkpoint Reviewer 对正式标签、遗漏样本及性能主张抽验，Lead 记录人类对精确 manifest 的**私有语料接纳**。Collector 不自证优化收益，不把未审经验直接编辑成 kernel-wiki 权威事实；入 wiki 仍走改进循环。详见 [corpus.md](../loop/corpus.md)。

原始日志和 capture 属大宗证据：保留字节、哈希、私有位置、分类、保留期与备份负责人，永不提交 Git。session-collect 本身仍只做保真复制，不新增语义判断或筛选；两个阶段属于 Collector 的不同任务包而不是悄悄修改 skill 的行为。

Corpus Collector 的标签需有独立抽验：Evidence Owner 可以核对其引用的 correctness/measurement 原始哈希，但不能代替 Reviewer 判断 Collector 有无遗漏负例、选择偏差或超范围解释；Reviewer 不能是该条样本的 Collector、实现或分析作者。Reviewer 对私有语料的 checkpoint `ACCEPT` 也仅支持**请求人类**接纳精确 manifest。廉价 worker 在获批预算内只执行确定性采集/测试任务，不解释、认证或变更环境；权威测试和测量记录的所有权始终属于 Evidence Owner。

`eta` 为保留且未定义的扩展槽：不猜测含义、不分配权限、不实例化。

## 4. 任务包与通信

每个任务包记录：任务/实验 ID；负责角色与运行时身份；**对 Implementor 必附 Architect D1–D3 design.md revision/hash 与 Lead 完整性/范围审查；设计 blocker 未关闭不派实现**；**长期目标与当前短期目标原文、checkpoint ID/退出条件、goal/索引/当前记录的路径 + revision + SHA-256，以及本任务如何推进短期目标**；其他输入路径 + revision + SHA-256；依赖；允许写入路径与唯一写入者;禁止动作；预期产物与检查；预算、needed-by、重试上限；provider 与数据分类；GPU/host 资源等级（`single-gpu` 或 `node-exclusive`）、物理 GPU/节点 ID、逐卡/节点锁 token 与观测协议；返回/评审负责人；取消与停止条件；**自动设计/writer/独立验证各自并发上限、模型/构建/GPU 总预算与验证保留额度、candidate/设计 SHA、扇出预算、分支 ID/依赖与每个分支独立交接条件（哪些结论需全组收敛）**；**要求的 subagent 模式（fork / fresh）**——独立验收与对抗评审必须 fresh。执行者在开始新工作前读取三份记录，回报 goal/索引/当前记录版本和短期退出条件；仅贴路径、不确认读取，不算交接完成。独立职能确认目标及原始证据后自行判断，不提前阅读作者的 checkpoint 推理；记录指针保留作判断后的追溯。

每条可执行消息包含**接收者、产物路径、revision/hash、精确问题或请求、needed-by**。尤其是 subagent 分支的早交接：派发 teammate 收到**一个**子任务的结算后即核对并登记自己署名的分支记录，向 Lead 用 `send_message` 传 branch/task ID、目标/checkpoint 与输入版本、子 agent 作业终态、产物 revision/hash、实际检查与缺口、仍在跑的 sibling ID、独立可做的下一步；不等无依赖分支全部完成。Lead 检查 DAG、预算与授权，安排该分支后续；分支 `ready-for-downstream` 不是整项任务 `completed`、不是独立验收或最终最优。派发 teammate 继续负责其余子任务直至逐一结算或显式取消。teammate 之间不直接发消息（插件拒绝），技术澄清请求经 Lead 转达；范围、优先级、预算与验收仍归 Lead，重大变更成为产物新 revision，必要时触发新的人类批准。**聊天中的回答不是权威 spec 修改。**

不要把大批原始证据贴进聊天：发送私有路径与最小必要摘录。评审者应获得足够的不可变证据与替代解释，以便独立推理，而不是被作者叙述锚定；若访问不足，应报告缺失而不是编造评审。

## 5. 私有产物布局与所有权

`<TASK_ROOT>` 选在知识 wiki 之外的已批准私有任务存储。`records/` 在私有产物库或私有元数据仓库中版本化；`raw/`、构建输出与 capture 被 Git 忽略，**永不**提交进 wiki 或元数据 Git。现有仓库被忽略的 `tasks/` 不自动备份：运行前必须指定保留与备份负责人。

| 相对 `<TASK_ROOT>` | 唯一权威所有者 | 必需内容 |
|---|---|---|
| `records/intent.md` | Planner | 需求、目标 workload、非目标、约束 |
| `records/goal.md` | Planner | 绑定已批准 spec 的长期可验收目标、范围和停止条件 |
| `records/checkpoints.md` | Planner | 一个 active checkpoint 或终止原因；短期目标、验收准则、版本和证据路径；不镜像活体作业 |
| `records/branch-ledger.md` | Lead | 独立分支及依赖、原始 checkpoint revision/hash、作业状态和每次交接决策 |
| `records/branches/<branch-id>.md` | 派发该分支的 teammate | 本分支输入、已完成/未完成证据及早期交接，不能自我认证全任务完成 |
| `records/spec.md` | Planner | 语义契约、桶分布、冻结的参考/容差/测试身份、人类选定的验收与回归阈值 |
| `records/goal.md` | Planner | 与获批 spec/revision/批准记录绑定的一句可检验长期终点；目标变更须重新批准；仅 Lead 将其设置为运行时 goal |
| `records/checkpoints.md` | Planner | 版本化 checkpoint 列表、运行中唯一当前项或终止理由、长期 goal 原文及 revision/hash、短期目标与退出条件、最近记录与 revision/hash、下一判别动作、剩余预算、变更理由 |
| `evidence/runs/<run-id>/checkpoints/<checkpoint-id>.md` | Planner | 长期目标原文与 goal revision/hash、当前短期目标及退出条件、尝试与效果成对、已排除路径、证据和下一步；与索引一致的 checkpoint 历史记录 |
| `records/plan.md` | Lead | 状态与 DAG、依赖、预算分配、初始假设、评审与停止策略 |
| Team 任务板（DSH 0.2.1，持久化于 Lead session log） | Lead（建任务、结构与指派）；各 owner 只完成自己的任务 | 权威工作账本：每个候选阶段/跨角色分支一项任务，含 `mi-owner:`/`mi-stage:`/`mi-candidate:` 标签、`blocked_by` 依赖、owner、CAS revision、`write_scopes`（插件对 `write`/`edit` 强制执行），带 worktree 的阶段另有 `mi-worktree:` 标签，描述引用 Planner checkpoint revision/hash 与具名分支证据；结果写在完成消息引用的记录中（任务板无结果字段）。由 [mi-kernel-team 插件](../../dsh_plugin/README.md) 自动指派就绪任务并注入 `mi-team:work` 上下文。DSH 0.1.x 的 `records/branch-ledger.md`、`records/branches-state.json`、`records/roles/<session-id>/branch-ledger.md`/`branches-state.json` 与 `records/continuity.json`（seal）为遗留产物，不再要求 |
| `records/run-config.md` | Lead | **逐角色模型/backend 确认表**（别名、解析后的 provider/backend/model、成本档、可接触内部资料范围、fallback、确认状态、确认时间）、已批准运行时、数据分类、仓库根与分支、环境基线、权限、租约、上限、未决字段 |
| `records/approvals/<id>.md` | Lead（记录者） | 人类身份与来源、精确 revision/hash、授权动作与范围、条件与有效期、决定与时间；仅追加，非自批 |
| `records/task-packets/<id>.md` | Lead | 第 4 节契约、分支依赖与实际执行者 |
| `records/roles/<session-id>/checkpoint-acks/<checkpoint-id>-<revision>.md` | 受 checkpoint 修订影响的对应 teammate | 旧/新 goal/index/记录哈希、受影响 child/job/lease 与逐分支 `CONTINUE_UNCHANGED/RESCOPE_PENDING_APPROVAL/PAUSE/CANCEL/SUPERSEDE`、ACK 或阻断原因；Lead 在受影响任务或其决策记录中登记回执哈希，Reviewer 核对必需 owner 是否已确认 |
| `records/branches/<branch-id>.md` | 派发 subagent 的不可变 session ID 对应角色（每分支一位） | 以 `<session-id>/<local-id>` 唯一定位；父任务/实验与任务板任务 ID、子 agent ID、Planner checkpoint 与输入、实际结算/校验/缺口、输出 revision/hash、仍在跑的 sibling 与可独立后续；ready 不代表全任务或独立认证 |
| `records/experiments/manifest.md` | Lead | **自动探索候选板**：每个候选的设计假设/机制差异、D1–D3 card SHA、checkpoint、预计信息增益/成本/资源级、设计/唯一 writer/独立正确性/测量状态与依赖、批准并发上限/剩余及预留验证预算、真正下批就绪条件；实验 ID、全部轮次与原始 prompt/log/A/B source manifest 路径/hash、base/source/build/actual route 指纹和失败/no-op 结果；Collector 对全部 ID 核查 |
| `records/corpus/manifest.md` | Corpus Collector | 从 Lead/Implementor/角色分支三份索引核对全体轮次 `expected/present/missing/live/excluded-with-reason`，逐项校验 delivered prompt、完整 parent/child session raw SHA、A/B src/header/build/code-object 的私有位置与哈希；语料版本、标签/排除、保留/备份、held-out、一次 checkpoint 抽验及人类接纳状态；缺原件不标完整轨迹 |
| `records/corpus/samples/<id>.md` | Corpus Collector | 可追溯的输入/尝试/反馈/标签/适用边界、代码和证据哈希；模型摘要不能替换原始证据 |
| `records/corpus/techniques/<id>.md` | Corpus Collector | A-without/B-with 优化 primitive：目标 kernel/arch/PMC 假设、实际 Opus 双臂源码与 ASM/code-object 差异、正确性、A/A/A/B 计时与验证限制、适用/失效条件、反例和 PR/证据链接；未独立验收前不是 wiki 事实 |
| `records/design-space/<round>/design-space.md` 与 `sketch-F<n>.md` | Architect（sketch 由其 subagent 起草，Architect 合并署名） | 按 [方案空间模板](../method/design-space.template.md)：轮次/checkpoint、输入、启动的 subagent ID；每个**已考虑**的族一个 `### F<n>: <名称> \| axis: <轴> \| status: SKETCHED\|REJECTED\|NEEDS-DIAGNOSIS` 标题（否决族保留理由），sketch 含机制、D2-lite 预测、效果范围、风险、kill 条件、ATT/PMC 提升/淘汰信号、粗成本；`## Ranking` 与 `## Red-team`；不是 D1–D3 卡，Lead 选中后由 design 任务升级（ideation 任务写入范围 `records/design-space/<round>`） |
| `records/experiments/<id>/design.md` | Architect | 对可执行优化先附 [ATT-first](../method/att-first-diagnosis.md) PC/窗口/实际路径、竞争 stall 解释→最小有效 PMC/同架构 wiki，或明确 trace 缺口/降级；再按 [D1–D3 模板](../method/kernel-design.template.md) 冻结 reference→候选的数学/数值等价级别与前提/反例、每个 workload×gfx 的 ops/bytes/WG/寄存器/LDS/scratch/occupancy 资源预测、load→compute→reduce→store 生产者/消费者与 wait/barrier DAG；预期 ASM/PMC、编译后核对点、替代解释、未解决事项及 Lead 实现前交接结论；缺项不派 Implementor |
| `records/experiments/<id>/implementation.md` | Implementation Owner 或具名 writer | 所据 D1–D3 设计 revision/hash、Implementor 对设计卡的 `ACCEPT/REQUEST_CHANGE/BLOCKED` 回执、worktree/base SHA、每轮 [iteration manifest](../method/iteration-evidence.md) ID/path/hash 及实际交付 prompt/原始日志/A/B kernel 源码，patch/source/build/code-object 哈希、编译选项/依赖、实际调用路径与指令/等待/资源相对预测表；每轮失败/no-op 原件也保留，重大差异回 Architect 重新判定 |
| `records/experiments/<id>/measurement.md` | Independent Evidence Owner（测量分区） | 协议 revision、实际环境、baseline 有效性、未插桩重复次数/离散度；单独登记 ATT 原始 hash/PC/采样窗口与可观测性（或不可用原因）、后采的最小 PMC pass/绑定/单位/同 pass 限制与原始 hash，禁用 profiler 时长排名；完整结果、排除项与开销 |
| `records/experiments/<id>/analysis.md` | Architect | ATT PC/局部等待观察范围→后续 PMC 是否支持/重定向/未闭合的竞争解释；同架构 wiki 页和冲突、可证伪的 Implementor 改动及风险、公式/单位/窗口/跨 pass 限制、不可证明事项、下一项区分实验；draft/reviewed 状态 |
| `records/reviews/checkpoints/<checkpoint-id>/proposals/<proposal-id>.md` | Planner | 不修改活体 checkpoint/index 的冻结 `PROPOSED_MET` 提案；当前 goal/index/记录的哈希、既定退出条件、相关分支终态、正确性/测量证据哈希及未闭合项；由 Reviewer 审这份字节，不自批 |
| `records/experiments/<id>/reviews/correctness.md` | Independent Evidence Owner（正确性分区） | V0–V6 矩阵：冻结 spec/合法域及 oracle/adapter/比较器版本、私有输入盐承诺与 holdout 覆盖、所有输出逐元素和非有限值判定、计时后输入替换及条件性 Graph replay、极端合法数据、真实隔离数据可用性、实际 code-object/dispatch、每项 PASS/FAIL/INCONCLUSIVE/N/A 与缺口；不在公开仓库保存秘密输入 |
| `records/reviews/checkpoints/<checkpoint-id>/<review-id>.json` | Checkpoint Reviewer | 机器回执绑定提案/审查报告原始路径与 SHA、旧 index SHA、Reviewer session ID 与被审作者 ID；Lead 在 Planner MET 前跑显式 CPU [checker](../runtime/checkpoint-review-gate.mjs)，失败维持 active；此回执不是 DSH 自动门禁/身份签名 |
| `records/reviews/checkpoints/<checkpoint-id>/<review-id>.md` | Checkpoint Reviewer | 针对 Planner `PROPOSED_MET` 独立提案字节/hash 一次性审查退出条件、正确性/测量双产物、相关 role/Lead 分支及 Collector 轮次完整性（适用时）和解释边界；给 `ACCEPT/NEEDS_EVIDENCE/REJECT/REVIEW_UNAVAILABLE`、问题 ID/严重度/出处、后续 owner 与身份/豁免；G4/G6 反驳在此完成，不重复写 Reviewer 结论 |
| `records/experiments/<id>/reviews/analysis.md` | 历史产物（不新建） | 旧 run 的独立分析仍保留引用；新 run 由该 checkpoint review 的问题 ID 引回对应 analysis.md，绝不改写历史 |
| `records/experiments/<id>/decision.md` | Lead | 保留/拒绝/复测/晋升、理由、已扣预算、候选身份指纹、失效通知/受影响报告清单、独立报告与批准链接；新字节不得引用旧 binary 的有效正确性或计时 |
| `records/parameterization-design.md` | Kernel Architect（阶段一） | 可调轴与取值集合、结构不变量、解析可行性约束及其来源、扩展包线与预期变更等级、**包线角点验证结果（分性能/正确性/仅解析三档）** |
| `records/tuning-filter.md` | Kernel Architect（阶段一，跨阶段审计） | 分层剪枝策略与假设、解析排序模型、shape 桶到配置族映射、分级实测的噪声下限与比较判据、实例化数量上限与编译体积预算、**被剪除内容与理由**、审计记录与环境绑定 |
| `records/baseline.md` | Independent Evidence Owner | 参考 revision、正确性证据、协议与环境、实测分布、失效判据 |
| `records/best-known.md` | Lead | 每桶最佳有效候选与决策、held-out 复测证据；绝非 noisy 最小值 |
| `records/negative-results.md` | Lead | 失败或中性假设、无效测量、已知原因与不确定性、复用警告与不可变证据链接 |
| `records/resources.md` | Independent Evidence Owner | 节点与物理 GPU 清单（稳定资源 ID、SKU、驱动/工具链、设备可见序号映射）；每作业的节点 shared/exclusive 与逐 GPU 排他预留、真实调度器/锁 token、子任务/branch ID 与作业状态；gate 配置（`REQUIRE_IDLE_GPU` 是否启用，以及 `GPU_GATE_TRIES`、`GPU_GATE_INTERVAL`、`GPU_GATE_PROBE_TIMEOUT`、`ROCM_SMI` 的**在用值**，偏离 skill 默认时记明理由）；在跑作业清单与监控日志指针（如 `pids_<tag>.log`）；**gate 是时点检查，明确不是锁** |
| `records/integration-brief.md` | Lead（阶段一产出，阶段二输入） | 已验收 prototype 哈希、冻结语义与容差、**已覆盖与明确未覆盖**的 shape/dtype 范围、kernel 级分桶性能与协议、算法不变量与风险、环境依赖 |
| `records/integration-handoff.md` | Lead（阶段二首次编辑前） | 绑定精确 G5 + 单独集成授权、目标 base/branch、原型与各轮 prompt/log/kernel 源码 manifest、旧 worktree 释放、新唯一 writer、P0 baseline、未覆盖/包线与预算；Integration Owner 和 Evidence Owner 分别在自己 session 命名空间签 ACK/REQUEST_CHANGE/BLOCKED 和证据范围，缺任一回执不派 aiter 编辑 |
| `records/integration.md` | aiter Integration Owner | aiter 分支与基线、移植与扩展变更、相对原型的 delta 与理由、dispatch 启发式说明 |
| `records/tuning/<config-id>.md` | aiter Integration Owner | tuning config 内容与生成环境（SKU、编译器、runtime、workload 分布）、生成方法、有效性范围与失效条件 |
| `records/extensions/<ext-id>.md` | aiter Integration Owner | 阶段二 kernel 变更记录：变更内容、声明等级（A/B/C）、对已验收集合的 code object 比对档位（T1/T2/T3）、`P0` 回归结果、Architect 设计说明链接（Class B）、双 worker 验证链接（Class B） |
| `records/reviews/production.md` | Independent Evidence Owner（G6 摘要索引） | 只引用扩展域框架正确性/覆盖报告与独立端到端测量的原始产物/hash；不是第三份独立验收，也不能把 Phase-1 PASS 复制到 Phase-2 |
| `records/reviews/production-analysis.md` | 历史产物（不新建） | 旧 run 的分析审查继续可追溯；新 G6 的对抗性分析合并进单次 checkpoint review |
| `records/incidents/<id>.md` | Lead | 回归或维护发现、环境/编译器变更与新 intent 链接 |
| `acceptance-tests/` | Independent Evidence Owner（按测试文件记录实际编写者） | 根据 [V0–V6](../method/verifier-test-construction.md) 建立通用 case family 与算子专属合法域/oracle 适配器、私有换盐/隔离 holdout、输出比较器和其反例自测；writer 不得读取秘密输入、削弱冻结参考/容差或选择验收集 |
| `raw/<run-id>/` | Independent Evidence Owner（保管者） | 不可变 GPU capture/测量日志/CSV/code object、清单与哈希；不公开上传、不进 Git |
| `records/experiments/<id>/iterations/<iteration-id>/manifest.json`、`raw/iterations/<iteration-id>/` | Kernel Implementation Owner（轮次原件所有者） | 每轮完整 delivered parent/child prompt、A/B kernel 源码/headers/config、构建命令/原始 log、session ID/event locator、工具输出/二进制与 SHA/大小/保留/失败/no-op 标志；Collector 对全体轮次和散列独立核对，不让模型摘要代替原件 |
| `logs/session-collect/<checkpoint>/<capture-id>/` | Corpus Collector（保管者；需将 skill 输出指向批准的私有任务根） | 全队原始 session.vN 字节 SHA 与派生 JSONL 区分，按 Implementor manifest 另抓 ephemeral child 原始 session；live/final 捕获不同目录，记录 incomplete/completeness 与留存；原始内容不经模型改写、不进 Git；处理完 checkpoint 可按批准政策清理过期派生 JSONL，保留 raw 原件 |
| `records/corpus/prune/<checkpoint>/` | Corpus Collector 的 PROCESSED 清理回执；Lead 独立 ACK | 绑定 capture/corpus/run-config SHA、已处理 iteration 与已结束的 Implementor sessions、目标派生 JSONL 的路径/bytes/SHA、所有下游引用已改指向保留 raw；干跑计划哈希及逐项 DELETED/COMPLETE audit；不授予删除唯一 prompt/src/raw/DSH 日志权限 |
| `worktrees/mi/<candidate>/`（git worktree，分支 `mi/<candidate>`，由 `mi_candidate_pipeline` 创建） | 一名具名实现 writer（Evidence 只读） | 锚定到记录 base SHA 的独立候选 |
| `scratch/<experiment-id>/` | 具名实验 worker | 私有构建/临时/缓存/输出目录；不存放权威结论 |

每个文件只有一个所有者，即使多角色贡献。贡献者写独立的建议或评审，所有者带出处合并。Lead 在指派前记录委派所有权。**不得静默覆盖已验收产物**：在私有库中保留历史版本。

### 产物头与批准绑定

每个权威产物标明：任务/实验、所有者、分类、revision、状态、输入 revision 与哈希、创建/更新时间、环境 ID（如相关）、被取代的 revision。产物自身的内容哈希记录在**独立的**清单或批准记录中，避免自引用。

二进制证据清单记录：字节大小、哈希算法、SHA-256、私有位置、capture/run 身份、保留策略、备份负责人与位置、访问分类。

批准有效性绑定到**精确字节/revision 与动作范围**。spec、源码、构建环境或已批准 run config 的实质变更使受影响的下游证据与批准失效，需显式评估依赖。历史记录作为历史仍然有效，但不构成对另一个候选的许可。豁免是限定范围的人类授权，不是抹除证据或通用绕过。

## 6. 隔离、调度与作业记账

每个候选：独立 worktree（锚定 base SHA）、私有 build/tmp/cache/output 目录、code-object 哈希。测量前冻结源码与构建输入；编辑产生新 revision 与新 run 身份。防止共享 home 或 JIT cache 静默复用其他实验的二进制：使用已批准的 cache 命名空间覆盖，或串行化受影响的构建并记录 cache 出处。

**worktree 不隔离** GPU、时钟/电压、全局 AGT/VMP、共享 home 或 JIT cache。源码工作可在预算内并行；单卡测试和普通未插桩 benchmark 可在同一节点上不同空闲 GPU **分别独占预留后并行**，同卡串行；rocprofv3 与多卡测试取**节点独占**，其他 GPU 作业暂停排队，不能并发。PM/clock/AGT 等全局操作还需人类授权。按固定顺序获取节点 shared/exclusive 与设备资源，仅在作业结束并收集输出后释放。比较性能前仍判断跨设备/共享节点的负载污染。见 [gpu-scheduling.md](../policies/gpu-scheduling.md)。

JSON/Markdown 租约账本**只是文档**。真实执行需要所有提交者共同遵守的节点 shared/exclusive 调度器或 OS 锁、逐 GPU 排他锁、经验证的逐设备 idle 检查/绑定、资源/所有者令牌、心跳、租约超时、有界等待与恢复协议。过期或心跳失败**不是**作业已死的证据：核实权威所有权与进程状态，绝不夺取活跃租约。缺少可强制协调或逐设备探针时，只允许单一受监督的串行 owner，不跑并行 GPU 作业。无法确立排他性时应延后，而不是把受污染的测量标为有效。

记录 job/run ID、所有者、进程与资源映射、开始/截止、状态、重试、输出与清理。**等价作业仍在运行时不得重复启动。** 收集每个相关作业的终止输出；只取消自己拥有且授权允许取消的工作。忙碌、未知、不可达互不相同，**未知不是空闲**。

## 7. 阶段门证据清单

- **配置**：**本阶段实际使用的角色模型/backend 表经人类逐行确认**：阶段一覆盖 Lead、Planner、Architect、实现者及 writer、**一个 Independent Evidence Owner** 与需要时的具名采集/测试执行者；交付语料时另有 Collector；拟晋级 checkpoint 时调用**一个** fresh Checkpoint Reviewer（也负责原对抗评审），不能由所审结论的作者自审。阶段二 Integration Owner 若不在本次范围内标 `deferred/not instantiated`；Evidence Owner 在阶段二重新建立扩展域证据，不另要求常驻 Integration Verifier。后续单独授权前确认新增路线，不为独立阶段一强制选模型。未确认的行对应角色不得实例化。`dsv4pro`、本地 `glm` 在运行时验证并获人类接受前不可信；不同别名可能解析到同一 backend；「本地」不等于无网络出口。
- **Spec/plan**：已接受的语义与数值政策、workload 桶与用户选定目标/回归容忍度、有限预算与停止规则。
- **Baseline**：独立正确性证据 + 可复现的未插桩计时、固定的硬件/工具链/协议、有效环境。
- **候选（阶段一）**：冻结实现 + 完整正确性 + 未插桩测量 + 已评审分析。writer 不能认证它；正式报告在独立评审前保持 `unreviewed`。
- **Prototype（阶段一独立出口）**：针对**精确 prototype revision/hash** 的 G5 人类批准，附冻结语义、正确性、未插桩性能及独立报告；无需 aiter 目的地或 `integration-brief.md`。若后续要进入阶段二，须另取得指向该 G5 的人类集成授权，届时补齐 integration brief、参数化设计、包线验证、tuning 过滤算法及预算，授权标明目的地/基线/分支与允许变更。**未验证角点标为「仅解析可行」，不得呈现为已支持。**
- **Corpus（阶段一独立出口）**：Collector 的私有 manifest 对 Lead/Implementor/任务板与角色分支记录的所有 iteration ID 列 `expected/present/missing/live/excluded`，绑定原始 parent/child session.vN SHA、每轮 delivered 优化 prompt、A/B kernel 源码/headers/build 原件/哈希及正例/负例/待定标签；保留分类/保留/held-out 排除及独立抽验；缺原始 child log/源代码不能标“完整轨迹”；人类对精确语料 revision 和下游用途单独接纳。没有加速也可接纳真实负例；语料接纳不是 G5、不是 aiter 授权。
- **生产（阶段二出口）**：由 Evidence Owner 在扩展支持面重新建立框架级正确性和独立测量证据——调用测试、双向 dispatch、fallback、覆盖矩阵、**全支持面**回归、端到端性能、tuning config 有效性范围；一次 Checkpoint Reviewer 审查退出条件及性能解释，不再另起重复对抗评审。原型阶段的正确性证据可引用，但不替代框架层验收。新 compiler/runtime/workload 使过期性能比较与 tuning config 失效，并可能产生新 intent。
- **发布**：对精确集成 revision、目的地、分支、push/merge/发布范围与披露审查的**单独**人类批准。`git@github.com:demonsan/gcnasm.git` 只是期望的代码试验场，不授权上传内部 wiki、二进制或 trace。知识仓库不得增加公共 remote。
