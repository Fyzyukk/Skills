# 09 优化循环:每一步做什么、优化什么、目标在哪

这一页把整套流程写成一个可以反复跑的循环。每个阶段都按同一个格式写:

- **做什么**:这一步的动作;
- **优化什么**:这一步能改的变量;
- **指标**:用哪个命令、读哪个数;
- **目标**:达到什么算过(分"硬门禁"和"参考水平");
- **没达标**:回到哪一步、先试哪几条;
- **产出**:写进迭代日志的东西。

硬门禁不过就不往下走。参考水平是已发布的 PR 实际做到的数,不是理论极限——做到它说明"和现有最好的一样好",做不到要有解释。

工具都在 `scripts/`:

| 脚本 | 用途 | 需要 GPU |
|---|---|---|
| `gemm_roofline.py shape / tile / perf / fit / bank` | 预算、bound、性能换算、两点拟合、bank 模型 | 否 |
| `check_build_info.py` | spill / LDS / 寄存器门禁 | 否 |
| `co_inspect.py` | 反汇编 `.co`:主循环构成、barrier 隐患、不该出现的指令 | 否 |
| `opus_raw_audit.py` | 源码里的 raw builtin:该换成 opus 封装的、该保留并注明的 | 否 |
| `att_summary.py` | ATT 的逐指令 CSV → pipe busy、分类 stall | 抓 trace 时要 |

---

## 1. 循环总览

```
        ┌──────────────────────────────────────────────────────────────────────┐
        │ P0 定题与基线 ── P1 选形态/tile ── P2 算预算                         │  每个 kernel 做一次
        └──────────────────────────────────────────────────────────────────────┘
                                         │
   ┌─────────────────────────────────────▼─────────────────────────────────────┐
   │ 一轮迭代                                                                   │
   │                                                                            │
   │  ① 选目标   用 §5 的缺口分解,挑当前最大的一块                             │
   │  ② 改一处   对应阶段 A–F(§4),只动一个变量                                │
   │  ③ G1 静态门禁   check_build_info + co_inspect            不过 → 回 ②      │
   │  ④ G2 正确性门禁 全部 kid × 布局 × 边界                    不过 → 回 ②      │
   │  ⑤ M1 结构对表   co_inspect 的主循环构成 = 设计表          不符 → 回 ②      │
   │  ⑥ M2 动态       ATT(pipe busy、stall 归因)、PMC(LDS 冲突)                 │
   │  ⑦ M3 计时       同卡背靠背,目标 shape + 守护 shape                        │
   │  ⑧ 判定     赢了且守护 shape 不退 → 保留;否则撤回,并记下"试过无效"       │
   │  ⑨ 写日志   templates/iteration_log.md                                     │
   └─────────────────────────────────────┬─────────────────────────────────────┘
                                         │ 满足 §7 的停止条件
                                         ▼
                              P9 调优表 / kid 选择 / 提 PR(08)
```

一轮只改一处。两处一起改,赢了不知道是谁的功劳,输了不知道是谁的责任;而且这套 kernel 的代码生成对源码形式很敏感(#7979 的注释多次提到"the form changes the generated code"),每次改动都要重新过静态门禁。

---

## 2. kernel 的每个部件:做什么、优化什么、目标

把一次 GEMM 的时间按 kernel 的结构切开。后面的阶段 A–F 分别对应其中一块。

| 部件 | 它做什么 | 能优化什么 | 目标 |
|---|---|---|---|
| **派发**(grid、tile 选择、排序) | 把 `M×N` 切成 tile 分给 256 个 CU | tile 尺寸、`_np` / 持久化 / split-K、tile 的光栅顺序、每 CU 的工作组数 | `tiles·split` 在 `0.55·CU` 以上;padding 尽量小;同一 XCD 上相邻的 tile 共用 A 或 B |
| **prologue** | 读 kernarg、发 tile 0 / 1 的 copy、填 scale panel、读 tile 0 的操作数、算第一个象限 | kernarg 的 load 合成一轮;只等 tile 0;`lgkmcnt` 的等待放到不得不等的地方;持久化时由上一个 tile 预取 | 进入主循环时已有两个 K tile 在 LDS 里或在路上;prologue 里没有 `vmcnt(0)`(K 只有 1 个 tile 时除外) |
| **主循环**(每个 K tile) | MFMA;LDS → 寄存器的 read;global → LDS 的 copy;barrier;scale 的读 | 退役顺序、read / copy 的位置与密度、wait 的计数、barrier 的个数、pin | 相邻 MFMA 的间隔 = MFMA 周期,只在 barrier 处例外;指令构成与设计表一致(§3.2);0 条 `v_accvgpr` move;`vmcnt` 都带计数 |
| **scale 路径** | 把 E8M0 字节送到每条 MFMA 的 scale 操作数 | panel 的大小与重填频率;转置放在哪;字节用 `op_sel` 选 | 主循环里每 K tile 的 scale 读 ≤ 一次小读;VALU 为 0(preshuffle)或只在目标寄存器已死的象限里 |
| **尾部**(最后两个 K tile) | 不再发 copy,把 LDS 和寄存器里的算完 | 最后一个 tile 省掉的象限;持久化时在这里预取下一个输出 tile | 最后一个 K tile 没有任何访存指令(持久化的预取除外) |
| **回写** | fp32 累加器 → 输出类型 → LDS → 整行 store | staging 的行 stride;整 tile 或分象限;`nt`;下半延迟到下一 tile | 每条 store 写完整的行段;staging 无 bank 冲突;持久化时回写阶段没有 `vmcnt` 等待 |
| **边界** | M / N 不整除 tile、输出 > 4 GiB | 用 buffer 范围代替分支;`_nob` 变体 | 主循环里没有边界分支;对齐的 shape 不为边界付费 |
| **LDS 布局** | 操作数、scale、C 在 LDS 里怎么放 | slot pad、源侧 XOR、行 stride | `SQ_LDS_BANK_CONFLICT` 降到"无 K-contiguous 操作数"的基线水平;LDS ≤ 163840 |
| **寄存器** | 操作数、累加器、地址、scale | pin、活跃偏移的个数、lane id 的重算 | VGPR spill = 0;`vgpr_count ≤ 512` |

---

## 3. 目标怎么定

### 3.1 硬门禁(每轮都要过)

| 门禁 | 命令 | 通过条件 |
|---|---|---|
| G1-a spill | `check_build_info.py <build_info.json>` | VGPR spill = 0,无 private segment;SGPR spill 列出并说明 |
| G1-b 资源 | 同上 | LDS ≤ 163840;`vgpr_count ≤ 512` |
| G1-c barrier | `co_inspect.py <kernel.co>`(退出码 0) | 没有"LDS 写 / 原子操作未等就到 barrier" |
| G1-d kernarg | `build_co.py` 自带 | `kernarg_segment_size` = host ABI |
| G1-e pin | `build_co.py` 的 pin 检查 | MFMA 的 A/B 在 AGPR 且由 `ds_read*` 填 |
| G2 正确性 | op_tests | 每个 kid × 布局 × 边界 shape 对 torch 参考值通过;拒绝路径报错 |

G1-c 在九个 PR 的 281 个已发布镜像上跑过:只有 plan kernel 被标出(§8),主 kernel 全部干净。

### 3.2 结构目标:主循环的指令构成

设计表(由 traits 算出)和 `co_inspect.py` 实际数出来的应当一致。下面是已发布镜像的实测值,作为"做对了长什么样"的参照。全部是 256×256、每个 wave、**每个 K tile**:

| 镜像 | MFMA | LDS-DMA | DS read | barrier | `vmcnt` | VALU | 非 MFMA 指令 / MFMA |
|---|---:|---:|---:|---:|---|---:|---:|
| #7933 BF16 `4wave_256x256x256x64 nt` | 128 | 16 | 32 | 2 | `vmcnt(8)` ×1 | 0 | 0.60 |
| #7979 MXFP4 `bpreshuffle 256x256x256 nob` | 128 | 17 | 40 | 2 | `vmcnt(8)` ×1 | 10 | 0.74 |
| #8026 MXFP8 1×32 `256x256x128 nob nt` | 64 | 17 | 33 | 2 | `vmcnt(8)` ×1 | 24.5 | 1.65 |
| #8283 MXFP8 1×128 `nt 256x256x256x128` | 64 | 16 | 36 | 2 | `vmcnt(0)` ×2 | 28.5 | 3.03 |

读法:

- **LDS-DMA = 16** 对应 `64 KiB / 1 KB / 4 wave`;多出来的 1 条是 scale panel 的拷贝。
- **DS read**:BF16 / MXFP4 是 `4 个半操作数 × E(4) × 2 个 kk = 32`(每个 fragment 16 B,1 条 `ds_read_b128`);MXFP8 是 `16 个 fragment × 2 条 = 32`(每个 fragment 32 B)。转置布局翻倍。多出来的是 scale 的读。
- **barrier**:模板 A 是 2;模板 B 设计上是 1,#8283 的循环体里还包含"每 64 个 tile 才执行一次"的 scale panel 重填分支,所以静态数出来是 2,`vmcnt(0)` 也同理。**静态计数是上界,条件分支里的东西要对着源码扣掉。**
- **VALU**:BF16 为 0;MXFP4 bpreshuffle 只有 scale 的 64 位移位;MXFP8 1×32 是 scale 的 4×4 转置。
- 循环里另有若干带计数的 `lgkmcnt(N)`(N = 3 … 14),是编译器为"读进寄存器的值马上要被 MFMA 用"插的,它只等到该等的那一条,属于正常。

改完 pipeline 后数出来的值变了,要能说清每一条的来历。

### 3.3 性能的参考水平

用 `gemm_roofline.py perf` 把 CSV 里的行换成"SCLK × 管线占用率"(GHz):它等于 `TFLOPS / (PF/GHz)`,是这个结果至少需要的频率。同一张卡上这个数越高越好。

| kernel | shape (M×N×K) | TFLOPS | SCLK×busy |
|---|---|---:|---:|
| MXFP8 1×128,pin_agpr(#6696) | 49152×7168×16384 | 2991.91 | 1.427 |
| MXFP8 1×32,256×256 nob(#8026) | 16384×7168×16384 | 2895.41 | 1.381 |
| 同上,短 K | 32768×8192×1536 | 2184.39 | 1.042 |
| MXFP8 小 M,staged_b sk2(#7387) | 928×7168×16384 | 1785.97 | 0.852 |
| MXFP4,256×256(#7979) | 12416×11136×12544 | 5031.93 | 1.200 |
| MXFP4,256×256 nob | 32768×12288×6144 | 5015.81 | 1.196 |
| MXFP4,256×256 np | 2048×16384×8192 | 4847.08 | 1.156 |

MFMA 周期取 fp8 32、fp4 16(`01` §6)。

相对目标(对已有后端):#6696 对 FlyDSL 中位数 1.057×;#7387 1.089×;#8026 的 18 行 1.01–1.16×。新 kernel 至少应在它声称覆盖的 shape 上不输已有的 tuned 行。

### 3.4 把时间拆成"每 K tile"和"每输出 tile 的固定开销"

同一个 tile 在两个不同 K 上的计时,可以解出主循环每个 K tile 的时间 `t_K` 和每个输出 tile 的固定开销 `f`(prologue、尾部、回写、派发):

```
每输出 tile 的时间 = 总时间 / (tiles / CU)        # tiles > CU 时每个 CU 依次做 tiles/CU 个
                   = t_K × (K / B_K) + f
```

```bash
python3 scripts/gemm_roofline.py fit --bm 256 --bn 256 --bk 128 --dtype fp8 \
        --shape 16384,7168,16384,1329.10 --shape 16384,8192,1536,194.92
```

用 #8026 CSV 里的两行(都是 256×256 `nob`)算出来:

| M | `t_K` | 主循环 SCLK×busy | `f` | `f / t_K` | K=1536 时 `f` 的占比 |
|---:|---:|---:|---:|---:|---:|
| 16384 | 1.427 us | 1.435 GHz | 7.24 us | 5.1 个 K tile | 29.7% |
| 8192 | 1.574 us | 1.301 GHz | 5.98 us | 3.8 | — |
| 4096 | 1.580 us | 1.296 GHz | 7.55 us | 4.8 | — |

(两行的 N 不同,7168 对 8192;这里假设每 tile 的代价与 N 无关,所以是估计值。)

这给出两个独立的优化目标:

- **`t_K`**:主循环的事。目标是让 `2048 / t_K`(= SCLK×busy)向同卡满载频率靠拢。
- **`f`**:固定开销,约等于 4–5 个 K tile。K 长时无所谓(K=16384 时占 3.8%),**K 短时是大头**(K=1536 时占 30%)。目标 shape 的 K 短,就先打 `f`:短 K 的驻留模式、持久化接缝、回写。

### 3.5 噪声与判定线(建议值,先在你的机器上校准)

每次开工先做一次 A/A:同一个二进制,背靠背跑两组,看中位数的差。把它记为 `ε`。

- 接受:目标 shape 上提升 > `2ε`,且所有守护 shape 上退步 < `ε`。
- 存疑:提升在 `ε` 和 `2ε` 之间 → 加轮次重测;仍然存疑就当作无效。
- 守护 shape 至少包含:一个长 K 的大 shape、一个短 K 的大 shape、一个 tiles < CU 的 shape、一个不对齐的 shape、每种布局各一个。

---

## 4. 各阶段

### P0 定题与基线(每个 kernel 一次)

- **做什么**:写下 dtype、scale 格式、布局、B 能否 preshuffle、shape 范围、对标的后端;跑出基线。
- **指标**:基线在目标 shape 集合上的 `us`;换算成 TFLOPS 和 SCLK×busy;满载 SCLK。
- **目标**:有一张"shape → 基线 us → 基线 kernel 名"的表;有 A/A 噪声 `ε`。
- **产出**:日志的表头。

### P1 选形态和 tile

- **做什么**:
  ```bash
  python3 scripts/gemm_roofline.py shape --m M --n N --k K --dtype <dt> --sclk-ghz <满载频率>
  ```
- **优化什么**:pipeline 形态(模板 A/B/C/D)、tile、是否持久化、是否 split-K。
- **指标**:算术强度与 HBM roofline;各 tile 的 `tiles/CU`、padding、可用的 split。
- **目标**:
  - 整卡 memory-bound(M ≲ 256)→ 模板 C;
  - `tiles > CU` → 256×256,持久化或 `_nob` / `_np`;
  - `tiles ≤ CU` → `_np`;`tiles·split < 0.55·CU` → 换小 tile 或 split-K(K/S 仍 ≥ 1024 时);
  - padding > 1.25× → 换更小的 tile 或混合行高。
- **没达标**:一个 shape 范围跨了两种 bound → 做两条 pipeline,交给调优器选(#6696 / #7387 的做法)。
- **产出**:每类 shape 用哪个形态、哪些 tile。

### P2 算预算

- **做什么**:
  ```bash
  python3 scripts/gemm_roofline.py tile --bm 256 --bn 256 --bk 128 --dtype fp8
  ```
- **指标与目标**:

  | 量 | 目标 |
  |---|---|
  | 全局需求 | ≤ 32 B/cycle 最好;≥ 64 是 CU 层 memory-bound |
  | LDS(2 stage + scale + pad) | ≤ 163840;想驻留 2 个工作组则 ≤ 80 KiB |
  | 寄存器 | 操作数 + 累加器 + 约 48 个杂项 ≤ 512(每 CU 2 个工作组时 ≤ 256) |
  | 每 wave 每 K tile 的 copy | = 全局字节 / 1 KB / wave 数 |
  | 每 wave 的 VMEM 密度 | fp8 约每 4 条 MFMA 1 条,fp4 约每 8 条 1 条 |

- **产出**:设计表——每 K tile 的 MFMA、copy、read、barrier、wait 各多少条。后面 M1 就拿它对。

### A 主循环

- **做什么**:按 `04` §10 排:列退役表 → 放 read → 放 copy → 定 barrier → 写 wait。
- **优化什么**:

  | 变量 | 选项 |
  |---|---|
  | 象限 / MFMA 的顺序 | 象限轮转;逐 MFMA 退役;C11 走对角线 |
  | read 的位置 | 紧跟退役点;靠前放(让 tile 末尾的 `lgkmcnt(0)` 不真等) |
  | copy 的位置 | 均摊在没有 read 的 MFMA 之间 |
  | wait | `vmcnt(k)` 的 k;是否合并成一条 |
  | barrier 个数 | 1(模板 B)或 2(模板 A) |
  | 每趟循环的 K tile 数 | 2 或 4(让 stage、scale 下标成为常量) |
  | 最后一个 fragment | 提前读进备用寄存器 |

- **指标**:
  ```bash
  python3 scripts/co_inspect.py <kernel.co> --mfma-cycles <32|16> --sequence   # 结构 + 逐条序列(对 10 的槽位表)
  python3 scripts/att_summary.py stats.csv --mfma-cycles <32|16>       # 动态
  ```
- **目标**:
  - 结构与设计表一致(§3.2);`flags` 一行里没有 `v_accvgpr move`、没有 `vmcnt(0)`(模板 A);
  - "between MFMAs" 的直方图里,间隔指令数 ≥ 8 的只出现在 barrier 处;
  - ATT:MFMA 间隔的众数 = MFMA 周期;超出的周期能逐条归因;
  - 两点拟合的 `t_K` 对应的 SCLK×busy 不低于 §3.3 同类 kernel 的水平。
- **没达标**:

  | 现象 | 先试 |
  |---|---|
  | 循环里有 `vmcnt(0)` | `__restrict__` 参数视图;查 spill;查分支尾合并(`03` §4) |
  | 有 `v_accvgpr` move | pin 全部操作数/累加器;拉直控制流;MFMA 处重新绑定 |
  | read / copy 挤在一起 | 调度区内有地址计算 → 基址提到循环外 |
  | `s_waitcnt vmcnt` 的 stall 大 | 预取深度不够或计数写大了 → 检查 k;copy 再早发 |
  | `buffer_load` 自己 stall | 密度太高 → 摊开;scale panel 的拷贝挪到别的 tile |
  | `s_barrier` 的 stall 大 | 各 wave 进度不齐 → 让各 wave 的工作量对称;read 靠前 |
  | tile 末尾 `lgkmcnt(0)` 的 stall 大 | 最后一个 fragment 的读排在了 barrier 前 → 提前 staging |
  | m0 写很多 | `async_load_imm`(#7933 每趟 32 次、#7979 每趟 8 次) |

- **产出**:改前改后的 `co_inspect` 摘要、pipe busy、`t_K`。

### B scale 路径

- **做什么**:决定 scale 在全局、LDS、寄存器三处的布局和搬运方式(`04` §9)。
- **优化什么**:panel 覆盖多少个 K tile;panel 用 LDS-DMA 原样拷还是过 VGPR 转置;转置放在哪个象限;`op_sel` 的编码;sfa / sfb 的拷贝是否错开。
- **指标**:`co_inspect` 主循环的 VALU 条数和 `VMEM load` / `DS write` 条数;ATT 里 scale 相关指令(`v_perm`、`mov_dpp`、`permlane`、scale 的 `ds_read`)的 latency 之和。
- **目标**:
  - preshuffle 的 scale:主循环 VALU ≤ 每 K tile 约 10 条(#7979),无 `ds_write`;
  - 行主序的 scale:转置只出现在目标寄存器已死的象限;panel 重填不在每个 K tile 发生(#8283 每 64 个、#8026 每 8 个);
  - 主循环里没有因 scale 引出的 `lgkmcnt(0)`。
- **没达标**:scale 读得早、用得晚(读进 `_next`);两个 dword 一次 64 位移位;换成每 lane 一个 dword + `op_sel`。

### C 固定开销:prologue、尾部、短 K

- **做什么**:量 `f`(§3.4),K 短的目标 shape 上它是主要矛盾。
- **优化什么**:kernarg 的 load 顺序;prologue 等谁;首个 MFMA 用 C=0;短 K 的驻留模式(所有 panel 一次进来、不设环);动态 LDS;最后一个 K tile 省掉的象限。
- **指标**:`gemm_roofline.py fit` 的 `f` 和 `f / t_K`;`att_summary.py` 的 "main loop is X % of all traced cycles" 和 "outside the loop" 一行。
- **目标**:`f / t_K` 不高于 4–5(§3.4 的参考);K 只有 1–2 个 tile 的 shape 有专门的路径且测试覆盖。
- **没达标**:`outside the loop` 里哪一类最大就打哪一类——SMEM 大 → kernarg;VMEM_STORE 大 → 去 D;WAIT 大 → prologue 的等待。

### D 回写与边界

- **做什么**:`04` §8。
- **优化什么**:staging 的行 stride 与区域划分;store 的宽度和缓存策略;下半 C 是否延迟;边界用范围还是分支;是否出 `_nob`。
- **指标**:`co_inspect` 的 `VMEM store`、`DS write` 总数;ATT 里回写段的周期;整卡计时里 `nt` 与否的差。
- **目标**:每个线程每象限 8 条 16 B 的 store(256×256 bf16 输出);staging 的 `ds_write` 无冲突;对齐 shape 上 `_nob` 不慢于有边界的版本;> 4 GiB 输出的测试通过。
- **没达标**:行 stride 改 `B_N + 8`;整 tile 放不下就两块区域轮流;持久化时把下半挪到下一 tile 的 C00。

### E LDS 布局

- **做什么**:`05`。
- **优化什么**:slot 的 pad;拷贝侧和读侧的 XOR;C 的行 stride;scale 槽位的 XOR。
- **指标**:
  ```bash
  python3 scripts/gemm_roofline.py bank --expr "<reader 的地址>"         # 筛方案
  rocprofv3 --pmc SQ_LDS_BANK_CONFLICT --kernel-include-regex '<符号>' -d pmc -- python3 op_tests/<test>.py
  ```
- **目标**:模型下每组 8 个 lane 铺满 32 个 bank(1 路);整次调用的 `SQ_LDS_BANK_CONFLICT` 降到同 kernel 的 TN 布局水平(#8283:四种布局都是 2.0M / 8192³)。
- **没达标**:pad 64 + `c ^ (r % 4)`;LDS 没空间就用不加 pad 的更宽 XOR;转置读用 `c ^ (k / 2)`。
- **注意**:改了任何操作数的存储方式(例如 B 从 shuffle 改 plain)之后重新量。

### F 整卡层:派发、缓存策略、调优

- **做什么**:单 CU 的 trace 看不到的东西,只能整卡计时。
- **优化什么**:tile 的光栅顺序(band、GroupM、XCD 顺序);A/B/C 的缓存 aux;持久化与否;split-K 的 S;kid 选择规则;调优候选。
- **指标**:目标 shape 集合上的 `us`;对逐 shape 最优的几何平均和最差值(kid 选择规则);调优表里赢的行数、中位数加速比。
- **目标**:
  - C 的 store `nt`、A/B 默认策略(除非实测相反);
  - kid 选择规则对逐 shape 最优的几何平均 ≤ 1.05、最差 ≤ 1.4(#7933 做到 1.046 / 1.40);
  - 调优候选在所有已存最优上不漏(#6696:338 个全部保留)。
- **没达标**:规则用全量扫描重新拟合并交叉验证;候选筛选放宽。

---

## 5. 每轮怎么选目标:缺口分解

```
T_实测  =  T_理想  +  缺口
T_理想  =  ceil(tiles / CU) × (K / B_K) × MFMA数 × MFMA周期 / SCLK
缺口    =  ① 派发损失   CU 没填满 / padding / 轮次不整
         + ② 主循环超出 (t_K − 理想) × K tile 数
         + ③ 固定开销   f × 每 CU 的 tile 数
```

每一项都能量:

| 项 | 怎么量 | 大于其他项时去哪 |
|---|---|---|
| ① 派发 | `gemm_roofline.py shape` 的 occupancy 和 padding;`occupancy < 1` 时这一项 = `1 − occupancy` 的 CU 在闲 | P1、F |
| ② 主循环 | `fit` 的 `t_K` 对 `2048 / SCLK`;或 ATT 的 pipe busy | A、B、E |
| ③ 固定 | `fit` 的 `f`;或 ATT 里主循环之外的周期 | C、D |

选择规则:

1. 门禁没过 → 先修门禁,不做别的。
2. ① 最大 → 不要碰 kernel,先换 tile / split-K / 形态。
3. ② 最大 → 看 ATT 的"loop stall by class"里最大的一类,按阶段 A 的表找对应的修法;`DS_READ` 的 latency 普遍高于 4 → 去 E。
4. ③ 最大 → C、D。
5. 三项都小、但对比基线仍然输 → 回 P1,形态选错了。

每个候选改动先估上界再做:它最多能拿回多少周期(例如"去掉每 K tile 的一个 barrier,最多拿回它的 stall"),上界小于 `2ε` 的不做。

---

## 6. 一轮迭代的规程

1. **假设**:一句话,"X 导致了 Y 周期的损失,改 Z 能拿回其中多少"。
2. **改动**:只动一个变量。重构和性能改动不混在一轮里。源码按 `12` 的写法(layout 先行、用 opus 封装);`opus_raw_audit.py` 无 `replace` 项。grouped kernel 另见 `11` §6。
3. **构建**:`build_co.py --family <f> --kids <受影响的> --fail-on-spill`。
4. **G1**:
   ```bash
   python3 scripts/check_build_info.py csrc/opus_gemm/gen_co/gfx950/<family>/build_info.json
   python3 scripts/co_inspect.py csrc/opus_gemm/gen_co/gfx950/<family>/<kernel>.co --mfma-cycles <c>
   ```
5. **G2**:受影响 kid 的全部测试。纯重排的改动额外检查与上一版 bitwise 相同。
6. **M1**:`co_inspect` 的主循环构成对设计表;与上一版的摘要 diff,确认变的正是想变的那几条。
7. **M2**(需要时):ATT 同一次 dispatch 的前后对比;PMC。
8. **M3**:base 与 head 同卡背靠背;目标 shape + 守护 shape。
9. **判定**:按 §3.5。
10. **记录**:`templates/iteration_log.md` 填一行。**无效的也记**,写清"试了什么、量到什么、为什么认为无效"。
11. 保留的改动单独一个 commit,commit message 带数字(`08`)。

---

## 7. 停止条件

满足任意一条就停,进入 P9(调优、kid 选择、提 PR):

- 连续 3 轮,候选改动的上界都小于 `2ε`;
- 目标 shape 上的 SCLK×busy 达到 §3.3 同类 kernel 的参考水平,且 `f / t_K` ≤ 5;
- 缺口的三项里,剩下最大的一项来自形态本身(例如 2×2 排布每 K tile 必须有的 barrier),要动它就得换模板——这时记录下来,作为下一个 kernel 的输入,而不是在本 kernel 里继续磨。

停下时日志里应该有:每个部件的最终指标、和参考水平的对比、所有试过无效的条目。

---

## 8. 这套门禁在现有 PR 上查出来的东西

用 `co_inspect.py` 扫了九个 PR 的 281 个已发布镜像,主 kernel 全部通过,被标出的只有 grouped 的 plan kernel:

| 镜像 | kernel | 标出的 barrier 数 | 情况 |
|---|---|---:|---|
| #8502 M-grouped(4 个镜像) | `…_plan` | 2 | `ds_write2st64_b32` → `s_barrier`;`ds_add_u32` + `ds_min_i32` → `s_barrier`。就是 #8501 在 `727805246` 修掉的那个 race,#8502 的镜像里没有那两条 `s_waitcnt lgkmcnt(0)` |
| #8501 K-grouped(8 个镜像) | `…_plan` | 10 | 前缀和的每一步:`ds_write_b32` ×2 → `s_barrier` → 别的线程 `ds_read` |
| #8502 K-grouped(2 个镜像) | `…_plan` | 10 | 同上 |

#8501 的 M-grouped plan 修复后是 `ds_add / ds_min → s_waitcnt lgkmcnt(0) → s_barrier`,不被标出。K-grouped 的写法和它修之前同类,建议同样在每个 barrier 前补 `s_waitcnt_lgkmcnt(0)` 并用上千次 launch 验证。
