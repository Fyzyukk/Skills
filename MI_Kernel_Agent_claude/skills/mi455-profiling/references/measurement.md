# 先 correctness，再诊断，最后独立计时

来自带宽报告 §04 和本机 ROCm 命令行选项。示例未在 GPU 运行，必须按目标机 `--help` 核对。仅在设备、互斥、任务版本、输出位置和具体操作经用户批准后使用；以下不是一键执行脚本。

## 1. 冻结和独立测量

冻结源码 commit、二进制/清单 SHA-256、启动符号和 exact kid；记录 M/N/K、batch、布局/stride、实际 dtype、scale、输出/融合、split-K、对标、守护 shape、随机种子和容差。对照完整输出、异常值、尾部和保护区，禁止拿 fallback、错结果或超范围数据做速度结论。

同卡同分区串行、同软件和温度/功耗状态；实际记录时钟而非假定峰值。不改频率。区分重复使用同一 B 和轮换超缓存数据，固定 warmup、图模式、迭代和轮换次数。A/A 定噪声，再做交错 A/B、B/A，记录样本数、统计量、中位数、尾部分位和异常原因。先同步正确边界，区分 GPU event 与端到端。计时不挂 profiler。将 μs 转成 ns 乘 1000。

独立 verifier 重算哈希、核对真实 dispatch 和设备、跑隐藏测试，对每个 bucket 附绝对路径日志与 ns 数。`candidate_ns / champion_ns` 越低越好；几何均值改善不能掩盖守护形状回退。协议明定的守护条件检查失败则 `valid=false`；无日志、不匹配、无权限则停，不虚构 verdict。

## 2. 最小采样计划

程序必须已经限制在且只使用获准 GPU；重映射后核对 HIP、rocprof 工具的可见索引。`--att-target-cu` 是目标 CU/WGP，**不是**设备编号。不要默认扫描全机。用实际正则、迭代、隔离输出目录和经审查的可执行程序替换变量。

```bash
rocprofv3-avail -d "$device" list --pmc > "$out/pmc.txt"
rocprofv3-avail -d "$device" info --pmc SQ_WAIT_ANY SQ_INST_CYCLES_VALU_WMMA
rocprofv3-avail -d "$device" pmc-check SQ_WAIT_ANY SQ_INST_CYCLES_VALU_WMMA
rocprofv3 --att --att-gpu-index "$device" --att-target-cu "$wgp" --kernel-include-regex "$regex" --kernel-iteration-range "$range" -d "$out/att" -- "$runner" "${args[@]}"
rocprofv3 --pmc SQ_WAIT_ANY SQ_INST_CYCLES_VALU_WMMA --kernel-include-regex "$regex" --kernel-iteration-range "$range" -d "$out/pmc" -- "$runner" "${args[@]}"
```

只在本机目录、定义及同轮兼容均确认时用示例组合，否则拆成独立对照。诊断先取目标 dispatch 的窄 ATT，再按假设补最小 PMC；不以工具退出码替代数据检查。检查采集是否包含预期 kernel、设备、目标 SE/WGP、正确迭代，是否空样本、溢出、丢包或解码器不匹配。多轮次计数不能假装是同一 dispatch。新版工具可能默认输出 rocpd 数据库而非 CSV。

## 3. 如何解释 ATT

先把动态 PC 对回实际加载 CO 的主循环、prologue 和尾部，分 wave 角色看时间线。在 WMMA 间隙向前找对应 DS load、DScnt、生产者的 TDM、tensor wait、barrier signal/wait 与释放时刻。单个消费点显示 wait 大，只代表该处在等，不证明瓶颈一定在 HBM。找一项能推翻假设的对照，见带宽迁移表。

离线工具接收已解码的逐指令统计 CSV，必含 `Instruction,Hitcount,Latency`，可有 `Stall`、`PC`。输入按**每行累计值**解释，先确认工具版本和采样单位；若是均值表、原始波形、占用表、时间戳或多 dispatch 汇总，请先转换/分离。缺列或空白 stall 不补零。输出按命中次数分组和每次命中的均值，**不能**叠加成墙钟周期，不能靠同 hitcount 自动判主循环，不能推断 WMMA pipe busy。无 WMMA 命中先检查是否选错 kernel、是否发生 fallback 或数据丢失。
