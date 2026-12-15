# 12 Kernel 的写法:OPUS 风格

规矩一句话:**先把数据怎么摆写成 layout,再把流程写成几个小 lambda 的拼接;能用 `opus::` 封装的不直接写 builtin,不手算偏移。**

本页的写法取自已发布的 pipeline(以 #7933 的 `opus_gemm_pipeline_a16w16_4wave_gfx950.cuh` 和 `opus_gemm_traits_a16w16_gfx950.cuh` 为范本);封装的名字对着各 PR 分支里的 `csrc/include/opus/opus.hpp` 核对过。**opus.hpp 在变,用之前 grep 一下:**

```bash
grep -nE 'make_layout|unfold_x_stride|make_gmem|async_load|make_tiled_mma|sync_threads|<要用的名字>' csrc/include/opus/opus.hpp
python3 scripts/opus_raw_audit.py <pipeline.cuh> --opus csrc/include/opus/opus.hpp --lines
```

`opus_raw_audit.py` 列出文件里所有的 raw builtin 和内联汇编,分成"有封装、应替换"和"没有封装、保留并写明原因"两类;有可替换项时退出码为 1。

---

## 1. 文件怎么分

| 文件 | 放什么 | 不放什么 |
|---|---|---|
| `opus_gemm_traits_<name>_gfx950.cuh` | 模板参数化的 traits 结构体(全部 `static constexpr` + `static_assert`);kernarg 结构体及字段注释 | 任何 device 代码 |
| `opus_gemm_pipeline_<name>_gfx950.cuh` | 命名空间里的 layout builder 和小 helper;一个 `__device__ __forceinline__` 的 body 模板;一个 `__global__` 的 kernel 模板 | host 逻辑、形状检查 |
| host / 入口 `.cu` | 形状、stride、dtype 检查;填 kargs;算 grid;launch | 任何算法 |

守卫与命名空间:

```cpp
#ifdef __HIP_DEVICE_COMPILE__
#if defined(__gfx950__)
#if !__has_cpp_attribute(clang::amdgpu_pin_agpr)
#error "… needs the AGPR-pinning toolchain"          // 依赖定制工具链时直接报错,不要静默降级
#endif
namespace opus_a16w16_4wave { … }                     // 每条 pipeline 自己的命名空间
#endif
#endif
```

kernel 本体只有一行,所有东西在 body 里;`.co` 的 stub 用 `extern "C"` 入口调同一个 body:

```cpp
template<typename Traits>
__global__ __launch_bounds__(Traits::BLOCK_SIZE, Traits::WG_PER_CU)
void gemm_a16w16_4wave_kernel(opus_gemm_a16w16_4wave_kargs_gfx950 kargs) {
    gemm_a16w16_4wave_body<Traits>(kargs);
}
```

## 2. traits:所有的数在这里算好

pipeline 里不出现魔数。tile、wave 排布、MFMA 形状、向量宽度、每半 tile 的 copy 条数、LDS 字节、调度的上限,全部是 traits 的 `static constexpr`,关键的不变量用 `static_assert` 钉住:

```cpp
static constexpr int B_K = 64;                                        // bf16 elements (128 bytes: one LDS row)
static constexpr int T_M = 2, T_N = 2, T_K = 1;
static_assert(NUM_WAVES == T_M * T_N * T_K);
static constexpr int W_M = 16, W_N = 16, W_K = 32;                    // 16x16x32 bf16 MFMA
static constexpr int E_M = HALF_B_M / (W_M * T_M);                    // 1, 2, 4
static_assert(… && HALF_B_M == 32 * E_M …, "tile = 2 halves x 2 waves x E x 16, E in {1, 2, 4}");

static constexpr int VEC_A = 8;                                       // bf16 elements (16 bytes per lane)
static constexpr int a_buffer_load_insts = HALF_B_M * B_K / (BLOCK_SIZE * VEC_A);   // E_M

static constexpr int LDS_BYTES = …;
static_assert(LDS_BYTES <= 163840);
static constexpr int SCHED_C00CAP = 2;                                // 每对 MFMA 后最多几条 LDS read
```

要点:

- 类型也在 traits 里:`D_A`、`D_B`、`D_ACC`(累加,恒为 fp32)、`D_OUT`(实际写出去的类型,split-K 时是 fp32)。不要让一个别名身兼两职。
- 布局开关是模板参数(`A_T`、`B_T`、`SPLITK`),pipeline 里用 `if constexpr` 选路径。
- `s_waitcnt` 的计数、调度的条数都由这些常量推出(`VMH = a_buffer_load_insts + b_buffer_load_insts`),不手填数字。
- 注释写单位和来历("bf16 elements"、"E_M"),不复述代码。

## 3. body 的八段

#7933 的 body 按固定顺序写,读的人不用猜:

| 段 | 内容 | 用到的封装 |
|---|---|---|
| 1 tile 与 K 范围 | `wgid` → (row, col);split-K 的分区;batch;`loops` | `block_id_x()`、`block_id_z()`、`thread_id_x()`、`ceil_div` |
| 2 A / B / C 的视图 | 每个操作数一个 buffer 视图,范围取到剩余有效数据 | `make_gmem(ptr, bytes)` |
| 3 layout | A、B 各三个(global / LDS 写 / LDS 读),读的按 K 步各一个 | `make_layout…`(§4) |
| 4 LDS、MFMA、寄存器 | 一块 `__shared__`;`make_smem`;`make_tiled_mma`;操作数与累加器数组;清零 | `make_smem`、`make_tiled_mma`、`clear`、`static_for` |
| 5 拷贝与读 | `prefetch_a/b(stage, tile, half)`、`load_a/b(view, half)` 两组 lambda | `async_load`、`load`、`slice`、`layout_to_offsets` |
| 6 一个 K tile | `k_tile(rd_a, rd_b, stage, tile, PREFETCH)` | `s_waitcnt_vmcnt/lgkmcnt`、`sync_threads` |
| 7 prologue、主循环、最后两个 K tile | 调用第 5、6 段的 lambda | — |
| 8 回写 C | stage 进 LDS → barrier → 整行 store | `partition_layout_c`、`store`、`load`、`cast` |

第 6、7 段读起来就是流程本身:

```cpp
auto k_tile = [&](auto& rd_a, auto& rd_b, int stage, int tile, auto prefetch_) {
    constexpr bool PREFETCH = decltype(prefetch_)::value;
    if constexpr (PREFETCH) {
        s_waitcnt_lgkmcnt(0_I);
        sync_threads();
        __builtin_amdgcn_sched_barrier(0);
        prefetch_a(stage, tile + 2, 0);
        prefetch_b(stage, tile + 2, 0);
    }
    // C10(t) + A0, B0 of tile t+2
    quadrant(number<1>{}, number<0>{});
    sched_gen<SL, 0, 0, PREFETCH ? VMH : 0>();
    …
};
```

规则:

- **一个动作一个 lambda**(`prefetch_a`、`load_b`、`quadrant`、`store_quadrant`),主流程只做拼接。每个 lambda 上面一行注释说它搬什么到哪。
- **编译期的东西用类型传**:`number<1>{}`、`true_type{}`、`0_I`(`using opus::operator""_I;`),在 lambda 里 `decltype(x)::value` 取回。这样 pin 的寄存器号、`if constexpr`、`static_for` 的下标都是常量。
- **需要下标当模板参数时用 `opus::static_for<N>([&](auto i) { … })`**,否则用普通 `for`(编译快)。
- 控制流拉直:主循环 `#pragma clang loop unroll(disable)`,每趟 2 个 K tile、stage 是常量;零头用"只跑一次的循环"。

## 4. layout:先摆数据,后写指令

### 4.1 每个操作数三个 layout

| 名字 | 方向 | 描述什么 |
|---|---|---|
| `u_ga` / `u_gb` | global → LDS | 每个 lane 从全局矩阵的哪里取 16 B |
| `u_sa` / `u_sb` | LDS 写 | 这次发射的 1 KB 落在 LDS 的哪个 chunk |
| `u_ra` / `u_rb` | LDS → 寄存器 | 每个 lane 读哪 16 B,结果正好是 MFMA 该 lane 的操作数 |

scale 另有 `gsf / ssf / rsf` 一组,C 用 `partition_layout_c(mma, …)`。

### 4.2 一个 layout 的四步

以 K-contiguous 操作数的全局 layout 为例(#7933 `make_layout_g_nt`):

```cpp
// ① shape:把这个 half tile 拆成的各级维度,从外到内
constexpr auto g_block_shape = opus::make_tuple(
    opus::number<E>{},                              // repeat
    opus::number<T::T_N>{},                         // 另一维的 wave
    opus::number<T::WARP_SIZE / threads_k>{},       // 一次发射里的行
    opus::number<T::T_M>{},                         // 本维的 wave
    opus::number<threads_k>{},                      // 一行里的 lane
    opus::number<T::VEC_A>{});                      // 每 lane 的元素

// ② dim:哪些维由循环遍历(y_dim),哪些由 (wave, lane) 的坐标决定(p_dim);按"行方向 / 列方向"分组
constexpr auto g_block_dim = opus::make_tuple(
    opus::make_tuple(opus::y_dim{}, opus::p_dim{}, opus::p_dim{}, opus::p_dim{}),
    opus::make_tuple(opus::p_dim{}, opus::y_dim{}));

// ③ ④ 由每组的 stride 和 p 坐标展开
return opus::make_layout<T::VEC_A>(
    g_block_shape,
    opus::unfold_x_stride(g_block_dim, g_block_shape, opus::tuple{stride, 1_I}),
    opus::unfold_p_coord(g_block_dim, opus::tuple{wave_y, lane_id / threads_k, wave_x,
                                                  (lane_id % threads_k) ^ (((lane_id / threads_k) ^ (wave_x << 2)) & 7)}));
```

- **shape** 写成有名字的维度,读的人能看出"这个 lane 负责哪一行的哪一段 K"。
- **dim** 分 `y_dim`(一次调用里展开成多条指令)和 `p_dim`(这个 lane 的固定坐标)。
- **stride** 只给每组一个(行方向用 `stride_a`,列方向用 1),各级的步长由 `unfold_x_stride` 算。
- **p 坐标**里放 wave 号和 lane 号。**swizzle 就写在这里**:上面最后一个坐标里的 XOR 就是 bank conflict 的那个置换(`05`),不在别处另算地址。

### 4.3 用 layout,不用偏移

```cpp
async_load<T::VEC_A>(g_a, s_a.ptr, u_ga, u_sa + sa_offset(stage, half), ga_offset(half, tile_k));   // global → LDS
const auto x0 = load<T::VEC_A>(sm_, u_r0 + half_ofs);                                              // LDS → 寄存器
store<T::VEC_C>(s_c, cast<D_OUT>(quad), u_sc + sc_offset(hm, hn));                                 // 寄存器 → LDS
```

- `layout + 整数` 是整体平移(换 stage、换 half、换 K tile)。平移量用一个有名字的小 lambda 算(`sa_offset(stage, half)`),它只含 traits 常量和 kargs 的 stride。
- 四种布局的差别收在 builder 的分派里,主流程不出现 `if (layout)`:

  ```cpp
  template<class T> __device__ inline auto make_layout_ga(int lane_id, int wave_id_m, int wave_id_n, int stride_a) {
      if constexpr (T::A_T) return make_layout_g_tn<T, OPERAND_A>(lane_id, wave_id_m, wave_id_n, stride_a);
      else                  return make_layout_g_nt<T, OPERAND_A>(lane_id, wave_id_m, wave_id_n, stride_a);
  }
  ```

  A 和 B 共用同一套 builder,用 `OPERAND_A / OPERAND_B` 标签区分(#7933 从 24 个 builder 收到 6 个,每一步都验证了 ISA 逐字节相同)。
- 需要"循环外算好基址、循环内只加立即数"时,用 `opus::layout_to_offsets<VEC>(layout)` 把 layout 展开成偏移数组,再在循环外加上 swizzle 的修正(#7933 的 `mn_bases`)。这是唯一允许手动碰偏移的地方,而且源头仍然是 layout。

### 4.4 MFMA

```cpp
auto mma = make_tiled_mma<D_A, D_B, D_ACC>(
    seq<T::E_M, T::E_N, 1>{},          // 每 wave 的 repeat
    seq<T::T_M, T::T_N, T::T_K>{},     // wave 排布
    seq<T::W_M, T::W_N, T::W_K>{},     // MFMA 形状
    mfma_adaptor_swap_ab{});
```

指令的选择交给 `make_tiled_mma` / `make_mfma`;带 scale 的 MFMA 用它的 scale 重载(`MMA{}(a, b, c, scale_a, scale_b, number<op_sel_a>{}, number<op_sel_b>{})`)。C 的 layout 从 `mma` 取(`partition_layout_c(mma, …)`、`mma.grpn_c`、`MMA::mma_c_len`),不自己推。

## 5. 封装对照表

用左边,不写右边。

| 要做的事 | opus 封装 | 不要直接写 |
|---|---|---|
| 线程 / block / grid 下标 | `thread_id_x/y/z()`、`block_id_x/y/z()`、`block_size_x()`、`grid_size_x()`、`lane_id()` | `__builtin_amdgcn_workitem_id_*`、`workgroup_id_*`、`workgroup_size_*`、`grid_size_*` |
| barrier | `sync_threads()` | `__builtin_amdgcn_s_barrier()` |
| 等待计数 | `s_waitcnt_vmcnt(number<N>{})`、`s_waitcnt_lgkmcnt(0_I)`、`s_waitcnt(vm, lgkm)` | `__builtin_amdgcn_s_waitcnt`、内联汇编 |
| 全局内存 | `make_gmem(ptr, bytes)` + `load` / `store` / `async_load`(+ `_if`) | `reinterpret_cast` 解引用、手写 buffer intrinsic、`make_buffer_rsrc` 手拼 |
| LDS | `make_smem(ptr)` + `load` / `store` / `tr_load` | 手写 `ds_read` / `ds_write` |
| global → LDS 直拷 | `async_load<VEC>(g, s.ptr, u_g, u_s, offset)` | `llvm.amdgcn.raw.buffer.load.lds` |
| MFMA | `make_mfma` / `make_tiled_mma` + `operator()` | `__builtin_amdgcn_mfma_*` |
| 布局与偏移 | `make_layout`、`unfold_x_stride`、`unfold_p_coord`、`partition_layout_a/b/c`、`layout_to_offsets` | 手写的乘加偏移 |
| 容器与常量 | `make_tuple`、`tuple`、`array`、`vector_t`、`seq<>`、`number<>`、`_I` | 裸数组、魔数 |
| 向量切片与拼接 | `slice`、`set_slice`、`concat_vector` | `__builtin_shufflevector` 手拼(只在"扩成 undef"这类没有等价物时用) |
| 类型转换 | `cast<T>(v)`、`fp32_to_bf16` 等 | `__builtin_convertvector`、手搓位运算 |
| 清零 | `clear(v)` | 循环赋 0 |
| 跨 lane | `shfl(value, src_lane)`、`mov_dpp(x, number<dpp>{})`、`upd_dpp` | `__builtin_amdgcn_ds_bpermute`、`__builtin_amdgcn_mov_dpp` |
| 编译期循环 | `static_for<N>(…)` | 宏展开、手抄 N 遍 |
| 上取整除 | `ceil_div(a, b)` | `(a + b - 1) / b` |

## 6. 目前只能直接写的(每处配一行注释说明为什么)

opus.hpp 里没有对应封装,或者封装不能用在这里:

| raw 写法 | 为什么保留 |
|---|---|
| `__builtin_amdgcn_sched_group_barrier` / `sched_barrier` | 没有封装。包进本文件的小 helper(`sched_gen` / `sched_quadrant` / `schedule_step`),主流程里不散着写 |
| `[[clang::amdgpu_pin_agpr(n)]]` / `amdgpu_pin_vgpr` | 没有封装。包进 `set_operand<AGPR>()`、`mma_bf16<C_REG>()` 这类 helper |
| `__builtin_amdgcn_ds_read_tr16_b64_v4i16` / `ds_read_tr8_b64_v2i32` | opus 的 `tr_load` 是内联汇编,结果不能 pin、不参与调度;用 builtin 才能"go straight to its AGPRs and be scheduled among the MFMAs" |
| `__builtin_amdgcn_readfirstlane` / `readlane` / `ballot_w64` | 没有公开封装;用来把 wave 内一致的值留在 SGPR |
| `__builtin_amdgcn_perm`、`permlane16_swap`、`permlane32_swap` | 没有封装;scale 的字节转置 |
| `__builtin_amdgcn_mbcnt_lo/hi` + 不透明掩码 | `opus::lane_id()` 就是它;只有"必须在使用处重算、不让编译器提到循环外"时才写 raw 形式 |
| `__hip_atomic_*`(带 scope)、`__builtin_amdgcn_fence`、`s_sleep` | 没有封装;plan kernel 和保序累加用 |
| `asm volatile("" : "+a"(x))` / `"+s"` / `"+v"` | 把值钉在某类寄存器,或对优化器隐藏;注释写清钉的是什么 |
| `__builtin_bit_cast`、`__builtin_shufflevector`(扩 undef)、`__builtin_trap`、`__builtin_assume` | 普通 clang builtin,不属于 AMDGCN 指令 |

写法上的要求:**raw 的东西集中在文件顶部的几个小 helper 里**,body 里只调 helper。#7933 的做法:

```cpp
// sched_group_barrier masks (LLVM AMDGPU)
constexpr int SCHED_MFMA = 0x008;
constexpr int SCHED_VMEM_READ = 0x820;   // 0x020 VMEM read | 0x800 LDS DMA (buffer_load ... lds)
constexpr int SCHED_DS_READ = 0x100;

template<int SLOTS, int DS, int CAP, int VM>
__device__ inline void sched_gen() { … }                     // 唯一用到 sched_group_barrier 的地方

// The operand is pinned at a[AGPR .. AGPR + 3].
template<int AGPR>
__device__ inline void set_operand(operand_t& v, const operand_t& x) {
    [[clang::amdgpu_pin_agpr(AGPR)]] v = x;                   // 唯一用到 pin 属性的地方之一
}
```

如果某个 raw 写法在多个 pipeline 里重复出现(sched helper、pin helper、TR 读),更好的去处是补进 opus.hpp,而不是每个文件抄一份。

## 7. 现有 PR 里可以替换的地方

`opus_raw_audit.py` 在各分支上跑出来的结果(只列本次的 PR 文件):

| 文件 | 可替换 | 换成 |
|---|---|---|
| #8026 `opus_gemm_pipeline_a8w8_mxfp8_gfx950.cuh` | 19 处 `__builtin_amdgcn_s_barrier()`(第 942、984、998 … 行) | `opus::sync_threads()`,直接等价 |
| #8501 `opus_gemm_pipeline_a16w16_grouped_gfx950.cuh` | 1 处 `__builtin_amdgcn_ds_bpermute(((lane_id - d) & 63) << 2, v)`(第 431 行,wave 内前缀和) | `opus::shfl(v, lane_id - d)`:语义等价(内部是同一条指令和同样的下标运算),但它会自己再取一次 lane id,替换后要核对反汇编 |
| #8502 的 grouped pipeline | 同上的前缀和 | 同上 |
| #7933、#7979(主 + small)、#8283、#6696 的 pin_agpr / direct_b / staged_b / m_repeat | 无 | — |

仓库里更早的 pipeline(`a16w16_gfx950`、`a8w8_noscale`、`flatmm_splitk` 等)还有大量 raw 的 `s_barrier`,不在这次范围内。

替换属于"不改行为的重构":单独一个 commit。`sync_threads()` 的替换应当反汇编逐字节相同;`shfl` 的替换如果多出指令,就保留 raw 写法并注明原因(`08` §2)。

## 8. 两个容易写错、又必须手写的模式

### 8.1 LDS 读要走 `__restrict__` 的函数参数

```cpp
// LDS reads go through __restrict__ copies of the views passed as function parameters (clang ignores
// __restrict__ on locals): otherwise the reads cannot be told apart from the in-flight LDS-DMA copies
// and the compiler puts a vmcnt(0) before them.
auto views = [&](OPUS_LDS_ADDR D_A* __restrict__ read_a, OPUS_LDS_ADDR D_B* __restrict__ read_b, auto&& body) {
    auto rd_a = s_a; rd_a.ptr = reinterpret_cast<OPUS_LDS_ADDR char*>(read_a);
    auto rd_b = s_b; rd_b.ptr = reinterpret_cast<OPUS_LDS_ADDR char*>(read_b);
    body(rd_a, rd_b);
};
views(lds_a(1), lds_b(1), [&](auto& rd_a, auto& rd_b) { k_tile(rd_a, rd_b, 0, tile, true_type{}); });
```

视图仍然是 `smem`,读仍然用 `load(view, layout)`;只是 `ptr` 换成了带 `__restrict__` 的那份。转置读要在这个指针上做指针运算,不能转成整数再转回来。

### 8.2 pin 的值不出直线代码

pin 住的操作数和累加器跨循环出口或分支汇合会丢掉分配。所以:多种 body 用 `if / else if / else` 时每个分支各自跑到底;循环用编译期 stage 的展开加 once-loop;不要把 pin 的值装进会被合并的 `if` 里。

## 9. 写完自查

- [ ] `opus_raw_audit.py <file> --opus <opus.hpp>` 没有 `replace` 项;`keep` 项每处有一行说明。
- [ ] body 是八段的顺序;主流程只有 lambda 调用、wait、barrier、调度 helper。
- [ ] 每个操作数有 g / s / r 三个 layout;swizzle 在 p 坐标里;没有手写的地址乘加(`layout_to_offsets` 展开的基址除外)。
- [ ] 所有数字来自 traits;LDS、寄存器、`E_M` 的范围有 `static_assert`。
- [ ] `s_waitcnt` 的计数是由 traits 常量组成的表达式。
- [ ] 注释解释"为什么":这个顺序为什么成立、这条 wait 等的是谁、哪个数是量出来的。
- [ ] 重构类的改动:反汇编与改前逐字节相同。
- [ ] 然后才进 `09` 的门禁:`check_build_info.py`、`co_inspect.py`。
