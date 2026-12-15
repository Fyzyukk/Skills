# AMD GPU Kernel Agent Team v2：解读、诊断与组织建议

> **历史设计草案，未启用。** 本文只做组织与 prompt 设计，不启动团队、不执行 kernel 开发或 profiling。本文旧版「Measurement Owner＋两个 Verification Worker＋Adversarial Reviewer」组织图保留为历史推理，不是当前配置。当前以 [角色契约](../../agent/roles/contracts.md)和[一次 checkpoint 审查](../../agent/loop/checkpoint-review.md)为准：一个 Independent Evidence Owner 保持正确性/计量双报告，一个按需 Reviewer 负责 checkpoint 退出。

## 1. 这篇文章真正有用的是什么

[The AI-Native SDLC playbook](https://claude.com/blog/the-ai-native-sdlc-playbook) 的核心不是「给每个传统岗位配一个 agent」，而是：

> 当实现速度提升后，必须重新设计实现前后的决策、交接、验证与治理，否则瓶颈只是换了位置。

但要注意：文章的前提是「写代码不再是瓶颈」。**这条前提不能直接套用到 GPU kernel 开发。** 低层 ISA、数值正确性、硬件行为本身可能仍然是硬瓶颈。你的系统应当测量真实瓶颈，而不是预设 agent 写 kernel 已经足够可靠。

值得迁移的有五点：

| 文章观点 | 对 kernel 团队的含义 |
|---|---|
| 线性阶段变成闭环 | `假设 → 实现 → 正确性 → 测量 → 分析 → 反驳 → 下一轮` |
| 交接依赖版本化产物 | 设计、代码、binary、测量、分析、批准必须能关联到同一实验版本 |
| 验证贯穿实现 | Writer 自测是内循环；独立验收是另一道检查，两者不可互相替代 |
| 人集中在关键门槛 | 不必每次调 tile 都问人；语义变更、预算扩大、prototype 验收、aiter 迁移必须问 |
| skill 是建议，确定性机制才是强制 | 「只有 Writer 能写」「GPU 不得抢占」「不能擅自发布」不能仅靠 prompt 保证 |

### 六阶段到 kernel 开发的映射

| SDLC 阶段 | Kernel 落点 |
|---|---|
| Plan | `intent.md`：目标、workload、约束、预算、数据分类 |
| Design | `spec.md` + `plan.md`：语义契约、验收桶、参考实现、实验 DAG |
| Build | 独立 worktree 的设计与实现，固定 base SHA 与构建隔离 |
| Test | 正确性测试 + 未插桩 benchmark + 独立验收 |
| Deploy | 人工批准精确 prototype → aiter 集成 → 生产回归复核 → 单独发布授权 |
| Maintain | 新 compiler / runtime / workload 触发 rebenchmark，回归写成新 intent |

GPU 时间调度、主机互斥、roofline 条件、counter 证据约束是本领域的扩展，文章没有覆盖。

## 2. 原 prompt 的问题与修改

| 问题 | v2 决策 |
|---|---|
| 「唯一 Writer」与「Writer 用多个 subagent 并行」自相矛盾 | 改为：只有**实现角色家族**能改 kernel；每个实验 worktree 同时只有一个写入者。不是全局一个写入者 |
| tmp 文件作为唯一交接方式 | 改为版本化私有产物为语义事实，任务板只负责调度；消息带路径 + revision + 问题 + needed-by |
| 认为 worktree 能隔离实验 | worktree 只隔离代码。GPU、时钟、AGT/VMP、home/JIT cache 都不隔离。同卡测量必须串行 |
| Designer 让「不同 backend 的 subagent 复核」但未定义 | 必须使用**已批准的不同 backend/model**；不可用时暂停该验收门或取得明确限定范围的豁免，不得静默降级 |
| 模型分配靠默认或隐含假设 | **intake 必须产出逐角色模型/backend 确认表，由你逐行确认**；未确认的行对应角色不得实例化 |
| 角色只会串行干活，不拆解任务 | **每个角色都应拆解任务并用 subagent 并行**（默认 fork）；但独立验收与对抗评审必须 fresh，且 GPU 执行仍串行 |
| Profiler「每个 latency 都抓 ATT + 所有相关 PMC」 | 改为先测未插桩正常延迟；只有需要区分竞争假设时才做最小必要采集 |
| 「optimize to roofline」未定义 | 区分理论 roofline、实测可达 envelope、latency 下界；验收阈值由你按 workload 桶指定，不预设 90/95% |
| 「take over the whole agent loop」无边界 | 在已批准范围内自治；到预算上限、连续 N 轮无改善、安全问题或人工门时停止 |
| 「MI400」当作确定的硬件与工具支持 | 只作为待确认家族标签；实际 SKU / gfx / 工具支持后续核验 |
| gcnasm playground 被当作发布授权 | playground 只是代码试验场，不授权上传内部 wiki、二进制或 trace |

保留你提到的可选 `eta` 角色为**未定义扩展槽**，不猜测其含义、不为它新增常驻角色。

## 3. 推荐的团队构成

```text
User — 目标、语义、预算、权限、关键批准
  ▼
Orchestrator / Lead
  ├── Planner
  ├── Kernel Architect & Performance Analyst
  ├── Measurement & Profiling Owner   ← 两阶段共用同一 GPU 调度器
  │     └── 受限采集 worker（廉价模型）
  │
  ├─ 阶段一：Kernel 优化与原型（playground）
  │     ├── Kernel Implementation Owner
  │     │     └── 每实验 writer worker（互不重叠 worktree）
  │     └── Prototype Verification Worker      ← 灵敏度优先
  │
  └─ 阶段二：扩展与 aiter 集成（aiter）
        ├── aiter Integration Owner（专职）
        └── Integration Verification Worker    ← 覆盖与回归优先

跨阶段按需职能：
  └── Cross-backend Adversarial Reviewer
```

五个核心角色与你最初的设计一致，新增**专职的 aiter Integration Owner**。真正的补强在于：

1. **实现不能认证自己。** 两个阶段各有独立验收。
2. **两个测试 worker 目标倾向刻意不同。** 阶段一问「这个 kernel 对不对、快不快」，阶段二问「放进框架后整个支持面是否安全」。
3. **正式分析必须被反驳。** 用已批准的不同 backend，新鲜上下文，基于证据包而不是作者叙述。
4. **低风险探索批量复核。** 不要求每个灵感都付全额审查成本。

详见 [contracts.md](../../agent/roles/contracts.md) 与 [two-phase.md](../../agent/loop/two-phase.md)。

### 角色内并行

「只有 Lead 创建常驻 teammate」约束的是**编制**，不是禁止角色开 subagent。
每个角色都应先拆解任务，把独立子任务批量扇出。

| | 默认 fork | 必须 fresh |
|---|---|---|
| 适用 | 实现、构建、解码、统计、起草 | 对抗评审、验收判断 |
| 理由 | 继承计划与约定，省去重复交代 | **继承作者上下文即失去独立性** |

最关键的一条边界：**CPU 侧并行，GPU 侧串行。**

- 并行收益大：多候选实现与构建、构建矩阵、ATT 解码、PMC 解析、跨 run 统计、记录起草
- 必须串行：benchmark 计时、profiler 采集——**subagent 也不例外**，同样走 Measurement Owner 调度

其余纪律：每个并行 subagent 分配互不重叠的 worktree 与写入路径；subagent 只产出提案，
合并由派发角色负责；扇出有上限、要追踪、要收敛。

详见 [parallelism.md](../../agent/policies/parallelism.md)。

## 3.1 两阶段划分

| | 阶段一：优化与原型 | 阶段二：扩展与 aiter 集成 |
|---|---|---|
| 实现负责人 | Kernel Implementation Owner | **aiter Integration Owner（专职）** |
| 测试 worker | Prototype Verification Worker | Integration Verification Worker |
| 核心问题 | kernel 本身对不对、快不快 | 框架内是否正确、有没有拖累别人 |
| 性能口径 | kernel 级、未插桩 | 端到端，含调用与 dispatch 开销 |
| 比较基准 | 参考实现 + microbenchmark | 框架现有实现 + 现网基线 |
| 测试倾向 | 灵敏度（宁可误报） | 覆盖与回归（宁可多测） |
| 失败代价 | 浪费优化预算 | **破坏生产** |
| 出口 | G5 人类批准精确 revision | G6 生产评审 → G7 发布授权 |

交接产物是 `integration-brief.md`：写明已覆盖与**明确未覆盖**的 shape/dtype 范围。brief 里标为未覆盖的，就是阶段二必须自己建立证据的地方。

### 灰色地带：阶段二为扩展 shape 而改 kernel

这是最容易出事的地方——扩展 tile 支持必然要动 kernel（加 tile 配置、模板参数、特化分支）。

**边界不划在「能不能动 kernel 文件」，而划在证据失效范围上。** G5 验收的是一个带定义域的断言：*对参数集 `P0`，这套流水正确且性能为 X*；阶段二是把定义域扩到 `P1 ⊃ P0`。改动按对 `P0` 的实测影响分为 Class A/B/C——**分类由实测决定，不由作者意图决定**。

这条判据专门抓一类真实问题：**增加模板参数会改变寄存器分配与 occupancy，影响原本不该受影响的路径。** 源码对 `P0` 逻辑没变，但 VGPR 压力上升导致掉档：按意图是 Class A，按实测是 Class C。

配套机制是在 G5 时**预声明扩展包线**，把边界判断从每次临时争论前移为一次性约定。

分级定义、code object 比对档位与完整流程见 [change-classes.md](../../agent/policies/change-classes.md)。

### 根本解法：阶段一就设计好参数空间

上面的分级是**判据**，不是解法。真正减少灰色地带的办法，是让阶段一把参数化设计做出来：打算支持多大的 tile 范围？哪些流水行为由模板参数调节、哪些是结构不变量？哪些组合根本不可行？

设计到位时，阶段二的扩展是**在已设计轴上实例化** → 绝大多数落在 Class A。此时**频繁出现 Class B 就成了设计缺口的信号**，应作为发现回流，而不是当作常态。

两条配套要求最容易被跳过：**包线必须验证角点，不能只声明**——未编译过的角点在 brief 中只能标「仅解析可行」；**Architect 须设计 tuning 过滤算法**，否则模板轴一多，笛卡尔积立刻失控。

分层过滤策略、实例化数量上限与过滤器审计纪律见 [parameterization.md](../../agent/method/parameterization.md)。

## 4. 落地形式：skill 为主，AGENTS.md 保持小

| 载体 | 应放什么 |
|---|---|
| 启动 prompt | 本次 kernel、workload、路径、设备、模型、预算 |
| Skill | 可复用流程：intake、阶段门、假设循环、停止与恢复 |
| references | 角色权限、产物模式、roofline 与证据方法 |
| `AGENTS.md` | 永远成立的短规则 + 指向 skill 的入口 |
| runtime / hooks / CI | 真正执行写权限、资源互斥、预算、审批 |

必须区分清楚：

- 通用 `agent.md` **没有**跨工具自动加载语义。
- `AGENTS.md`（仓库指令）、`.claude/agents/*.md`（适配器子代理定义）、`SKILL.md`（按需加载过程知识）是三种不同东西。
- **DSH 原生 Agent Teams 不等于 Claude Code subagents。** 不能假设复制 `.claude` 文件就能在 DSH 运行。

## 5. 与现有仓库的衔接

已核对的既有资料：

- `skills/kernel-wiki/` 已有很好的 observability / refusal / evidence 规则，应作为**依赖引用**，不要复制一份。
- `docs/agent-flow.md` 的 hard analysis constraints 可直接继承。
- `workflow/pr-review/` 已经实现了「编排层与 review skill 分离」，思路可复用；但其 `docs/known-limitations.md` 明确记录了**预算未强制、人工回答未持久化、resume 不完整、跨轮隔离未强制**，这些限制必须一并继承，不能只继承「自动闭环」的描述。

已发现的版本漂移（不要照抄旧示例）：

- `prompts/basic-flow.md` 中 ATT 使用 `-i`；当前 `skills/mi450-att-collect/scripts/att_run.sh` 实际参数是 `-n`，且 `-o` 为必填绝对路径。
- ATT SKILL.md 前段与「Who actually produces `ui_output_*/`」一节对输出生产者的描述存在张力，后者更精确。
- `pmc_run.sh` 在架构不匹配时**只 warning 然后继续**（第 136–145 行）。新流程若要求 fail-closed，必须自己实现，不能声称现有脚本已有该检查。
- `AGENTS.md` 与 `CLAUDE.md` 内容已经分叉，尽管 `AGENTS.md` 仍自称 "identical copy"。

**复用 wrapper 前必须检查副作用**：PM skill 涉及租户清理与常驻 daemon，clock-control skill 修改持久状态。超出本次批准范围时不得调用。skill 中存在某个命令，不等于该操作已获授权。

## 6. 建议的推进顺序

1. 审阅本包，确认五角色、独立职能、阶段门、预算与数据边界。
2. 选定 runtime，验证 skill 加载、团队生命周期、消息、任务板、真实模型别名与路由。`dsv4pro`、本地 `glm` 在验证前只是请求。intake 会把解析结果整理成逐角色确认表交你核对——覆盖 lead、planner、architect、两个实现负责人及其 writer、measurement owner 及采集 worker、两个验证 worker、对抗评审者，共 11 行。
3. 把 skill 与 references 打包安装，改用 [kernel-team-launch-short.md](../../prompts/kernel-team-launch-short.md) 作为日常入口。
4. 单独审阅后再合并 [AGENTS.md](../../AGENTS.md)，避免与现有规则冲突。
5. 在无硬件的合成产物上跑 [kernel-team.md](../../evaluation/cases/kernel-team.md)，再验证权限、调度互斥与审批可审计性。
6. 粘贴启动 prompt；**首答只做 intake**，批准后才进入有界实验循环。
