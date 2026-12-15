# 在 Claude Code 里跑 single loop(2026-11-25,试行,**未接纳**)

只换宿主和补知识库,不换设计。轮次、回执、两个额外方向、独立验证、预算的语义仍以
[single-loop-portable.md](../agent/loop/single-loop-portable.md) 和
[claude-flow.md](../agent/loop/portable-py/claude-flow.md) 为准。提案见
[claude-code-flow-mi355-wiki.md](../improvements/proposals/claude-code-flow-mi355-wiki.md)。

## 1. 用法

```bash
cd <这个仓库>
claude                      # 第一次:接受工作区信任对话框,否则 .claude/settings.json 里的 allow 规则不生效
```

```text
/kernel-loop 优化 opus_gemm 的 <family>:<kid、shape、对标基线、目标 …>
```

1. root 只回 intake(目标、bucket、模型表、测量协议、预算、GPU 权限),不构建、不跑 GPU。
2. 你确认后发一条以 `MI-G0G1-APPROVED:` 开头的消息,写明批准的是哪一版。
3. root 建 `tasks/<任务名>/`、`bin/lc arm`、`bin/lc init`,之后每一步跟着 `bin/lc next` 走。
4. 运行中你可以随时:问状态(root 跑 `bin/lc status`)、说"暂停"(`bin/lc stop --reason human_pause`)、给方向(root 原话转给下一轮 optimizer)。
5. 结束时 root 给报告。是否验收、是否提 PR 由你决定;循环本身不 push。

## 2. 各部分在哪

| 部分 | 路径 | 作用 |
|---|---|---|
| root 流程 | [skills/kernel-loop/SKILL.md](../skills/kernel-loop/SKILL.md) | `/kernel-loop`:intake、初始化、按 phase 推进、报告 |
| 子代理 | `.claude/agents/kernel-optimizer.md`、`kernel-worker.md`、`kernel-verifier.md` | 每轮的 optimizer(继承会话模型)、它的并行 worker、不同模型的 verifier(默认 sonnet) |
| 账本 | [agent/loop/portable-py/loop_cli.py](../agent/loop/portable-py/loop_cli.py),经 `bin/lc` 调用 | 批准绑定、回执、轮次、模型规则、交接与 verdict 的 sha 绑定、champion 裁决 |
| 知识库 | [skills/kernel-wiki/](../skills/kernel-wiki/SKILL.md) | 账本取 wiki 回执时运行的查询;页面是下面两个 skill 的章节 |
| 方法 | [skills/mi355-gemm-optimization/](../skills/mi355-gemm-optimization/SKILL.md)、[skills/mi355-profiling/](../skills/mi355-profiling/SKILL.md) | GEMM 的硬件模型、pipeline、症状表、门禁脚本;profiling 与计时方法 |
| hook | `.claude/hooks/loop_gate.py`、`loop_stop.py`,在 `.claude/settings.json` 里注册 | 按角色拦截 sealed / 账本 / 冻结路径和运行中的提问;root 还欠一步时不让它停 |
| 记录模板 | [skills/kernel-loop/templates/](../skills/kernel-loop/templates/) | 配置、brief、analysis / handoff / verdict / worker-result 的样例 |
| 任务目录 | `tasks/<任务名>/`(gitignore) | `records/loop-config.json`、`brief.md`、`sealed/`、`evidence/`、`single-loop/<S>/`(账本) |

`.claude/skills/*` 是指向 `skills/*` 的符号链接:账本从 `skills/` 读,Claude Code 从 `.claude/skills/` 发现,内容只有一份。

## 3. GEMM skill 的循环和账本轮次怎么对应

`mi355-gemm-optimization` 的 `09` 描述的是一个人自己迭代的循环;放进账本后,每一步有了归属和证据要求:

| `09` 里的步骤 | 在 single loop 里 | 谁 | 账本要求 |
|---|---|---|---|
| P0 定题与基线 | intake + 第 0 轮(bootstrap) | 人 + root;基线由 verifier 量 | `MI-G0G1-APPROVED`;`baseline-established` |
| P1 / P2 形态、tile、预算 | intake 时用 `gemm_roofline.py` 先算;改形态是某一轮的 proposal | root(只算)/ optimizer | — |
| ① 选目标(缺口分解) | PROFILE + `analyze` | optimizer | 自己的 wiki + skill 回执;恰好两个机制不同的 profile 方向;每个 proposal 有估算和 falsifier |
| ② 改一处 | 实现;独立方向可分给 worker 并行 | optimizer / worker | worker 先登记,各自取回执 |
| ③ G1 静态门禁、⑤ M1 结构对表 | 交接之前 | optimizer / worker | 写进 handoff 的 candidates |
| ④ G2 正确性 | optimizer 跑公开测试;**隐藏门禁**由 verifier 跑 | 两者 | `hidden_gate` |
| ⑥ M2 ATT / PMC | 下一轮的 PROFILE,或本轮诊断 | optimizer | 可用 `require_att_trace` 强制 |
| ⑦ M3 计时 | **只认 verifier 的数** | verifier | `measurement_log` 及其 sha256;绑定 `code_object_sha256` |
| ⑧ 判定 | `settle`:几何平均比值 ≤ 1 − `min_improvement_fraction` | root(账本算) | `new-champion` / `no-improvement` / `invalid` |
| ⑨ 写日志 | `round_notes`(账本存并记 sha)+ `records/iteration_log.md` | optimizer | 下一轮 `analyze` 必须带 `prior_notes_sha` |
| §7 停止条件 | `MET`、`max_rounds`、墙钟;"上界都小于 2ε" 由 optimizer 以 `no_implementable_route` 报告 | 账本 / root | — |

## 4. 和上游 portable 模式的差别

| | 上游(Node `loop-cli.mjs` 或 `portable-py`) | 这里 |
|---|---|---|
| wiki 回执 | 需要内部的 `skills/kernel-wiki`,公开副本里没有,相关测试被跳过 | 仓库自带 mi355 的 `kernel-wiki`;回执测试实际运行 |
| 架构 | `receipt` 默认 `--arch mi400` | 取配置的 `arch`;配置了就拒绝其他架构的回执;都没给时用 wiki 的 `default_arch` |
| 调用 | `python3 …/loop_cli.py --root R --session S …` | `bin/lc …`,根和 session 取自 `tasks/.active-loop.json` |
| 交互 root 下按角色拦截 | 文档认为做不到(子代理共用进程环境) | hook 输入带 `agent_type`,据此区分 optimizer / worker / verifier(见验证状态) |
| 模型 | 轮换 ≥2 个模型,或 `claude-fanout` 固定一个 | 只用 `claude-fanout`:optimizer 一个别名,verifier 另一个 |

`loop_cli.py` 的改动只有 `receipt` 的架构处理和用法文本;状态文件格式没变。

## 5. 验证状态(2026-11-25)

| 说法 | 结果 | 证据 / 限制 |
|---|---|---|
| wiki 查询 | 通过 | `python3 skills/kernel-wiki/tests/test_query.py`,9 个;`--validate` 247 页、0 错误、0 个悬空引用 |
| 账本 + driver | 通过 | `python3 agent/loop/portable-py/test_loop.py`,13 个(其中 6 个以前因缺 wiki 被跳过);假宿主,只用 CPU |
| 模板、`bin/lc`、hook 的判定 | 通过 | `python3 skills/kernel-loop/tests/test_claude_flow.py`,3 个:用模板文件走完 bootstrap 轮和一个带 2 个 worker 的轮;hook 用**合成的**输入 |
| Claude Code 发现符号链接的 skill、注册子代理 | 通过(一次) | v2.1.331,`claude -p --model haiku`:四个 skill 都在可用列表里,`kernel-worker` 被启动并执行了命令 |
| hook 输入区分 root 和子代理 | 通过(一次) | 同一次运行:root 的 Bash 调用 `agent_type` 为空,子代理的为 `kernel-worker`。用 `MI_LOOP_GATE_DEBUG=<文件>` 可在你的版本上重查 |
| 用真实模型跑完一轮(optimizer → verifier → settle) | **没跑** | |
| optimizer 内部并行分叉 worker | **没跑** | 上游在 2026-11-08 用 `claude` 子代理做过一次(3 个 Agent 调用在同一条消息里) |
| Stop hook 在真实会话里拦住 root | **没跑** | 只有合成输入的测试 |
| `loop_driver.py` + `claude -p`(无人值守) | **没跑** | `templates/hosts.claude.example.json` 的参数名对过 `claude --help`,没有实际启动 |
| GPU 上的任何一步 | **没跑** | |

## 6. 局限

- actor 身份和 token 是自报的;root 知道所有 token。hook 的 `agent_type` 来自宿主,只在工具调用经过 hook 时有效。
- hook 对 shell 命令只做文本匹配:拼接变量、编码后的路径拦不住。没有 OS 级隔离,所有 actor 是同一个系统用户。
- 模型别名背后实际是哪个模型,账本无法验证;"verifier 模型 ≠ optimizer 模型"只在别名层面成立。
- 账本不能证明 verifier 真的跑了 GPU,也不能证明 `measurement_log` 是真实输出。
- 知识库只有 mi355,且其中标了"推断 / 建议值"的结论没有被量过;查询是词法检索。
- GPU 互斥、模型费用不由账本管。
