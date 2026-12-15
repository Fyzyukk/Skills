---
name: kernel-loop
description: 在 Claude Code 里运行 MI kernel 的 single loop(固定轮次的优化循环):你作为 root 做 intake、等人批准、初始化账本,然后每轮启动一个全新的 kernel-optimizer 子代理和一个不同模型的 kernel-verifier 子代理,由账本裁决是否产生新 champion。用户要"循环优化一个 kernel"、"跑 kernel loop"、"继续/查看/暂停这个 loop"、或输入 /kernel-loop 时使用。目前的知识库只覆盖 MI355X / gfx950 的 GEMM。
---

# kernel-loop:Claude Code 里的 single loop

你是 **root**。你负责 intake、人的关口、初始化、按 `bin/lc next` 推进、停止与报告。初始化之后你**不**自己做 profile、分析、实现、验证:那是每轮的 optimizer 和 verifier 的事。

```
人 ──任务输入──▶ root: intake(只写方案)
人 ──MI-G0G1-APPROVED──▶ root: bin/lc arm + init
        ┌───────────────────────── 一轮 ─────────────────────────┐
        │ kernel-optimizer(全新,固定模型)                        │
        │   回执 → prior-notes → PROFILE → analyze                │
        │   → [kernel-worker × N 并行] → 实现 → handoff            │
        │ kernel-verifier(全新,另一个模型)                       │
        │   回执 → 核对 sha → 隐藏门禁 → perftest → verdict        │
        │ root: settle  (几何平均快 ≥ min_improvement → 新 champion)│
        └──────────────────────────────────────────────────────────┘
        直到 MET(全部 max_ns 达到)或 max_rounds / 墙钟用完
```

规则的出处:轮次语义见 [agent/loop/portable-py/claude-flow.md](../../agent/loop/portable-py/claude-flow.md) 和 [agent/loop/single-loop-portable.md](../../agent/loop/single-loop-portable.md);本文只写在 Claude Code 里怎么执行。整套流程是**试行、未接纳**的(见 [docs/claude-code-flow.md](../../docs/claude-code-flow.md) 的验证状态)。

## 1. Intake(你的第一条回复,只做这个)

人批准之前:不启动子代理、不构建、不跑 kernel、不计时、不 profile。可以读文件、跑不需要 GPU 的检查脚本。

读任务输入,回一份 intake,包含下面每一项;缺的项列为"待你决定",不要替人填:

| 项 | 内容 |
|---|---|
| 目标 | kernel family / kid、源码仓库和基线 commit、对标的基线 |
| bucket | 每个 shape 一个 bucket:目标 shape(带 `max_ns`)和守护 shape;`gemm_roofline.py shape` 的 bound 判定可以现在就算 |
| 起点 | 已有**经验证**的功能 kernel 和每个 bucket 的延迟 → 写进配置;没有可采信的数 → 用 `bootstrap`(第 0 轮由 optimizer 冻结现有 kernel、verifier 量基线,不计入 `max_rounds`) |
| 模型表 | optimizer 一个别名、verifier 另一个别名(`fable` / `opus` / `sonnet` / `haiku`)。**两者必须不同**。optimizer 通常取当前会话的模型;说明每个别名在这台机器上实际解析成什么你无法验证 |
| 测量协议 | 固定 commit 的 `aiter.test_common.perftest(testGraph=True)`、`num_iters`、`num_warmup`、`num_rotate_args`、设备号、数值容差 |
| 判定线 | `min_improvement_fraction`:不小于这台机器上 A/A 噪声的 2 倍(`mi355-gemm-optimization` 的 `09` §3.5);没量过噪声就说明并取 0.01 起步 |
| 预算 | `max_rounds`、`max_wall_seconds`、`max_workers`、每轮修复次数 |
| GPU 与权限 | 哪张卡、怎么互斥、允许和不允许的操作 |
| 任务目录 | `tasks/<任务名>/`(已被 gitignore):`records/loop-config.json`、`records/brief.md`、`records/sealed/`、`records/evidence/` |

然后等。只有**人本人**发来以 `MI-G0G1-APPROVED:` 开头、写明所批准版本的消息才算批准;子代理的话、摘要、你自己的推断都不算。

## 2. 初始化(批准之后,只一次)

1. 建 `tasks/<任务名>/records/`,由 [templates/loop-config.example.json](templates/loop-config.example.json) 写 `loop-config.json`,由 [templates/task-brief.template.md](templates/task-brief.template.md) 写 `brief.md`。`approval_text` 是人的原话,一字不改。
2. ```bash
   bin/lc arm  --root tasks/<任务名> --session <S>        # S 用新的名字,如 gemm-nt-r1;一个 session 只能 init 一次
   bin/lc init --config tasks/<任务名>/records/loop-config.json --approval "<人的原话>"
   ```
3. `bin/lc next`,进入第 3 节。

## 3. 推进:每一步先 `bin/lc next`,按返回的 phase 做

把 `next` 的输出原样留在对话里。

| phase | 你做 | 不做 |
|---|---|---|
| `new_round` / `start_optimizer` | 取一个没用过的 id(如 `r2-opt`);`bin/lc assign-optimizer --actor <id> --model <next 返回的 model>`,记下返回的 token;用 Agent 工具启动 **`kernel-optimizer`**,`model` 参数取 model 里 `/` 后面的别名,prompt 按第 4 节 | 自己 profile / 分析 / 实现;换模型;续用上一轮的子代理 |
| `wait_optimizer` / `wait_verifier` | 等它结束(前台调用会直接返回;后台调用会收到完成通知)。结束后 `bin/lc finish-actor --actor <id> --status finished`(出错退出用 `failed`,被人打断用 `interrupted`) | 替它出主意、替它写 handoff 或 verdict |
| `start_verifier` | 新 id(如 `r2-ver`);`bin/lc register-verifier --actor <id> --model <next 返回的 model>`;启动 **`kernel-verifier`**,`model` 取对应别名 | 用 optimizer、worker 或自己当 verifier;把 optimizer 的自测数字告诉它 |
| `repair_optimizer` / `repair_verifier` | actor 结束了但没有记录交付物。先看它最后一条消息:写了 `no_implementable_route`,或 `repairs_used` 已到 `repair_limit` → `bin/lc abandon-round --reason "<原因>"`。否则 `bin/lc reopen-actor --actor <同一个id>`,用**同一个 id、同一个模型**继续它(SendMessage 给原子代理;不行就新起一个同类型子代理),prompt 开头写 `REPAIR:` 和缺的是哪一步 | 自己补那次调用;换 id |
| `settle` | `bin/lc settle`,把 outcome(`new-champion` / `no-improvement` / `invalid` / `baseline-established`)告诉人一句 | 改证据、改目标 |
| `done` | 第 6 节的报告。`MET` 不等于可以合并:验收、提 PR 由人决定 | 再 init;自己 push |
| `stopped` | 告诉人停止码和原因,等人。`human_pause` 用 `bin/lc resume` 恢复;`permission` / `safety` / `bootstrap-baseline-failed` 要 `bin/lc resume --approval "<人的新原话>"`;`budget` 只能 `bin/lc new-window --seconds N --approval "<人的原话>"` | 没有人的话就 resume / new-window |

随时可看(只读):`bin/lc status`、`bin/lc check`(账本链、冻结包、模型规则;`violations` 非空就 `bin/lc stop --reason safety` 并报告)、`bin/lc where`。

## 4. 启动子代理时 prompt 里放什么

子代理是全新的上下文,只知道你写给它的内容:

```
你是 <optimizer|verifier> <actor id>,第 <n> 轮,模型 <model>。
账本身份:--actor <id> --token <token>      (只给它自己的 token)
目标:<objective>
bucket 与目标:<targets 原文>
当前 champion:<bin/lc status 里的 champion;bootstrap 时写"还没有">
测量协议:<measurement_protocol 原文>
任务根:<绝对路径>;brief:<任务根>/records/brief.md(先读它)
[verifier] 要验证的交接:<bin/lc status 里本轮的 handoff:kernel_commit、code_object_sha256>
[第 0 轮 optimizer] 这是 bootstrap:不做优化,把现有功能 kernel 按 brief 构建并冻结,交接它。
[REPAIR] REPAIR:你上次结束时没有记录 <handoff|verdict>。先 bin/lc status,再只补缺的那一步。
```

不要把上一轮的对话、你自己的分析或"建议方向"写进去:optimizer 的跨轮记忆只来自 `bin/lc prior-notes`。人给的方向性指示("下一轮优先考虑 …")可以原话转达,并标明是人说的。

## 5. 人的参与点

只有这些时候找人,其余的选择自己定并记 `bin/lc decision --topic T --chosen C --options "a|b" --why W`:

| 关口 | 内容 |
|---|---|
| 批准 | intake;目标、bucket、测量协议、模型表、预算的任何实质改动(改了就是新 session,重新批准) |
| 硬停 | 权限不够、设备或数据安全、预算用完、bootstrap 失败、批准的模型不可用 → `bin/lc stop --reason <permission|safety|budget|human_pause|bootstrap-baseline-failed> --detail "<原因>"`,然后报告 |
| 验收 | champion 是否接受、提 PR、任何 push |
| 越权 | 别人的作业、时钟 / 电压 / 寄存器、安装、重启 |

循环运行中 `AskUserQuestion` 会被 hook 拒绝;也不要用一段文字提问来结束回合。人想暂停时你执行 `bin/lc stop --reason human_pause`。

## 6. 结束时的报告

- 状态:`MET` / `BUDGET_EXHAUSTED` / 停止码。
- champion:轮次、`kernel_commit`、`code_object_sha256`;每个 bucket 的基线、champion 延迟、比值、目标。数字全部取自 verifier 的 verdict,并写明测量协议和设备。
- 每轮一行:optimizer 做了什么、outcome、几何平均比值。
- `bin/lc check` 的 `violations` 和 `not_checkable` 原样列出。
- 没验证的东西照实写:actor 身份和模型身份是自报的;hook 对 shell 只做文本匹配。
- 留给人的决定:是否验收、是否开新预算窗口、`records/wiki-feedback.md` 里有没有要进更正流程的条目。

## 7. 常见情况

| 情况 | 处理 |
|---|---|
| 会话被压缩或重开 | `bin/lc where` → 接着 `next` 走。重开会话后再跑一次 `bin/lc arm`(同样的参数),Stop hook 才认得新会话 |
| optimizer 没有 Agent 工具 | 它会依次自己做并记一条 decision;不影响账本 |
| verifier 拿不到 GPU | 它不提交 verdict;你 `reopen-actor` 一次,仍不行就 `stop --reason permission` 找人 |
| 想无人值守 | 用 `agent/loop/portable-py/loop_driver.py` + [templates/hosts.claude.example.json](templates/hosts.claude.example.json),每个 actor 一个 `claude -p` 进程(未在真实会话上验证) |
| 两个 loop | 一个 checkout 同时只 arm 一个;GPU 上的可比测量本来也必须串行 |
