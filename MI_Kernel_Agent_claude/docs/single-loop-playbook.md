# MI Single Loop 使用流程手册（根据实际任务会话整理）

> 状态：2026-11-05 整理，**临时、未接纳**。内部使用，不要对外发布。
> 来源：本机几个真正用 `MI-SINGLE-LOOP` 跑过的任务会话（用户发出的全部消息）、任务目录里的记录
> （`approved run config`、`state.json`、`progress.md`、交接文档），以及 harness 本身的实现。
> **没有逐条审计 agent 的每一步动作**；下面「现场经验」一节是从人类的指令和任务记录推断的，
> 原因没有逐一核实的地方都标了「未核实」。
> 机器名、PR 地址等具体信息已经泛化为占位符；工具与字段的权威说明见
> [fixed-round-loop.md](fixed-round-loop.md)、启动 prompt 见 [kernel-loop-single.md](../prompts/kernel-loop-single.md)。
> 本手册假定 DSH；没有 DSH 插件时（Claude Code、Codex 等）见 [single-loop-portable.md](../agent/loop/single-loop-portable.md)。

---

## 1. 一页纸：整个流程

```
准备环境与任务目录
   │  DSH 配置、技能、gpu-lock、GPU 节点与时间窗口、golden/baseline 材料
   ▼
Intake（人 + root agent）  ─ root 只写 intake，不动手
   │  目标、shape 与分桶、容差、数值目标、预算、模型表、性能口径(aiter perftest)
   │  人发：MI-G0G1-APPROVED: <具体版本/hash>
   ▼
mi_loop init（固定目标/预算/模型表，自动建 goal，自动启动第 1 个 optimizer）
   │  已有经验证的功能 kernel：带其身份 init（旧路径，G2 已完成）
   │  没有功能 kernel：带 bootstrap init → round 0（宿主驱动，root 不手工做 G2）：
   │    optimizer 只对公开 golden 写出并冻结 functional-v0 → 不同模型验证者建隐藏 golden、
   │    gate、perftest 测功能 kernel（及原生基线）→ 成为冠军/基线；失败换模型重试，超次数暂停
   ▼
每一轮（宿主自动推进，人不需要点）
   optimizer：profile → 同架构 wiki+skill → 已有方法 + 2 个额外 profile 方向 → 实现(可并行 worker) → 冻结交接
   验证者(不同模型、全新上下文)：golden gate → perftest(testGraph=True) 计时 → 记证据
   settle：达标=MET；否则下一轮、换另一个模型的 optimizer
   ▼
MET → 评审 → 人类 G5 验收
   ▼
（另行授权）Stage2 集成 → Stage3 端到端(如需) → 提交/PR
```

关键点：**人只在固定的几个地方出现**——批准 intake、提供/切换机器与时间窗口、验收；
正常失败、没有收益、选方案、换模型都不应该来问人。

---

## 2. 开始前：准备清单

| 项 | 要求 | 参考 |
|---|---|---|
| DSH 环境 | 已按 [dsh-setup-guide.md](dsh-setup-guide.md) 配好，插件已挂载、子代理白名单里至少两个**实际不同**的模型 | dsh-setup-guide |
| 技能 | `kernel-wiki`、`rocprof-report`、`mi355-profiling`（gfx950）或 `mi450-*`（gfx1250）、`gpu-lock` 在 `~/.agents/skills/` | dsh-setup-guide §3.3 |
| 独立任务根目录 | 每个任务一个私有目录，**不要与其他任务共用 `records/`**；先把参考实现、golden 材料、仓库放进去 | §3 |
| GPU 节点 | 明确节点、设备号、容器镜像；共享节点必须用 `gpu-lock`；知道机器是否随时会被收回 | §7 |
| 机时 | 当天/总窗口的机时（例如「今天 12 小时」），由人给出 | §7 |
| 任务输入文档 | 一份 markdown：目标、shape 与分桶、参考实现、工具链版本、约束、交付物 | §3 |
| 性能口径 | 固定为 `aiter.test_common.perftest(testGraph=True)`，需要一个固定 commit 的 aiter | §6 |

---

## 3. 任务目录与输入文档（实际任务采用的布局）

两个已跑过的任务用的是同一类布局，可以直接照做：

```
<TASK>/
  README.md  MANIFEST.md  SHA256SUMS      # 任务说明、文件清单、hash
  reference/            # 只读参考实现（aiter/ATOM 等），agent 不得修改
  golden_baseline/      # golden 与 baseline 材料（原生实现、公开/隐藏用例）
  repo/                 # 私有工作仓库或 worktree，分支前缀固定，如 <task>/*
  records/              # 本任务的账本：批准的 run config、目标、模型表、checkpoint、wiki 依据…
    run-config.approved.md   run-config.vN.json   model-table.vN.json
    targets.approved.md      golden-files.sha256  integration-brief.md
    sealed/             # 隐藏测试集；只有验证者可访问，root/optimizer/worker 一律不得读写
    single-loop/<session>/   # 插件自动生成：state.json、progress.md/json、wiki 回执
  prompts/              # 这次任务的启动 prompt（可由脚本生成），以及每个提交对应的 session prompt
  scripts/  analysis/  results/
```

任务输入文档（人写，agent 在 intake 时尽量从中预填）应包含：

1. 长期目标与交付物（kernel、分支、per-bucket 计时 JSON、profile 证据、已知限制、集成说明）。
2. **分桶**：每个 bucket 的 shape、dtype、layout、权重；是否允许不同 bucket 用不同实现。
3. **数值目标**：每个 bucket 的 `max_ns`（或相对原生基线的加速比）及其推导规则（例如按实测峰值带宽的 80% roofline）。
4. 参考实现与基线：谁是 baseline、谁只是只读契约；golden 不允许修改。
5. 工具链版本固定（例如某个 DSL 版本和它的 pin 寄存器特性）。
6. 预算：`max_rounds`、墙钟、GPU 总时间、正确性调试轮数、并行 worker 数。
7. 提交契约（见 §10）。
8. 阶段范围：Stage1 是否单独交付，Stage2 是否授权，是否要求 e2e。

---

## 4. Intake：人与 root agent 怎么做

### 4.1 发起

第一条消息用 [kernel-loop-single.md](../prompts/kernel-loop-single.md)，首行含 `MI-INTAKE MI-SINGLE-LOOP`，
填入任务输入文档路径。实际用法有三种，都可行：

- 完整模板 + 任务目录（任务根里有生成好的启动 prompt）。
- 一句话指向任务输入文档（「按照 `<plan>.md`，通过 MI-SINGLE-LOOP 实现…」），让 agent 自己补齐 intake。
- 指向上一次任务的**交接文档**，在新 root 里继续（见 §8）。

### 4.2 intake 回复必须包含并经人确认的内容

- 目标、spec、golden、plan 的**版本/hash**，不是口头描述。
- 数值目标与每个 bucket 的 `max_ns`；原生/功能基线的身份。
- **是否已有功能 kernel**（所有 bucket 正确可运行、有独立验证证据）。没有就选 `bootstrap`，写明 `max_attempts`
  （默认 3）以及是否固定原生基线（固定则 round 0 用同一 harness 重测；不固定则功能 kernel 就是比较基线）。
- **模型表**：root 模型、至少两个实际不同的 optimizer 模型及顺序、验证模型池、worker 默认继承 optimizer、
  每个模型的 reasoning effort、成本/去向、fallback（只能是表里另一个已确认模型，或 pause）。
  实际用法里还会单独指定 checkpoint reviewer 的模型。
- **性能口径**（§6）与 aiter commit、harness 参数。
- 预算：`max_rounds`、墙钟、GPU 时间、机器与时间窗口。
- 缺失的决定列成问题，而不是自己假设。

### 4.3 批准

人发 `MI-G0G1-APPROVED: <exact revisions>`（spec、golden、model_table、run-config 等 hash）。
批准前插件拒绝委派、建任务、init。**任何实质变化都要重新批准**，并给新版本号
（实际任务里出现过 v1、v2、v3 以及 `amendment=<hash>` 形式的修订）：目标、spec、golden、分桶、预算、
模型表、目标规则、性能口径、GPU 设备改变。

---

## 5. 运行期：发生什么，人怎么观察

### 5.1 自动部分

`mi_loop init` 之后，宿主自动完成：创建并绑定 DSH goal、启动第一个 fresh optimizer、等其冻结交接、
启动不同模型的全新验证者、结算、未达标则启动下一个模型的 optimizer。root 不再手动
`register_verifier` / `settle`，也不需要「继续」。

### 5.2 人怎么看状态

- **`records/single-loop/<session>/progress.md`**：每轮一行（状态、optimizer 模型、profile、候选冻结数、
  改了多少文件、失败写入、证据 pass/fail、决策），下面是候选表和最近的代码改动（路径+哈希）。
  **控制状态 `state.json` 才是权威；阶段本身不等于有代码或验证进展，要看修改和证据列。**
- 会话里 `mi_loop status`、`mi_loop progress`。
- 分支账本 `records/branches/registry.json` 与每个候选的 `result.json`。

### 5.3 人的常见操作（实际会话里出现过的）

| 目的 | 实际怎么说 | 说明 |
|---|---|---|
| 批准/修订 | `MI-G0G1-APPROVED: <新版本/hash>` | 见 §4.3 |
| 暂停 | 「先终止，等我通知继续」「先 kill 掉，等我通知启动」 | 机器要被占用、需要检查数据时；goal 会被撤销续跑 |
| 恢复 | `resume` / `continue` / 「继续」 | 重启 DSH 后 goal 被撤销续跑，必须由人发一条明确的恢复 |
| 让模型再试一次 | `retry` | 会话里出现很多次；**原因（模型/网络/卡住）没有逐一核实** |
| 指定/切换机器 | 「用 `<node>` 的 GPU `<n>`」「换其他 idle 的 GPU」「`<node>` 回来了」 | 见 §7 |
| 加机时 | 「你今天还有 `<N>` 小时」 | 机时在插件之外，见 §7；墙钟预算在 init 后**不能**改 |
| 改方向 | 「优先考虑 wiki 里的 `<方案>`」 | 作为人类指令，进入下一个 optimizer 的 brief |
| 收缩范围 | 「仅 Phase-1」「先只看这一个点」 | 要重新批准的变化要给新版本 |

注意：每一类「改变」是否需要重新批准，以 §4.3 为准；不要靠口头追加来改变已冻结的目标和预算。
上表都是**人主动**发起的操作；agent 反过来只在四类检查点找人（批准/重新批准、硬停、验收、超出授权；
见 [kernel-loop-single.md §2](../prompts/kernel-loop-single.md) 的检查点表）。重试、选方向、换模型由
optimizer/root 自己决定并记入 `decisions.jsonl`，「retry」不应再需要人来说。

---

## 6. 性能与正确性口径

- **性能只看 `aiter.test_common.perftest(testGraph=True, needTrace=False)`**。这条是人在实际任务里反复强调后写进 intake 的：
  之前有过 agent 没用 perftest 测 baseline、harness 数字比 PMC 还高、需要重新解释 harness 差异的情况。
  固定 aiter commit、`num_iters`/`num_warmup`/`num_rotate_args`，不按候选调参；原生基线和冠军用同一口径重测。
- 这个口径是 graph replay 下的**设备 kernel 时间累加**，不含 kernel 间空闲间隙、launch 延迟和主机时间；报数字时带上这条范围。
  详见启动 prompt §2c。
- rocprof/PMC/ATT/SPM 只做诊断，不排序。
- 正确性：golden 在运行中不变；隐藏测试集只有验证者能访问；FAIL 只返回 case id、V 族、错误类别和公开复现，不给隐藏值。
- 验证者必须是非作者、且模型不同于本轮 optimizer；必须用 `mi_loop record_evidence` 记证据（带 `measurement_log`），不能只在聊天里说结果。

---

## 7. 机器与 GPU 运营（实际任务里占了最多的人工沟通）

从人类消息看，最耗人力的不是优化本身，而是机器：

1. **选机与设备**：人指定节点和设备号；设备可能被他人占用，允许切换到「idle 的 GPU」。
2. **容器**：需要干净容器、指定镜像；之前的路径可能被清掉；agent 应该说明用的是哪个镜像、是否新建容器。
3. **`gpu-lock`**：所有 GPU 命令必须带；**每次用完要释放**；有的节点人会明确说「先不装 lock」或「必须用 lock」，以人的授权为准。
4. **机时窗口**：人按「今天 N 小时」给，agent 需要自己计时并在窗口结束前收尾（「你还有 20 分钟」）。
   这个窗口**不是**插件的墙钟预算（后者只在 init 时固定一次，且从 init 起算）。
5. **机器随时可能被收回或 hang**：出现过节点不可访问、重启、性能异常（只能看相对 baseline 的提升、绝对 roofline gate 暂不算数）。
   处理：先停、确认机器状态、需要时请人重置，再用另一台机器继续；不要自己杀别人的任务、改时钟或全局 profiling。
6. **profiler 限制**：多次怀疑 hang 与 profiler 有关，后来人明确规定「不能用 rocprofiler 抓 PMC，只允许抓 ATT trace」
   或「resume 不要用 rocprofiler 去 profile」。**因果没有逐次核实**，但应当把这类限制写进 intake 的运行约束里，而不是等出问题再说。
7. **带宽实测**：需要 roofline gate 时，用 microbenchmark 实测同数据量的带宽上限，而不是用假设峰值。

建议在 intake 里就写清：可用节点与设备、是否允许 profiler 以及允许哪几类、锁的使用与释放规则、机时窗口与收尾时间。

---

## 8. 预算用尽与「新 root」交接

实际发生过：一个 stage1 运行的墙钟预算（约 1.9 小时）用完，状态 `BUDGET_EXHAUSTED`，候选还只是「源码已提交、没有 code object、没有 GPU 验证」。

- 插件规则：**不能用 `resume` 扩大预算，也不能对同阶段重新 `init`，不能手改 `state.json`**。
- 实际处理：人授权新的窗口，**新建 root 会话（不是子代理）**，让它读一份交接文档继续：
  `records/retry-<date>/NEW-ROOT-HANDOFF.md` + `run-config.json`。交接文档应包含：
  - 为什么需要新 root、旧运行保持不动；
  - 先读什么（run config、不可变 spec、原批准包、上一候选的 result.json、G2 基线、优化优先级）；
  - **当前实际结果、不要夸大**（例如「原生 G2 通过」只是原生，不是候选通过）；
  - 剩余预算与累计计数（旧轮数 + 新轮数 ≤ 总上限；模型 token 和 GPU 政策累计）；
  - 上一次遗留的未结算进程/作业要先核对，不要假设已停止；
  - 新 root 的首批动作和禁止项（不要读写隐藏集、不要手改旧账本）。
- 之后重新 intake 与批准（实际里用的是 `...-RETRY-<date>-vN`），再 `mi_loop init`。
- 经验：**一开始就把墙钟设得足够大**（另一个任务用 48 小时墙钟，另设 10 小时 GPU 总预算，G2 ≤ 2 小时），
  GPU/机时预算由人在插件外管理，不要让墙钟预算成为瓶颈。

---

## 9. 阶段：Stage1 → Stage2 → Stage3

| 阶段 | 内容 | 授权 |
|---|---|---|
| Stage1 | 独立 kernel 的优化与验收（上面的循环） | intake 批准 |
| Stage2 | 把 kernel 集成进 aiter/ATOM 的真实调用路径；golden 要与 ATOM 真实调用路径对齐；清理 PR 中的 records 和中间脚本，只留 kernel 本体与调用相关脚本 | Stage1 MET + 人类 G5 + 单独的 `MI-PHASE2-APPROVED` |
| Stage3（实际任务里做过，不在插件里） | 端到端：模型在 GPU 节点上的 on/off 对比、目标并发点、block size/bucket/pad 的覆盖、是否真的命中融合 | 人的指令；需要单独的验收标准 |

实际踩到的点：

- 单 kernel 看到 30% 提升，e2e on/off 却没有差异——要先确认 e2e 路径**真的走到了新 kernel**、没有引入额外开销。
- 集成要覆盖 serve 参数对应的所有 shape（不同并发下的 indexer 参数、block size 16 和 64、graph 与非 graph 路径）。
- 框架侧要允许不满 bucket 的 shape 走 bucket kernel，kernel 内要有边界处理（pad）。
- 降低 warm cache 的时间，kernel 调用允许 token 维度 pad 与分桶。

---

## 10. 提交与交付约定

实际任务采用的提交契约（可直接沿用）：

1. `Session-Prompt:` 产生该提交的完整 prompt（全文放 `records/prompts/<commit>.md` 并记 sha256）。
2. `Perf-vs-Parent:` 与父提交的 per-bucket 对比表：父 sha、各 bucket ns、差值、roofline 占比、计时口径、验证者 id、证据路径。基线提交写 `none (baseline)`。
3. `Correctness:` 隐藏 gate PASS/FAIL、golden 版本、证据路径。
4. 没有验证者证据的提交标 `Perf: unverified`。
5. 提交正文里**不出现隐藏 golden 的值和节点凭据**。
6. 只推送到批准的目的地；PR 里清理 records 与中间脚本；不修改 kernel-wiki；不越权做 Stage2。

---

## 11. 现场经验与已知问题

| 现象 | 来源 | 对策 |
|---|---|---|
| agent 没用 aiter perftest 测 baseline，数字与其他口径对不上 | 人类消息 | 写进 intake，插件固定 `measurement_protocol` 并要求 `measurement_log` |
| optimizer 轮里没有读 kernel-wiki / skills | 人类消息 | `mi_skill`/`mi_wiki` 回执为每个 actor 每轮的硬前置 |
| 候选停在「只有源码、没有 code object、`RESULT-INVALID`」 | `progress.md` | 要求 optimizer 交接时给冻结的 commit 与 code object；缺失由宿主在同一轮补救，最多 2 次 |
| 墙钟太小导致 `BUDGET_EXHAUSTED` | 实际运行 | §8 |
| 机器 hang / 回收 / 性能异常 | 人类消息 | §7；先停、确认状态、换机 |
| 对 profiler 引发 hang 的怀疑 | 人类消息 | 在 intake 里限定允许的 profiler 类型 |
| 同一会话多次 `retry` / `resume` | 人类消息 | 原因未核实；重启后 goal 被撤销续跑，必须由人 `resume` |
| 在交互 Claude Code 里当 root 时 agent 频繁停下来问人（DSH 下插件会拒绝例行提问） | 用户反馈 | 同一 `HUMAN_POLICY`：只在四类检查点找人，其余自主决定并 `decision` 记录；交互 root 装 Stop hook + `AskUserQuestion` deny，无人值守用无头 driver；见 [single-loop-portable.md §4a](../agent/loop/single-loop-portable.md) |
| 没有先估算就实现、ISA 未读就声称 codegen 正确、候选与 champion 不在同一条件下比较 | 对一份公开性能方法指南的复核（只取方法，不取数字） | 新循环默认 `estimate_policy=required`：proposal 带 `estimate`、冻结候选带 `codegen`、VALID 证据带 `fair_comparison`+`bound_check`；旧运行按 optional，见 [fixed-round §3g](fixed-round-loop.md) |
| 多次批准（v1/v2/v3/amendment） | 人类消息 | 第一次 intake 就把模型表、性能口径、设备、预算写全，减少修订 |
| 并行探索数受 GPU 与机时限制 | 任务配置 | `maxActiveWorkers` 设 2 左右；CPU 侧探索可以更多，GPU 命令仍排队 |
| 没有功能 kernel 时，root 按旧规则「先 G2 再 init」自己写功能 kernel、原生基线、隐藏 golden 和验证者，长期没有严格循环，实际上手工当了数天 optimizer，忘记了 optimizer 循环 | 实际会话 | G0/G1 后直接 `mi_loop init` 带 `bootstrap`：G2 变成宿主驱动的 round 0（fresh optimizer + 不同模型验证者），通过后自动进入 round 1；见 [fixed-round-loop.md §3f](fixed-round-loop.md) |

---

## 12. 最短操作清单（给新用户）

1. 配好 DSH（[dsh-setup-guide.md](dsh-setup-guide.md)），确认插件已加载、白名单里至少两个不同的模型。
2. 建任务目录，放进参考实现、golden/baseline 材料、输入文档。
3. 确认节点、设备、容器、`gpu-lock` 规则、允许的 profiler、机时窗口。
4. 用启动 prompt 开会话，等 intake；逐项核对模型表、性能口径、目标、预算，发 `MI-G0G1-APPROVED: <hash 们>`。
5. agent 调用 `mi_loop init`（没有功能 kernel 时带 `bootstrap`，G2 在 round 0 自动完成；不要让 root 手工做 G2）；此后只看 `progress.md`，不要每轮插手。
6. 机器出问题就暂停、换机、再发一条明确的 `resume`。
7. 达标后评审，人类 G5；需要集成再单独授权 Stage2。
8. 预算用完：写交接文档，新建 root，按 §8 继续。

---

## 13. Prompt 示例

以下是可以直接改写的示例。**数值、路径、名称都是格式示意，不是推荐值**；`<...>` 必须由你填入真实内容。
完整的模板和规则在 [kernel-loop-single.md](../prompts/kernel-loop-single.md)；示例的作用是让第一条消息短而完整，
把细节放进任务输入文档，而不是塞进 prompt。

### 13.1 启动一轮 kernel 优化（第一条消息，只做 intake）

```text
MI-INTAKE MI-SINGLE-LOOP: <任务名>，<算子名>，<gfx 型号>，<dtype 列表>

你是这个 AMD GPU kernel 优化任务的轻量 root controller，采用固定轮次、逐轮更换模型的 single loop。
不创建常驻 Planner/Architect/Implementor 等角色。先读：
  <WS>\MI_Kernel_Agent\AGENTS.md
  <WS>\MI_Kernel_Agent\docs\fixed-round-loop.md
  <WS>\MI_Kernel_Agent\prompts\kernel-loop-single.md   （只按需读相关章节，不复制给子代理）

【任务输入】全部写在 <TASK>\README.md 和 <TASK>\analysis\<输入文档>.md，请先读完再写 intake：
- 长期目标：<一句话目标>，交付 <kernel、分支、per-bucket 计时 JSON、profile 证据、已知限制、集成说明>。
- 任务根目录：<TASK>（私有，独立 records/；不要与其他任务共用）。
- 参考实现（只读，不得修改）：<TASK>\reference\<...>；golden/baseline：<TASK>\golden_baseline\<...>，
  golden 不能修改，baseline 与候选用同一口径重测。
- 工具链（固定版本）：<DSL/编译器及版本>；允许使用 <需要利用的硬件/语言特性>。
- 硬件：<gfx 型号>，节点 <node>，设备 <n>，容器镜像 <image>；所有 GPU 命令带 gpu-lock，用完释放；
  <允许的 profiler：例如只允许 ATT trace，不允许 rocprofiler 抓 PMC>。
- 机时：今天 <N> 小时（Host 时间基准），<HH:MM> 前收尾；节点可能被收回，hang 后先停下并报告，不要自行重置或杀他人任务。
- Workload：分桶见 <TASK>\records\targets.draft.md（shape、dtype、layout、权重）。
- 数值目标：每个 bucket 的 max_ns = <规则>，或相对原生基线的加速比 <X%>。
- 预算：max_rounds <N>，墙钟 <S> 秒（请给足，机时由我在插件外管理），GPU 总时间 <H> 小时，
  正确性调试 <K> 轮，maxActiveWorkers <W>。
- 阶段：仅 Stage1。Stage2（集成）和 Stage3（端到端）未授权。
- 提交契约：见 <TASK>\records\commit-contract.md。

【性能口径（固定）】只用 aiter.test_common.perftest(testGraph=True, needTrace=False)，aiter commit <commit>，
num_iters/num_warmup/num_rotate_args 按 <值>；原生基线与候选都用同一口径重测；rocprof/PMC/ATT 只做诊断。

【模型表（请核对 Session 白名单后提出，我一次性确认）】
- root：<provider/model>
- optimizer 顺序：A <provider/model, effort>，B <provider/model, effort>，C <...>；轮换 A→B→C→A…
- 验证模型池：<provider/model>，<provider/model>；验证者必须不同于本轮 optimizer 与写入模型
- checkpoint reviewer：<provider/model>
- fallback 只能是表中另一个已确认模型，否则 pause

【你现在只需要回复 intake】包含：目标与范围；spec/golden/plan 及其版本 hash；每个 bucket 的目标与基线身份；
模型表（核对实际身份与白名单）；性能口径；机器/机时/profiler 限制；预算；缺失的决定（列成问题，不要自己假设）。
在我发出 MI-G0G1-APPROVED 之前：不启动子代理、不建 worktree、不构建、不运行或 profile GPU。
```

### 13.2 批准（第二条消息，由人本人发出）

```text
MI-G0G1-APPROVED: spec=<sha256> golden=<sha256> model_table=<sha256> run_config=<sha256>
按已批准配置继续。立即调用 mi_loop init（无功能 kernel 时带 bootstrap，max_attempts <N>）。未达标且预算有效时自动续轮并换模型，不逐轮询问。
```

需要修订时（模型表、设备、预算、口径等任何实质变化）发新版本，不要口头追加：

```text
MI-G0G1-APPROVED: <任务名>-A<编号> amendment=<sha256> 改为在 <node> 设备 <n> 上执行，其余不变。
```

### 13.3 最短版本（任务输入文档已经写全时）

```text
MI-INTAKE MI-SINGLE-LOOP: <任务名>
按 <TASK>\README.md 与 <TASK>\analysis\<输入文档>.md 通过 MI_Kernel_Agent 的 single loop 完成 Stage1，
性能只用 aiter perftest(testGraph=True)，所有 GPU 命令带 gpu-lock。先只做 intake，列出需要我确认的决定。
```

### 13.4 运行中的常用指令

| 目的 | 示例 |
|---|---|
| 换机器 | `停掉 <node-A> 上的测试，转移到 <node-B> 设备 <n> 上，仍然带 gpu-lock。这台机器随时可能被收回。` |
| 限制 profiler | `resume。不要用 rocprofiler 抓 PMC，只允许 ATT trace。` |
| 暂停 | `先终止，等我通知继续。` |
| 恢复 | `resume` 或 `MI-LOOP-RESUME`（DSH 重启后必须由我发一条明确的恢复） |
| 收尾 | `你还有 <N> 分钟，把当前状态写进 checkpoint，释放 gpu-lock，不要再启动新的 GPU 任务。` |
| 给方向 | `下一轮优先考虑 kernel-wiki 里的 <方案>，并说明你在 wiki 里查到了哪一页。` |

### 13.5 预算用尽后的新 root 启动（见 §8）

```text
MI-INTAKE MI-SINGLE-LOOP: <任务名>-RETRY-<日期>-v1
按 <TASK>\records\retry-<日期>\NEW-ROOT-HANDOFF.md 继续现有任务（这是新建的 root，不是子代理）。
今天总窗口 <N> 小时，节点 <node-list>，所有 GPU 命令带 gpu-lock。
旧运行保持不动：不要改旧 state.json、started_at、计数或预算；不要复用旧原生基线的 hash 当候选的 hash。
先核对今天的机器、库和镜像身份，重测原生基线，再给出需要我确认的 run config（剩余轮数、模型表绑定）。
```

### 13.6 写 prompt 的几条原则

1. **目标、范围、版本 hash 写在输入文档里，prompt 只引用**；每次改 prompt 都会引出一次重新批准。
2. **性能口径、机器规则、profiler 限制在第一条消息里写全**，不要等出问题再追加。
3. **一次说清模型表和验证模型池**，让 root 去核对白名单和实际身份。
4. 只要求 root 做 intake；**不要**在第一条消息里让它同时开始构建或运行。
5. 缺失的信息让 agent 列成问题，而不是让它假设；批准要带具体版本，不要「同意」「可以」这种口头确认。
