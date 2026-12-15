# 可移植 single loop：不依赖 DSH 插件运行同一个固定循环（2026-11-05，试行，**未接纳**）

> INTERNAL-ONLY。只换宿主，不换设计：轮次、round 0 bootstrap、模型表、wiki+skill 回执、两个额外 profile
> 方向、aiter perftest 性能基础、独立验证、Stage2 和预算的**语义**仍以
> [kernel-loop-single.md](../../prompts/kernel-loop-single.md) 和 [fixed-round-loop.md](../../docs/fixed-round-loop.md) 为准；
> 本文只说明在 Claude Code、Codex 或其他 CLI agent 上**怎样执行**它，以及哪些约束在那里变弱。
> 验证状态：`loop-cli` 有 CPU 离线测试（`node --test dsh_plugin/loop-cli.test.mjs`，2026-11-05 本机 10/10 通过）；
> 无头 driver 和宿主示例由另一处并行编写，本文写作时**尚未在仓库中出现**，其参数以它们自己的 `--help`/注释为准；
> 整个可移植路径**未经 GPU 端到端验证**，Codex 路径的每个参数**待核实**。

## 0. 设计回顾（只列要点，细节看链接）

| 要素 | 在本模式中的含义 | 权威出处 |
|---|---|---|
| 关口 | intake 只写方案；人类 `MI-G0G1-APPROVED: <版本>` 之前不建任务、不跑 GPU；批准文本原样作为 `init --approval` | [AGENTS.md](../../AGENTS.md)、[task-loop §1](task-loop.md#1-intake-first) |
| 轮次 | round r：PROFILE → WIKI_ANALYSIS → IMPLEMENT → handoff（全新 optimizer）→ VERIFY（全新、非作者、不同模型的验证者）→ settle（root/driver） | [prompt §4](../../prompts/kernel-loop-single.md)、[fixed-round §1](../../docs/fixed-round-loop.md) |
| round 0 | 无功能 kernel 时 `init` 带 `bootstrap`；optimizer 只对公开 golden 冻结 `functional-v0`，验证者建/用 sealed golden、perftest 定基线；不计入 `max_rounds`，计入墙钟 | [fixed-round §3f](../../docs/fixed-round-loop.md) |
| 模型表 | `optimizer_models` ≥2 个**实际不同**的模型，相邻轮不同；验证者模型 ≠ 当轮 optimizer 与本轮写入路由；intake 确认一次 | [prompt §2b](../../prompts/kernel-loop-single.md)、[fixed-round §3c](../../docs/fixed-round-loop.md) |
| 回执 | 每个 actor 每轮自己取 wiki（`wiki`）和方法（`skill`）回执；他人、上一轮或宿主自带的 skill 加载不算 | [fixed-round §3、§3e](../../docs/fixed-round-loop.md) |
| 两个额外方向 | `analyze` 里恰好两个 `profile_directions`，机制不同 | [fixed-round §3b](../../docs/fixed-round-loop.md) |
| 性能基础 | 只用固定 commit 的 `aiter.test_common.perftest(testGraph=True)` 排序；VALID 证据必须带 `measurement_log` | [prompt §2c](../../prompts/kernel-loop-single.md) |
| 估算 / codegen / 公平比较 | `estimate_policy`（新循环默认 required）：`analyze` 每个 proposal 带 `estimate`（劣于基线即 drop，全 drop 写 `no_implementable_route`），`handoff` 每个冻结候选带 `codegen`（ISA 放 `records/`），VALID `evidence` 带 `fair_comparison` + `bound_check`；`loop-cli` 与 DSH 用同一组引擎函数校验，`--help` 有 JSON 示例 | [fixed-round §3g](../../docs/fixed-round-loop.md)、[prompt §4b](../../prompts/kernel-loop-single.md) |
| 预算/停止 | `max_rounds`、`max_wall_seconds` 写入 state；停止原因只有 permission/safety/budget/human_pause | [prompt §8](../../prompts/kernel-loop-single.md) |
| Stage2 | 需要 Stage1 MET、G5 和单独的 `MI-PHASE2-APPROVED`；`loop-cli init` **只建 stage1**（见 §8） | [fixed-round §5](../../docs/fixed-round-loop.md) |

## 1. 选哪种模式

| 模式 | 组成 | 适用 |
|---|---|---|
| **DSH 插件** | `mi_loop`/`mi_wiki`/`mi_skill` 工具 + 宿主自动推进 + 运行时 goal | 首选。约束最强 |
| **可移植 + driver** | `dsh_plugin/loop-cli.mjs`（账本与关口）+ `dsh_plugin/loop-driver.mjs`（无头循环）+ 宿主 CLI（Claude Code / Codex） | 没有 DSH 时跑真实任务 |
| **可移植 + 交互 root** | `loop-cli` + 一个交互式会话充当 root，按 `next` 手动起子代理/进程 | 调试、小任务、driver 不可用时 |
| **纯 markdown** | 只把 prompt 贴给 agent，没有账本 | 只用于讨论/演练；不用于产出可采信的结果 |

**约束对比。** 强制 = 工具拒绝违规调用；审计 = 只能事后用 `check`/记录发现；自觉 = 只靠 prompt 和模型遵守。

| 约束 | DSH 插件 | 可移植 + driver | 可移植 + 交互 root | 纯 markdown |
|---|---|---|---|---|
| 运行中不问例行问题（§4a） | 强制（`ask_user_question` 被拒） | 结构性：无头进程没有人类通道，示例另加 `--disallowedTools AskUserQuestion` | 部分：hook 把 `AskUserQuestion` 交给 `gate` 拒绝并记录，Stop hook 阻止 RUNNING 时结束；纯文本提问拦不住 | 自觉 |
| 每轮全新 optimizer | 强制（宿主启动新 agent，id 由宿主给出） | 新进程 = 新上下文（driver）；账本拒绝重复 id，但 id **自报** | 自觉 + 账本按自报 id 拒绝 | 自觉 |
| 相邻轮不同模型 | 强制到路由层（不能证明两个名字背后真是不同模型） | 账本强制**声明的**路由；实际跑哪个模型取决于 hosts.json 和宿主，无证明 | 同左，且取决于 root 真按 `next` 的模型起子代理 | 自觉 |
| wiki + skill 回执 | 强制（宿主证明调用者） | 账本强制：`profile`/`analyze`/`evidence`/代码写入前缺回执即拒，但按**自报** actor；不能证明模型读懂 | 同左 | 无 |
| 独立验证者 | 强制（driver 启动并登记；只收它对精确 binary 的证据） | 账本强制自报身份与路由；"非作者"只覆盖经 `gate` 报告过的写入，shell 写入不可见 | 同左，更依赖 root 自律 | 自觉 |
| sealed 隐藏测试 | 强制（文件工具和含该路径的 shell 命令，对 root 与作者；shell 识别是启发式） | **经 `gate` 审查**：`loop-cli gate` 对非验证者拒绝任何参数文本含 `records/sealed` 的调用（文件工具与 shell 命令，对 root 和作者；`--sealed-segment` 可改片段），另拒 sealed profile 路径和 manifest；但前提是宿主真的调用了 `gate`（Claude Code hook 会调，Codex 无 hook 则只是自觉），shell 的改写（变量拼接、base64）仍可绕过 | 自觉（建议调 `gate`） | 自觉 |
| perftest 日志 | VALID 必须带 `measurement_log`（记 hash）；内容真伪不可证 | 同一账本规则；`check` 复核 hash 未变 | 同左 | 自觉 |
| 预算 | 轮数、墙钟强制；GPU 机时、模型费用由人在插件外管理 | 轮数、墙钟强制（`next`/`assign-optimizer`/`resume`）；GPU、费用自觉 | 同左 | 自觉 |
| 自动推进 | 事件驱动宿主控制器 | driver 进程循环；driver 退出即停 | 无：root 每步手动 `next` | 无 |
| goal 续跑 | DSH 运行时 goal，重启解除武装，人类直接恢复 | 无运行时 goal；state.json 持久，重新运行 driver 即续跑 | 可选 Claude Code Stop hook 阻止 root 提前结束（§3） | 无 |

**对可移植模式必须如实说的话：**
- actor 身份是**自报**的（`--actor`/`MI_LOOP_ACTOR`），`--approval` 文本也是自报的；`loop-cli` 没有宿主证明。
  角色规则只在身份如实传递时成立；`check` 只能发现账本里的不一致。
- hook 只拦截宿主暴露的工具；shell、MCP、脚本或别名路径都能绕过。`gate` 的 shell 识别是启发式。
- driver 提供自动化和全新上下文，**不提供 OS 隔离**：所有 actor 以同一 OS 用户、在同一文件系统上运行，
  技术上都能读 `records/sealed`、改 `state.json`。需要真正隔离时用不同 OS 用户/容器/文件权限，这超出本文范围。

## 2. 前置条件与安装

| 项 | 要求 |
|---|---|
| Node | ≥ 22（`loop-cli` 只用 Node 内置模块，不需要 `npm install`）。本机实测 v24 |
| 仓库 | 本仓库的一份 checkout，记为 `<REPO>`；命令一律用 `node <REPO>/dsh_plugin/loop-cli.mjs`（下文写作 `LC`） |
| 任务根 | 每个任务一个私有目录 `<ROOT>`（布局同 [playbook §3](../../docs/single-loop-playbook.md)），`--root <ROOT>`；不要与别的任务共用 `records/` |
| kernel-wiki | 默认 `--wiki-root <REPO>/skills/kernel-wiki`；`init` 把实际根写进 state，之后不必再传 |
| 方法 skill | 回执来自 `LC skill --name X`，默认读 `<REPO>/skills/X/SKILL.md`（`--skills-root` 可改），**不依赖**宿主的 skill 机制 |
| 宿主 skill（可选） | 让宿主自身也能发现 skill：Claude Code 用 `~/.claude/skills/<name>` 或项目 `.claude/skills/<name>`，做 junction/symlink 指向 `<REPO>/skills/<name>`（Windows：`New-Item -ItemType Junction`，Linux：`ln -s`）。Codex 的 skill 目录**待核实**。宿主加载不产生回执 |
| gpu-lock | 不在仓库中，向维护者索取，放进宿主的 skill 目录；GPU 命令一律在 gpu-lock 下执行 |
| 模型 | 模型表里每个路由都必须是该宿主**实际能调用**的不同模型（§3） |

注：本仓库现有 `.claude/skills/mi-kernel-wiki/` 是一个没有 `SKILL.md` 的目录（2026-11-05 观察），不等于 `skills/kernel-wiki`，不要依赖它。

## 3. 按宿主配置

### 3a. Claude Code

- **指令**：Claude Code 读 `CLAUDE.md`，本仓库的 [CLAUDE.md](../../CLAUDE.md) 指向 [AGENTS.md](../../AGENTS.md)。
  actor 进程的工作目录若是任务根而不是仓库，它**读不到**这两个文件：driver 的 brief + HOST ADAPTER 块必须自带不变式（AGENTS.md 末尾的提醒）。
- **无头 driver（推荐）**：每个 actor 是一个 `claude -p` 进程，例如
  `claude -p --model {model} --append-system-prompt-file {brief_file} "{prompt}"`（示意；以 host-examples 为准）。
  无头进程不能逐个确认权限，需要预先放行工具（`--allowedTools` / `--permission-mode` 等），放行范围就是该 actor 的实际权限——
  不要用跳过全部权限的选项代替想清楚的放行列表。各参数名请用本机 `claude --help` 核实。
- **hook（可选，加强）**：
  - PreToolUse：把 `Write/Edit/MultiEdit/Bash/Read/WebSearch/WebFetch/AskUserQuestion` 映射为
    `LC --actor $MI_LOOP_ACTOR gate --tool write|edit|bash|read|web_search|ask_user_question --data <args.json>`，`allow:false` 时拒绝；
    `gate` 已含 sealed 路径拒绝（见 §1 表）；示例 hook 另在 CLI 不可用时对状态文件和 sealed 路径**关闭式**拒绝。hook 也是 author 记录的来源，不装 hook 时作者身份靠自报。
  - Stop：actor 结束前查 `LC --actor $MI_LOOP_ACTOR status` 的 `needs`/下一步（如 optimizer 未 handoff）并阻止过早结束；
    交互 root 可用它在 `next` 不是 `done/stopped` 时阻止结束（替代 goal 续跑）。注意 Claude Code 的防死循环字段，避免无限阻止。
  - 放在 driver 为单个进程指定的 settings 文件里（如宿主支持按进程指定），不要放进对所有会话生效的项目 `.claude/settings.json`。
  - 交互模式下多个子代理共享同一进程环境，hook 很可能**无法区分**是哪个 actor 在调用（未核实）；那时 per-actor 关口不可靠，只剩账本命令本身的检查。
- **`.claude/agents/*.md`（可选，仅交互 root）**：可为 optimizer/验证者各定义一个子代理，frontmatter 指定模型；子代理是新上下文，但身份仍自报。
- **模型轮换**：需要 ≥2 个该宿主实际可用、实际不同的模型，例如不同的 Claude 模型，或经网关接入的其他模型。
  同一模型的别名、端点或推理强度只算一个身份（[prompt §2b](../../prompts/kernel-loop-single.md)）。
  hosts.json 可以把不同模型映射到不同宿主（如模型 A 用 Claude Code、模型 B 用 Codex），允许混用。

### 3a-1. Claude Code 的 `/goal`（交互 root 的持续执行，2026-11-05 在 v2.1.268 上核对）

本机 Claude Code v2.1.268 自带 `/goal <条件>`：设定后 Claude 在结束前由**另一个评估器**检查条件，不满足就继续工作；`/goal clear` 取消；
支持非交互：`claude -p "/goal <条件>"`。实测（一个只写文件的玩具条件，约 0.10 美元）：条件满足后结束，评估用的是另一个较小的模型。
对应 DSH 的运行时 goal，可以让交互式 root 不用人说「继续」。建议写法（条件必须能由**对话记录**证明，所以要求 root 每步把 `loop-cli` 的输出打印出来）：

```text
/goal 会话 <S>（任务根 <ROOT>）的最近一次 `node <REPO>/dsh_plugin/loop-cli.mjs --root <ROOT> --session <S> next` 输出为 done（MET 或 BUDGET_EXHAUSTED）或 stopped（并已把 stop 原因告知人）；运行中不得以提问结束，决策一律用 loop-cli decision 记录。
```

注意：
- 评估器只看对话，不读账本：条件里要求 `next` 的输出出现在对话里，不要写成「账本里是 MET」。
- 它不替代 Stop hook 和 AskUserQuestion 的 deny；两者可以叠加（goal 管「没完成不许停」，hook 管具体的提问和写入）。
- **端到端试跑（2026-11-05，CPU 合成任务，bootstrap round 0）**：`claude -p "/goal ..."` 作 root，用 `--agents` 定义 4 个子代理（optimizer、验证者各一个 sonnet 版和 opus 版）；root 自己跑 `next`、`assign-optimizer`、`register-verifier`、`settle`，起 sonnet 子代理做 optimizer、opus 子代理做验证者，最后 `next` 输出 done/MET 时 goal 满足并结束。31 轮对话、约 9.7 分钟、2.68 美元；root 记了 5 条决策、提问次数 0；`check` 无违规；评估器用的是另一个小模型（haiku）。`--agents` 的 JSON 在 Windows PowerShell 里传参时双引号要转义成 `\"`，否则报 `Invalid --agents configuration`。子代理与 root 共用进程环境，PreToolUse hook 区分不了 actor，本次只对 AskUserQuestion 装了 hook。
- 长时间（数小时）运行下 `/goal` 的行为（上下文压缩后是否保持、评估器成本、是否有轮数上限）**未验证**；无人值守仍建议用无头 driver，它每个 actor 都是全新上下文。
- 这是 Claude Code 的功能；Codex 是否有等价功能未核实。

### 3b. Codex（全部参数**待核实**：作者机器未安装 Codex）

- **指令**：Codex 自动读取 `AGENTS.md`（从工作目录向上查找的行为待核实）；任务根不在仓库内时同样要靠 brief 携带不变式。
- **每个 actor 一个进程**：`codex exec -m {model} ... "{prompt}"`（示意）。工作目录参数、沙箱/审批模式、JSON 输出、配置覆盖等参数名**待核实**。
- **沙箱风险（待核实）**：Codex 的沙箱可能挡住网络和 `/dev/kfd`、`/dev/dri` 等 GPU 设备节点，使 build/GPU 命令失败；
  放宽沙箱等于放宽 actor 权限，须由人决定。
- **hook**：本文不假设 Codex 有与 Claude Code 等价的 PreToolUse/Stop hook；没有时只剩账本命令自身的检查（关口变为自觉）。
- **模型**：同 3a，`-m` 指定的模型必须与模型表路由一一对应且实际不同。

### 3c. hosts.json（driver 用）

`models` 下的键必须与模型表一致：`provider/model`，或 `model_identity`；每项是 **argv 数组**（`shell:false`，不经 shell）。
字段：`command`、可选 `repair_command`、`prompt`（`stdin`｜`arg`｜`file`）、`cwd`、`env`、`timeout_s`、`kill_grace_s`、`model_arg`，以及按角色覆盖的 `optimizer` / `verifier`；可选 `default` 项。
占位符：`{model} {model_arg} {provider} {route} {model_identity} {actor} {role} {brief_file} {prompt} {task_root} {session} {host_session}`；未知占位符或字段是错误，会一次报出全部问题。
完整示例（含 Claude Code 与 **未验证**的 Codex 项，标注了需自行核对的参数）见 [driver-hosts.example.json](host-examples/driver-hosts.example.json) 与 [host-examples/README.md](host-examples/README.md)。形状示意：

```json
{
  "models": {
    "<providerA>/<modelA>": { "command": ["claude", "-p", "--model", "{model_arg}", "--output-format", "json"], "model_arg": "opus", "prompt": "stdin", "cwd": "{task_root}", "timeout_s": 7200 },
    "<providerB>/<modelB>": { "command": ["codex", "exec", "-m", "{model_arg}", "-"], "model_arg": "<codex model>", "prompt": "stdin" }
  }
}
```

模型表里没有映射的路由，driver 无法启动它；不要用别的模型"顶替"——那是静默替换，按 [prompt §4a](../../prompts/kernel-loop-single.md) 应暂停。

## 4. 运行步骤

所有命令都带 `--root <ROOT> --session <S>`，下文省略。root 命令运行时**不要**设 `MI_LOOP_ACTOR`（或设为 `<S>`）。

1. **intake（人 + root）**：同 [playbook §4](../../docs/single-loop-playbook.md)。intake 回复给出模型表（含每个路由在本宿主上如何启动）、性能基础和预算。
2. **init**（人类批准之后，只一次）：
   `LC init --config cfg.json --approval "<人类原文 MI-G0G1-APPROVED: ...>"`。
   `cfg.json` 就是 [fixed-round §2](../../docs/fixed-round-loop.md) 示例中 `data` 的内容；无功能 kernel 用 `bootstrap` 变体。
   返回包含 `next`（预览：第一个 optimizer 的模型和 brief）。同一 session 不能再次 init。
3. **driver**：`node <REPO>/dsh_plugin/loop-driver.mjs --root <ROOT> --session <S> --hosts hosts.json [--max-steps N] [--poll-ms N] [--dry-run]`。
   先 `--dry-run` 看它打算启动什么。driver 循环 `next`：为每个 optimizer/验证者起一个全新宿主进程（模型按 hosts.json），
   在 brief 前加 HOST ADAPTER 块（把 `mi_loop`/`mi_wiki`/`mi_skill` 映射为 `LC` 命令，即 `assign-optimizer` 返回的 `cli_usage`），
   进程结束后 `finish-actor`，按 `next` 执行修复、`settle`。退出码：0 完成（MET/预算耗尽），3 停止（PAUSED），2 错误，4 达到 `--max-steps`，130 被信号中断。driver 永不自动 `stop`/`resume`/`init`，遇到错误只退出 2 由人决定。同一 root 同时只允许一个 driver（锁文件）。
4. **观察**（任何时候，只读）：`LC status`、`LC progress`（`records/single-loop/<S>/progress.md`）、`LC check`（违规列表 + 不可检查项）。
5. **人类干预**：
   - 暂停：`LC stop --reason human_pause --detail "<原因>"` → driver 的下一次 `next` 得到 `stopped`，退出 3。
   - 恢复：`LC resume` 后重新运行 driver。permission/safety 停止需要
     `LC resume --resolved-stop-code <code> --approval "<新的人类批准原文>"`；预算耗尽不能 resume。
   - `resume`/`--approval` 不核实是不是人类说的：**只在人类明确指示后**执行。

**交互 root（不用 driver）时 root 的每一步**（等同 driver 做的事）：

| `next` 返回 | root 做 | 不做 |
|---|---|---|
| `start_optimizer` | 取一个**新**的唯一 id；`LC assign-optimizer --actor <id> --model <返回的 model>`；用返回的 `brief` + `cli_usage` 在该模型上起一个**全新**子代理/进程，令其 `MI_LOOP_ACTOR=<id>` | 自己做 profile/分析/实现；换模型；复用旧 agent |
| `wait_optimizer` / `wait_verifier` | 等它结束，然后 `LC finish-actor --actor <id> --status finished\|failed\|interrupted` | 给它出主意、替它写 handoff |
| `start_verifier` | 新 id；`LC register-verifier --actor <vid> --model <返回的 model>`；用返回的 brief 起全新子代理 | 用 optimizer、worker 或自己当验证者 |
| `repair_optimizer` / `repair_verifier` | 同一 actor id、同一模型**新起进程**并附 message + brief（CLI 只接受原 id，换 id 会被拒绝）；hosts.json 的 `repair_command`（如 Claude 的 `--resume {host_session}`，**未核实**）可续原会话 | 自己补缺失的调用或证据 |
| `settle` | `LC settle` | 改证据、改目标 |
| `done` / `stopped` | 报告（[prompt §8](../../prompts/kernel-loop-single.md)）；MET 后 Reviewer、G5 由人 | 宣称 G5/G7；再 init |

root 在任何模式下都不得：用别的 actor 的 id 调用命令、手改 `records/single-loop/**`、在运行中问例行问题、读写 `records/sealed`。

**optimizer 内部的 worker**：`loop-cli` 没有 `mi_worker`/`mi_branch`。optimizer 可用宿主自己的子代理机制或依次实现，
worktree 用 git 手工建立；每个 worker 用**自己的** `--actor <worker-id>` 取 `wiki` 回执（不装 hook 时写入关口是自觉）。
handoff 时把每个候选的精确身份内联在 `candidates`（或公开 manifest）里，不要依赖 `records/branches/registry.json`。

## 4a. 人的参与点与自主决策

规则全文是 `dsh_plugin/round-loop.mjs` 的 `HUMAN_POLICY`（已写进 optimizer/验证者 brief、root 上下文和提问拒绝信息）；此处只列要点。

| 检查点（只有这些找人） | 内容 |
|---|---|
| (a) 批准 | intake G0/G1；goal/spec/golden/targets/budgets/模型表/测量协议的实质变更需重新批准 |
| (b) 硬停 | `stop --reason permission\|safety\|budget\|human_pause`（含 `bootstrap-baseline-failed`、已批准模型不可用） |
| (c) 验收 | G5、corpus 准入、Stage2/Phase-2 进入、G7、任何 push/PR/发布 |
| (d) 超出授权 | 他人作业、硬件/全局状态、凭据、安装、重启、新机器 |

| 谁自主决定 | 决定什么 |
|---|---|
| optimizer | 方向/proposal（wiki + 两个 profile 方向：对最差 bucket 预期收益最大、falsifier 最清楚、成本/风险最低，平局取最便宜的 falsifier）、候选数、worker 划分、测试顺序、预算内调试、有歧义 spec 的最保守解读（记假设 + 测试） |
| 验证者 | 冻结协议内的测量细节（用例顺序、失败重跑、附带哪些诊断） |
| root/driver | 流程：按 `next` 重试、换确认表内的下一个模型、无收益轮/结构审查后按循环规则继续 |

**决策日志。** 每个自主决定写 `LC --actor <id> decision --topic T --chosen C [--options "a|b|c"] [--why W]`
（DSH：`mi_loop decision`），追加到 `records/single-loop/<S>/decisions.jsonl`（actor、role、round、ts、topic、options、chosen、why）。
root 和所有已登记 actor 可写。`status` 显示 `decisions_count`、`question_attempts`；`check` 把提问尝试列为 note，不算违规。

| 宿主 | 怎样落实 |
|---|---|
| DSH 插件 | 插件拒绝 `ask_user_question`（RUNNING 时），拒绝信息带规则和 `decision` 用法 |
| 可移植 + driver | 提问不可能：无头进程无人应答，HOST ADAPTER 写明规则，Claude 示例加 `--disallowedTools AskUserQuestion` |
| 交互 Claude Code root | 必须装 Stop hook 和 `AskUserQuestion` deny（见 [host-examples/README](host-examples/README.md)）；每步后 `next`；`gate` 拒绝并记录 RUNNING 时的提问 |
| Codex | 自觉（无 hook） |

**如实的局限。** 模型仍可以用一段纯文本问题结束回合，没有 hook 能完全拦住；Stop hook 只在 RUNNING 时阻止结束，
且连续阻止 `MI_LOOP_STOP_MAX_BLOCKS` 次无进展后放行（被拒的提问不推进 revision，不算进展）。无人值守请用 driver。

## 5. 文件布局与谁能写

| 路径（`<ROOT>` 下） | 写入者 | 说明 |
|---|---|---|
| `records/single-loop/<S>/state.json` | 仅 `loop-cli`（加 `.lock`，原子保存） | 权威账本，与 DSH 插件同一格式；任何 actor 手改都是违规（`gate` 拒绝写工具，shell 只能自觉） |
| `records/single-loop/<S>/progress.json`、`progress.md`、`progress-rounds/` | 仅 `loop-cli` | 视图，不是证据 |
| `records/single-loop/<S>/wiki/r<round>/<actor>-<purpose>-<rev>.json` | 仅 `loop-cli wiki` | wiki 回执产物 |
| `records/single-loop/<S>/decisions.jsonl` | 仅 `loop-cli decision`（DSH：`mi_loop decision`） | 自主决策日志（§4a），只追加 |
| 候选 worktree、kernel 源码 | 当轮 optimizer 及其 worker | 写之前 `gate --tool write`/`edit` 记录作者 |
| `records/` 下的本轮记录（wiki-basis、wiki-feedback、design-space、公开 manifest） | 当轮 optimizer | 公开，不得放隐藏数据 |
| `records/sealed/` | 仅验证者 | 隐藏 gate 集；可移植模式下经 `gate`/hook 拒绝，不是 OS 隔离 |
| 证据文件、`measurement_log`、profile | 验证者（写在 `records/` 下）；optimizer 的 profile 产物 | 账本记录 path + sha256，`check` 复核 |
| `records/goal.md`、`records/spec.md` | 无人（运行中钉死） | 改验收合同需要人类重新批准 |

## 6. 故障处理

| 情况 | 处理 |
|---|---|
| actor 进程崩溃/非零退出 | driver 以 `finish-actor` 记结束：退出码 0→finished；非 0 或超时→failed（先 SIGTERM，宽限后 SIGKILL；Windows 用 taskkill）；人 `stop`/墙钟到/信号→interrupted；宿主起不来→interrupted 且 driver 退出 2（配置错误不消耗轮次）；`next` 给出有界同轮修复（默认每角色 2 次，`--repair-limit`），用尽则本轮记 `protocol-incomplete` 并在原预算内进入下一轮/下一个模型。不是性能负例 |
| actor 挂住 | 人或 driver 终止该进程，`LC finish-actor --actor <id> --status interrupted`；GPU 挂起或设备健康不明时 `LC stop --reason safety` |
| driver 自身崩溃 | 账本不受影响。重新运行 driver：它会核对该 actor 的运行记录，进程已死则记 interrupted 并同 id 修复；进程仍活着（或在另一台主机上启动）则退出 2 且不改动状态，由人处理。POSIX 上 driver 被 SIGKILL 时宿主进程可能残留 |
| 锁 | `state.json.lock` 超过 120 s 自动视为陈旧；`check` 报 `stale-lock`。只有确认没有 `loop-cli` 进程时才手动删除 |
| `state.json.tmp` 残留 | 中断的写入；`state.json` 是最后一次完整保存，`check` 会报告 |
| 预算耗尽 | `next` 返回 `done`/`BUDGET_EXHAUSTED`；`resume` 拒绝；不手改 state、不对同一 session 重新 init |
| 需要新预算/新窗口 | 按 [playbook §8](../../docs/single-loop-playbook.md) 写 NEW-ROOT-HANDOFF，重新 intake 与人类批准，用**新的 session id** init；旧账本只读保留 |
| 模型不可用 | `next` 以 permission 暂停（`optimizer_model_unavailable` 等）；修好宿主/hosts.json 后 `resume`，不静默换模型 |

## 7. 模式间迁移

- 两种模式读写同一 `records/single-loop/<S>/state.json` 和进度文件：任一方都可以 `status`/`progress`/`check` 查看另一方建立的运行。
- **一个 session 同一时刻只能有一个推进者**：不要同时跑两个 driver，也不要在 DSH 自动推进仍武装时用 driver/交互 root 推进同一 session。
  锁只保证单条命令原子，不协调两个控制器。
- 切换推进者（未测试，谨慎）：在原控制器中暂停（DSH：`mi_loop stop human_pause`；可移植：`LC stop`）→ 确认原 actor 全部结束并已记为 finished/interrupted
  → 在新模式中 `resume` → 启动新的推进者。actor id 在两种模式中都必须唯一。
- DSH 建立的运行由 `loop-cli` 推进时，失去 DSH 的宿主证明和运行时 goal；反之 `loop-cli` 建立的 state 标有 `host.kind=loop-cli`、`actor_attestation=self-declared`，
  事后审阅应按自报身份对待其历史。

## 8. 局限

- 身份与批准自报；hook 可绕过；无 OS 隔离（§1）。`check` 的 `not_checkable` 列出它不能检查的内容。
- `loop-cli` 没有 `configure_models`（改模型表要新 session 或 DSH）、没有 `mi_worker`/`mi_branch`、没有运行时 goal 和 `max_goal_rounds`。
- `loop-cli init` 拒绝 `phase="stage2"`：Stage2 目前只能经 DSH 插件进入，或另行设计后再批准。
- GPU 机时、模型费用预算不由账本执行；GPU 互斥只靠 gpu-lock。
- 账本不能证明验证者真的跑了 GPU、`measurement_log` 是真实输出、或两个模型名背后是不同模型。
- driver（[loop-driver.mjs](../../dsh_plugin/loop-driver.mjs)）的测试用假宿主在 Windows 上通过，真实 SIGINT 测试只在 POSIX 运行（未在 Windows 测）；**从未接真实的 Claude Code 或 Codex 会话跑过**；hook、`--resume`、`--append-system-prompt-file` 与 `-p` 的组合仍待核实；Codex 路径完全未核实；整个模式未经 GPU 端到端验证，也未经 [改进循环](../../docs/rsi-loop.md) 接纳。
