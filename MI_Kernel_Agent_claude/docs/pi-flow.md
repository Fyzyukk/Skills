# 在 Pi 中使用 gfx1250 / gfx950 GEMM 流程（试行）

**只查资料**：用 [仓库快速开始](../../README.md)。**优化实际 kernel**：在 Pi 里输入 `/skill:pi-kernel-loop` 和目标；首轮只确认任务，参见 [root 操作规程](../skills/pi-kernel-loop/SKILL.md)。本页命令从 `MI_Kernel_Agent_claude/` 运行。目录名为历史兼容保留；Pi 不需要 Claude Code。

## 1. 宿主与目标架构互相独立

- 仓库 `package.json` 是 Pi 本地包，两个项目 `.pi/settings.json` 指向同一份包。可从其它目录 `pi -e /绝对路径/Skills` 临时加载。没有全局安装、自动执行的扩展或模型默认值改动。
- 交互 Pi 是 root。`agent/loop/portable-py/loop_driver.py --pi` 根据账本依次启动新的 `pi --print --no-session` 进程。`pi-serial` 固定一个 optimizer 和不同的 verifier，跨轮只传有哈希的记录和当前最佳版本；不依赖 Claude 的 Agent 工具、Stop hook、`bin/lc` 指针或 DSH。无需 `hosts.json`，不可同时传 `--hosts`。
- 每个子进程显式加载仓库 `AGENTS.md`、[optimizer](../skills/pi-kernel-loop/roles/optimizer.md) 或 [verifier](../skills/pi-kernel-loop/roles/verifier.md) 的角色说明，以及 `kernel-wiki` 和下表中的目标架构方法。无隐式项目资源、扩展或会话续接。`--offline` 仅禁用自动联网检查，**实际推理仍会调用所选 provider，并可能产生费用**。仅通过扩展提供的模型不适用于此命令。

| 配置 `arch` | optimizer 方法 | verifier 方法 | Wiki 回执示例 |
|---|---|---|---|
| `gfx1250` | `mi455-gemm-optimization` | `mi455-profiling` | `page:gemm1250:04-pipeline#3`、`page:profiling1250:measurement#1` |
| `gfx950` | `mi355-gemm-optimization` | `mi355-profiling` | `page:gemm:04-pipeline-scheduling#3`、`page:profiling:benchmarking_methodology` |

MI450 单矩阵任务可从 [09 普通 OPUS GEMM](../skills/mi455-gemm-optimization/references/09-opus-dense-gemm.md) 和 [10 Cluster / Persistent](../skills/mi455-gemm-optimization/references/10-cluster-persistent.md) 开始。若涉及 IOD，先在 brief 中区分 B 与 B-scale 格式、分区和物理前提、允许的对照版本、正确性与本地性证据。优化者查 `page:gemm1250:11-iod-aware#1`；验证者查 `page:gemm1250:12-iod-validation#3`。没有物理证据不要据 CPU 公式断言实际本地性。

在 shell 中直接跑 `query.py` 只读内容；只有账本发起的 `receipt` 产生个人回执。Pi 角色不要显式覆盖 `--arch` 或 `--repo`，不要读写 `records/single-loop/`。工作目录是任务根目录，不是 kernel 源码目录，brief 里必须列出允许访问的源码路径、该工作区约束和操作范围。

## 2. 人批准后才初始化

人先确认任务版本、模型、预算、GPU、可见性、互斥、隐藏测试、基线、正确性和守护规则。没有这份批准时，不创建实际任务、不编译、不启动模型或 profiler。Linux / POSIX，Python 3（fcntl）；Pi CLI 需支持 `--print`、`--skill`、`--no-approve` 等选项，已用 1.10.0 检查资源发现。先确认两个完整的 provider/model ID 在 Pi 中可用，且不是同一后端的两个别名。若做不到，只做静态分析。

```bash
# 仅在批准后，替换为确认的私有任务目录和新的 session 名
umask 077
root="$PWD/tasks/my-gemm"
session=gemm-r1
py="$PWD/agent/loop/portable-py"
mkdir -p "$root/records/evidence" "$root/records/sealed"
# 仅用于全新任务；不要覆盖已有配置或证据
cp -n skills/pi-kernel-loop/templates/loop-config.example.json "$root/records/loop-config.json"
cp -n skills/pi-kernel-loop/templates/brief.template.md "$root/records/brief.md"
```

手工填完[配置](../skills/pi-kernel-loop/templates/loop-config.example.json)与 [brief](../skills/pi-kernel-loop/templates/brief.template.md)，替换所有占位符和 `max_ns: 0`，填写获准的计时参数与路径。把人本人以 `MI-G0G1-APPROVED:` 开头、指明精确修订的原话填入 `approval_text`；下面的 `$approval` 须为同一句原话，不得模拟。`init` 后墙钟已经开始计时。brief 已绑定 SHA-256，实质改动须重新批准和新建 session。

默认采用 bootstrap。仅在已有独立验证的起点时，删除 `bootstrap`、提供含 `kernel_commit`、`code_object_path`、`code_object_sha256` 的 `functional_kernel`，并在 `functional_latency_ns` 中按 bucket 给出全部正数延迟。每个角色只取一份对应的方法回执；重复完全相同的 Wiki 查询不会增加回执数。

```bash
lc() { python3 "$py/loop_cli.py" --root "$root" --session "$session" "$@"; }
drive() { python3 "$py/loop_driver.py" --root "$root" --session "$session" --pi "$@"; }
lc init --config "$root/records/loop-config.json" --approval "$approval"
lc next
drive --dry-run             # 只看下一步；不分配 actor、不得视为已授权或已运行
```

## 3. 首次建议逐步检查

```bash
drive --max-steps 1         # 仅确认后执行：最多推进一次，可能发起真实模型调用
lc status
lc check
```

`--max-steps 1` 是一步而非一轮：到步数上限退出码 4 是预期的；`next` 显示 `done` 时结束。未设置步数时会自动推进至结束/暂停/出错或步数上限。不要同时开两个 driver。

1. `bootstrap`（第 0 轮）：optimizer 仅冻结正确起点，verifier 测基线。没有可信起点时不抄另一张卡的结果。`code_object_path` 指向每轮独立留存的非空文件，`code_object_sha256` 取实际哈希；若是多个 CO，以清单文件交接，verifier 还要逐个核对清单内容。
2. 正式轮：optimizer 自取架构与方法回执，读 `prior-notes`，取两种不同机制的证据，`analyze` 写 `prior_notes_sha`、估算和反证，单次改动后 `handoff` 覆盖所有 bucket 和 `round_notes`。角色约束和 JSON 字段见上方链接。没有独立证据时不提交猜测的产物或计时。
3. verifier 只写自己的证据。校验 CO、实际 dispatch、隐藏测试、guard，按同一协议无插桩计时；`measurement_log` 是每 bucket 非空日志的**绝对路径**。`settle` 核对交接哈希、日志、PASS 和 `valid`，再比较各 bucket 的 `candidate_ns/champion_ns` 几何均值与 `1-min_improvement_fraction`。几何均值不自动保护单个 bucket，verifier 必须按已批准的 guard 条件判断 `valid`。结果错误时不要为了凑 verdict 跑分或补 0；停下交给 root。
4. 每轮看 `lc check` 的 `violations` 和 `not_checkable`。不覆盖历史 CO、日志及轮次记录。`MET` 不是合并或发布许可。

## 4. 暂停、恢复和边界

- 退出码：0 完成或预览成功，2 错误，3 已停，4 到步数上限，130 被中断。出错先 `lc next`、`lc status`、`lc check`，不要盲重启。`repair_*` 复用原 actor 和原模型，次数用尽转人工。模型/权限/证据有误先停，不自动换模型。
- `lc stop --reason human_pause` 只阻止后续账本操作，不保证停止在途计算；先安全中断本人前台 driver。`wait_*` 时 driver 拒绝抢占；确证原进程及其作业已退出后才可由 root 执行 `lc finish-actor --actor ID --status interrupted`。恢复后先预览。人同意后普通暂停用 `lc resume`，其他暂停按停止码要求新批准；预算耗尽用获准的 `new-window`，不能自行续期。
- 账本核对标签和哈希，不证明真实模型、实际执行过 GPU 或日志内容可信。共享 OS 用户可读同一文件、改环境变量。`gate` 是主动检查，不是自动拦截；即使 verifier 没有 `edit` 工具，`bash`、`write` 仍有写能力。任务需要受审查的工作区、最小权限、外部隔离与 GPU 独占，费用上限需外部约束。不得以项目 trust 代替任务批准。不要发出原始会话、密钥、token、私有数据或 bulk capture。

## 5. 可重复的无 GPU 检查

```bash
python3 skills/kernel-wiki/scripts/query.py --arch gfx1250 --validate
python3 skills/kernel-wiki/scripts/query.py --arch gfx950 --validate
python3 skills/kernel-wiki/tests/test_query.py -q
python3 skills/mi455-gemm-optimization/tests/test_gfx1250.py -q
python3 skills/mi455-gemm-optimization/tests/test_iod_model.py -q
python3 skills/pi-kernel-loop/tests/test_pi_flow.py -q
python3 agent/loop/portable-py/test_loop.py -q
python3 skills/kernel-loop/tests/test_claude_flow.py -q
node --test dsh_plugin/*.test.mjs
```

Pi 资源发现测试只用隔离的临时 agent 目录和 RPC `get_commands`，Pi 未安装时跳过该项。优化和验证过程用测试替身与合成数据；这些不是实际模型的优化结果或 GPU 性能证据。见[提案与验证范围](../improvements/proposals/pi-gfx1250.md)。
