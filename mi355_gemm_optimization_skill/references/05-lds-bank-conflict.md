# 05 LDS 布局与 bank conflict

LDS 读带宽有 4 倍余量(`02` §2),但**同时被服务的 lane 如果落在同一组 bank 上,就要串行**,一条 `ds_read_b128` 变慢,进而把后面的 MFMA 拖住。这一页讲 LDS 怎么摆、冲突怎么判、怎么消。

---

## 1. 基本几何

三种 dtype 的 K tile 都是 **128 字节一行**。一条 LDS-DMA(`buffer_load … lds`,16 B/lane)由一个 wave 发出,硬件把 lane `l` 的 16 字节写到 `base + 16·l`:

```
一次发射 = 64 lane × 16 B = 1024 B = 一个 "slot / chunk"
         = 8 行 × 128 B                 (K-contiguous 操作数:行 = M 或 N 方向的一行)
lane l 写到  行 l/8 ,行内第 l%8 个 16 B 块
```

两个直接后果:

- **LDS 侧的布局是固定的线性 1 KB**,不能在 LDS 侧做置换。swizzle 只能做在**源地址**上:让"写第 p 个位置"的 lane 去取源数据的第 `p ^ f(行)` 块。读的一侧再加一个每 lane 固定的地址偏移把它还原。
- 一个 slot 里的 8 行相距 128 B,**行号对地址 mod 128 没有贡献**。读同一个 K 位置的不同行,天然落在同一组 bank 上。这是 K-contiguous 操作数冲突的根源。

## 2. 冲突怎么判

### 2.1 工作模型(推断,以计数器为准)

PDF §2.1 说每个 CU 的 LDS 是 "32-lane SRAM"、双口,每口一对 SIMD 共用 128 B/cycle。一条 `ds_read_b128` 是 64 lane × 16 B = 1024 B,即 8 个周期,每周期服务 8 个 lane。把 LDS 看成 **32 个 4 字节 bank(周期 128 B)、每拍服务相邻 8 个 lane**:这 8 个 lane 的地址 mod 128 必须恰好铺满 128 字节且不重叠。

这个模型不是文档给的,但它能完整复现 #8283 记录的四个结果:

| reader 地址 | 模型结果 | #8283 的记录 |
|---|---|---|
| pad 32,无 swizzle(旧布局) | 4 路冲突 | NN/TT 18.7M、NT 35.5M 次冲突 |
| pad 64 + `c ^ (r % 4)` | 无冲突 | `SQ_LDS_BANK_CONFLICT = 0` |
| pad 32 + `c ^ (r % 4)` | 2 路冲突 | "32 bytes of pad … are not" |
| pad 64 + `c ^ (r / 2)` | 2 路冲突 | "… or c ^ (r / 2) are not" |

`scripts/gemm_roofline.py bank --expr "<lane l 的 LDS 字节地址>"` 按这个模型出直方图。**它只用来筛方案;定论要靠 `SQ_LDS_BANK_CONFLICT`**(`03` §3)。转置读(`ds_read_b64_tr_*`)一次服务的 lane 分组不同,模型不一定适用,直接用计数器。

### 2.2 判定流程

1. 写出 reader 每个 lane 的 LDS 地址(由 read layout 的 shape / stride / coord 展开)。
2. 取同一条 read 指令里相邻的 8 个 lane,看 `addr mod 128` 是否两两不重叠。
3. 重叠 → 调 slot 的 pad(改变相邻 slot 的相位)和行内块的 XOR(改变同一 slot 内各行的相位)。
4. 微基准只重放 reader 的地址,量 `SQ_LDS_BANK_CONFLICT`。
5. 整个 kernel 再量一次,按布局对比。

## 3. K-contiguous 操作数:#8283 的修法(`0a2630c20`)

读的一侧,wave `wm` 的 lane `l` 读 fragment `mi`:

```
slot   = (2·mi + wm)·2 + (l % 2)        // 奇偶行分在相邻两个 slot
行 j   = (l % 16) / 2                   // slot 内的行,0..7
块 c   = l / 16                         // K 方向的 16 B 块,0..3(第二条 b128 读 c+4)
addr(l) = slot·P + j·128 + c·16
```

**旧布局**:`P = 1024 + 32 = 1056`,无 swizzle。

```
addr mod 128 = 32·(l % 2) + 16·c
```

`j` 消失了。相邻 8 个 lane(c 相同,4 个 j,2 个奇偶)只落在 2 个 16 B 组上,每组 4 个 lane:**4 路冲突**。

**新布局**:pad 改 64,slot 内第 r 行的第 c 块存到位置 `c ^ (r % 4)`。

```cpp
static constexpr int smem_padding_k = 64;
static constexpr int SMEM_SLOT_K = smem_linear_wave + smem_padding_k;                  // 1088

// 拷贝侧:lane l(行 l/8,位置 l%8)去取源数据的第 (l%8) ^ ((l/8)%4) 块
const int k_copy_lane_id = (lane_id & ~7) | ((lane_id & 7) ^ ((lane_id >> 3) & 3));

// 读侧:每 lane、每 fragment 一个常量偏移
const int k_chunk = lane_id / 16;
const int k_shift = ((k_chunk ^ ((lane_id % 16) / 2 % 4)) - k_chunk) * 16;
```

```
addr mod 128 = 64·(l % 2) + 16·(c ^ (j % 4))        // 1088 mod 128 = 64
```

相邻 8 个 lane:奇偶给出 0 / 64,`c ^ (j % 4)` 在 4 个 j 上取遍 4 个值——8 个互不相同的 16 B 组,正好铺满 128 B。XOR 的值小于 4,不影响第二条读的 `+4`,所以一个 fragment 的两条读共用同一个偏移。

为什么两样缺一不可:pad 64 让奇偶两个 slot 错开半个周期;`r % 4` 让同一 slot 的 4 行错开。只做一样都剩 2 路冲突。

效果:`SQ_LDS_BANK_CONFLICT`(每次 8192³ 调用)NN/TT 18.7M → 2.0M、NT 35.5M → 2.0M;256×256 的 NT/NN/TT 快 1.5–7%。256×128、GroupM、TN 不变。代价:每个 slot 多 32 B,256×256 每个 K-contiguous 操作数多 2048 B(LDS:NN/TT 152064 → 154112,NT → 156160)。

什么时候暴露的也值得记:前一个 commit 把 B 从 preshuffle 改成 plain,B 在 NT/TT 下变成了 K-contiguous,冲突从一个操作数变成两个。**改布局之后重新量冲突。**

## 4. 其他操作数的做法

| 操作数 | 问题 | 做法 | 出处 |
|---|---|---|---|
| K-contiguous(MXFP4,A 与 plain B) | 同 §3 | slot stride **1088**(pad 64)+ 16 B 的 XOR:拷贝侧 `(lane % 8) ^ (((lane_id_m >> 1) & 1) << 1)`,读侧 `(lane / 16) ^ (((lane_id_m >> 2) & 1) << 1)`。注释:"8 rows per chunk with the 16 B XOR swizzle, bank-conflict free ds_read_b128" | #7979 / #7983 |
| K-contiguous(MXFP8 1×32) | 同上 | **不加 pad**,只做 swizzle:写行 x = lane/8、位置 lane%8 的 lane 取 K 块 `(lane % 8) ^ x ^ (wave_m << 2)`;第二块在 `^ 4` | #8026 |
| K-contiguous(BF16) | 同上 | 不加 pad;拷贝侧 `(lane % 8) ^ (((lane / 8) ^ (wave_x << 2)) & 7)`,读侧对应的 XOR | #7933 |
| K-contiguous(b_vgpr / direct_b 的 A 环) | 同上 | 不加 pad,pitch 1024;`k ^ ((row % 8) · 16)` | #6696 / #7387 |
| 转置存储,FP8(`ds_read_b64_tr_b8`) | slot 是 8 个 k 行 × 128 个 M 字节;"rows k and k+2 are 256 bytes apart and the 16 lanes that read one chunk from 8 rows conflict 4-way" | 第 k 行的第 c 块存到 `c ^ (k / 2)`:`tr_copy_lane_id = (lane & ~7) \| ((lane & 7) ^ (lane >> 4))`;读侧 `tr_read_xor = (lane % 16) / 4` | #8283 / #8502 |
| 转置存储,FP8 1×32 | 同上 | slot s 的行 k 放 m 组 `s ^ f(k)`,`f(k) = ((k % 8) / 2) ^ 4·((k / 16) & 1)`:"the 8 rows x 16 B of a TR8 group and the 2 groups of a pass … hit 16 different 16-byte bank slots" | #8026 |
| 转置存储,BF16(`ds_read_b64_tr_b16`) | 一条 TR16 读的 16 个 lane 碰 4 个连续 k 行,行距是 bank 周期的倍数 | 在 k 行内置换 32 B 的窗口:`mn_swz<E>(k)`,E=4 时 `(k & 7) ^ (((k >> 3) & 1) * 4)`;一次拷贝覆盖 64/E 个 k 行,使 swizzle 只依赖 lane 和 wave | #7933 |
| preshuffle 的 B | 不存在 | `shuffle_weight(16,16)` 后一次 DMA 搬的 1 KB 正好是一组 `ds_read_b128` 的操作数,LDS 映像 = 全局映像,线性读、不用 swizzle | #7979 |
| scale panel | 行主序的 8 B 槽相互冲突 | 槽位 XOR:`s -> s ^ (((s >> 4) & 3) << 2)` | #7983 |
| C 的 staging | 一个 fragment 的 16 行落在同一组 bank | 行 stride 取 `B_N + 8` 个元素,16 行每行错开 16 B;`B_N = 256` 时再加行交换(`r` 与 `r+8` 共 bank) | 全部 PR |

同一类操作数出现了"加 pad"和"不加 pad"两种解:pad 是一个自由度,更宽的 XOR(把相邻 slot 的奇偶位也异或进去)是另一个。LDS 紧张时(256×256 MXFP8 1×32 正好 163840)选不加 pad 的那种。

## 5. 布局的正确性怎么验

内积对"A、B 同时做同一个 K 置换"是不变的,所以**数值对了不代表布局对了**——它可能只是恰好自洽,而 bank 分布完全不是你设计的那样。验证要在地址层面做:

1. **往返**:拷贝侧 layout(global → LDS)和读侧 layout(LDS → 寄存器)复合起来,每个 (lane, fragment) 应该回到它在 MFMA 里该拿的那个 (行, k)。
2. **覆盖**:LDS 里被写到的地址集合 = tile 的元素数,不重不漏。
3. **MFMA 的 lane 语义**(16×16×128):lane 组 `g = lane/16` 持有 K 的 `[32g, 32g+32)`,`lane % 16` 是行(#8026 traits)。1×32 的 scale 因此恰好是"每 lane 一个 scale"。
4. **数值测试要能打到边界**:PR 的测试用 NaN 哨兵填输出(#7983、#8283)、padding 行填 NaN(#8501 开发时的测试,后来从 PR 里拿掉了)、跨 scale panel 的 K(8320 = 65 个 K128 列,#8283)、奇数 N / 不整除的 M、> 4 GiB 的输出、每个 kid × 每种布局各跑一遍。
5. 改完 swizzle 之后,反汇编里 read 的偏移应该仍是 `ds_read` 的立即数(每 lane 的基址在循环外算一次),不能变成循环里的地址运算。

## 6. LDS 预算

上限 163840 B(160 KiB)。两个 stage × (A + B) + scale panel + (回写时复用操作数区域):

| kernel | 256×256 的 LDS | 构成 |
|---|---:|---|
| BF16 direct(#7933) | 135168 | 操作数 131072;C 映像 256×264×2 更大,取 max |
| MXFP4 bpreshuffle / plain(#7979 / #7983) | **163840** | A 69632 + B 69632(stride 1088)+ scale 24576 |
| MXFP8 1×128 blockscale(#8283) | 152064–156160 | 每象限 16 slot × 1088 或 1056;SFA panel 16384 + SFB 512 |
| MXFP8 1×32(#8026) | **163840** | A 65536 + B 65536(无 pad)+ panel 2 × 16384 |
| MXFP8 pin_agpr(#6696) | 139392 / 143616 / 152064 | scale panel 16 / 32 / 64 列 |

LDS 也决定驻留:#6696 的调优器对 m_repeat 用 **80 KiB** 做分界——最小 LDS 不超过它的 tile,一个 CU 能驻留两个工作组。
