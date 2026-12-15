# 03 Trace 与计数器分析

目的:把"慢"拆成能定位、能改的具体原因。三种手段各管一段——**反汇编**看编译器到底生成了什么,**ATT**看每条指令等了多久,**PMC**看 ATT 看不见的硬件事件。

来源:抓取命令取自仓库的 `docs/isa_kernel_optimization.md`(Step 5–7);计数器与判读取自 MI300 带宽白皮书第 4 章;症状与修法取自各 PR 的 commit message 和代码注释。

---

## 1. 先看反汇编(零成本,很多问题在这一步就暴露)

两个脚本把下面的检查自动化了,不需要 GPU:

```bash
python3 scripts/check_build_info.py csrc/opus_gemm/gen_co/gfx950/<family>/build_info.json   # spill / LDS / 寄存器
python3 scripts/co_inspect.py <kernel>.co --mfma-cycles 32                                   # 主循环构成 + barrier 隐患
```

`co_inspect.py` 用 `llvm-objdump -d --mcpu=gfx950` 反汇编,按回跳分支找出含 MFMA 的最内层循环,报告每趟的 MFMA / LDS-DMA / DS read / barrier / `s_waitcnt` 条数、相邻 MFMA 之间夹了什么,并标出循环里的 `v_accvgpr` move、m0 写、`vmcnt(0)`。它还检查"LDS 写或原子操作未等就到 `s_barrier`"(带计数的 `lgkmcnt(N)` 按"之后已发出 ≥ N 条 LDS 操作即视为完成"处理)。扫描是按地址顺序线性做的,不跟控制流;条件分支里的指令也会被数进循环体。各 pipeline 的实测值见 `09` §3.2。

`build_co.py` 每次构建都会写 `.dis` 和 `build_info.json`。逐项检查:

| 查什么 | 怎么查 | 不合格意味着 |
|---|---|---|
| spill | `build_info.json` 的 `vgpr_spill_count` / `sgpr_spill_count` / `private_segment_fixed_size`;`build_co.py --fail-on-spill` | scratch 重载前编译器会插 `vmcnt(0)`,把所有在途预取等完 |
| 寄存器/LDS 占用 | `vgpr_count`、`agpr_count`、`sgpr_count`、`group_segment_fixed_size` | 决定每 SIMD 能驻留几个 wave、每 CU 几个工作组 |
| 主循环里的 `s_waitcnt` | 在 `.dis` 里数:每个 K tile 应只有设计好的那几条,且 `vmcnt(N)` 的 N 是你算的值 | 多出来的 `vmcnt(0)` 是编译器插的(§4 第 1、2 行) |
| MFMA 之间夹了什么 | 看主循环里相邻 MFMA 之间的指令 | `v_accvgpr_*` move、地址计算、`s_mov m0` 都不该出现 |
| 操作数是否在 AGPR | `build_co.py::_check_gfx950_pin`:每条 `v_mfma_scale_*` 的 A/B 必须是由 `ds_read*` 填的 `a[x:y]` | pin 属性被丢了("pin A/B: MFMA operand is not in AGPRs") |
| kernarg 大小 | `kernarg_segment_size` 对 host ABI(96 / 112 / 128 / 136 / 88) | host 和 device 的参数结构不一致 |
| waterfall loop | 搜 `v_readfirstlane` + 循环 | buffer resource 离开了 SGPR(#8283 的 TN GroupM / TT PadM 出现过) |

重构类改动的验收标准是**反汇编逐函数相同**(规范化标签后)。各 PR 的 commit message 都按这个写:"all 12 images disassemble identically"、"ISA byte-identical"、"85 .co are byte-reproducible"。

## 2. ATT:逐指令的 issue / stall 周期

### 2.1 抓取

需要 `librocprof-trace-decoder.so`(不在 ROCm 7.2 的包里,从 <https://github.com/ROCm/rocprof-trace-decoder/releases> 装到 `/opt/rocm/lib`)。

```bash
# 默认只 trace 匹配 kernel 的第一次 dispatch;显式挑一个预热后的迭代
rocprofv3 --att --kernel-include-regex '<kernel 符号的正则>' --kernel-iteration-range 5-5 \
          --att-target-cu 1 -d ./att_out -- python3 op_tests/<test>.py
```

常用选项:`--att-target-cu`(trace 哪个 CU,默认 1)、`--att-shader-engine-mask`、`--att-simd-select`、`--att-buffer-size`(报丢数据时调大)、`--att-activity` / `--att-perfcounters`(在 gfx9 上把 SQ 活动计数器随 trace 一起采)。

输出目录里有:

- `stats_*.csv`:逐指令 latency 汇总,比较一个循环的两个版本通常够用;
- `ui_output_agent_<a>_dispatch_<d>/`:用 [ROCprof Compute Viewer](https://github.com/ROCm/rocprof-compute-viewer) 打开,有源码/ISA 视图(逐指令 issue 与 stall 周期)和 wave 时间线;
- 原始 `.att` 和解码所对的 `.out` code object。

**比较原 kernel 和改后 kernel 的同一次 dispatch。**

### 2.2 只测时间(不看指令)

```bash
rocprofv3 --kernel-trace --stats --kernel-include-regex '<regex>' -d ./prof -- python3 op_tests/<test>.py
```

`--stats` 给每个 kernel 的次数、总/平均/最小/最大时长;`docs/examples/isa_optimization/analyze_kernel.py profile ./prof --filter <前缀>` 直接从数据库打印统计和运行时记录的 VGPR/AGPR/SGPR/LDS。

### 2.3 读 trace 的顺序

1. **切段**:prologue / 主循环 / epilogue(回写)。主循环 = hit count 最大的那些行。先看三段各占多少周期;K 短的 shape 上 prologue + 回写可能比主循环还大。
2. **主循环算 MFMA pipe busy**(`02` §1.3)。
3. **逐个 MFMA 间隔**:相邻两条 MFMA 的 issue 间隔应等于 MFMA 周期(fp8 32、fp4 16)。超出的部分归到夹在中间的那条指令头上——是它自己 stall,还是它后面的 MFMA 在等它。
4. **按类汇总 stall**:`s_waitcnt`、`s_barrier`、`buffer_load`、`ds_read`、VALU、SALU。哪一类大看 §4。
5. **看 wave 时间线**:4 个 wave 是否同步推进;barrier 处谁在等谁;tile 之间有没有空隙。

## 3. PMC:ATT 看不见的东西

```bash
rocprofv3 -L                                     # 列出这张卡可用的计数器
rocprofv3 --pmc <COUNTER> --kernel-include-regex '<regex>' -d ./pmc -- python3 ...
```

一趟只能采少数几个计数器;要的多了 rocprofv3 会重跑应用。派生指标(占用限制、LDS bank conflict、缓存命中率、达到的带宽)可以用 ROCm Compute Profiler,它驱动的是同一批计数器。

按层次要看的计数器 [PDF 第 4 章,表 12/13]:

| 层 | 计数器 / 指标 | 说明 |
|---|---|---|
| 时钟 | `GRBM_GUI_COUNT`、`GRBM_GUI_ACTIVE`、`TCP_BUSY`、`TCC_BUSY`、`SQ_BUSY` | 其他指标的分母。"GPU 忙"不等于管线满载 |
| LDS | **`SQ_LDS_BANK_CONFLICT`** | bank conflict 的直接证据。ATT 里只表现为 `ds_read` 变慢,分不清原因 |
| CU→TA | `SQ_VMEM_CMD/ADDR/DATA_STALL_RATE = SQ_VMEM_TA_*_FIFO_FULL / SQ_BUSY` | VMEM 发不出去 |
| TA | `TA_BUF_ADDR_COALESCE_RATE = 4·TA_BUFFER_WAVEFRONTS / TA_BUFFER_TOTAL_CYCLES` | 100% = 4 cyc/wave,25% = 16 cyc/wave |
| TCP | `TCP_TA_ADDR_STALL_RATE`、`TCP_SET_FULL_STALL_RATE`、`TCP_LFIFO_STALL_RATE`、`TCP_RFIFO_STALL_RATE`、`TCP_TAGRAM0..3_REQ` | 四个 tagram 的 miss 数最大/最小比超过约 5 → 地址热点 |
| L1→L2 | `TCP_TCR_TCP_STALL_RATE = TCP_TCR_TCP_STALL_CYCLES / TCP_BUSY`、`TCP_TCC_BW` | 超过约 10% 往 L2 及下游查 |
| L2 | `TCC_HIT_RATE`、`TCC_UTIL`、`TCC_TAG_STALL_RATE`、逐通道请求数 | 流式负载命中率低是正常的;热点要看逐通道 |
| L2→SoC | `TCC_EA_RDREQ_BW`、`TCC_EA_WRREQ_BW`(单位是**字节**,要除以时间)、`TCC_EA_RD/WR_LATENCY` | 包含 HBM、系统内存、XGMI |
| wave | `SQ_WAVE_LIFE = 4·SQ_WAVE_CYCLES`、`SQ_WAIT_INST_VALU/LDS/VMEM/SCA` | 等数据、等发射、还是在执行 |
| 派发 | `SPI_RA_VGPR_SIMD_FULL_CSN`、`SPI_RA_LDS_CU_FULL_CSN`、`SPI_RA_WAVE_SIMD_FULL_CSN` | 单位不同,不能横比 |

两个容易读错的地方 [PDF]:

- 顺序 `dwordx4` 读会出现约 50% 的 L1 命中率:相邻两个周期访问同一条 128 B 缓存行的前后两半。这不代表有跨 wave 的数据复用。
- level counter 要和对应的 accumulator 一起采;平均延迟 = 积分值 / 事件数,平均在途数 = 积分值 / 时长。

### bank conflict 的标准做法(#8283)

1. 用 `SQ_LDS_BANK_CONFLICT` 量整次调用的冲突数,分布局对比。#8283 在 8192³ 上量到:TN 2.0M、NN 18.7M、TT 18.7M、NT 35.5M——每多一个 K-contiguous 操作数多约 16.7M,直接定位到是 K-contiguous 的读路径。
2. 写一个**只重放 reader 地址**的 LDS 微基准,在里面试 pad 和 swizzle,直到计数器为 0("SQ_LDS_BANK_CONFLICT = 0 in a microbenchmark of the reader's addresses; 32 bytes of pad or c ^ (r / 2) are not")。
3. 改完再量整次调用:四种布局都回到 2.0M,256×256 的 NT/NN/TT 快 1.5–7%。

## 4. 症状 → 原因 → 修法

| ATT / 反汇编里看到的 | 原因 | 修法 | 出处 |
|---|---|---|---|
| LDS 读之前有一条不是你写的 `s_waitcnt vmcnt(0)` | 编译器分不清这次 LDS 读和在途的 LDS-DMA 拷贝是否别名 | 通过**函数参数**上的 `__restrict__` LDS 视图去读("clang ignores `__restrict__` on locals");transposed read 在 restrict 指针上做指针运算,不要整数往返 | #7933 #7979 #8026 #8501 |
| 分支汇合处出现 `vmcnt(0)`,在途拷贝全被等完 | 两个分支被 tail-merge,选择走了 scratch | 让两个分支以不同的空 `asm volatile` 注释结尾,阻止合并 | #8026 |
| 主循环里 LDS 读 / LDS-DMA 没和 MFMA 交错,而是挤成一堆 | 地址计算(layout offset + swizzle)留在了 `sched_group_barrier` 调度区内 | 每 lane 的读基址在循环外一次算好,循环内只加立即数 | #7933:NN/TN 256×256 慢约 10% |
| MFMA 之间有 `v_accvgpr_mov` | 操作数/累加器没被钉住,或 pin 的值跨了循环出口/分支汇合 | 全部钉到固定 AGPR/VGPR;控制流拉直(once-loop、平铺 block、`unroll(disable)`) | #7933:64 个 kernel 的主循环 move 从 76 降到 0 |
| MFMA 的操作数先被拷到 VGPR | 把两个各自 pin 的 16 B 块在 MFMA 调用处拼接 | 把操作数作为**一个** 8 寄存器的值来 pin;或在 MFMA 处用 `asm volatile("" : "+a"(a), "+a"(b))` 重新绑定(pin 属性只作用于产生该值的指令,经过 copy 就丢) | #8026 / #8283 |
| `ds_read_b128` 普遍偏慢 | LDS bank conflict | pad + XOR swizzle(`05`) | #8283 |
| 每次 LDS-DMA 前有 `s_mov m0`,SGPR spill 多 | `async_load(layout)` 每次发射都改写 m0,并为每次发射保留一个 LDS 地址 | `async_load_imm`:LDS 偏移放进 MUBUF 的 12 位立即数,m0 只写一次 | #7983:旧写法"4x the m0 writes and ~2x the SGPR spills … ~1% slower" |
| tile 末尾的 `lgkmcnt(0)` 等很久 | 最后一个 fragment 随最后一条 MFMA 才退役,它的下一份读只能排在 barrier 前 | 提前读到备用寄存器,最后一条 MFMA 之后再 move 进去 | #6696 #8283 |
| scale 的 `ds_read` 引出主循环里的 `lgkmcnt` 等待 | 读完马上用 | 提早读到 `_next` 寄存器,晚些再搬/移位到在用的寄存器 | #7979 |
| prologue 里 kernarg 的 `s_load` 分成两轮 | buffer 大小在指针之前计算 | 指针之后内联计算大小 | #7933:小 K 上约 0.3 us |
| 持久化 kernel 的回写阶段 spill | 依赖 lane 的偏移被提到 tile 循环外,活过整个回写 | lane id 用 `mbcnt` 对一个不透明的全 1 掩码现算,每次使用处重算 | #7979 #8026 #8501 |
| 小 tile 的环形 pipeline 里计数等待失效 | 每步的 VMEM 条数不固定 | 越界的 K tile 也发拷贝,只是把偏移推到 buffer 范围外读 0;这样每步条数固定、循环无分支 | #7979 small |
| 很低概率的错误结果 | `s_barrier` 前没等 LDS 写/原子操作完成 | barrier 前一律 `s_waitcnt lgkmcnt(0)`(`04` §7) | #8501 `727805246` |

## 5. 做改动时的手工正确性约束

来自 `docs/isa_kernel_optimization.md`,手改 ISA 或手排指令时适用:

- `s_waitcnt vmcnt(..) lgkmcnt(..)` 编码的是"此刻每类还允许多少操作未完成"。**重排 load、LDS 操作或标量 load 之后要重算,不要照抄旧值**。`vmcnt` 按发射顺序计 VMEM/buffer/global 操作;`lgkmcnt` 计 LDS、SMEM 和消息;SMEM 可能乱序返回,所以标量 load 一般用 `lgkmcnt(0)` 等。
- MFMA 后面紧跟的 `s_nop` 通常是依赖距离,不是能白填的空闲;替换它的指令必须与该 MFMA 无关,并且提供至少同样多的 wait state。`s_nop N` 提供 N+1 个。违反不会报错,只会静默读到旧值。
- VGPR/AGPR 的占用只在分配粒度边界(8 个寄存器)上改变驻留数;LDS 在 gfx950 上每工作组上限 160 KiB,AITER 加载时会检查元数据里的值。
