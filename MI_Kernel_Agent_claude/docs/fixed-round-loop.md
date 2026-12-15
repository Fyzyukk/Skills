# 固定轮次 single loop：启用与工具协议（2026-10-30，试行）

本版针对目标漂移、无限 reference 研究、逐轮询问和长期遗忘 kernel-wiki。
暂未正式接纳；测试是 CPU/真实 DSH 服务测试，不是 GPU 性能验证。

入口：[启动 prompt](../prompts/kernel-loop-single.md)；[完整框架](single-loop-framework.md)；
[插件 README](../dsh_plugin/README.md)；[改进提案](../improvements/proposals/fixed-round-wiki-grounded-loop.md)。
不用 DSH 插件（Claude Code、Codex 等，经 `loop-cli` 读写同一 state.json）：[可移植模式](../agent/loop/single-loop-portable.md)。

## 1. 两个层次，不再增加角色或 DAG

- `MI-SINGLE-LOOP`：启用已有单循环、worktree/worker 分支功能。
- `mi_loop init`：在已有功能 kernel 通过独立 golden 检查后，固定实际优化目标和预算，启用严格轮次；
  没有功能 kernel 时在 G0/G1 之后直接带 `bootstrap` init，由 round 0 建立功能 kernel 和基线（§3f）。
- 运行时 goal（DSH GoalService）：**由 `mi_loop init` 自动创建或绑定**，objective 与固定目标逐字相同，
  在 UI 中可见；root 不再手动 `create_goal`。它只提供续跑，不是验收工具。
- **宿主自动推进**（2026-10-31 增补三，用户反馈"没有 goal、没有逐轮状态、不会自动前进"后的临时实现，
  未接纳，未经 GPU 验证）：插件的 `loop-automation.mjs` 是事件驱动的串行宿主控制器，
  `round-progress.mjs` 写逐轮进度投影（§4）。见 §3d。
- **模型表**（2026-10-30 增补二，用户授权，未接纳）：init 同时固定已批准的模型表；
  根会话变成轻量 root controller，每轮的 PROFILE → WIKI_ANALYSIS → IMPLEMENT 由一个
  全新的 optimizer 子代理在与上一轮不同的实际模型上执行（§3c）。新运行默认如此；
  没有模型表的旧运行（rotation-off）和现有测试只作部署兼容。

固定循环（括号内为执行者）：

```text
PROFILE（optimizer_r：当前功能 kernel / champion）
  → WIKI_ANALYSIS（optimizer_r 本人的同架构硬件/瓶颈页 + 已有优化参考检索 + 两个额外方向）
  → IMPLEMENT（optimizer_r：建议 → 可并行 worker 实现 → 冻结 → 收齐 → 交接 → 停止）
  → VERIFY（宿主控制器启动并登记的全新验证者，模型 ≠ optimizer_r 及写入路由：独立正确性、计时及 profile，
            每个候选都 record_evidence）
  → settle（宿主控制器，只采信已接纳的精确 binary 证据）
       ├─ 全部 bucket 达标：MET → 解除 goal 武装 → Reviewer → 人类验收（G5/G7 从不自动）
       ├─ 未达标且预算有效：自动启动 optimizer_{r+1}（新 agent、不同模型）/ PROFILE
       └─ 预算、安全或权限边界（含已批准模型不可用）：暂停、解除 goal 武装并显示边界
```

图中 VERIFY 与 settle 不再由 root 手动执行；root 只管批准、状态/进度查询、停止、恢复触发和报告（§3d）。

平台期在循环内部重审分解、kernel 边界、活跃缓冲和重算/存储；不是问人或停机的理由。
编译错误、候选失败、正常的 no-gain 由当轮 optimizer（或下一轮 optimizer，见 §3c）处理。

## 2. 在其他会话中启用

1. 重启现有 DSH Web 进程，让新插件代码加载；不需要新开 Web server。
2. 人类发送带 `MI-SINGLE-LOOP` 的启动 prompt。新 kernel 任务保留 `MI-INTAKE`，先完成一次 G0/G1；intake 里提出模型表，人类在 G0/G1 中一并确认（只此一次）。
3. 已批准的运行沿用其准确语义、golden、硬件、路由和预算；只有实质变更才重新批准，不逐轮询问。改模型表属于实质变更。
4. G0/G1 之后 root 调用 `mi_loop init`（含模型表，可选 `max_goal_rounds`）：已有经独立验证的功能 kernel 时带其身份；
   否则带 `bootstrap`（§3f），**不要**先由 root 手工完成 G2。init 自动创建或绑定
   objective 完全相同的 DSH 运行时 goal，并通过 DSH 服务直接启动第一个 fresh optimizer（不是只返回建议）。
   仅标记而不 init 的管理/旧测试会话保持旧行为。
5. 之后 root 不再逐步"继续"，也不手动 `create_goal` / `register_verifier` / `settle`；宿主控制器自动推进（§3d）。
   root 用 `mi_loop status` / `mi_loop progress` 查看，必要时 `stop` 或触发恢复。
6. 旧的已初始化运行要启用轮换：人类重新批准绑定新模型表版本的 G0/G1 → `mi_loop configure_models`（随后自动推进；start_optimizer 仅作恢复触发）（§3c）。
7. 新部署默认 `autoAdvance=true`。`autoAdvance=false` 只用于手动兼容测试，恢复旧的 root 手动顺序。

参数中的硬件、数值目标和预算必须来自已批准 run config；以下数值只是格式示例，不是推荐阈值。

```json
{
  "action": "init",
  "data": {
    "objective": "优化已批准的 kernel，并交付验证证据及授权后的集成",
    "target_gfx": "gfx950",
    "spec_revision": "<spec hash>",
    "golden_revision": "<golden hash>",
    "functional_kernel": {
      "id": "functional-v1",
      "commit": "<commit>",
      "code_object_sha256": "<binary hash>"
    },
    "targets": [
      {"bucket": "small", "baseline_ns": 10000, "max_ns": 8000},
      {"bucket": "large", "baseline_ns": 100000, "max_ns": 80000}
    ],
    "max_rounds": 20,
    "max_wall_seconds": 7200,
    "architecture_review_after": 3,
    "min_improvement_fraction": 0.01,
    "reference_source_roots": ["<absolute reference-only source directory>"],
    "reference_read_limit": 4,
    "measurement_protocol": {
      "harness": "aiter.test_common.perftest",
      "testGraph": true,
      "aiter_commit": "<pinned aiter commit>",
      "num_iters": 101,
      "num_warmup": 2,
      "num_rotate_args": 0
    },
    "optimizer_models": [
      {"provider": "<pA>", "model": "<mA>", "model_identity": "<resolved identity A>", "reasoning_effort": "<eA>"},
      {"provider": "<pB>", "model": "<mB>", "model_identity": "<resolved identity B>", "reasoning_effort": "<eB>"}
    ],
    "verification_models": [{"provider":"<pV>","model":"<mV>","model_identity":"<resolved verifier identity>"}]
  }
}
```

**bootstrap 变体**（没有功能 kernel，§3f）：去掉 `functional_kernel` / `functional_latency_ns`，其余同上：

```json
{
  "bootstrap": {"max_attempts": 3},
  "native_baseline": {"id": "<native op>", "commit": "<aiter commit>", "code_object_sha256": "<hash>"},
  "targets": [
    {"bucket": "small", "max_ns": 8000},
    {"bucket": "large", "max_ns": 80000}
  ]
}
```

`bootstrap: true` 等同 `{"max_attempts": 3}`；`baseline_ns` 可省略（round 0 实测），`max_ns` 必填；`native_baseline` 可选。
同时给 `bootstrap` 和 `functional_kernel`/`functional_latency_ns` 会被拒绝。

可选 `"max_goal_rounds": <n>` 是 DSH 运行时 goal 的续跑上限（continuation cap），不是 kernel 的 `max_rounds`，
也不扩大 `max_rounds`、墙钟或任何其他已批准预算；数值同样来自已批准 run config。

以上 optimizer_models / verification_models 是实际参数。root_model、成本、去向及模型表版本在 intake/run config 中确认，不是 init 的额外必填字段。verification_models 不提供时取优化模型池，验证时仍须与本轮优化/写入模型不同。

如果功能 kernel 和原生 aiter/ATOM 基线不同，另提供 `native_baseline`（同样的 identity 格式）以及
`functional_latency_ns`（bucket → ns）。不提供时，表示功能 kernel 就是该比较基线。
`baseline_ns` 始终是原生比较值；`max_ns` 是固定验收条件；golden/oracle 不随冠军晋升而变化。
`min_improvement_fraction` 来自获批计时协议的噪声判据，不用论文的阈值代替。

**性能评估基础（2026-11-02，写入 intake）**：所有用于排序的性能数字（候选、冠军、原生基线）都来自
`aiter.test_common.perftest(testGraph=True)`（或同路径的 `run_perftest`）。`init` 的 `measurement_protocol` 固定 aiter commit 和
`num_iters` / `num_warmup` / `num_rotate_args` / `profile_warm_iters`，之后不得按候选调参；其他计时循环、裸 event、墙钟或
rocprof/PMC/ATT/SPM 都只用于诊断，不排序。固定后：

- 状态上下文向所有参与方显示该基础；optimizer 的 bring-up 计时用同一 harness，验证者的运行才排序。
- 验证者 `record_evidence` 报 VALID 时必须附 `measurement_log`（harness 原始输出，插件记 hash）；FAIL/INVALID 不需要。`latency_ns` = harness avg（us）× 1000。
- 被计时的调用必须能被 HIP graph 捕获；不能捕获就如实报告，不换别的方式计时。
- 度量范围：从源码读到的行为是对 graph replay 做 torch profiler，按迭代累加**设备 kernel 时间**（丢弃 warm 迭代，`num_iters`>30 时剔除 IQR 离群值）。
  因此**不含 kernel 间空闲间隙、launch 延迟和主机时间**；靠融合消除间隙的收益只通过 kernel 时间体现。每个数字都要带这条范围说明；
  若间隙/端到端对目标重要，另加明确标注的补充测量（graph replay 墙钟）用于诊断，不替代基础。
- 不提供 `measurement_protocol` 的旧部署行为不变；新运行应当在 intake 中确认它。


## 3. 每轮工具调用

| 工具/action | 调用方 | 要求与效果 |
|---|---|---|
| `mi_loop init` | root | 固定目标、预算和模型表；在 G0/G1 + G2 之后自动创建或绑定 objective 完全相同的 DSH 运行时 goal（可选 `max_goal_rounds` 为续跑上限）；与无关 goal 冲突时报错并暂停（不静默替换）；人类暂停或被解除武装的 goal 不被静默重新武装；然后直接启动第 1 轮 fresh optimizer，返回实际 agent id、解析后的模型和 goal。带 `bootstrap: true \| {max_attempts}`（默认 3）时代替 `functional_kernel`/`functional_latency_ns`，只需 G0/G1，启动 round 0 optimizer（§3f）。可选 `estimate_policy: "required"（默认）\|"optional"`（§3g） |
| `mi_loop configure_models` | root | 仅用于迁移旧的已初始化运行或在批准后增减模型；需要人类重新给出绑定新模型表版本的 G0/G1；保留目标、golden、基线、轮次、冠军和预算 |
| `mi_loop start_optimizer` | root | 自动模式下只是**恢复触发**：请宿主控制器重新评估（goal 必须已武装），不绕过控制器；`autoAdvance=false` 时显式启动当前指派。总是新 agent，模型身份 ≠ 上一轮，agent id 每次不同 |
| `mi_loop handoff` | optimizer | `data={candidate_ids,summary,candidates?:[{id,kernel:{id,commit,code_object_sha256},worktree,artifacts?,codegen\|codegen_unavailable}],manifest_path?}`。candidate_ids 只能是本轮未 drop 的 proposals；每个冻结候选（内联/manifest/result.json）带 `codegen` 或 `codegen_unavailable`（§3g；round 0 可省略）；`no_implementable_route` 的轮次拒绝 handoff。每个候选必须以精确镜像交给验证者：内联 `candidates`、**公开**的 manifest（不能在 `records/sealed/` 下）或 worker 的 `FROZEN` result.json；proposal id/origin、D2 预测指针放在 manifest 或 summary。等待 optimizer 自己的子代理/作业结束后自动结束其 turn；之后 optimizer 退役。round 0：`candidate_ids:['functional-v0']` 加其精确 `candidates` |
| `mi_loop profile` | optimizer | `data={kernel,status,path,fallback?}`；status 为 observed/unavailable；绑定本地产物 hash 与当前 champion。不可用必须有报告及明确的有界 fallback，不可编造 ATT/PMC |
| `mi_wiki` | 所有参与方 | mode=search/get_page/bottleneck，purpose=analysis/reference/implementation/measurement；读取本地 canonical corpus，自动注入固定 arch。不执行程序、不联网、不动 GPU |
| `mi_loop analyze` | optimizer | `data={summary,proposals:[{id,origin?,mechanism,expected_effect,falsifier,wiki_ids,estimate\|estimate_unavailable,crossover?}],profile_directions:[两个额外方向，见3b，可带 estimate],structure_review?,external_gap?,reference_question?,no_implementable_route?}`；estimate 规则见 §3g；必须有本轮本人同架构分析页及优化参考检索。无方案但有具体 external_gap 时保持 WIKI_ANALYSIS，不跳到实现 |
| `mi_worker` + `subagent` | optimizer | 只派本轮 proposals 中的方向。每个方向一个隔离 worktree；在同一消息启动多个 fresh worker，作为 optimizer 自己的子代理（深度 2，不能再嵌套）。准备 worktree 的目录切换被串行化，实际探索并行 |
| `mi_loop register_verifier` | 宿主控制器（`autoAdvance=false` 时 root） | 自动模式下 root 调用被拒：控制器自己启动并登记验证者。要求：live、每轮全新、非作者的 root 直接子代理，实际模型 ≠ 当轮 optimizer 及本轮写入路由；当前或已退役的 optimizer 不能登记。验证者 cwd 留在任务根，不放到 worker worktree |
| `mi_loop record_evidence` | 已登记验证者 | round/spec/golden/kernel identity，correctness=PASS/FAIL/INCONCLUSIVE，measurement=VALID/INVALID/NOT_RUN，mechanism=confirmed/refuted/inconclusive，latency_ns，evidence_path，profile_path 或具体 profile_unavailable 理由（round 0 profile 可选）。round 0 且固定了 `native_baseline` 时，VALID 还必须带 `native_latency_ns`（bucket → ns，同一 harness 实测）。失败不能有有效排名计时。VALID 还须带 `fair_comparison` 与 `bound_check`（§3g；INVALID/FAIL/NOT_RUN 不需要）；drop 的 proposal 不能有证据。自动模式下只接纳本轮控制器验证者对**精确冻结 binary**（id、commit、code-object hash）的证据；聊天结论或只写报告文件不算 |
| `mi_loop settle` | 宿主控制器（`autoAdvance=false` 时 root） | 只消费已接纳的独立证据；`no_implementable_route` 的轮次无证据也可结算，记 `no-implementable-route`（no-gain，消耗一轮）。所有目标满足才 MET；否则保持/晋升冠军并自动 round+1，启动下一个模型不同的 optimizer（PROFILE）。失败或无效测量不被当成机制负例。自动模式下 root 调用只是请控制器重新评估（恢复触发），不手动结算 |
| `mi_branch` | optimizer | 处理 worker 状态，不代替验收证据 |
| `mi_loop status` | 所有人 | 返回固定目标、架构、轮次、阶段、冠军、模型分配、待处理证据和下一步；自动模式下另含运行时 goal、控制器状态和进度索引 |
| `mi_loop progress` | 所有人 | 返回运行时 goal（id/phase/activation/已用轮数/上限）、控制器状态（含修复计数、等待中的作业）、进度文件路径和逐轮索引（§4） |
| `mi_loop resume` | root，仅在人类直接请求之后 | 只有最新的人类消息是 `MI-LOOP-RESUME` 或祈使的 continue/resume/继续/恢复 时才接受（插件收到这类人类消息时也会自己恢复）。重新武装绑定的 goal 并恢复推进；不扩大预算或 `max_goal_rounds`，不重置轮次、冠军或墙钟；预算已耗尽时拒绝 |
| `mi_loop stop` | root | permission/safety/budget/human_pause + concrete detail；no-gain 不是理由；已批准模型不可用是 permission，写明路由、错误和解除条件（自动模式下控制器自己会以 permission 暂停） |

示例检索：

```json
{"mode":"search","purpose":"reference","query":"LDS bank conflict optimization","limit":5}
{"mode":"get_page","purpose":"analysis","page_id":"mi350-arch-lds"}
{"mode":"bottleneck","purpose":"analysis","query":"pipeline-stalls"}
```

- 当轮 optimizer：profile **之后**重新读 analysis 页并搜索 reference，再提交建议；前一个 optimizer 的回执不算。
- 每个 worker：自己读 implementation 页并搜索 reference；父代理的回执不算自己的。
- 验证者：自己读 measurement 页，才能提交证据。
- 采集前：当轮 optimizer 读本轮同架构 measurement 规则；采集后 analysis 重新检索。离线解析不需要假装成 GPU 采集。
- 只加载 skill、读别人的摘要或在命令里出现脚本名都不产生严格回执。
- common 是补充方法，不代替目标硬件页。
- search 无命中会记录检索范围，不表示全世界没有优化方法。

## 3b. wiki 方法之外的两个额外方向（2026-10-30）

进入 IMPLEMENT_VERIFY 前，每轮必须提供 `profile_directions`，恰好两个方向。
这不是把已有 wiki 方案换个名字，也不是同一方案的两组 tile/unroll 参数。
应从本轮 profile 的流量、等待、边界空泡、资源压力和工作分解里独立推导。
硬件常数、指令与资源约束仍取自本轮本人实际阅读的同架构 wiki 页面。

每个方向包含：

```text
id
mechanism_family          两个方向属于不同机制家族
mechanism                 具体变换
profile_observation       本轮观察 / 明确的诊断缺口
expected_effect           预期 ASM、PMC、未插桩时间信号
falsifier                 哪个结果会否定这个方向
resource_tradeoff         VGPR/LDS/同步/流量等代价
difference_from_wiki     与 wiki 方案的区别，不声称全球首创
wiki_ids                  本人本轮的实际硬件依据
status                    proposed / needs-diagnosis
diagnostic_next           needs-diagnosis 时的最小补充采集或实验
```

插件自动写入当前 `profile_anchor`（path/hash/kernel/status）。只有实际 profile 可用时才把额外方向标为 proposed；
不可用或观察不足时明确标 needs-diagnosis，不能虚构瓶颈或收益，也不能直接派作实现。

当轮 optimizer 排序 **wiki 候选 + 两个额外方向**，`proposals` 只包含本轮预算允许实施的 shortlist。
选中的额外方向用其同一 id、origin=profile；wiki 方案用 origin=wiki。
不强制额外方向全部实现、不扩预算、不询问用户选择；允许有依据的不同方向并行探索。
状态/恢复上下文保留两个方向的 id、机制家族和状态，详情在本轮 analysis 中。

## 3c. 逐轮 optimizer 模型轮换（2026-10-30，用户授权，未接纳）

**分工。**

- root controller（深度 0）：intake、人类关口、init（自动绑定运行时 goal 并启动第一个 optimizer）、
  状态/进度查询、stop、恢复触发、Reviewer 和报告。不做 profile、分析、实现、验证或 settle，
  也不手动操作已自动化的阶段（2026-10-31 起由宿主控制器负责，§3d）。
- optimizer（深度 1）：每轮一个**新的、全新上下文**的子代理（`subagent`，不 fork、不复制上下文），
  完成本轮 PROFILE → 同架构 wiki 与优化方案检索 → 两个额外方向 → 实现。
  可调用 `mi_loop profile/analyze`、`mi_worker`、`mi_branch`，worker 是它自己的子代理（深度 2，
  各自 worktree，插件对嵌套 worker 同样执行写入范围）。默认 `maxDepth` 2 下不能再往下嵌套。
- optimizer 收齐所有 worker 和后台作业后交接冻结清单并停止；宿主控制器启动的独立验证者跑 gate、计时和 profile
  并 record_evidence；控制器 settle 做决定。

**模型表（intake 时人类确认一次）。**

- `optimizer_models` 至少两项 `{provider, model, model_identity?, reasoning_effort?}`。
  每项写明解析出的实际模型身份及来源、顺序、成本/数据去向和回退。
- 同一实际模型的不同端点、别名、provider 或推理强度只算一个身份；无法解析的身份是 unknown，
  不算"不同"。
- root 自己的模型单独列出，不占 optimizer 槽位。
- 所有路由必须在会话子代理允许列表内；插件从不放宽它。
- 默认顺序 A→B→A→B…，每轮一个新会话；批准更多模型时按批准的循环。相邻两轮实际模型永不相同。
- 验证路由是固定的已批准池。每轮验证者是**新的、非作者**的 agent，实际模型 ≠ 当轮 optimizer
  （及其他编写了被验证候选的路由；worker 默认继承 optimizer 路由）。
  不强制第三个模型：A、B 两个模型可以交替担任 optimizer 和验证者，但同一个 agent 永远不能自证。

**交接简报与轮换日志。** 每轮 optimizer 只拿到：

- 不变的目标；
- arch、spec、golden（仅公开用例）、原生基线、冠军和最新 profile 的路径；
- 剩余预算；
- 负例及其重试条件；
- 前几轮原始证据的指针（验证者证据、profile、analyze 记录、checkpoints 行）。

旧结论只是待用当前 profile 复核的数据，不作为指令。轮换日志按轮记录 optimizer 和验证者的
agent id 与实际模型、启动、交接和结果。

**退役与恢复。**

- 交接后的 optimizer 退役：不能继续下一轮，不能当验证者或 Reviewer。唯一例外是控制器在**同一轮**发出的有界协议修复消息（§3d）。
- 自动模式下 `start_optimizer` 只是恢复触发；新 agent 总是由控制器启动。
- 未交接就结束、协议修复也用尽的 optimizer 退役，其分支和文件只作为原始指针留给下一个。

**不可用与回退。** 指派路由缺失、被拒、不在允许列表内或失败，且没有已批准的同一实际模型回退时，
控制器以 permission 暂停（root 也可以 `stop`），写明具体的权限/配置条件并解除 goal 武装；
不静默退回同一模型，不重置轮次、冠军或预算，不用任意 shell/OS 手段绕过。

**FAIL。** 验证在交接之后进行，FAIL 的公开复现信息作为原始证据指针交给下一轮 optimizer，
在 correctness-debug 预算内修复。冻结前对公开 golden 做 bring-up，减少这种跨轮修复。

**提问。** 模型表只在 intake 确认一次；之后不逐轮询问模型。轮换不承诺改进，也不是 GPU 验证。

## 3d. 宿主自动推进（2026-10-31，用户反馈后的临时实现，未接纳，未经 GPU 验证）

**动机**：用户报告旧版没有 goal、没有逐轮状态、不会自动前进——root 必须手动 `create_goal`、
`register_verifier`、`settle`，并在每一步"继续"。现在由插件的串行宿主控制器（`loop-automation.mjs`）推进。

**触发与串行。** 工具/文件结果、optimizer 和验证者完成、本轮各 agent 拥有的作业结束、goal 状态变化及人类消息
都只是"请求重新评估"；每个 root 一个控制器，同一时刻只执行一步，不并发推进。控制器依次：

1. **冻结/交接**：等待本轮 agent 拥有的作业全部结束；把 handoff 解析成精确的冻结候选
   （`candidates`、公开 manifest 或 worker 的 `FROZEN` result.json）。sealed 路径的 manifest 被拒绝。
   候选 result 报告 permission/safety/budget 阻塞时，以该边界暂停。
2. **验证者**：从已批准的验证路由中选一个实际模型 ≠ 当轮 optimizer 及本轮写入路由的路由，启动全新验证者
   （root 的直接子代理、cwd 为任务根）并登记，交给它精确的冻结候选。
3. **证据**：只接纳该验证者对精确冻结 binary 的 `record_evidence`。
4. **settle**：只用已接纳证据；MET 或预算耗尽则停止推进；否则 round+1 并启动下一个不同模型的全新 optimizer。

**协议修复。** optimizer 未完成 PROFILE/analyze/handoff，或验证者结束时缺少某个候选的证据：控制器在**同一轮**
向该子代理发送有界修复消息（每个角色默认 `protocolRepairLimit` 2 次），点名缺什么。不允许用想象的构建、PASS
或测量补齐。修复用尽仍无可接纳证据：本轮记为 **`protocol-incomplete`**，只在**原有预算内**进入下一轮、下一个模型。
`protocol-incomplete` 不是性能/机制负例，也不是 no-gain；方向保持开放。部分候选缺证据而其他候选有证据时，
缺的记为 unevaluated，只用已有证据 settle。

**goal 边界。**

- MET、预算耗尽、安全/权限暂停：控制器**解除绑定 goal 的武装**并在状态中显示边界；从不自动给出 G5/G7 验收，
  从不把 goal 标为 complete，也不宣称完成更大的目标。
- 人类暂停或 goal 为 blocked：停止自动推进，并中断当轮 optimizer/验证者；不修改无关 goal。
- DSH 重启会刻意解除运行时 goal 的武装。人类一条直接的 `MI-LOOP-RESUME`（或祈使的 continue/resume/继续/恢复）
  使插件自行恢复（等同 `mi_loop resume`，root 也只能在这样的人类消息之后调用它）：重新武装绑定 goal 并恢复；
  不扩大预算或 `max_goal_rounds`，不重置轮次、冠军或墙钟；root 不需要手动选模型或执行步骤。
- 模型/权限不可用造成的暂停仍需要实际授权或配置修复；插件不扩大 allowlist，不接受任意 shell/OS"证明"。

**各角色（自动模式）。**

| 角色 | 必须 | 不得 |
|---|---|---|
| root | intake、人类关口、init、status/progress、stop、恢复触发、Reviewer、报告 | 手动 `create_goal` / `register_verifier` / `settle`，启动或给当轮 optimizer/验证者发消息，逐步"继续"，自己优化 |
| optimizer | 实际 profile、本人同架构 wiki 读取、含 wiki 方案和两个额外方向的 analyze、实现、`mi_branch`、带精确 FROZEN 元数据的 handoff，然后结束 | 验证、settle、选下一轮模型、描述未冻结的构建 |
| 验证者 | 本人 measurement wiki 读取、每个精确 binary 的隐藏 gate、未插桩计时、候选 profile、**每个候选都调用 `record_evidence`**，然后结束 | 只在聊天或文件中给结论、修改候选/golden/容差、公开隐藏值 |
| 宿主控制器 | 冻结检查 → 验证者 → 证据接纳 → settle → 下一个 optimizer；协议修复；边界处解除 goal 武装 | G5/G7 验收、完成 goal、扩大预算或模型 allowlist |

**兼容。** 新部署默认 `autoAdvance=true`。`autoAdvance=false` 恢复 root 手动顺序（`create_goal`、`start_optimizer`、
`register_verifier`、`settle`），仅用于兼容测试。

## 3e. 技能方法必须由每个 optimizer / 验证者自己加载并使用（2026-10-31）

现象：optimizer 子代理不使用 `MI_Kernel_Agent/skills` 做优化方案检索和性能分析。原因是子代理上下文新、不继承根会话已加载的 skill，
并且是否调用 DSH `skill` 工具完全靠模型自觉。

现在由插件工具强制，和 `mi_wiki` 回执同一模式：

- 新工具 `mi_skill {name}`：只读，返回完整 `SKILL.md`、hash、基目录和脚本绝对路径，不执行任何东西。仅限固定 arch 对应的方法集合：
  gfx950/mi350 为 `kernel-wiki`、`rocprof-report`、`mi355-profiling`；gfx1250/mi400 为 `kernel-wiki`、`rocprof-report`、`mi450-*`；mi300 只有 `kernel-wiki`。拒绝其他架构的方法。
- 回执按 **actor + 轮次** 记录：optimizer 必须自己加载 `kernel-wiki`、`rocprof-report` 和该架构的 profiling 方法后，才能 `mi_loop profile`/`analyze` 和改代码；
  验证者加载 `rocprof-report` 和 profiling 方法后才能 `record_evidence`。父代理、DSH `skill` 工具或上一轮的加载都不算。
- `mi_loop profile` 在 status=observed 时必须带 `analysis_path`：用 `rocprof-report` 的 `analyze_run.py` / `kernel-wiki` 的 `capture_check.py` 对捕获产生的分析产物，
  插件记录 hash。只有原始计数器不算性能分析。
- optimizer / 验证者启动 prompt 写入技能根目录、必须使用的脚本（pmc_plan.py、bottleneck_pmc.py、query.py、analyze_run.py）和 gpu-lock 要求。
- 初始化时由 arch 固定 `skill_requirements`；旧任务 `configure_models` 时补上。`requireSkillReceipts: false` 仅用于旧部署兼容，`skillsRoot` 默认 `<plugin>/../skills`。

边界：加载只是读取指令，不是执行，也不是硬件证据；脚本是否真的按流程运行，只能由 `analysis_path` 产物、独立验证者证据和评审判断，工具不能证明语义正确。

## 3f. Round 0 bootstrap（2026-11-05，临时实现，未接纳，未经 GPU 验证）

**现象**：没有功能 kernel 时，旧规则"先 G2，再 `mi_loop init`"把漫长的 G2（写功能 kernel、原生基线、隐藏 golden、
独立验证者）整个留给 root，且没有严格循环；root 因此手工当了数天 optimizer，"忘记"了 optimizer 循环。
**对策**：G0/G1 之后直接 `init` 带 `bootstrap`，G2 本身变成宿主驱动的 round 0（`state.round=0`，stage IMPLEMENT_VERIFY）：

1. **optimizer**（全新，第一个已确认模型）：目标是所有 bucket 都正确可运行的功能 kernel，只对公开 golden bring-up，
   冻结为候选 `functional-v0`（commit + code-object hash）。改代码前仍须本人 `mi_skill` + `mi_wiki` 回执（§3e）；
   round 0 不调用 `profile`/`analyze`，不读 sealed 隐藏测试；`mi_loop handoff {candidate_ids:['functional-v0'],candidates:[…]}`。
2. **验证者**（全新，不同模型）：按固定的 golden 包建立或复用 sealed 隐藏 golden，在精确 binary 上跑隐藏 gate，
   每个 bucket 用 `perftest(testGraph=True)` 计时（profile 可选），`record_evidence` 记录 `functional-v0`（VALID 需 `measurement_log`）。
   固定了 `native_baseline` 时，同一 harness 实测原生并报 `native_latency_ns`；否则功能 kernel 就是比较基线。
3. **settle**：PASS + VALID → 冠军 = 功能 kernel，`champion_ns` = 其延迟，`baseline_ns` = 原生实测（若固定）否则功能延迟；
   自动以**下一个**模型开始 round 1 PROFILE；所有 `max_ns` 已满足则 MET。
   FAIL / INVALID / 无证据 / `protocol-incomplete` → bootstrap attempt+1，轮次保持 0，另一个不同模型的全新 optimizer 重试；
   达到 `max_attempts` 时暂停（stop reason `budget`，code `bootstrap-baseline-failed`），需要人类重新决定。

round 0 不计入 `max_rounds`，但计入墙钟预算；进度投影把它记为 round 0。旧路径（带已验证 `functional_kernel` +
`functional_latency_ns` 的 init）不变。

## 3g. 估算先于实现、codegen 检查、公平比较（2026-11-05，临时实现，未接纳，未经 GPU 验证）

方法取自对一份公开 CUDA 性能指南的复核，**只取方法，不引入任何厂商/架构数字**。本架构的参考数字只来自
actor 本人本轮的 kernel-wiki 回执（该架构的方法页用 `mi_wiki` 取）或其自己的测量产物；未知保持未知。

**策略**：`init` 的 `estimate_policy`：`"required"`（新循环默认）| `"optional"`（旧运行/逃生口）。没有该字段的旧
state 按 optional 处理，旧运行和旧 fixture 不受影响。optional 下新字段不强制，但给了就校验。status/上下文显示策略。

| 数据 | 位置 | 形状与规则 |
|---|---|---|
| `estimate` | analyze 每个 proposal（required 下必填；或 `estimate_unavailable:"<原因>"`）；`profile_directions` 可选 | `{bucket_class:latency\|throughput\|mixed\|unknown, critical_path, resource_bound:{resource,basis}\|"unknown", bound_ns:正数\|null, bound_basis, unknown_reason?, vs_baseline:worse\|comparable\|better\|unknown, decision:implement\|drop, drop_reason?, bucket?}`。`bound_basis` 须含本人本轮 get_page/bottleneck 读过的同架构 id 或存在的测量产物路径（记 hash，不得在 sealed 下），否则 `"unknown"`+`unknown_reason` 且 `bound_ns=null`；worse ⇒ drop；给 `bucket` 且 `bound_ns` > champion ⇒ 必须 worse |
| drop | proposal | 记为已排除路线；不能 handoff、不能有证据；默认候选列表也排除。至少一个 implement，否则须 `no_implementable_route`：不 handoff、不起验证者，settle 记 no-gain 并消耗一轮 |
| `crossover` | proposal 可选 | `{dimension, models:[{impl,time_model}]（≥2）, crossover}`，只校验形状 |
| `codegen` | handoff 每个冻结候选（内联、manifest、result.json；required 下必填，round 0 可省略；或 `codegen_unavailable`） | `{registers:{vgpr,agpr,sgpr}, scratch_or_spill_bytes, lds_bytes, occupancy_waves`（数值或 `"unknown"`）`, global_access_widths, wait_placement_notes, isa_artifact`（`<root>/records/` 下公开路径，记 hash；交接后被改动则候选不完整）`, checked_by}` |
| `fair_comparison` | VALID 证据（required 下必填） | 八项各 `{status:done\|not_applicable\|unavailable, note}`：interleaved_ab、resolved_runtime_path（另需 `path`、`code_object_sha256`=冻结身份；VALID 时必须 done）、dispatcher_choice、cold_cache_rotation、clock_throttle_checked、profilers_off_in_timing、whole_chain、chained_drift |
| `bound_check` | VALID 证据（required 下必填） | `{bound_ns:该 proposal 的 estimate.bound_ns 或 null, measured_ns:每个 bucket = latency_ns, gap_note}`；插件记 `gap_ratio`（实测/界）和 `below_bound` |

briefs（optimizer / round 0 / 验证者）带同一套文字：估算方法、codegen 清单（读 ISA；无 spill/scratch、访存宽度、
load 提前且不越过动态分支、短条件无分支 select、单线程操作不包 lane 循环、wait 位置、寄存器/LDS/occupancy）、
等待与争用（并发多能掩盖等待但加剧争用）、修复阶梯（改源码 → 库/DSL/intrinsic → 查 ISA 手册后单条内联 asm；
不依赖未定义行为）、验证者的公平比较项，以及“更快/没有收益都需要测量”。进度记录逐 proposal 保存
`estimate {decision,bound_ns,vs_baseline}`，逐证据保存 `bound_check {bound_ns,gap_ratio,below_bound,gap_note}`；
progress.md 在有内容时加“Estimates and bound gaps”小节。loop-cli `analyze/handoff/evidence` 走同一组引擎函数，
`check` 复核 estimate 产物与 ISA 产物的 hash，并在 required 下报 `estimate-missing` / `fair-comparison-missing`。

**不可强制的部分**：各项 `status:"done"` 与数值是否属实、`checked_by` 是否真读过 ISA、wiki 页是否真支持该数字
（只校验是本人本轮读过的同架构页）、`critical_path`/`resource_bound` 文本是否正确。

## 4. 防漂移与长时间执行

状态在 `records/single-loop/<root-session-id>/state.json`，wiki 回执产物按 round/actor 保存。
插件记录会话根目录指针，目录切换或重启不重置目标、轮次或预算；分支登记也保持该根目录。
root、optimizer、worker、验证者和分析子代理都有必需上下文，压缩后重新注入固定目标、模型分配和本人的缺失回执。

**进度投影（`round-progress.mjs`）。** 在 `state.json`（控制面，权威）旁边，每个 root 命名空间另有：

```text
records/single-loop/<root-session-id>/progress.json                 索引 + 当前轮投影
records/single-loop/<root-session-id>/progress.md                   简洁的人类表格
records/single-loop/<root-session-id>/progress-rounds/<phase>-rNNNN.json  每轮一份完整记录
```

- 记录成功的 `write`/`edit` 目标及调用后的文件 hash；失败的调用记为 failed，从不称为 modified；不保存文件内容。
- 分支：base、commit、code object、changed files、result。
- profile、wiki 回执、analysis/proposal、验证者证据、冠军决定和本轮结果（含 `protocol-incomplete`）。
- 旧轮记录永不删除；settle 重置控制状态后，旧轮仍从 history 重建保留。
- 通过 shell 的修改只能经 git 和冻结快照看到，不会记录每一次中间修改。
- 投影只是视图：不改 goal、预算或裁决，本身也不是证据。`mi_loop progress` 返回同一索引。

**防漂移规则。**

- 运行中 `ask_user_question` 的例行询问被拒；真正的权限/安全边界先 stop，再问。哪些情况找人、其余如何自主决定并用
  `mi_loop decision` 记录，见 `round-loop.mjs` 的 `HUMAN_POLICY` 与 [kernel-loop-single.md §2](../prompts/kernel-loop-single.md) 检查点表。
- 不能重新 init 同一阶段重置目标/预算；不能把运行时 goal 改成 reference 研究。
- 换模型（settle 指派、`start_optimizer`、`configure_models`）都不能改变目标、golden、基线、轮次或预算。
- 新 optimizer 不继承上一轮的对话；只继承交接简报里的原始证据指针和带重试条件的负例。
- 未达标、暂停或预算耗尽不能把目标标为 complete；MET 也只解除 goal 武装，不完成 goal。
- 外部搜索必须在本人的本轮 wiki 检索之后，并只为已记录的同架构缺口服务。
- 明确的其他 gfx、架构目录和 Hopper/Blackwell 替代推断被拒。
- 配置 `reference_source_roots` 后，无本轮 `reference_question` 的 read/grep/glob 被拒；每轮最多 `reference_read_limit` 次。
- 不把探索中的推论自动写进 kernel-wiki；checkpoint 批量提案、独立审查再接纳。

## 5. Stage2 仍在同一个主循环

保留 [框架 §7b](single-loop-framework.md#7b-阶段二aiter--atom-集成同一个主循环) 的全部要求。
阶段一 MET、Reviewer/G5 和单独的 `MI-PHASE2-APPROVED` 之后，可以再调用 init，显式 `data.phase="stage2"`，
保持长期 objective，提供获批的扩展 spec/golden、ATOM 调用路径、bucket 目标及新的有限阶段预算。
这是唯一允许的同会话阶段切换，不是无收益时重新 init。
阶段一记录完整保存在 previous_phase；阶段二所有 wiki 回执和验收证据重新建立。
Stage2 MET 的下一步是 G6 和人类 G7，不是继承 Stage1 PASS 或自动 push。
Stage2 的轮次同样按已批准模型表轮换（§3c）并由宿主控制器自动推进（§3d）：编写工作归当轮 optimizer，
验证者与 settle 归控制器，关口、共享记录和报告归 root；Stage2 MET 只解除 goal 武装，控制器不给 G6/G7、不 push、不开 PR。
上述 Stage2 要求不变。

## 6. 强制边界

真正强制的是 API 次序、实际本地 wiki 读取及回执、个人/轮次/架构匹配、独立证据调用者、
目标与预算字段不变、普通文件工具和显式外部搜索拦截，以及配置参考目录的有界读取。

这些仍不是 OS 安全边界：任意 shell、远程脚本或别名路径可能绕过路径/命令识别；
模型是否正确理解一页资料不能由回执证明；GPU 排他性仍依赖 gpu-lock 和已批准资源策略。
插件不执行 GPU，也不能证明用户提供的 profile 报告是真实硬件采集。
真正的质量、性能及 token 效率须用已授权的 GPU 端到端任务验证。

自动模式下，宿主控制器在事件触发时启动 optimizer 和验证者（新的 LLM turn），运行时 goal 武装是推进的前提。
控制器本身不执行 GPU、git 或 shell；GPU 工作仍由 optimizer/worker/验证者在 gpu-lock 下完成。
不要把 ledger 的 round+1 误认为自动调度 GPU。
自动推进的强制部分：root 的 `register_verifier` 被拒、只接纳控制器验证者对精确冻结 binary 的证据、handoff 等待 owned
作业、sealed manifest 被拒、`resume` 仅在最新人类消息为直接恢复请求时接受、goal 未武装时不推进。
它不能证明验证者真的跑了 GPU，也不能证明 shell 中途的修改；这些仍依赖证据文件、git 和冻结快照。

模型轮换的强制边界（由 Lead 实现，字段以插件文档为准）：插件可以检查模型表至少两个声明身份、
相邻轮身份不同、路由在会话允许列表内、验证者身份 ≠ 当轮 optimizer、退役 optimizer 不能被续用或登记为验证者、
交接时没有仍在运行的子代理/作业。插件**不能**证明两个不同名字的路由背后确实是不同的模型——这依赖
intake 声明和 provider 元数据，由人类在 G0/G1 确认。

## 已实现边界与回归

新 init 默认要求已确认的至少两个优化模型；旧运行缺表时在轮次边界暂停补一次确认。
默认顺序 A→B→A，每次新 agent；fallback 仅为表中已确认、与上一轮不同的可用模型。没有合适模型就暂停，绝不无确认扩大 allowlist。
重启导致旧 optimizer 不再 live 时标 interrupted，不当作完成；重启同时解除运行时 goal 武装，人类直接 `MI-LOOP-RESUME`/继续/恢复 后控制器检查已有 jobs，再用新 agent 继续当前轮，仍不重置墙钟预算。
Root 只拥有关口、版本记录、状态/进度查询、停止、恢复触发和报告；验证者启动/登记、证据接纳和结算由宿主控制器完成；优化和跨仓库接口草案由当前 optimizer 生成。
旧式 root 直接优化仅是 requireOptimizerRotation=false 的显式部署兼容开关，新模式默认要求轮换。
同轮 callback/debug 可以在当前 optimizer 里完成；handoff 后发现的 FAIL 由下一轮不同模型 optimizer 修复。
