# 10 Co-execution 细节:一个 K tile 里能放多少访存,每条 MFMA 后面放什么

两部分:

1. **容量估算**:一个 K tile 的计算周期里,`buffer_load` 和 `ds_read` 各能放多少条,每条 MFMA 的窗口里能放多少。这是由硬件参数推出来的模型。
2. **实际序列**:从已发布镜像的反汇编里读出来的主循环,逐条 MFMA 后面跟了什么。这是事实。

两者对得上:各 pipeline 的 copy 发射间隔和 read 的最大密度,正好落在模型给的上限上。

实际序列用下面的命令得到,换成你自己的镜像就能做同样的对照:

```bash
python3 scripts/co_inspect.py <kernel>.co --sequence --top 1
python3 scripts/gemm_roofline.py tile --bm 256 --bn 256 --bk 128 --dtype fp8      # 容量
```

---

## 1. 容量模型

### 1.1 三条管线各自的发射能力

| 管线 | 硬件参数 [PDF] | 每条指令占多久 | 谁在共享 |
|---|---|---|---|
| VALU(含 MFMA) | 发射节奏 4 cycle/条 | MFMA 占 16(fp4)或 32(fp8)周期 | 每个 SIMD 一条,wave 独占 |
| VMEM | 发射 4 cycle/条;TA 向 L1 每周期送 4 个地址 | 一条 16 B/lane 的 load(`dwordx4`,不可合并)在 TA 上 **16 周期** | **整个 CU 的 4 个 SIMD 共用一条** |
| LDS | 双口,每口 128 B/cycle,一对 SIMD 共用一口 | 一条 `ds_read_b128` = 1024 B;一个 wave 分到 64 B/cycle 时是 **16 周期** | 每口 2 个 SIMD |

三条管线互不占用对方的发射槽,这是能重叠的前提。限制各自独立:

- **全局读**:整个 CU 持续每 16 周期 1 条 → 4 个 wave 都在 copy 时,**每个 wave 每 64 周期 1 条**。短时间可以更密:TA 能缓冲约 12 条的突发 [PDF §3.3],之后回压。
- **LDS 读**:同一口上的两个 wave 都在读时,**每个 wave 每 16 周期 1 条 `ds_read_b128`**。只有一个 wave 在读时可以到每 8 周期 1 条。
- `ds_read_b64_tr_*`(转置读)一条是 512 B,按同样的算法是 8 周期;但每个操作数要的条数翻倍,总时间一样。

### 1.2 每个 K tile 能放多少(256×256,2×2,每个 wave)

计算周期 2048(fp8:64 条 × 32;fp4 和 bf16:128 条 × 16)。

| 资源 | 容量 / K tile | A+B 用掉 | 占用 | 余量 | 余量够放什么 |
|---|---:|---:|---:|---:|---|
| 全局 16 B/lane load | 2048 / 64 = **32** | 16 | 50% | 16 条 | scale panel 的拷贝(每 K tile 平均 ≤ 1 条);持久化时下一输出 tile 的 K tile 0(16 条,刚好);split-K 的 partial 读回 |
| `ds_read_b128` | 2048 / 16 = **128** | 32 | 25% | 96 条 | 转置布局(操作数读翻倍到 64);scale 的读(1–8 条);回写时 C 的 staging 读 |

所以 256×256 的访存**总量**只用了一半(全局)和四分之一(LDS)。问题不在放不放得下,而在**放的位置**:要让每条的到达时间早于它的消费者,并且不超过瞬时密度。

其他 tile(同样的算法,`gemm_roofline.py tile` 直接打印):

| tile | 计算周期 | 全局容量 | A+B 用掉 | LDS 容量 | 读用掉 |
|---|---:|---:|---:|---:|---:|
| 256×256 | 2048 | 32 | 16(50%) | 128 | 32(25%) |
| 256×128 | 1024 | 16 | 12(75%) | 64 | 24(38%) |
| 128×128 | 512 | 8 | 8(**100%**) | 32 | 16(50%) |

128×128 的全局读已经没有余量:copy 必须从 K tile 的第一条 MFMA 起一直发到最后一条,scale 的拷贝没有地方放。这就是小 tile 单位代价更高的原因,也是小 M 要换形态(B 直取、排队更深)的原因。

### 1.3 每条 MFMA 的窗口里能放多少(每个 wave,持续值)

| MFMA | 窗口 | 全局 load | `ds_read_b128` | 换成排布规则 |
|---|---:|---:|---:|---|
| fp8 16×16×128 | 32 周期 | 0.5 条 | 2 条 | 每 **2** 条 MFMA 最多 1 条 copy;每条 MFMA 最多 2 条 read |
| fp4 16×16×128 | 16 周期 | 0.25 条 | 1 条 | 每 **4** 条 MFMA 最多 1 条 copy;每条 MFMA 最多 1 条 read |
| bf16 16×16×32 | 16 周期 | 0.25 条 | 1 条 | 同 fp4:每 **4** 条 MFMA 最多 1 条 copy;每条 MFMA 最多 1 条 read |

前提是 4 个 wave 在同一个阶段做同样的事(2×2 象限轮转就是这样)。如果只有一部分 wave 在 copy,其余 wave 的份额可以让出来。

MFMA 的周期数(fp8 32、fp4 16、bf16 16)来自 LLVM 的 gfx950 调度模型(`01` §6)。下面的实测序列与它一致:BF16 和 MXFP4 的 copy 间隔都是 4 条 MFMA,MXFP8 是 2 条,都是 64 周期。

### 1.4 提前量

发出去和用得上之间要留够时间,按 MFMA 条数数:

| 数据 | 发射位置 | 被等 / 被用的位置 | 提前量 |
|---|---|---|---|
| t+2 的 A0、B0 copy | C10(t) 内 | B_b(t+1) 的 `vmcnt(8)` | 约 1 个 K tile(≈ 2048 周期) |
| t+2 的 A1、B1 copy | C01(t) 的前半 | 同上 | 约 3/4 个 K tile |
| t+1 的 B0 read | C01(t) 的前半 | C00(t+1) 的第一条 MFMA | ≥ 64 条 MFMA |
| t+1 的 A0 read | C11(t) 的前半 | C00(t+1) | ≥ 16 条 MFMA |
| t+1 的 A1、B1 read | C00(t+1) 的前 3/4 | C10(t+1) / C01(t+1),隔着一个 barrier | ≥ 8 条 MFMA + barrier |

模型算不出全局读的往返延迟(PDF 把 SoC 侧当黑箱)。提前量够不够,看 ATT 里 `s_waitcnt vmcnt(8)` 的 stall:接近 0 就是够。

---

## 2. 实际序列(已发布镜像的主循环)

记号:`M` MFMA,`M*4` 连续 4 条;`L` LDS-DMA(`buffer_load … lds`);`D` `ds_read`;`X` `ds_write`;`G` 进 VGPR 的全局读;`v` VALU;`[vm(8)]` = `s_waitcnt vmcnt(8)`;`[lgkm(0)]` = `s_waitcnt lgkmcnt(0)`;`|` = `s_barrier`。SALU 和分支略去。

带计数的 `[lgkm(N)]` 是编译器插的:后面那条 MFMA 要用一个刚读的操作数,它只等到那一条完成为止。

### 2.1 BF16 256×256 NT(#7933,模板 A)

每趟循环 2 个 K tile;下面是 1 个。128 条 MFMA,16 条 L,32 条 D,0 条 VALU。

```
[lgkm(0)] |                                                              ← B_a
C10   M*2 L  M*4 L  M*4 L  M*4 L  M*4 L  M*4 L  M*4 L  M*4 L  M*2         32 M,8 L
      [vm(8)] |                                                           ← B_b
C01   M*2 D L  M*2 D   M*2 D L  M*2 D   M*2 D L  M*2 D   M*2 D L  M*2 D   16 M,8 D(B0),4 L
      M*2 L  M*4 L  M*4 L  M*4 L  M*2                                     16 M,4 L
C11   M*2 D  M*2 D  M*2 D  M*2 D  M*2 D  M*2 D  M*2 D  M*2 D              16 M,8 D(A0)
      M*16                                                                16 M,纯计算
C00'  [lgkm(7)] M [lgkm(3)] M  D D  M*2 D D  M*2 D D  M*2 D D  M           9 M,8 D
      [lgkm(10)] M  D D  M*2 D D  M*2 D D  M*2 D D  M                      8 M,8 D(A1、B1)
      [lgkm(14)] M*15                                                     15 M,纯计算
```

逐条读:

- **C10**:只有 copy。间隔严格是 **4 条 MFMA 1 条**,首尾各留 2 条。8 条 copy 铺满 32 条 MFMA。
- **C01 前半**:每对 MFMA 后 1 条 read(B0 的下一份);copy 仍是 4 条 MFMA 1 条,和 read 交替出现(`M*2 D L M*2 D`)。read 走 LDS、copy 走 VMEM,两者不抢同一条管线,所以可以叠在同一段。
- **C01 后半**:read 放完了,只剩 copy。
- **C11**:前 16 条 MFMA 每对后 1 条 read(A0),后 16 条是纯 MFMA。**这 16 条的空白是留给刚发的 read 落地的**:下一段 C00' 开头的 `[lgkm(7)]` 因此不用真的等。
- **C00'**(下一个 tile 的 C00):每对 MFMA 后 **2 条 read**——这是模型的上限(每条 MFMA 1 条)。只在前 16 条 MFMA 里放,后 15 条纯计算,给 barrier 前的 `lgkmcnt(0)` 留时间。
- 整个 K tile 里没有一条 VALU:地址都是循环外算好的基址加立即数。

同一 kernel 的 **TN 布局**(两个操作数都走转置读):C10 完全相同;C01 / C11 里 read 变成每对 MFMA 后 1 条、铺满整段(64 条 D);C00' 是 `M*2 D D` 铺到底。read 的条数翻倍后,后半段的"纯计算空白"没有了。

### 2.2 MXFP4 256×256 bpreshuffle(#7979,模板 A)

128 条 MFMA,17 条 L,40 条 D,10 条 VALU。

```
[lgkm(0)] |
C10   M*4 L  M*4 L  M*4 L  M*4 L  M*4 L  M*4 L  M*4 L  M*4 L              32 M,8 L
      [vm(8)] |
C01   M v M D  M v M D L  M*2 D  M*2 D L  M*2 D  M*2 D L  M*2 D  M*2 D L   16 M,8 D,4 L,2 v
      M*2 D  M*2 D L  M*2 D  M*2 D L  M*2 D  M*2 D L  M*2 D  M*2 D L       16 M,8 D,4 L
C11   M*4 D  M*4 D  [lgkm(14)] v  M*4 D  M*4 D  v  M*4 D  M*4 D           24 M,6 D,2 v
      [lgkm(14)] v  M*4 D  M*4 D  L  v                                     8 M,2 D,1 L(scale panel),2 v
C00'  [lgkm(7)] M [lgkm(3)] M D  M*2 D  M*2 D  M*2 D  v  M                 9 M,4 D,1 v
      [lgkm(6)] M D  M*2 D  M*2 D  M*2 D  v  M                             8 M,4 D,1 v
      [lgkm(9)] M D  M*2 D  M*2 D  M*2 D  v  M                             8 M,4 D,1 v
      [lgkm(12)] M D  M*2 D  M*2 D  M*2 D  v                               7 M,4 D,1 v
```

和 BF16 的差别:

- copy 的节奏相同(4 条 MFMA 1 条),C01 里 copy 铺满整段(8 条)。
- **C01 的 read 是 16 条**:8 条 scale(放在最前面,读进 `_next`)加 8 条 B0。
- **C11 的 read 稀到 4 条 MFMA 1 条**(A0),中间插 scale 的 VALU(64 位移位)。VALU 一次只放 1 条,前面有 `[lgkm(14)]`:它在等早先读的 scale。
- **第 17 条 L** 在 C11 末尾:scale panel 的拷贝,放在没有 A/B copy 的地方。
- C00' 每对 MFMA 后 1 条 read,每 8 条 MFMA 末尾 1 条 VALU。

### 2.3 MXFP8 1×32 256×256 NT(#8026,模板 A)

64 条 MFMA,17 条 L,33 条 D,约 25 条 VALU。每条 MFMA 是 32 周期,所以每条后面能放的东西是上面的两倍。

```
[lgkm(0)] |
C10   M L  M*2 L  M*2 L  M*2 L  M*2 L  M*2 L  M*2 L  M*2 L  M              16 M,8 L
      [vm(8)] |
C01   v v M D  v v L  M D  M D L  M D  M D L  M D  M D L  M D  M D L       9 M,9 D,5 L,4 v
      M*2 D L  M*2 L  M*2 L  M*2 D                                         8 M,2 D,3 L
C11   [lgkm(10)] v M v M D  v M v M D  v M v M D                           6 M,3 D,6 v
      [lgkm(12)] v M v M D  v M v M D  v M v M D  M*2 D  M                 9 M,4 D,6 v
C00'  [lgkm(6)]  M D D v  M D D v  M D D v  M D D v                        4 M,8 D,4 v
      [lgkm(12)] M D D v  M D D v  M D D v  M D D v                        4 M,8 D,4 v
      [lgkm(14)] M v  M v  M v  M v  M*4                                   8 M,4 v
```

- **copy 间隔是 2 条 MFMA 1 条**(64 周期),和 fp4 的"4 条 1 条"是同一个时间间隔。
- **C00' 每条 MFMA 后 2 条 read**:模型的上限。
- VALU 是 scale 的 4×4 转置,**一条 MFMA 配一条 `v`**,散在 C11(半 0)和 C00'(半 1)里——目标寄存器在那时已经没有消费者。
- 末尾 4 条纯 MFMA 给 barrier 前的等待留时间。

### 2.4 MXFP8 1×128 256×256 NT(#8283,模板 B)

64 条 MFMA,16 条 L,36 条 D;每个 K tile 只有 tile 末尾一个 barrier。

```
D D [lgkm(0)]                                                             ← 本 tile 的 scale(2 条)
C00/C01 交错(消费 A0)
      M L  M*2 L  M*2 L  M*2 L  M*2 L                                      9 M,5 L
      (M D  M L  M*2 L) ×5                                                20 M,5 D,10 L
      M D  M L  M*2 D                                                      4 M,2 D,1 L(共 16 L)
C10(退役 B0)
      (M*2 D) ×7                                                          14 M,7 D
C11(沿对角线,逐个退役 A1[d]、B1[d])
      M v  M v v D v D D D                                                2 M,4 D ← 提前把最后一个 fragment 读进备用寄存器
      M D D  M D D  M*2 D  M D  M*2 D  M D  M D  M D  M D  M D  M D D  M D D  M     15 M,16 D
      [vm(0),lgkm(0)] |                                                   ← tile 末尾
```

- copy 仍是 **2 条 MFMA 1 条**,16 条全部压在 tile 的前 32 条 MFMA 里(C00/C01 段)。发得早,tile 末尾 `vmcnt(0)` 时它们已经飞了半个 tile。
- read 分三种密度:C00/C01 段每 4 条 MFMA 1 条(A0 的重载,和 copy 交替);C10 段每 2 条 1 条;C11 段到每条 1–2 条——每个 fragment 在它的最后一条 MFMA 之后立刻重载。
- 静态看到的循环体里还有一段 `v … G … [vm(0)] v X [lgkm(0)] |`:这是 scale panel 的重填,每 64 个 K tile 才执行一次,不计入每个 tile 的预算。

256×128 的变体每个 K tile 只有 32 条 MFMA 却要 12 条 copy,代码注释是"go one per MFMA from the first MFMA of the tile":间隔 32 周期,是持续上限的 2 倍,但总数 12 条正好是 PDF 给的 TA 突发容量。

---

## 3. 归纳:每条 MFMA 后面放什么

### 3.1 规则

| # | 规则 | 依据 |
|---|---|---|
| 1 | **copy 之间隔 64 个周期**:fp8 每 2 条 MFMA、fp4 / bf16 每 4 条 MFMA 放 1 条。4 个 wave 同相位时这就是 TA 的持续上限 | §1.1;四个镜像全部如此 |
| 2 | copy 尽量早:放在 K tile 的前半(C10 和 C01),不拖到后面 | §1.4;#8283 把 16 条全压在前 32 条 MFMA |
| 3 | **read 紧跟退役点**,密度不超过每 16 周期 1 条:fp4 / bf16 每条 MFMA 至多 1 条(写成 `M*2 D D`),fp8 每条至多 2 条(`M D D`) | §1.1;C00' 段 |
| 4 | read 和 copy 可以叠在同一段(`M*2 D L M*2 D`):它们走不同的管线 | BF16 / MXFP4 的 C01 |
| 5 | 每段 read 之后、下一个消费者之前,**留一段纯 MFMA**:bf16 / fp4 约 15–16 条,fp8 约 4 条(都是 ≥ 128–256 周期) | C11 后半、C00' 后半 |
| 6 | barrier 前的最后几条指令只放 MFMA,让 `lgkmcnt(0)` / `vmcnt(k)` 到达时已经满足 | 每个 tile 的末尾 |
| 7 | VALU 一次放 1 条,夹在两条 MFMA 之间(`v M v M D`);只放在目标寄存器已死的段里 | MXFP8 1×32 的 C11、C00' |
| 8 | scale panel 的 copy 放在没有 A/B copy 的段(C11 末尾),并且 sfa、sfb 分开两个 tile | MXFP4 的第 17 条 L;#8026 注释 |
| 9 | 转置布局的 read 翻倍,规则 5 的空白会被吃掉:改成从段首开始每对 MFMA 1 条(或 2 条)铺满 | BF16 TN |
| 10 | 每 K tile 的 copy 条数超过持续上限(256×128 的 12 条 / 32 MFMA)时,从第一条 MFMA 起每条 1 发,靠 TA 的突发缓冲;总数不要超过约 12 条 | #8283 256×128;PDF §3.3 |

### 3.2 一个 K tile 的"槽位表"(256×256,每 wave)

把 K tile 切成 4 段,每段的 MFMA 条数、可放的访存上限、各 pipeline 实际放了多少:

| 段 | MFMA(fp4·bf16 / fp8) | copy 上限 | read 上限 | BF16 NT | MXFP4 | MXFP8 1×32 |
|---|---:|---:|---:|---|---|---|
| C10 | 32 / 16 | 8 | 32 / 32 | 8 L | 8 L | 8 L |
| C01 | 32 / 16 | 8 | 32 / 32 | 8 D + 8 L | 16 D + 8 L + 2 v | 11 D + 8 L + 4 v |
| C11 | 32 / 16 | 8 | 32 / 32 | 8 D | 8 D + 1 L + 4 v | 7 D + 12 v |
| C00' | 32 / 16 | 8 | 32 / 32 | 16 D | 16 D + 4 v | 16 D + 12 v |
| 合计 | 128 / 64 | 32 | 128 | 16 L,32 D | 17 L,40 D | 17 L,33 D |

每段的 copy 上限是 `段的周期数 / 64 = 8`;read 上限是 `段的周期数 / 16 = 32`。MXFP8 一列的段边界是按 16 条 MFMA 近似切的(实际序列里 C01 / C11 的分界差 1 条)。

读法:C10 和 C01 两段的 copy 都用到了上限(8 / 8);read 最密的 C00' 也只用到上限的一半。**copy 是紧的,read 是松的。** 所以:

- 想加任何全局读(更多 scale、第二路预取),只能放进 C11 或 C00' 这两段,每段还有 8 条的额度。
- 想把 copy 挪位置(比如从 C01 挪到 C11),总额度够,但提前量会缩短(§1.4)。
- read 还有很大余量,转置布局(+32 条)、scale 的读都放得下;约束它的是规则 5 的落地时间,不是带宽。

### 3.3 怎么用在自己的 kernel 上

1. `gemm_roofline.py tile` 得到每 K tile 的容量、每条 MFMA 的上限。
2. 按 §3.2 画槽位表:每段多少条 MFMA、copy 和 read 的上限。
3. 把设计填进去,检查每段不超上限、copy 间隔 ≥ 64 周期、每段 read 之后有落地时间。
4. 构建后跑 `co_inspect.py --sequence`,和设计逐段对:
   - copy 是不是均匀的(出现 `L L` 连发就是没摊开);
   - read 是不是在该在的段里(挤到一起说明调度区内有别的指令,见 `03` §4);
   - 有没有不带计数的 `[vm(0)]`;
   - 每个 barrier 前是不是一段纯 `M`。
5. 再用 ATT 看两处的 stall:`s_waitcnt vmcnt(k)`(copy 的提前量够不够)和每段开头的 `[lgkm(N)]`(read 的落地时间够不够)。
