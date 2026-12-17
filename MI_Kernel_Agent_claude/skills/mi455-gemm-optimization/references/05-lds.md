# 05 LDS：分别验证地址、bank 与退役

I5 §§3.3.4、11.1–2。物理为 64 bank × 4 B。不能把旧脚本按 32 bank 的默认直方图当作 gfx1250 事实，也不要把向量缓存 set conflict 叫作 LDS 冲突。

## 1. 按指令重建地址

以一条 `ds_load_b128` 为例，记录 32 个实际起始字节地址，展开每 lane 4 个 DWORD。线性初筛模型 `bank = floor(address/4) mod 64`。若假设一组 8 lane 同时服务，lane 间步长 128 B，则起始 bank 交替为 0、32；256 B 则全是 0。加 16 B 行间距会改分布，但也改变 LDS 容量、对齐和地址运算，**不能由直方图直接得出硬件冲突倍数**。

```bash
python3 scripts/gemm_roofline.py bank --stride-bytes 128 --width 16 --group 8
python3 scripts/gemm_roofline.py bank --stride-bytes 144 --width 16 --group 8
```

`--group` 是人为假设的连续 lane 子组。非线性排布用 `--addresses` 输入 32 个逗号分隔的字节地址，必要时按已知服务组重排。报告独立 DWORD 和重复同址请求；实际分批、广播、原子与转置重排要按指令核对。命中一个 bank 的多个不同地址与同一地址多次读取不是同一种问题。

## 2. 写入与读取要互逆

为每个 `(operand, stage, row, k-pack)` 列 `global byte → LDS byte → reader lane / VGPR / bit → WMMA 坐标`。写入有 XOR 时，读者用同一逻辑到物理映射；若 TDM 按固定间隔插 pad，不能再假设 LDS 连续。对简单连续 tile，实际每 I 个载荷字节插入 P 个空洞字节时，载荷内偏移 x 映射为 `x + floor(x/I)·P`。I、P 是**解码后的字节数**，不是描述符原值。检查最后一个实际写字节、下一块对齐和保留空洞。

把 A/B、scale、ready/free、写回 scratch 的区间按活跃期列出。跨阶段复用要等最后的读者（含 TDM store）结束。多阶段反而变慢时比较 `group_segment_fixed_size + 动态 LDS` 的 2 KiB 台阶、VGPR、scratch 和 barrier 等待。只看源码数组大小不够。

## 3. 定位 DS 慢的对照实验

保持输入、WMMA 形状、搬运总量、对齐、输出一致，依次只改一项：连续 → pad → 可表达的 XOR → 与布局匹配的 DS 转置读。记录 code object 的 DS 类型/条数、是否额外 permute、资源档位，配对看同一个消费点的等待与净计时。若 DS 等待下降但时间没变，检查向量运算开销和 WMMA 间隙；若普通和转置都慢，先查 `04` §4 的 ready 时刻。能否取得直接 bank 事件依 ROCm 目录而定，缺证时只列假设。
