# mi-kernel-team：MI Kernel Agent 的 DSH 团队插件

适用于 **DSH 0.2.1（`>=0.2.1-rc.2 <0.3.0`）Agent Teams** 的项目插件。

**状态**：已安装在本机 `web` profile。

- 2026-10-19 在真实 GUI 上实测通过：就绪任务自动指派、链式派发、工作上下文。
- 在真实 DSH 0.2.1 服务上的集成测试 8/8 通过：三角色完整流水线（含 worktree 交接和 debug 轮）、teammate 越权被拦截、压缩后上下文重新注入、重启后恢复。
- 重启 DSH Web 后，在 GUI 上用三个真实模型 teammate 实测通过（2026-10-19）：
  - 完整流水线加一轮 debug，5 个任务全部自动派发完成；
  - 每条派发消息都注明了 worktree；
  - 范围内写入放行，越界写入（包括子代理）、Evidence 改 worktree、teammate 建任务/认领/横向发消息全部被拦截；
  - 重启后名册和任务板保留。
- **尚未经过独立评估**，见[提案](../improvements/proposals/team-plugin-dsh021.md)。

它取代 [`agent/runtime/`](../agent/runtime/README.md) 里 0.1.x 时代的连续性守卫、seal、角色账本和自动派发器。那些代码依赖 0.2.1 已删除的接口（`startContinuable`、`toolFilter`、jobs 承载的子代理），现在只作为历史保留，**不要挂载**。

## 目录

| 文件 | 作用 |
|---|---|
| [`index.mjs`](index.mjs) | Cordis 插件入口：事件订阅、自动派发、运行时上下文、Lead 工具 |
| [`round-loop.mjs`](round-loop.mjs) | 固定目标、轮次、实际 wiki 检索、个人回执、独立证据与自动状态转换 |
| [`round-tools.mjs`](round-tools.mjs) | mi_loop/mi_wiki 的 DSH 作用域工具 |
| [`policy.mjs`](policy.mjs) | 纯逻辑：标签解析、派发计划、上下文渲染、候选流水线模板；不依赖 DSH |
| [`plugin.test.mjs`](plugin.test.mjs) | 单元测试（策略逻辑 + 用假服务测 DSH 接入 + 真实临时 git 仓库测 worktree） |
| [`tests/dsh-integration.spec.ts`](tests/dsh-integration.spec.ts) | 在真实 DSH 0.2.1 服务上的集成测试（只有模型是脚本） |
| [`tests/run-dsh-integration.ps1`](tests/run-dsh-integration.ps1) | 把集成测试临时拷进 DSH checkout 运行，跑完删除 |
| [`package.json`](package.json) | 声明 `engines.dsh`，供 DSH 兼容性预检读取 |
| [`cordis.patch.example.yml`](cordis.patch.example.yml) | 可直接复制进 profile 的配置示例 |

## DSH 0.2.1 原生已经提供的（直接用，不需要插件）

| 需求 | 原生能力 |
|---|---|
| 具名角色、每个角色独立的模型路由、替换成员 | `spawn_teammate`、`replace_teammate`（替换时转移进行中的任务） |
| 持久的工作账本 | 团队**任务板**：负责人、`blocked_by` 依赖、计算出的 `ready`、版本号 `revision`、建议性的 `write_scopes`；存在 Lead 会话日志里，重启后仍在 |
| teammate 并行分派工作 | `subagent` 工具每次调用都在后台启动并立即返回，完成后自动发通知；**一条消息里发多个调用就是并行** |
| 唤醒空闲 teammate | `send_message` 会启动或冷恢复它的回合 |
| Lead 得知 teammate 完成 | teammate 每次运行结束都会给 Lead 发通知 |
| 压缩后保留身份 | `team:identity` 必需运行时上下文 |

## 这个插件补充的能力

**作用范围：按团队选择加入。** 同一个 DSH 进程里可能有其他团队，比如带有自己的、已获批准的连续性插件的任务团队，它们不受影响。

| 团队状态 | 插件行为 |
|---|---|
| **已加入**：任务板上出现第一个带 `mi-owner:` 或 `mi-stage:` 标签的任务（`mi_*` 工具创建的任务都带标签），或根会话列在 `includeRootSessionIds` 里 | 下面 1–6 全部生效 |
| **未加入** | 只提供 Lead 工具，方便 Lead 加入；没有工作上下文、不自动派发、不拦截任何操作 |
| **排除**：根会话列在 `excludeRootSessionIds` 里 | 插件完全不碰这个团队，连 Lead 工具都不注册 |

一个会话如果被标记为需要 intake（见第 0 条），从一开始就算已加入。其余新团队在第一个 `mi` 任务出现之前，teammate 不受限制；如果要从一开始就强制约束，把根会话加进 `includeRootSessionIds`。

0. **intake 不能被绕过。** 依据 [task-loop §1](../agent/loop/task-loop.md#1-intake-first)，第一次回复只做 intake，人类批准 G0/G1 之前什么都不启动。插件按下面的方式强制执行：
   - **触发**：人类发出的启动消息里带 `MI-INTAKE`（两份启动 prompt 都已预置这一行），或者根会话列在 `intakeRootSessionIds` 里。
   - **拦截**：在人类本人发出一行 `MI-G0G1-APPROVED: <运行配置/spec/plan 的确切版本或哈希>` 之前，Lead 调用下列工具都会被拒绝，并说明原因：
     - 组队：`spawn_teammate`、`replace_teammate`；
     - 委派：`subagent`、`subagent_fork`、`workflow`；
     - 建任务和建 worktree：`team_task_create`、`create_worktree`；
     - 插件工具：`mi_design_round`、`mi_candidate_pipeline`、`mi_correctness_debug_round`。

     只读的 intake 工作不受影响。
   - **撤销**：人类发 `MI-G0G1-REVOKED` 会重新关上这道门；有实质变更时需要重新批准。
   - **只认人类本人的消息**：判断依据是根会话里 `source.kind === 'user'` 的消息，和 DSH 的 goal 工具用的是同一种人类授权。teammate 转发的消息、其他 agent 的消息、Lead 自己写的文字和摘要，都不能批准，也不能触发这道门。
   - **上下文提示**：Lead 的 `mi-team:work` 会显示 "Intake gate OPEN …" 或 "Intake: G0/G1 approved by the human (…)"。
   - **限制**：shell 命令（`pwsh` 等）不被拦截，intake 期间不 build、不跑 kernel 只能靠规则约束。不过组队和委派都被拦住了，团队无法在批准前开工。

0b. **单主循环试行模式（2026-10-28，临时）。** 用于 [kernel-loop-single.md](../prompts/kernel-loop-single.md)。
   - **触发**：人类本人的消息里带 `MI-SINGLE-LOOP`，或者根会话列在 `singleLoopRootSessionIds` 里。只认人类消息；agent 发的消息无效。
   - **生效后的行为**：
     - 拒绝常驻 teammate，即 `spawn_teammate` 和 `replace_teammate`。
     - 封存隐藏测试集：根 agent 的文件工具和 shell 命令都不能碰 `records/sealed/`（目录由 `sealedPathSegment` 配置），验证子代理不受此限。
     - 统计主循环及其子代理的 kernel-wiki 查询次数，包括 `skill kernel-wiki/rocprof-report`、`scripts/*.py` 以及读取 wiki 页面。Lead 的上下文会显示次数、最近 3 次查询和"kernel-wiki 优先"提醒；查询次数为 0 时显示 WARNING。
     - intake 门照常生效。
   - **限制**：查询计数只存在内存里，DSH 重启后清零；持久的记录是任务里的 `records/wiki-basis.md`。
   - **并行 worker 分支**（完整说明见 [single-loop-framework.md](../docs/single-loop-framework.md)）：
     - `mi_worker(candidate_id, brief, design_card?, ruled_out?, repo_dir?, base?, records_dir?)`：建立或复用 worktree `mi/<id>`，在 `records/branches/registry.json` 里登记分支，并返回 worker 的 prompt。主循环随后用 `subagent({ cwd: <worktree>, prompt })` 启动 worker；同一条消息里启动多个即可并行。重新派发时，旧的 `result.json` 会先归档。
     - `mi_branch(candidate_id, decision, note?)`：记录主循环对分支的决策（sent-to-verifier / kept / rejected / killed / merged / superseded / retry），使决策幂等。
     - 插件强制：
       - 每个分支只能有一个活跃 worker；
       - 活跃分支数不超过 `maxActiveWorkers`；
       - worker 及其子代理只能写自己的 worktree 和 records，也不能访问 `records/sealed/`。
     - **Branches 表**：作为必需上下文，压缩后重新注入。状态由 `registry.json`、各分支的 `result.json` 和 worker 的实际状态推导，并标出 `→ decide` 的行。
   - **阶段二写入门**：配置 `integrationRepos`（例如本机 aiter 和 ATOM checkout 的路径）后，单循环会话的主循环和 worker 对这些仓库的 `write`/`edit` 一律拒绝，`mi_worker` 也不能在其中建分支，直到人类本人发出 `MI-PHASE2-APPROVED: <G5 revision> aiter:<branch> atom:<branch> <scope>`。`MI-PHASE2-REVOKED` 会重新关闭。上下文里会显示阶段二是否已授权。shell 写入和 `git push` 不被拦截（G7 只靠规则约束）。


0c. **固定轮次（2026-10-30，试行）**：[启用/API 协议](../docs/fixed-round-loop.md)。
   - 功能 kernel 正确可运行后，`mi_loop init` 固定 objective/gfx/spec/golden、功能 kernel 和原生基线、全部 bucket 目标、round/wall cap。
   - `mi_loop profile → mi_wiki → mi_loop analyze → mi_worker/subagent 或自己实现 → 独立 record_evidence → settle`。未达标自动 round+1/PROFILE；用相同 objective 的运行时 goal 跨 turn 持续执行，不是再次询问人类。
   - 每轮 analyze 除 wiki 方法审阅外，必须提交两个不同的 `profile_directions`：本轮观察、具体变换、资源代价、预期信号、证伪条件和与 wiki 方法的区别；绑定当前 profile，排序后选择实现，不强制全跑。
   - `mi_wiki` 实际读取本地 canonical corpus，为每个 actor/round 保存回执。旧轮次、父代理、加载 skill 或 shell 文本计数不产生回执。
   - 主循环和所有子代理每步恢复固定目标、当前阶段及本人的缺失回执；外部 search 需要本轮本人 wiki 检索和已记录缺口。明确的跨架构访问拒绝。
   - 只有登记的非作者直接子代理可 record_evidence；correctness/performance/mechanism 分开。FROZEN 不是 PASS，MET 不是人类 G5/G7。
   - 参考目录可配置 reference_source_roots，只有本轮具体 reference_question 才允许有界 read/grep/glob。
   - 平台期在下一轮 analyze 中重审结构，不触发询问或停止；max_rounds/墙钟以及真正权限、安全、预算、人类暂停边界才停止。
   - 初始化后不再派发旧角色任务；切换前结清存量 in-progress Team 工作。任务根指针持久化，cwd 改变不移动目标/分支登记。
   - Stage1 MET + G5/单独 Phase2 人类授权后，可 init phase=stage2，保留 previous_phase、重建 ATOM 调用路径证据；不能借 re-init 重置同阶段预算。
   - shell/远程命令及语义真实性不是完整 OS 安全边界。GPU/token 预算仍按获批运行配置管理；新工具不执行 GPU。

0d. **每轮 fresh optimizer + 不同模型（2026-10-30，试行）**。
   - intake 确认至少两个 optimizer_models（provider/model/实际身份/reasoning effort）、顺序、成本/去向、verification_models 和 fallback；Endpoint/alias/effort 差异不算不同模型。
   - 新 init 实际启动第一个 optimizer；root 仅控制固定目标/预算/验证，optimizer 拥有 profile/analyze/实现/handoff，以及自己的 mi_worker/mi_branch 和并行子 worker。
   - handoff data={candidate_ids,summary,manifest_path?} 后 optimizer 收齐 jobs 并结束；root 验证、settle，未达标自动启动新的不同模型 optimizer。日志和状态保留实际模型/agent id，不继承旧上下文。
   - 只使用已确认且符合 Session allowlist 的模型，不自动扩大路由。验证者与当前优化及写入模型不同；不能让当前或退役 optimizer 自证。
   - 旧任务在新轮次边界补一次 renewed G0/G1 模型表确认，再 configure_models；目标/golden/baseline/预算不重置。
   - Root(0)→optimizer(1)→writer(2) 的分支隔离已支持；默认深度 2 时 writer 不再嵌套。
   - requireOptimizerRotation 默认 true；false 仅用于显式旧部署兼容。optimizerSubagentProvider 默认 spawn（fresh in-process），缺失则暂停，不猜另一个 backend。

0e. **技能方法回执（2026-10-31）**。新工具 `mi_skill` 读取 `MI_Kernel_Agent/skills` 中固定 arch 的方法（kernel-wiki、rocprof-report、mi355-profiling / mi450-*），按 actor+轮次留回执；optimizer 未自己加载就拒绝 profile/analyze/改代码，验证者未加载就拒绝 record_evidence；observed 的 profile 需要 `analysis_path`。配置 `skillsRoot`（默认 `<plugin>/../skills`）、`requireSkillReceipts`（默认 true）。加载不是执行，也不是硬件证据。

0f. **性能评估基础（2026-11-02）**：`mi_loop init` 可固定 `measurement_protocol`（`aiter.test_common.perftest` + `testGraph=true` + aiter commit + 迭代参数）。固定后，状态上下文对所有参与方显示该基础，验证者报 VALID 必须附 `measurement_log`（harness 原始输出，记 hash），并写入 optimizer / 验证者启动 prompt。该度量是 graph replay 下的设备 kernel 时间累加，不含 kernel 间空闲间隙和主机时间。

0g. **Round 0 bootstrap（2026-11-05，未经 GPU 验证）**：没有功能 kernel 时，G0/G1 之后 `mi_loop init` 带 `bootstrap: true | {max_attempts}`（默认 3）代替 `functional_kernel`/`functional_latency_ns`（`baseline_ns` 可省略，`max_ns` 必填，`native_baseline` 可选）。round 0 由宿主驱动：fresh optimizer 只对公开 golden 冻结 `functional-v0`（不 profile/analyze，仍需本人 skill/wiki 回执），不同模型的验证者跑隐藏 gate 和 perftest，固定了原生基线时另报 `native_latency_ns`；PASS+VALID 后成为冠军和基线并以下一个模型进入 round 1（全部达标则 MET），否则换模型重试，到次数暂停为 `budget`/`bootstrap-baseline-failed`。round 0 不计 `max_rounds`、计墙钟。见 [fixed-round-loop.md §3f](../docs/fixed-round-loop.md)。

1. **就绪任务自动指派并唤醒。** 任务描述里写一行 `mi-owner: <teammate>`。当它处于 `pending`、`ready` 且没有负责人时，插件以 Lead 的权限把它指派给该 teammate，并发消息唤醒对方。DSH 自己从不在任务就绪时启动负责人。
   - 触发时机：每次 `team/task` 或 `team/member` 提交，以及成员状态变化。
   - 按 `任务@版本号` 去重。
   - 负责人处于 failed、superseded 或 provisioning 状态的任务不动，留给 Lead 处理。
2. **交接时注明 worktree。** 每条派发消息都包含两部分：
   - `Worktree handoff:`：本任务的 worktree，以及上一阶段交过来的 worktree，都是绝对路径。
   - `You may write only inside: …`：本任务的写入范围。

   writer 和 debug 完成任务时，要向 Lead 报告 worktree 路径、分支、commit 和各项 hash。
3. **只有 Lead 能派发任务。** 通过工具执行前拦截来强制，teammate 只能：
   - 完成自己的任务（`team_task_update` 的 `complete`）；
   - 给 `lead` 发消息，以及给自己的子代理发消息；
   - 用 `subagent` 给**自己的子代理**派工作。

   teammate 调用 `team_task_create`，或者 `claim/release/edit/set_dependencies/reopen/delete/reassign`，或者给其他 teammate 发消息，都会被拒绝，并提示去找 Lead。`spawn_teammate` 本来就只有 Lead 能用。
4. **按 worktree 隔离写入。** 文件写入工具 `write` 和 `edit` 都受限制，包括 teammate 本人和它派出的子代理，只能写进该 teammate **进行中任务**的 `write_scopes`。
   - 各阶段的写入范围：

     | 阶段 | 可写入 |
     |---|---|
     | writer / debug | 候选的 worktree，以及 `records/experiments/<cand>/implementation` |
     | design | `records/experiments/<cand>/design` |
     | perf / regate（Evidence） | 只有 `records/experiments/<cand>/evidence`，**不能改 worktree** |

   - 手上没有进行中任务的 teammate 不能写任何文件。
   - Lead 和非团队会话不受影响。
   - **shell 命令不受这个拦截**（`pwsh` 等无法可靠解析写入目标），只能靠规则约束。
5. **每个成员的工作上下文 `mi-team:work`。** 这是一个必需运行时上下文，被压缩隐藏后会自动重新注入。
   - teammate 能看到：自己进行中的任务（含 worktree）、当前写入范围、指定给它但还没就绪的任务（含阻塞原因）、它当前在运行的子代理。
   - Lead 能看到：按负责人统计的数量、需要 Lead 决定的就绪任务、负责人已失效的进行中任务。
   - 没有 teammate 的普通会话里，内容为空，不影响使用。
6. **Lead 工具**，在 Lead 有了第一个 teammate 之后才出现：
   - `mi_design_round`：**先发散、再选候选。** 它给 Architect 建一个方案空间（ideation）任务，写入范围是 `records/design-space/<round>`。Architect 应该这样做：
     - 在**一条消息**里为每个指定的优化维度各起一个子代理，另起一个反方子代理；
     - 各子代理写 `sketch-F<n>.md`；
     - Architect 按 [方案空间模板](../agent/method/design-space.template.md) 合并成 `design-space.md`。

     完成这个任务**受插件检查**，以下条件都满足才放行：
     - 考虑过的机制族不少于 `minDesignFamilies` 个，被排除的也算；
     - 不同维度不少于 `minDesignAxes` 个；
     - 至少一个 `SKETCHED`；
     - 有 `## Ranking` 和 `## Red-team` 两节；
     - 本轮至少起了 `minIdeationSubagents` 个子代理。

     构思不等 ATT。需要诊断才能决定的方案族标 `NEEDS-DIAGNOSIS`，经 Lead 请 Evidence 安排最小的区分性采集。
   - `mi_candidate_pipeline`：
     - `sketch: "<round>/F<n>"` 用来记录候选来自哪个草图，可以不填。填了就会校验：它必须指向一个**已完成**的方案空间轮次，并且对应方案族的状态是 `SKETCHED`；`REJECTED` 和 `NEEDS-DIAGNOSIS` 都会被拒。
     - 先准备 git worktree，分支名为 `mi/<candidate>`：
       - **已有就复用**（比如 debug 轮），不重复创建。
       - **优先用 DSH 自带的 worktree 服务**（`@deepseek-ai/dsh-experimental-worktree`，本机 profile 已挂载，目录设为 `worktrees`，生成路径 `<repo>/worktrees/mi/<candidate>`）。它通过 DSH 的子进程服务、按调用者的沙箱策略执行 git，并且禁用仓库 hook 和 clean/smudge/process filter。这个服务会把调用者的工作目录切进新 worktree，插件创建完会立即把 Lead 的目录恢复原样。
       - **服务没挂载时**，退回到插件进程内直接执行 git，生成路径相同（目录名可用 `worktreeDirectory` 配置）。同样指定空的 hook 目录、关闭 fsmonitor、覆盖所有 filter，不会执行仓库里的代码。
       - 无论走哪条路径，都把 worktree 目录写进 `.git/info/exclude`，避免它在主 checkout 里显示为未跟踪文件。
       - 返回结果里的 `worktree_via` 标明这次走的是哪条路径：`dsh-worktrees`、`git` 或 `existing`。
       - 两条路径都没有删除接口：合并或丢弃候选之后，需要手动执行 `git worktree remove` 并删除分支。
     - writer 和 debug 任务派发时，插件会把负责人的工作目录切到这个 worktree，相对路径和它派出的子代理都会落在里面。Evidence 的目录不会被改。
     - DSH 的 `create_worktree` 模型工具**不挂载**；即使挂了，插件也会拒绝 teammate 及其子代理调用它，worktree 只能由 `mi_candidate_pipeline` 创建，并和任务的写入范围绑定。
     - 再创建 `design → writer → perf` 三个任务，用依赖串起来，打好标签、写好写入范围，并在描述里写明 [bring-up 与 triage 规则](../agent/policies/bring-up-and-triage.md)。
     - `writer_owner` 不能等于 `evidence_owner`。
     - worktree 和 records 必须位于 **Lead 当前工作目录之下**，因为 DSH 任务板只接受相对路径形式的写入范围。
   - `mi_correctness_debug_round`：Evidence 报告隐藏集失败后，由 Lead 调用。它会创建两个任务：
     - debug 任务，交给原来的 writer，在同一个 worktree 里修；
     - re-gate 任务，交给 Evidence，依赖 debug 任务完成。

     超过 `maxDebugRounds` 时拒绝创建，改由 Lead 走 triage。

插件**不修改 kernel、不跑 GPU、不判定正确性、不替代任何人类审批**。

---

## 安装与配置（Windows / PowerShell）

下面以 profile `web` 为例，路径是 `%USERPROFILE%\.dsh\profiles\web`；如果设置了 `DSH_HOME`，则是 `$env:DSH_HOME\profiles\web`。修改 profile 前请先备份。

### 第 0 步：确认 DSH 宿主版本

插件要求 `>=0.2.1-rc.2 <0.3.0`。从 checkout 运行时，可以这样查看版本：

```powershell
(Get-Content <path-to>\deepseek-harness\packages\boot\app-boot\package.json -Raw | ConvertFrom-Json).version
```

### 第 1 步：Agent Teams 插件的版本必须和宿主一致

0.2.1 启动时会做**兼容性预检**：版本要求和宿主不一致的 profile 插件，会被**直接禁用**，并在 stderr 打印 `dsh: disabling profile plugin ...`。只要 profile 里还装着旧版（例如 0.1.6）的团队插件，**teammate 功能就不会出现**，本插件也就没有团队可服务。

如果 DSH 是从 checkout 构建运行的，可以把 profile 里的三个团队包链接到 checkout，这样版本一定一致：

```powershell
$prof = "$env:USERPROFILE\.dsh\profiles\web"
$dsh  = '<path-to>\deepseek-harness'
$bk   = "$prof\backup-$(Get-Date -Format yyyyMMdd-HHmmss)"
New-Item -ItemType Directory $bk | Out-Null
Copy-Item "$prof\package.json","$prof\cordis.patch.yml" $bk
$nm = "$prof\node_modules\@deepseek-ai"
foreach ($n in 'agent-team','tool-agent-team','client-ui-agent-team') {
  $pkg = "dsh-experimental-$n"
  if (Test-Path "$nm\$pkg") { Move-Item "$nm\$pkg" "$bk\$pkg" }
  New-Item -ItemType Junction -Path "$nm\$pkg" -Target "$dsh\packages\experimental\$n" | Out-Null
}
```

然后把 profile 的 `package.json` 里这三项改成 `link:`，避免以后执行 `pnpm install` 又装回旧版：

```json
"@deepseek-ai/dsh-experimental-agent-team":           "link:<path-to>/deepseek-harness/packages/experimental/agent-team",
"@deepseek-ai/dsh-experimental-tool-agent-team":      "link:<path-to>/deepseek-harness/packages/experimental/tool-agent-team",
"@deepseek-ai/dsh-experimental-client-ui-agent-team": "link:<path-to>/deepseek-harness/packages/experimental/client-ui-agent-team"
```

`@deepseek-ai/dsh-experimental-agent-team-web-profile` 在 0.2.1 里已经不存在，可以删掉。

如果用的是安装版 DSH，就在 profile 目录里安装**与宿主同版本**的这三个包。不要用 `dsh plugin allow-version` 强行放行旧版：0.1.x 的团队代码调用的接口在 0.2.1 里已经删除，放行后创建 teammate 会失败。

### 第 2 步：允许 teammate 再派子代理（嵌套深度）

在 profile 的 `cordis.patch.yml` 里保留或添加下面这段（示例见 [`cordis.patch.example.yml`](cordis.patch.example.yml)）：

```yaml
- id: subagent
  config:
    maxDepth: 2            # Lead(0) → teammate(1) → teammate 的子代理(2)
    maxActiveSubagents: 40 # 同一 Lead 树下同时存活的子代理上限（默认 8；满了直接拒绝，不排队）
```

**不要**把 `@deepseek-ai/dsh-experimental-agent-team-profile` 加进 `dsh.profile.bundles`：这个 bundle 会给所有人关掉 `subagent` / `subagent_fork`，teammate 就无法并行分派了。

0.2.1 已经删除 `tool-subagent` 的 `backgroundMode`、`toolFilter`、`persona` 配置项。旧配置里如果还有，请删掉；其中 `toolFilter` 和 `persona` 会导致 `tool-subagent` 加载失败。

### 第 2.5 步（推荐）：挂载 DSH 的 worktree 服务

worktree 服务也要和宿主同版本，链接方式和第 1 步相同：

```powershell
New-Item -ItemType Junction -Path "$prof\node_modules\@deepseek-ai\dsh-experimental-worktree" `
  -Target "$dsh\packages\experimental\worktree" | Out-Null
```

在 `package.json` 里加入 `"@deepseek-ai/dsh-experimental-worktree": "link:<path-to>/deepseek-harness/packages/experimental/worktree"`，并在 `cordis.patch.yml` 里挂**服务**：

```yaml
- insert:
    - id: worktree
      name: '@deepseek-ai/dsh-experimental-worktree'
      config:
        directory: worktrees     # 生成 <repo>/worktrees/mi/<candidate>
```

**不要**挂载 `@deepseek-ai/dsh-experimental-tool-worktree`（也就是 `create_worktree` 模型工具）：worktree 只应由 `mi_candidate_pipeline` 创建。不挂这个服务时，插件会退回到同样关闭了 hook 和 filter 的 git 实现。

### 第 3 步：挂载插件

在 `cordis.patch.yml` 里、团队插件那段 `insert` 之后加入下面这行。`name` 写**绝对路径，用正斜杠**：

```yaml
- insert:
    - id: mi-kernel-team
      name: '<path-to>/MI_Kernel_Agent/dsh_plugin/index.mjs'
      config:
        autoDispatch: true
        enforceWriteScopes: true
        teammateMessages: lead-only
        maxDebugRounds: 2
        maxContextItems: 12
```

兼容性预检会沿 `index.mjs` 所在目录向上找到本目录的 `package.json`，读取其中的 `engines.dsh`。版本不符时，这一行会被禁用并打印原因。

### 第 4 步：让配置生效

- 保存 `cordis.patch.yml` 后，正在运行的 DSH 会**热加载**有变化的插件，本机实测改完几秒内生效。
- 改了 profile 的 `package.json` 或 `node_modules` 链接、重新构建了 checkout、或者热加载没有生效时，**重启 DSH Web**。
- **插件代码（`index.mjs` / `policy.mjs`）改动后必须重启 DSH Web。** Node 按文件 URL 缓存 ES 模块：改配置只会用**旧代码**重新应用插件。本机实测确认了这一点。

### 配置项

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `autoDispatch` | `true` | `false` 时只保留工作上下文和 Lead 工具，不自动指派、不唤醒 |
| `enforceWriteScopes` | `true` | 限制 teammate 及其子代理的 `write` / `edit` 只能写进其进行中任务的 `write_scopes` |
| `teammateMessages` | `lead-only` | `lead-only`：teammate 只能给 `lead` 和自己的子代理发消息；`any`：不限制 |
| `maxDebugRounds` | `2` | 每个候选最多开几轮 `mi_correctness_debug_round`，超过后改由 Lead 走 triage |
| `minDesignFamilies` | `4` | 方案空间轮次最少要考虑多少个机制族（被排除的也算） |
| `minDesignAxes` | `3` | 方案空间轮次最少覆盖多少个不同的优化维度 |
| `minIdeationSubagents` | `3` | 方案空间轮次中，Architect 从任务派发后起最少要起多少个子代理；`0` 表示不检查 |
| `intakeGate` | `true` | intake 门：带 `MI-INTAKE` 的会话，在人类本人发出 `MI-G0G1-APPROVED: …` 之前，Lead 不能组队、委派或建任务 |
| `intakeRootSessionIds` | `[]` | 不带标记也强制启用 intake 门的根会话 |
| `writeTools` | `['write','edit']` | 受写入范围约束的工具名 |
| `kernelWikiRoot` | `<plugin>/../skills/kernel-wiki` | canonical 本地 corpus；新 mi_wiki 从这里实际检索 |
| `loopStateDirectory` | 初始化时的任务 cwd | 可覆盖持久任务根；默认由会话事件保存初始化后的根，不跟随 worktree 切换 |
| `loopRootPointerDirectory` | `~/.dsh/mi-kernel/loop-roots`（也可用环境变量 `MI_KERNEL_POINTER_DIR`） | 存放「会话 → 任务根目录」指针文件（`<rootId>.json`）。指针**不再写进会话日志**：自定义事件类型会让 DSH 拒绝加载整个会话（`unknown to this harness and not marked ignorable`），而插件也无权写 `plugin:` 记录。旧会话里的 `mi-kernel/loop-root` 事件（及迁移后的 `plugin:mi-kernel/loop-root`）仍可读取，但不再写入 |
| `requireOptimizerRotation` | `true` | 新默认启用确认模型轮换；false 仅兼容旧部署 |
| `optimizerSubagentProvider` | `spawn` | fresh 子代理 backend；不能继承父上下文 |
| `singleLoop` | `true` | 是否启用单主循环试行模式（仍需 `MI-SINGLE-LOOP` 标记或 `singleLoopRootSessionIds`） |
| `singleLoopRootSessionIds` | `[]` | 不带标记也按单循环模式处理的根会话 |
| `integrationRepos` | `[]` | 阶段二集成仓库的绝对路径（aiter、ATOM 等）；单循环会话在人类发出 `MI-PHASE2-APPROVED` 之前对这些路径只读。为空时不启用此门 |
| `maxActiveWorkers` | `6` | 单循环模式下活跃 worker 上限；CPU 探索可多于 GPU 卡数，实际 GPU 命令须按授权资源经 gpu-lock 排队 |
| `sealedPathSegment` | `records/sealed` | 单循环模式下根 agent 不得访问的路径片段（隐藏测试集） |
| `worktreeDirectory` | `worktrees` | 没挂载 DSH worktree 服务时，回退路径使用的 worktree 目录（相对仓库根目录）；挂载了服务时，以服务自己的 `directory` 配置为准 |
| `includeRootSessionIds` | `[]` | 从一开始就加入的团队（按 Lead 根会话 ID），不必等第一个 `mi` 任务出现 |
| `excludeRootSessionIds` | `[]` | 插件完全不碰的团队（按 Lead 根会话 ID），例如本机 profile 里排除了 SP4 任务的根会话，因为它用自己获批的连续性插件 |
| `maxContextItems` | `12` | 工作上下文里每一类最多列多少条，超出部分提示用 `team_task_list` 查看 |

### 第 5 步：验证安装

1. 在一个会话里起一个 teammate。下面以模型路由允许列表里的便宜模型为例：
   `spawn_teammate({ name: "probe", description: "smoke test", prompt: "Wait for tasks." , provider: "amd-deepseek-v4.1-flash", model: "DeepSeek-V4.1-Flash" })`
2. Lead 的运行时上下文里应出现 `MI team work (...)`，工具列表里应出现 `mi_candidate_pipeline`。
3. 创建一个带标签的任务：
   `team_task_create({ subject: "smoke", description: "mi-owner: probe\n\nComplete this task with team_task_update, then tell lead \"ok\"." })`
   几秒内这个任务应该变成 `in_progress`、负责人是 `probe`，`probe` 被唤醒，完成任务后给 Lead 回复。
4. 再建一个 `blocked_by` 上一个任务的标签任务，确认前置任务完成后它会被自动派发。
5. 验证权限：让 `probe` 调一次 `team_task_create`、给另一个 teammate 发一次消息、用 `write` 写一个文件，三者都应被拒绝，并给出插件的原因说明。`probe` 没有带写入范围的进行中任务，所以写文件也会被拒。
6. 用完删除测试任务：`team_task_update(action: "delete")`。注意 teammate 的名字不能删除，只能保留或替换。

更完整的验证用集成测试，见下面的"测试"一节。

如果看不到 `MI team work`，按顺序排查：
- 团队工具（`spawn_teammate` 等）是否存在？不存在说明团队插件被禁用了，回到第 1 步。
- DSH 的 stderr 是否有 `disabling profile plugin "mi-kernel-team"`？
- `name` 路径是否正确？

### 停用、卸载与回滚

- **只停自动派发**：把 `autoDispatch` 改成 `false`。
- **卸载插件**：删掉 `mi-kernel-team` 那行 `insert`。任务板数据属于 DSH，不受影响。
- **回滚 profile**：用第 1 步的备份恢复 `package.json`、`cordis.patch.yml`，并把备份里的包目录移回 `node_modules\@deepseek-ai\`。

---

## 使用约定

任务描述里的标签是**独占一行**的纯文本，任务板仍然是唯一的权威状态：

```
mi-owner: implementor     # 就绪后归谁负责（必须是现存的 teammate 名字）
mi-stage: writer          # design | writer | perf | debug | regate | ...
mi-candidate: cand-a      # 同一个候选的任务用同一个值
mi-worktree: C:/.../worktrees/mi/cand-a   # 本任务工作的 worktree（绝对路径，交接时原样转告）
```

- **只有 Lead 创建和指派任务。** teammate 需要别人做事时，用 `send_message` 告诉 `lead`。teammate 自己的工作量，只能派给它自己的子代理。
- **intake 先行。** 启动消息带 `MI-INTAKE`；Lead 先交 intake，再等人类本人发 `MI-G0G1-APPROVED: <确切版本>`，之后才能组队、委派和建任务。
- 每个优化轮次，Lead **先**调用 `mi_design_round({ round, objective, architect, min_families?, min_axes?, axes?, records_dir?, blocked_by? })` 拿到方案空间表，再从表里选候选。Lead 的上下文会显示设计流水线的深度；当设计没有领先于实现时，上下文会提示立即开新一轮，不必等候选结算。
- Lead 创建候选（从方案空间表里选，并用 `sketch` 记录来源）：
  `mi_candidate_pipeline({ candidate_id, hypothesis, design_owner, writer_owner, evidence_owner, sketch?, golden_revision?, repo_dir?, base?, records_dir?, create_worktree?, worktree_path?, blocked_by? })`
  - `sketch` 形如 `r1/F3`；design 任务负责把这个草图扩展成完整的 D1–D3 卡，可以把 D1/D2/D3 的独立分析分给子代理。
  - 返回三个任务 ID，以及 `worktree`、`branch`、`records`。
  - 只有 design 任务会立即派发，后两个按依赖依次自动派发。
  - `repo_dir` 默认是 Lead 的当前目录；worktree 和 records 都必须位于 Lead 当前目录之下。
- 隐藏集测试失败时：
  1. Evidence 完成自己的 perf 或 regate 任务，在自己的 records 写入范围里记录 FAIL 和**公开**复现用例（用例 ID、V 族、错误类别），然后告诉 Lead。
  2. Lead 调 `mi_correctness_debug_round({ candidate_id, reproducer })`，插件依次派发 debug 任务（writer，同一个 worktree）和 re-gate 任务（Evidence）。
  3. 轮数用完后工具会拒绝，这时由 Lead 走 triage。
- 交接要求：
  - writer 和 debug 完成任务时，向 Lead 报告 worktree 路径、分支、commit、源码/构建/代码对象的 hash，以及 golden 版本。
  - 下一阶段收到的派发消息里会带 `Worktree handoff:`。
  - Evidence 只读 worktree，不改动它。
- teammate 并行时，在**同一条消息**里发多个 `subagent` 调用，结果会以通知形式自动回来，不要轮询。给每个子代理分配 worktree 下的独立子目录。
- 任务结果写进记录文件，完成任务时把路径告诉 Lead。任务板没有"结果"字段。

## 已知限制

- 只支持单个 DSH 进程，和 Agent Teams 本身一样。唤醒失败只记日志、不重试；这时 Lead 的上下文里会显示该任务仍由那个成员负责。
- **shell 写入不受拦截**：`pwsh` 等 shell 命令无法可靠判断写入目标，只能靠规则约束它们留在写入范围内。DSH 沙箱的写入根目录是 Lead 的当前目录，不是 worktree。
- 写入范围的判断按路径前缀做；Windows 上不区分大小写，`..` 会被拒绝，符号链接不额外解析。
- **不会自动清理 worktree**：合并或丢弃之后，需要手动执行 `git worktree remove` 并删除 `mi/<candidate>` 分支。
- 子代理列表只显示**正在运行**的子代理，已完成的在父会话的子代理目录里。
- 尚未在 GUI 上用真实的 `compaction-basic` 摘要测过压缩（集成测试已覆盖同一机制），也未在 GUI 上触发 debug 轮次超限。详见提案。
- 同一文件第二次写入时会先碰到 DSH 的"先读后写"策略。它可以恢复，不是写入范围拦截，不要混淆。

## 测试

```powershell
cd <path-to>\MI_Kernel_Agent
# 单元测试：策略逻辑、假服务验证 DSH 接入、真实临时 git 仓库验证 worktree、方案空间检查、团队作用范围、草图溯源、intake 门、worktree（git 回退路径中仓库 hook 不执行、DSH 服务路径恢复 Lead 目录、writer 切目录、teammate 不能建 worktree）（包含旧功能、固定轮次、个人 wiki 门、独立证据及并行准备回归）
node --test dsh_plugin/plugin.test.mjs dsh_plugin/round-loop.test.mjs dsh_plugin/round-tools.test.mjs dsh_plugin/optimizer-rotation.test.mjs
# 集成测试：真实 DSH 0.2.1 服务，只有模型是脚本（8 个用例）
powershell -NoProfile -ExecutionPolicy Bypass -File dsh_plugin/tests/run-dsh-integration.ps1 -DshCheckout <path-to>\deepseek-harness
```

集成测试会把 [`tests/dsh-integration.spec.ts`](tests/dsh-integration.spec.ts) 临时拷到 checkout 的 `packages/experimental/tool-agent-team/tests/` 下运行，跑完删除，不改 checkout 的其他内容。它覆盖旧的七项及固定循环参与方作用域：

1. 三个 teammate 跑完整流水线，包括 worktree 交接和 debug 轮；
2. teammate 越权操作被拦截；
3. 方案空间轮次的完成检查（只交一个方案时被拒，补齐后放行），以及草图溯源（来自未完成轮次或 `REJECTED` 方案族的草图被拒，`SKETCHED` 的通过）；
4. 通过 DSH 真实的 WorktreeService 创建候选 worktree：仓库 hook 不执行，Lead 的目录不变，主 checkout 保持干净，流水线跑完，交接时注明 worktree；
5. intake 门：带 `MI-INTAKE` 的会话，在人类批准前不能派 teammate；冒充成 agent 消息的"批准"无效；人类本人批准后放行；没有标记的会话不受影响；
6. 压缩后 `mi-team:work` 重新注入；
7. 重启后从同一存储恢复并继续派发。

GUI 上的真实验证按上面的"第 5 步"做。
