# 04 把搬运完成、跨 wave 通知、槽位复用分开

先建立一个有正确性证据的单阶段版本，再改变路径或增加重叠。gfx950 已经有直达 LDS 的部分 load，迁移不是第一次绕开载荷 VGPR；新的选择是逐 lane 的双向 ASYNC 和按描述符搬 tile 的 TDM。依据 I5 §§5.6–5.8、10.7–11、11.2。

## 1. 选择路径

| 路径 | 谁给地址、怎样消费 | 发起 wave 的完成跟踪 |
|---|---|---|
| 普通 `global_load` / `buffer_load` | 每 lane，到 VGPR；若共享再写 LDS | LOADcnt；DS 写另计 DScnt |
| `global_load_async_to_lds_b128` | 每 lane 指定 global 与 LDS，数据不经中转 VGPR；反向有 `global_store_async_from_lds_*` | ASYNCcnt |
| `tensor_load_to_lds` / `tensor_store_from_lds` | 每个发起 wave 用 SGPR 描述整块，Global ↔ LDS | TENSORcnt，每条指令一次 |
| `ds_load_b128` / `ds_load_tr16_b128` | 从 LDS 到 VGPR，后者硬件转置；另有 `global_load_tr16_b128` | DS 用 DScnt，global 用 LOADcnt |

WMMA 仍读 VGPR。规则大块先比较 TDM 与 ASYNC；短 K、稀疏或不规则索引保留普通 load 作对照。不要为凑 TDM 强制所有 operand 过 LDS。TDM 忽略 EXEC，甚至 EXEC=0 也会发起；用 wave 统一的控制流选择发起者，不能 `if (lane==0)` 代替。DS 转置读也按全波处理，所有 lane 的源地址都要合法。

## 2. TDM 描述符和尾部

按 I5 §§10.11.1–4 的实际类型/封装审查每一个 D#，不要猜位域：

1. 常规 1D/2D 用前两组 SGPR（4+8），高维最多 5D，另有两个各 4 SGPR 的组。`global_addr` 是**本 tile 起点**的字节地址，`lds_addr` 是 LDS 字节地址。常规 `tensor_dim` 描述从该起点可访问的范围；若基址已经滑到尾部，不能仍声称有整矩阵那么长。`tile_dim`、stride 以 `data_size` 元素为单位（1/2/4/8 B）。二维地址为 `base + element_bytes·(x + y·stride)`。FP4 先确定打包字节和尾 nibble，不能把 4 bit 当作 4 B。
2. 普通 tile 正向越过已描述的 global 边界，读零、写丢弃；不代表负索引、错误基址、LDS 超分配也安全。`count=0` 的空描述符不发完成 arrive，不能让消费者等一笔不存在的完成事件。
3. load 的 LDS padding **跳地址，不写零**；store 不自动去 padding。分清编码和实际 DWORD 间隔/数量（表 63），先画目的区间再排下一槽，见 `05` §2。核实产物是否产生期望的 D# 与指令；tensor 指令不能放在 clause 内。
4. 非 cluster 时 `workgroup_mask=0`。`atomic_barrier_enable` 是可选完成 arrive，目标为 8 B 对齐的 64-bit LDS 状态。若一个槽由两个描述符装 A/B，必须让 ready 覆盖二者；不能把一次 arrive 同时算两次。

## 3. Wait 计数器不是跨 wave 的信号

`S_WAIT_*CNT n` 等的是**本 wave** 指定计数器不大于 n，并非所有未决请求。普通读回、写出、DS、SMEM/消息、逐 lane 异步、tensor 分别检查 `s_wait_loadcnt`、`s_wait_storecnt`、`s_wait_dscnt`、`s_wait_kmcnt`、`s_wait_asynccnt`、`s_wait_tensorcnt`。FLAT 还涉及 DS 和 LOAD/STORE 双计数；SMEM 可乱序，依赖它时用 KMcnt 0。`s_wait_xcnt` 不是数据就绪。

同 wave TDM load/store 之间有序，与其他 wave 和其他类型不保证有序。例：依次发 A0、B0、A1、B1，均为有效 tensor、无其它 tensor 且路径一致时，`s_wait_tensorcnt 2` 可使前两条完成；尾部若未发 A1/B1，阈值必须重算，保守地等 0。不能把这个例子套在混合 ASYNC load/store（LDS 侧可能乱序、load 与 store 的 done 也可乱序）。DS、scale、store 各自有依赖。旧 `vmcnt(k)` 不是可直接重命名的模板。

## 4. 双缓冲的依赖图

**先用全 WG 同步验证**。下面是逻辑顺序，不是可粘贴的 ISA。所有活跃 wave 走同一组 WG rendezvous；单 wave 的 WG barrier 是 NOP。用有正确编译器内存语义的封装，查最终指令并按内存作用域另查 fence。

```text
prime：producer 写槽 0 的 A0、B0；所有 wave 进入相同的 tile 循环
for t = 0 .. tiles-1:
    s = t % 2
    发起者等本批 A/B/scale 完成（首版相应 wait 到 0）
    全 WG signal + wait：本批 ready
    若有下一批：producer 发 t+1 到另一个已经释放的槽
    每个消费者：从 s 读 LDS → 等对应 DScnt → 全波 WMMA
    全部读者的最后一次 DS 读完成，确认没有异步 store 仍在读 s
    全 WG signal + wait：释放 s，之后可供 t+2 使用
尾部：排空未决搬运/写回，K=0 单独处理；复用 LDS 前核对生命周期
```

`S_BARRIER_SIGNAL` 表示到达，`S_BARRIER_WAIT` 表示等所有成员，分离两步才有插入独立工作的空间。不要把某一个 wave 的 wait 或 signal 当成整 WG 共识。若改成命名 barrier（每 WG 最多 16 个、每 WGP 池 64 个），核对申请、join、成员数和每代 signal。若改为 LDS barrier，独立列 ready/free 的初始 pending、更新单位、可选 phase 和回绕；phase 不能漂移超过一代。**LDS 原子 arrive 不会代替另一种 WG barrier 的 signal。** 等待分支若只让部分消费者到达，可能挂住或提前覆盖。

## 5. Cluster 与 multicast

同一 SE 内的 cluster 最多 16 个同尺寸 WG，落在不同 WGP。沿 M 分块复用 B，沿 N 分块复用 A。先测普通 WG 走位/热缓存，再测匹配地址、掩码、时序的组播。普通 cluster load 用 M0，TDM load 用 D# 的 mask；各请求者分别得到完成，数据落到各自 VGPR 或 LDS，不合并成共享地址空间。超时可拆成多次返回，multicast load 强制 miss WGP$。测实际外部流量、尾部等待和时间，不能假设 HBM 流量恰好减半。依据 I5 §§2.3、5.6.6、10.7、10.11.3。
