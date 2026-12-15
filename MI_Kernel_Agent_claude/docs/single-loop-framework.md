# 单主循环 kernel agent：完整框架（试行版，2026-10-28）

> INTERNAL-ONLY。描述 `MI-SINGLE-LOOP` 试行模式下的完整设计。多角色版本
> （[agent-loop-overview.html](agent-loop-overview.html)）仍然存在，两者并行对比。
> 启动 prompt：[kernel-loop-single.md](../prompts/kernel-loop-single.md)；
> 提案与评估方法：[fold-roles-into-main-loop.md](../improvements/proposals/fold-roles-into-main-loop.md)；
> 强制层：[dsh_plugin/README.md](../dsh_plugin/README.md)（"0b"）。
>
> 2026-10-30 增补（临时实现，**未接纳**，未经 GPU 验证）：G2 之后的固定轮次与
> `mi_loop` / `mi_wiki` 工具，见第 3b 节和提案
> [fixed-round-wiki-grounded-loop.md](../improvements/proposals/fixed-round-wiki-grounded-loop.md)。
> 工具的精确参数名以插件实现为准（由 Lead 在插件文档中给出）。
>
> 2026-10-30 增补二（用户授权，临时实现，**未接纳**，未经 GPU 验证）：**逐轮模型轮换**。
> 根会话变成轻量的 **root controller**（目标、预算、init、独立验证者登记、证据 settle）；
> 每一轮的 PROFILE → WIKI_ANALYSIS → IMPLEMENT 由一个**全新的 optimizer 子代理**执行，
> 模型是已确认的、与上一轮不同的实际模型。见第 3c 节、
> [fixed-round-loop.md §3c](fixed-round-loop.md) 和提案
> [round-optimizer-model-rotation.md](../improvements/proposals/round-optimizer-model-rotation.md)。
> 下文的"主循环"在轮换模式下指 **root + 当轮 optimizer** 这一条逻辑循环：
> 编写工作归当轮 optimizer，关口、验证者、settle 和共享记录归 root。
> 没有模型表的旧运行（rotation-off）只作部署兼容，不是新运行的默认方式。
>
> 2026-10-31 增补三（用户反馈后的临时实现，**未接纳**，CPU/DSH 服务测试，未经 GPU 验证）：**宿主自动推进**。
> 用户报告没有 goal、没有逐轮状态、不会自动前进。插件新增 `loop-automation.mjs`（事件驱动的串行宿主控制器）
> 和 `round-progress.mjs`（逐轮进度投影）。`mi_loop init` 自动创建/绑定 DSH 运行时 goal 并启动第一个 optimizer；
> 冻结交接 → 全新独立验证者 → 精确 binary 证据 → settle → 下一个不同模型 optimizer 由控制器完成。
> root 只管批准、状态/进度、停止、恢复触发和报告。见第 3d 节和
> [fixed-round-loop.md §3d](fixed-round-loop.md)。新部署默认 `autoAdvance=true`；`false` 仅用于手动兼容测试。
>
> 2026-11-05 增补四（临时实现，**未接纳**，未经 GPU 验证）：没有功能 kernel 时 G2 由 `bootstrap` 的 round 0 完成，
> 见第 3 节第 2 步和 [fixed-round-loop.md §3f](fixed-round-loop.md)。

## 1. 一张图

```
                         人类（G0/G1 + 模型表 · G5 · 语料接纳 · 阶段二 · G7）
                                         │ MI-INTAKE / MI-SINGLE-LOOP / MI-G0G1-APPROVED
┌────────────────────────────────────────▼─────────────────────────────────────────┐
│ root controller（深度 0，轻量）：intake · 人类关口 · init（固定目标/预算/模型表，   │
│   自动绑定运行时 goal）· status/progress · 停止/恢复触发 · Reviewer · 报告          │
│   插件宿主控制器（非 agent）：启动 optimizer · 启动/登记验证者 · 证据 · settle      │
│   必需上下文：intake 状态 · 轮次状态 · 模型分配 · 轮换日志 · 控制器状态             │
├───────────────────────────────────────────┬───────────────────────────────────────┤
│ optimizer（深度 1，每轮全新，模型 ≠ 上一轮）│ 验证子代理（深度 1，每轮全新，          │
│   PROFILE → WIKI_ANALYSIS（含两个额外方向） │   模型 ≠ 当轮 optimizer；golden、       │
│   → IMPLEMENT → 收齐 worker/作业 → 交接冻结 │   隐藏 gate、计时、候选 profile）       │
│   清单 → 停止（退役，不再续用）             │                                       │
│   必需上下文：交接简报 · 本人 wiki 回执 · Branches 表                                 │
│   按需加载：skill kernel-wiki / rocprof-report / mi355-profiling；agent/method/*    │
├──────────────┬──────────────────────────┬──────────────────────┬──────────────────┤
│ 批量工具调用   │ 后台作业 / 变体扫描脚本    │ worker 子代理 ×K       │ 以上三列都在当轮  │
│ (并行 I/O、   │ (编译、单卡 bring-up、     │ (深度 2，optimizer 的  │ optimizer 内部；  │
│  wiki 查询)   │  族内变体)                │  子代理；一个 worktree │ 交接前全部收齐    │
│              │                          │  → result.json)       │                  │
├──────────────┴──────────────────────────┴──────────────────────┴──────────────────┤
│ mi-kernel-team 插件（强制层）：intake 门 · 无常驻 teammate · records/sealed 封存 ·   │
│   mi_worker / mi_branch · worker 写入范围 · 活跃分支上限 · 分支表 · wiki 查询计数 ·  │
│   mi_loop（轮次、证据、settle、模型表与轮换）· mi_wiki（同架构检索与回执）·            │
│   例行提问拒绝                                                                        │
├───────────────────────────────────────────────────────────────────────────────────┤
│ DSH 0.2.1：agent loop · subagent（后台激活 + 完成通知，step 边界批量投递）·          │
│   worktree 服务（沙箱 git、禁用 hook）· skill-filesystem（~/.agents/skills）·        │
│   上下文压缩与必需上下文重注入                                                       │
├───────────────────────────────────────────────────────────────────────────────────┤
│ 文件即记忆：records/goal.md · checkpoints.md · wiki-basis.md · wiki-feedback.md ·   │
│   design-space/<round>.md · branches/registry.json · experiments/<id>/result.json · │
│   reviews/{correctness,measurement}.md（验证者）· sealed/（隐藏集，仅验证者）        │
└───────────────────────────────────────────────────────────────────────────────────┘
```

## 2. 角色收缩前后对照

| 多角色版本 | 单主循环版本 | 理由（参考文章的标准） |
|---|---|---|
| Lead + Planner | **主循环**（轮换模式：root controller 只管目标、预算、关口和 settle；当轮计划归 optimizer） | 写计划的模型就是执行计划的模型 |
| Architect + Implementor（及 writers） | **主循环** + 按需 skill；并行候选用 **worker**（轮换模式：每轮一个全新 optimizer，worker 是它的子代理） | 二者链式依赖彼此的输出 → 合并；真并行用一次性的全新上下文；逐轮换模型由用户授权，用不同模型的全新上下文看同一份原始证据 |
| Evidence Owner | **验证子代理**（golden、隐藏 gate、正式计时） | 黑盒验证和权限隔离，属于值得保留的子代理 |
| Checkpoint Reviewer | **Reviewer 子代理**（不变） | 生成者与验证者分离 |
| Corpus Collector | **脚本/工具**（session-collect） | 机械性工作 |
| Integration Owner（阶段二） | **主循环**（阶段二写入门 + 验证者在 ATOM 调用路径上重建证据） | 权限隔离改由工具实现；独立性靠验证者、Reviewer 和 Class B/C 的证据要求，与谁写代码无关 |

## 3. 端到端流程

1. **Intake（人类门）**
   - 人类启动消息里带 `MI-INTAKE MI-SINGLE-LOOP`。
   - 第一次回复只做 intake：目标、**模型表**（root 自己的路由单列；至少两个实际模型不同的 optimizer 路由及顺序；验证路由池；worker 路由；每条路由的成本/数据去向；回退；全部在会话子代理允许列表内，见第 3c 节）、缺失的决策、只读验证计划。
   - 在人类本人发出 `MI-G0G1-APPROVED: <revisions>`（含模型表版本）之前，插件拒绝委派和组队。模型表只在这里确认一次，之后不逐轮询问。
   - kernel-wiki：查目标架构的硬件事实，每条都记页面 ID 和置信度。
2. **G2 基线**：验证子代理为冻结的 spec 建立 golden（公开用例 + `records/sealed/` 下的隐藏集），并固定未插桩计时协议。**没有功能 kernel 时**（2026-11-05），root 在 G0/G1 之后直接带 `bootstrap` 调用 `mi_loop init`，G2 由宿主驱动的 **round 0** 完成：全新 optimizer 只对公开 golden 写出并冻结 `functional-v0`，不同模型的全新验证者建/复用隐藏 golden、跑隐藏 gate、用 perftest 测功能 kernel（及固定的原生基线），settle 后成为冠军和基线并自动进入 round 1；失败则换模型重试，到 `max_attempts` 暂停待人类决定（[fixed-round-loop.md §3f](fixed-round-loop.md)）。root 不再手工完成 G2。**已有经验证的功能 kernel 时**（旧路径），root 调用 `mi_loop init` 固定本次运行的目标和模型表（第 3b、3c 节）；init 自动创建或绑定 objective 完全相同的 DSH 运行时 goal（可选 `max_goal_rounds` 只是续跑上限，不是 `max_rounds`），并直接启动第 1 轮的全新 optimizer（第 3d 节）。root 不手动 `create_goal`。
3. **固定轮次（每轮相同，详见第 3b 节；每轮由一个全新的 optimizer 执行第 1–3 步）**
   1. **PROFILE**：optimizer 对当前冠军（第 1 轮是当前 function kernel）做 profile，用 `mi_loop profile` 绑定到该代码身份；无法采集时记录有说明的不可用回退。
   2. **WIKI_ANALYSIS**：optimizer 本人在当前轮用 `mi_wiki` 查同架构的硬件/瓶颈分析页并搜索已有优化方案，另外提出两个 profile 驱动方向，再调用 `mi_loop analyze`。前一个 optimizer 的回执和结论不算数。
   3. **IMPLEMENT → 交接**：
      - 提案即 D1–D3 自检：硬件常数必须引用 wiki；wiki 没有的写 unknown；
      - 一个设计由 optimizer 自己实现；K 个机制不同的设计分别调用 `mi_worker`，再在同一条消息里发出 K 个 `subagent(cwd=worktree)`（worker 是 optimizer 的子代理，深度 2）；族内变体用扫描脚本；
      - 扇入：批量处理分支表里所有 `→ decide` 行（阻塞项 → FROZEN → 失败 → 补位），每个决定都用 `mi_branch` 记录；
      - 交接：收齐所有 worker 和后台作业，调用 `mi_loop handoff`（`data={candidate_ids,summary,candidates?:[{id,kernel:{id,commit,code_object_sha256},worktree,artifacts?}],manifest_path?}`；精确镜像来自内联 candidates、公开 manifest 或 `FROZEN` result.json）；owned 作业结束后其 turn 自动结束，该 optimizer 退役。
   4. **验证（宿主控制器启动的验证者）**：控制器启动一个全新的验证子代理（root 的直接子代理），其实际模型与当轮 optimizer 及写入路由不同，并自动登记。它在确切的 binary 上跑一次隐藏 gate，PASS 后做未插桩 A/A–A/B、V4/V6、held-out 复跑和候选 profile，**每个候选都**用 `mi_loop record_evidence` 记录，然后结束。FAIL 只回传公开复现用例，作为原始证据指针交给下一轮的 optimizer，在 debug 预算内修复，不问人。
   5. **settle（宿主控制器）**：只采信该验证者对精确冻结 binary 的证据，更新（或保持）冠军，检查全部目标；未达成且仍有预算和权限时自动启动下一个（模型不同的）全新 optimizer，从 PROFILE 开始下一轮。缺交接或缺证据时先做同轮有界协议修复，用尽则记 `protocol-incomplete`（第 3d 节）。逐轮记录自动写入进度投影（`progress.md` / `progress-rounds/`）；`checkpoints.md` 的每轮一行（轮次、optimizer 模型、尝试 → 效果、已排除、下一步）是 root 报告时的摘要，不是推进的前提。
4. **Checkpoint 出口**（G4，以及 settle 判定 MET 之后、G5 包之前；不是每轮）：由全新的 Reviewer 子代理评审（先看证据，再看提案），给出 `ACCEPT` 后才进入 G5 包。
5. **阶段一出口**：原型需要人类 G5；语料需要单独的人类接纳。
6. **阶段二（同一个主循环，见第 7b 节）**：精确的 G5 加上人类的 `MI-PHASE2-APPROVED`，在 aiter 和 ATOM 中集成，经 ATOM 调用路径对齐 golden（G6），由人类给 G7 后才能 push 或开 PR。
7. **停止**：控制器的 settle 判定全部目标达成（MET）或到达 `max_rounds`/墙钟上限时结束，并解除绑定 goal 的武装、显示边界（MET 不等于 G5/G7，也不把 goal 标为 complete）；此外只有权限、安全、预算、人类暂停（human_pause）四种原因可以 `mi_loop stop`。已批准的不同模型缺失或不可用、又没有已批准的同一实际模型回退时，按 permission 暂停并写明具体条件。无收益、平台期、debug 困难、`protocol-incomplete` 轮都不是停止理由。报告冠军及其三项裁决（对原生基线、按 bucket）、负例（带重试条件）、wiki 依据、wiki 反馈、轮换日志和剩余缺口；不把任何改进归因于轮换本身。

## 3b. 固定轮次：设计要点

具体参数与启用见 [fixed-round-loop.md](fixed-round-loop.md)。init 自动绑定相同 objective 的运行时 goal，宿主控制器在 goal 武装时按事件推进（第 3d 节）；ledger 和控制器本身都不调度 GPU。

**动机**（用户反馈）：目标漂移、钻进参考代码的兔子洞、为例行选择反复问人。对策是把 G2 之后的优化固定成一个不扩展的循环，由工具把目标、证据和停止条件钉住，而不是增加阶段或 DAG。

| 项 | 规则 |
|---|---|
| 固定不变 | `mi_loop init` 钉住目标、gfx、spec、golden/oracle 版本、原生 aiter/ATOM 基线身份、按 bucket 的数值目标、`max_rounds`、墙钟上限和已批准的模型表。运行中只有**性能冠军**会变；换模型不改变上述任何一项 |
| 基线 | 原生 aiter/ATOM 基线始终保留；目标是相对它判定的，不是相对不断变化的冠军 |
| 参考代码 | 配置 reference_source_roots 后，只为本轮 reference_question 读，受 reference_read_limit 限制；为找灵感无限浏览属于漂移 |
| PROFILE | 本地 profile 产物绑定到当前代码身份（实测，或有说明的不可用回退）；rocprof/ATT 节点独占，经 `gpu-lock` |
| WIKI_ANALYSIS | `analyze` 需要**当轮 optimizer 本人、当前轮**的同架构分析页和优化参考检索；先审阅 wiki 方法，**另外必须提出两个 profile 驱动方向**，记录观察、不同机制、资源代价、预期信号、证伪条件及与 wiki 方法的区别。方向绑定当前 profile，排序后再选实现，不强制全跑 |
| IMPLEMENT_VERIFY | optimizer：提案（D1–D3 自检）→ 实现（可用机制不同的 worker）→ 冻结 → 收齐 worker/作业、交接冻结清单、停止；宿主控制器：启动验证者、接纳证据 |
| 验证者 | 宿主控制器启动并登记（自动模式下 root 的 `register_verifier` 被拒）一个**每轮全新、非作者的 root 直接子代理**，实际模型与当轮 optimizer（及所有编写候选的路由）不同；当前或已退役的 optimizer 都不能当验证者；只有它能 `record_evidence`（正确性、测量、profile 裁决和延迟）；记录前必须读过同架构的测量资料 |
| settle | 宿主控制器执行（root 调用只是恢复触发）；只采信验证者对精确冻结 binary 的独立证据；冠军更新或不变；**全部**预期目标达成才算 MET；未达成且在预算/权限内自动启动下一个模型不同的 optimizer，不需要新的人类表决 |
| 平台期 | 触发**结构复审**（换瓶颈类别、数据流或算法），不提问、不停止 |
| 停止 | 上限由 settle 判定；`stop` 只接受 permission / safety / budget / human_pause；MET、预算、安全/权限边界时控制器解除 goal 武装 |
| 状态 | `mi_loop status` / `mi_loop progress`；轮次、步骤、冠军、模型分配、回执和控制器状态作为必需上下文，压缩后对 root、optimizer 和所有子孙代理重新注入；逐轮进度投影见第 3d 节 |

**三项裁决**（验证者分别给出）：

- **正确性**：对固定 golden 的 PASS/FAIL；golden 在运行中不变。
- **性能**：按 bucket 的未插桩延迟，对原生基线和当前冠军，在协议噪声范围内比较。
- **机制**：profile 的变化是否符合提案的预测（瓶颈是否缓解、wiki 优化手段的记录效果是否复现）。它只解释这个 kernel、这些 shape、这个架构，**不能**伪装成普遍的加速结论，也不能代替性能裁决。与 wiki 记录相矛盾时写 `wiki-feedback.md`，不自动修改 wiki。

**提问策略**：运行期间，方案选择、"没有收益要不要继续"、正确性 debug 这类例行问题由插件拒绝，主循环自行决定。真正的安全、范围或权限问题先 `mi_loop stop`，再交给人类。Intake、G5、语料接纳、阶段二、G7 这些人类关口不变。

**每轮最少记录**：profile 产物（工具绑定）、`analyze` 记录、交接清单、验证者证据、轮换日志条目、自动写入的 `progress-rounds/<phase>-rNNNN.json`；`checkpoints.md` 一行作为报告摘要。`design-space/<round>.md` 只在 `analyze` 记录放不下被排除方案时才写；不新增逐轮审批或评审。

## 3c. 逐轮模型轮换（2026-10-30，用户授权，未接纳）

**动机**：用户授权每一轮用不同的模型、全新的上下文来做 profile → 分析 → 实现，避免一个上下文在长运行中锁定于自己早先的结论。这是设计选择，不是已证实的收益；不承诺改进，也没有 GPU 验证。

| 项 | 规则 |
|---|---|
| root controller | 轻量：intake、模型表、人类关口、init（自动绑定运行时 goal、启动第一个 optimizer）、status/progress、stop、恢复触发、Reviewer、报告。不做 profile、分析、设计、实现、验证或 settle，也不手动操作已自动化的阶段；推进由插件宿主控制器完成（第 3d 节） |
| optimizer | 每轮一个**新的**子代理（深度 1），`subagent` 启动，**不 fork、不复制上下文**；路由取自模型表当前槽位。执行 PROFILE → 同架构 wiki 和优化方案检索 → 两个额外 profile 方向 → 实现；可调用 `mi_loop profile/analyze`、`mi_worker`、`mi_branch`，并在各自 worktree 中启动并行 worker 作为**自己的**子代理（深度 2，默认 `maxDepth` 2 下不能再嵌套）。收齐 worker 和作业后交接冻结清单，然后停止 |
| 模型表（intake 确认一次） | `optimizer_models` 至少两项 `{provider, model, model_identity?, reasoning_effort?}`，写明解析出的实际模型身份及来源、顺序、成本/数据去向、回退。同一实际模型的不同端点、别名、provider 或推理强度只算一个身份；无法解析的身份视为 unknown，不算不同。root 自己的模型单独列出。所有路由必须在会话子代理允许列表内，插件从不放宽 |
| 顺序 | 默认 A→B→A→B…；批准更多模型时按批准的循环；相邻两轮的实际模型永不相同 |
| 验证路由 | 固定的已批准池；每轮验证者是全新的非作者 agent，实际模型 ≠ 当轮 optimizer（及其他编写候选的路由）。不强制第三个模型：两个模型可以交替担任 optimizer 和验证者，但**同一个 agent 永远不能自证** |
| 交接简报 / 轮换日志 | 保留不变的目标；arch、spec、golden（仅公开用例）、原生基线、冠军和 profile 的路径；带重试条件的负例；剩余预算；前几轮**原始证据的指针**。旧结论只作待复核的数据，不作为指令 |
| 退役 | 交接后 optimizer 退役：不能继续下一轮，不能当验证者或 Reviewer；唯一例外是控制器的同轮有界协议修复消息 |
| 模型不可用 | 指派的 optimizer 路由或全部已批准验证路由缺失、被拒、不在允许列表内或失败，且没有已批准的回退：控制器以 permission 暂停（root 也可 `stop`），写明具体的权限/配置条件并解除 goal 武装；不静默退回同一模型，不重置轮次、冠军或预算，不用任意 shell/OS 手段绕过 |
| 启动与恢复 | 新的 init 在 G0/G1 + G2 之后（或带 `bootstrap` 只在 G0/G1 之后，从 round 0 开始）绑定 goal 并启动第一个 optimizer；控制器在未达标且有预算时自动启动下一个；自动模式下 `start_optimizer` / `settle` 只是恢复触发；重启后由人类直接 `MI-LOOP-RESUME`/继续/恢复 重新武装并恢复，总是新的 agent |
| 旧运行迁移 | 没有模型表的已初始化运行保持旧行为，仅作部署兼容。`configure_models` 写入新模型表，需要人类重新给出绑定新模型表版本的 G0/G1；保留目标、golden、基线、轮次、冠军和预算 |
| 提问 | 只在 intake 确认一次模型表；之后不逐轮问"下一轮用哪个模型" |

字段名和 action 名以插件文档为准，由 Lead 对齐。

## 3d. 宿主自动推进与进度投影（2026-10-31，临时实现，未接纳，未经 GPU 验证）

**动机**（用户反馈）：没有 goal、没有逐轮状态、不会自动前进；root 需要手动 `create_goal`、`register_verifier`、`settle` 并逐步"继续"。
对策不是新增规划 agent，而是插件里的宿主控制器（`loop-automation.mjs`）和进度投影（`round-progress.mjs`）。
详细的工具语义见 [fixed-round-loop.md §3d、§4](fixed-round-loop.md)。

| 项 | 规则 |
|---|---|
| 运行时 goal | `init`（G0/G1 + G2 之后，或 `bootstrap` 时 G0/G1 之后）创建或绑定 DSH GoalService goal，objective 与固定目标逐字相同；与无关 goal 冲突时报错暂停，不静默替换；人类暂停或被解除武装的 goal 不被静默重新武装。可选 `max_goal_rounds` 是 DSH 续跑上限，不是 kernel `max_rounds` |
| 触发 | 工具/文件结果、optimizer/验证者完成、本轮 agent 拥有的作业结束、goal 变化、人类消息；每个 root 一个**串行**控制器 |
| 推进顺序 | 冻结/交接检查 → 全新、已批准、与写入者不同模型的验证者（自动登记）→ 接纳精确 binary 证据 → settle → 下一个全新、不同模型的 optimizer |
| 交接 | `data={candidate_ids,summary,candidates?:[{id,kernel:{id,commit,code_object_sha256},worktree,artifacts?}],manifest_path?}`；精确镜像来自内联 candidates、**公开** manifest 或 `FROZEN` result.json；owned 子代理/作业结束后自动结束 optimizer 的 turn |
| 协议修复 | 缺交接或缺证据：同轮、发给同一子代理、有界（默认 `protocolRepairLimit` 2）；不允许想象的测量。用尽仍无可接纳证据：记 `protocol-incomplete`，只在原有预算内进入下一轮/下一个模型；它不是永久负例，也不是 no-gain |
| 边界 | MET、预算、安全/权限：控制器解除绑定 goal 的武装并显示边界；从不自动 G5/G7 验收，不完成 goal，不宣称完成更大目标。人类暂停或 blocked goal 停止自动推进；不修改无关 goal |
| 重启与恢复 | 重启刻意解除运行时 goal 武装；一条人类直接 `MI-LOOP-RESUME` 或祈使的 continue/resume/继续/恢复 → `mi_loop resume` 重新武装并恢复；不需要手动选模型或执行步骤，不扩大预算 |
| 授权 | 模型/权限不可用造成的暂停仍需实际授权或配置；不接受任意 shell/OS"证明" |
| root | 只管批准、status/progress、stop、恢复触发和报告；不手动操作自动阶段 |
| 兼容 | 新部署默认 `autoAdvance=true`；`autoAdvance=false` 恢复手动顺序，仅用于兼容测试 |

**进度投影**：在控制面 `records/single-loop/<root-session-id>/state.json` 旁边，每个 root 命名空间有
`progress.json`（索引 + 当前轮）、`progress.md`（人类表格）和 `progress-rounds/<phase>-rNNNN.json`（每轮一份）。
记录成功的 `write`/`edit` 及调用后的 hash（失败调用从不称为 modified）、分支的 base/commit/code object/changed files/result、
profile、wiki 回执、提案、证据和冠军决定；旧轮记录全部保留。shell 修改只能经 git 和冻结快照看到，不是每次中间修改。
投影是视图，不是证据，也不改 goal、预算或裁决。

## 4. kernel-wiki 优先：嵌入点

两种接口：

- **`mi_wiki`**（`search` / `get_page` / `bottleneck`）：本地 canonical kernel-wiki 检索工具，注入固定的架构，按执行者、按轮次记录**回执**。严格轮次内拒绝跨架构访问。轮次要求只认这些回执。
- **`kernel-wiki` skill 和脚本、rocprof-report**：采集规划和 capture 分析的方法，只用固定的架构。加载 skill、读 wiki 文件或在 shell 里跑脚本**不产生**严格回执。

| 时机 / 执行者 | 接口与命令 | 产出 |
|---|---|---|
| Intake（不变） | skill：`query.py … --arch <arch>`、`get_page.py <id>` | 带页面 ID 和置信度的硬件事实 |
| 每轮 WIKI_ANALYSIS（当轮 optimizer 本人；前一个 optimizer 的回执不算） | `mi_wiki bottleneck`（按 profile 显示的症状）、`mi_wiki get_page`（同架构硬件/瓶颈分析页）、`mi_wiki search`（已有优化方案） | `mi_loop analyze` 的前提；候选方案族**优先来自 wiki 的瓶颈与优化手段**（附实测效果和结论） |
| 采计数器前 | skill：`--emit-pmc <bottleneck>`、`pmc_plan.py`、`--check-avail` | 经过验证的 pass 分组，不编造计数器 |
| capture 后 | skill：`capture_check.py`，然后 rocprof-report `analyze_run.py` | 按 wiki 公式和结论给出的瓶颈证据 |
| 新 worker 首次改代码前 | 自己的 `mi_wiki get_page` + `search`（optimizer 的回执不算它的） | `result.json` 的 `wiki_basis` 字段 |
| 验证者记录证据前 | `mi_wiki get_page`（同架构测量资料；gfx950 另加 `mi355-profiling`） | 测量方法的依据 |
| 测量后 | 与该优化手段的记录效果对比 | 机制裁决；不一致时写进 `wiki-feedback.md`（走改进循环），不改 wiki |

**外部搜索**：执行者完成自己当前轮的 wiki 要求之前一律拒绝；之后也只针对 `analyze` 登记过的缺口（缺什么、已查过的页面和检索词）。外部事实标注来源和范围。未知的硬件事实不得用其他架构的数据填补。

插件对主循环及其所有子代理的 kernel-wiki 查询计数（`skill kernel-wiki/rocprof-report`、`scripts/*.py`、读取 wiki 页面），并在上下文里显示；查询次数为 0 时给出 WARNING。这个计数只用于未初始化的旧模式；严格轮次只显示个人当前回执，不以总次数代替。

## 5. 并行模型

| 层次 | 机制 | 并行什么 | 控制 |
|---|---|---|---|
| ① | 一轮内的批量工具调用 | I/O、编译、ASM、wiki 查询 | harness 并行执行 |
| ② | 后台作业 | 长时间编译、GPU 排队 | 作业通知 |
| ③ | 变体扫描脚本 | 族内参数变体 | GPU 资源权威排队 |
| ④ | worker ×K（optimizer 的子代理，深度 2） | 跨方案族的候选 | `mi_worker`、活跃上限（`maxActiveWorkers`，默认 6）、每个分支只允许一个 worker；不能再启动子代理 |
| ⑤ | 验证子代理（root 的子代理，深度 1，由宿主控制器启动） | 交接之后的 gate、计时和候选 profile | 一个资源权威；rocprof/ATT 节点独占。轮换模式下验证在交接后进行，不与当轮设计重叠 |

**信号处理**：worker 完成时，DSH 向它的父代理（当轮 optimizer）投递一条完成通知；optimizer 完成或交接时，通知投递给 root。父代理正在工作时，通知进入 next-step 队列，在下一个 step 边界**整批交付**；父代理空闲时，通知会唤醒它开启新的 turn。收件箱是持久化的。多个 worker 同时完成时，optimizer 会在同一步里看到这些结果，并在一批工具调用里分别处理。optimizer/验证者完成、本轮 agent 拥有的作业结束和工具/文件结果同时触发插件的串行宿主控制器（第 3d 节），由它推进验证、settle 和下一轮；root 不轮询，也不逐步"继续"。

**压缩之后**：分支状态存在 `registry.json` 和每个分支的 `result.json` 里。插件每一步根据这两者以及 worker 的实际状态，重新生成 **Branches** 表，作为必需上下文，压缩后重新注入：

```
Branches: 2 active / cap 6, 4 free slot(s); 1 need your decision (c4).
- c4 [FROZEN] base 1a2b3c4d …/worktrees/mi/c4 — split-k=2 fills 256 CUs → decide
- c3 [running] base 1a2b3c4d …/worktrees/mi/c3
- c5 [starting] base 1a2b3c4d …/worktrees/mi/c5
- c2 [rejected] base 0f9e8d7c …/worktrees/mi/c2
```

**状态**：prepared → starting → running → FROZEN / BLOCKED / FAILED / ABANDONED（需要决策），或者 IDLE-NO-RESULT、RESULT-INVALID（也需要决策）→ 决策（sent-to-verifier / kept / rejected / killed / merged / superseded / retry）。决策是幂等的：只有结果文件更新后，同一分支才会再次出现在待决策里；retry 会归档旧结果。

## 6. 冲突处理

| 冲突 | 处理 |
|---|---|
| 写冲突 | 从结构上避免：每个 worker 一个 worktree，写入范围由插件强制（包括 optimizer 之下的嵌套 worker）；optimizer 只写本轮记录，目标、checkpoints 和 ledger 等共享记录只有 root 和插件宿主控制器（经 `mi_loop`）写；进度投影只由插件写 |
| GPU 资源 | 一个资源权威；共享节点上每条触碰 GPU 的顶层命令都经 `gpu-lock`（先加载 `gpu-lock` skill）；拿不到预留就等待或返回 BLOCKED |
| 结论矛盾 | 不按 worker 的自述裁决，也不问人；在同一 baseline 上做一个能区分两种解释的实验，参照 wiki 的确认/否定条件；收益只认验证者的计时 |
| 组合两个胜者 | 视为新候选：写新的 D1–D3、派新 worker、重新冻结和验证 |
| baseline 过期 | 每个结果绑定 `base_commit`，晋级前在当前最佳 baseline 上重新测量 |

## 7. 独立性与人类关口（不变）

- **实现不自证**：root、optimizer 和所有 worker 都不能访问 `records/sealed/`（插件拦截文件工具和明文写出该路径的 shell 命令）。gate 和正式计时由每轮全新的验证子代理完成，其实际模型与当轮 optimizer 不同；当前或已退役的 optimizer 不能当验证者；正确性与测量分开签署。
- **intake 门**：只认人类本人的消息；`MI-G0G1-REVOKED` 会重新关门。模型表随 G0/G1 一起批准；改模型表（`configure_models`）需要重新批准。
- **人类关口**：G0/G1（含模型表）、精确的 G5、语料接纳、阶段二入口、G7。轮次之间没有人类表决，也不问下一轮用哪个模型（第 3b、3c 节）。
- **GPU**：同一张卡上串行；rocprof、ATT 和多卡测试节点独占；不改全局状态。共享节点上用 `gpu-lock`：前台运行、只在叶子命令加一次锁、编译和解析时不持锁。

## 7b. 阶段二：aiter + ATOM 集成（同一个主循环）

参照 ROCm/aiter#6689（kernel、框架、profile、测试）和 ROCm/ATOM#2643（显式开启的调用点、golden adapter、模型测试）。

| 部分 | 内容 |
|---|---|
| 入口 | 精确的 G5 原型，加上人类本人的 `MI-PHASE2-APPROVED: <G5 revision> aiter:<branch> atom:<branch> <scope>`。在此之前，插件把配置的集成仓库（`integrationRepos`）设为只读，`mi_worker` 也不能在其中建分支；`MI-PHASE2-REVOKED` 会重新关门。先写好 `records/integration-brief.md`：原型身份、golden 版本、已覆盖和未覆盖的合法域、包线及验证方式、回退策略、目标 bucket |
| aiter 交付 | kernel 源码和 op；注册/dispatch（profile 的精确行和规则由扫描脚本产生，每一行都对照 golden）；默认关闭，未覆盖的调用回退原生并带原因；CPU 测试（契约、匹配、ABI/签名漂移）；GPU 测试经 aiter API 跑阶段一 golden（全元素比较、冻结容差，加缓存和副输出检查）；ISA 审计；与原生 golden 同进程同窗口的正式计时；已知限制；一个 PR 只含一个后端 |
| ATOM 交付 | 显式开启的配置或 CLI（关闭时什么都不导入）；调用点替换；各 rank 一致的决策；准备 bucket 时检查布局；每次回退都带原因；**复刻引擎真实路径的 golden adapter**（包括 pad-M、staging、cache 布局）；跨仓库的契约和漂移测试；seeded 小模型冒烟（eager 和 CUDA graph）；ATOM 精度套件；如有错误协议，还要做故障测试 |
| **经 ATOM 调用路径对齐 golden（G6 核心，由验证者裁决）** | ① **回放**：阶段一的全部 golden 用例都经 ATOM 的真实调用点执行（公开用例由主循环跑，隐藏集由验证者跑），比较器和容差相同，阶段一逐字节一致的地方这里也要逐字节一致。② **采集**：运行 ATOM（冒烟模型和代表性的服务配置），用采集 hook 记录每次融合调用的签名，按调用类建立覆盖矩阵；未覆盖的调用类要么由验证者扩充 golden（新版本），要么让调用点回退原生并带原因；覆盖范围的声明不能超出"采集到的 ∩ golden"。③ **双向**：融合与原生在相同输入上结果一致，每一种回退原因都要实际触发过。④ **端到端**：精度、CUDA graph、全支持面回归、相对原生的端到端计时；阶段一的 PASS 不继承 |
| 执行方式 | 按组件派 worker（aiter kernel 和注册、ATOM 调用点、golden adapter 和采集 hook、profile 扫描脚本），每个 worker 在对应仓库的 worktree 里工作；跨仓库接口记录 `records/integration/contract.md` 只由主循环写；Class A/B/C 按实测影响分级（C 回到阶段一并需要新的 G5）；三重预算；Reviewer 做 G6；**G7 必须有人类消息**才能 push 或开 PR（插件不拦截 git push，这一条只靠规则） |
## 8. 强制程度一览

| 规则 | 强制方 |
|---|---|
| intake 门、不允许常驻 teammate | 插件（工具拒绝） |
| 阶段二之前集成仓库只读 | 插件（`write`/`edit` 和 `mi_worker`；需配置 `integrationRepos`）；shell 写入和 git push 靠规则 |
| 主循环和 worker 不碰 `records/sealed/` | 插件（文件工具 + 明文路径的 shell 命令）；绕路访问靠规则 |
| worker 只写自己的 worktree 和 records | 插件（`write`/`edit`）；shell 写入靠规则 |
| 一个分支一个 worker、活跃上限、决策幂等 | 插件 |
| 压缩后保留分支表和 wiki 计数 | 插件（必需上下文） |
| kernel-wiki 优先 | 非严格：提醒、计数和记录表。严格轮次：`analyze` 需要主循环当前轮的同架构 `mi_wiki` 回执，worker 改代码前、验证者记录证据前需要自己的回执（插件，离线测试通过） |
| 跨架构 wiki 访问、未登记缺口的外部搜索 | 插件（`mi_wiki` 拒绝、外部搜索拒绝；实现中）；shell 绕路靠规则 |
| 目标/spec/golden/基线固定、只采信独立证据、自动下一轮、全部目标才 MET | 插件（`mi_loop`，实现中） |
| 运行期间拒绝例行提问；`stop` 只接受四种原因 | 插件（实现中） |
| 模型表：至少两个不同实际身份、相邻轮不同、路由在会话允许列表内、验证者身份 ≠ 当轮 optimizer、退役 optimizer 不能续用或验证、不可用时暂停而非静默回退 | 插件（`mi_loop` 轮换部分，由 Lead 实现；离线测试前按规则执行）。实际模型身份的解析依赖 intake 声明和 provider 元数据，插件无法证明两个别名背后是不是同一个模型 |
| optimizer 收齐 worker/作业后才交接、交接后停止 | 插件（交接等待 owned 子代理/作业，之后自动结束 turn）+ prompt 规则 |
| 运行时 goal 绑定固定 objective、冲突不替换、暂停/解除武装不静默重新武装、边界处解除武装、不自动完成 | 插件（`loop-automation.mjs`，CPU/DSH 服务测试；未经 GPU 端到端验证） |
| 验证者由控制器启动/登记、只接纳其对精确冻结 binary 的证据、sealed manifest 被拒、同轮有界协议修复、`protocol-incomplete` 只在原预算内前进 | 插件（同上）。不能证明验证者真的上过 GPU；依赖证据文件和 gpu-lock 规则 |
| `resume` 只在人类直接恢复请求后、不扩大预算 | 插件（检查最新人类消息文本） |
| 逐轮进度投影（write/edit hash、分支、证据、决定，旧轮保留） | 插件（`round-progress.mjs`）；shell 修改只经 git/冻结快照可见 |
| 交接简报只带原始证据指针，不把旧结论当指令 | 插件生成简报 + prompt 规则 |
| 参考代码只为本轮问题而读 | prompt 规则 |
| D1–D3 自检、证据范围、结论冲突规则 | prompt 规则 |
| GPU 预留 | 规则 + `gpu-lock`（协作式，不是强制；还没有逐卡调度器） |

## 9. 已知限制与后续

- **查询计数重启后清零**：wiki 查询计数只存在内存里，持久记录是 `wiki-basis.md`。
- **gate/计时还没有专门工具**：`gate_run`、`time_run` 这类 harness 工具尚未实现，暂由验证子代理承担。
- **没有按卡发放 GPU 预留的工具**，多个 worker 同时上卡只能靠规则约束。
- **worker 返回格式只在落盘时校验**：`result.json` 的格式由插件在读取时检查，插件没有用 `outputSchema` 约束 worker 的最终回复。
- **评估**：按提案的方法，用约 10 个端到端任务、每个跑 2 次以上，对比单循环与多角色的 token、迭代时间、质量和规则违反情况。
- **逐轮模型轮换是用户授权的临时设计、未接纳**：`configure_models`、`start_optimizer`、交接等 action 及字段由 Lead 实现和对齐；没有 GPU 验证，也没有与单模型运行的对照数据，不声称轮换带来改进。轮换让验证在交接之后进行，失去了"验证与下一批设计重叠"的并行；FAIL 的修复要到下一轮的 optimizer。评估方法见提案 [round-optimizer-model-rotation.md](../improvements/proposals/round-optimizer-model-rotation.md)。
- **宿主自动推进是临时实现、未接纳**（2026-10-31）：只有 CPU/真实 DSH 服务测试，没有在 GPU 上跑过完整的自动轮次。控制器只能检查证据的身份和调用者，不能检查测量本身是否真实；协议修复次数（默认 2）是部署默认值，不是经过评估的数值。`autoAdvance=false` 仅保留给兼容测试。
- **固定轮次是临时实现、未接纳**：`mi_loop` / `mi_wiki` 由 Lead 实现中，没有在 GPU 上跑过完整的一轮；本文和 prompt 只描述语义，字段名以插件文档为准。评估方法见提案 [fixed-round-wiki-grounded-loop.md](../improvements/proposals/fixed-round-wiki-grounded-loop.md)。
