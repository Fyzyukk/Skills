# gfx1250 PMC：先证明定义，再解释读数

候选来自[带宽报告 §05](https://github.com/Fyzyukk/355_1_trans/blob/2a2feb8b083e4b754601d25d13d26dee499ca223/MI300-to-MI455X-Bandwidth.html)。仅代表该版本工具目录曾列出，不代表已采集或所有版本都可收集。查看本机 `rocprofv3-avail --help`，对获准的单一可见设备，保留 `list`、`info`、`pmc-check` 的原始输出与版本。

## 1. 按问题选事件

| group | 候选 | 读数限制 |
|---|---|---|
| dispatch | `SQ_WAVES`、`SQ_LEVEL_WAVES`、`SPI_RA_LDS_CU_FULL_CSN` | 新启动数不是平均驻留。level 要检查累积模式、实例与时间归一化。不要仅凭一个 full 事件断言 LDS 是唯一限制 |
| wait | `SQ_WAIT_ANY`、`SQ_WAIT_INST_ANY`、`SQ_INST_CYCLES_VALU_WMMA` | 前两者在报告环境是 quad-cycle，不和 wall cycle 直接相除；后者标注 emulated，不等于物理矩阵利用率 |
| queue | `TX_VMW_READ_SETCONFLICT_STALL`、`TX_VMW_LFIFO_STALL`、`TX_VMW_LFIFO_STALL_ROW1`、`TX_VMW_GL1_VMW_BACK_PRESSURE` | 首个 LFIFO 项只看 Row0；检查 Row1 与 credit。不能假设 TX 事件覆盖 TDM 全部流量，不能用 set conflict 代替 LDS bank conflict |
| l2 | `GL2C_HIT`、`GL2C_MISS`、`GL2C_TAG_STALL` | UC 读可计 miss；tag stall 多因。先看分实例偏斜，核实 hit/miss 的分母相同再求比值 |
| traffic | `FETCH_SIZE`、`WRITE_SIZE`、`GL2C_EA_RDREQ_DRAM`、`GL2C_EA_WRREQ_DRAM` | 后两项是变长请求数，不是字节。先核对派生式与过滤目标，再用已知工作量校准 |

## 2. 为什么不直接给 HBM 利用率

报告中的 `FETCH_SIZE` 是 32/64/128/256 B 分档加权后除 1024，`WRITE_SIZE` 按写扇区计。`GL2C_EA_RDREQ_DRAM` 的说明还提到 96 B，且 DRAM 目标过滤与派生式口径可能不同。即使计数器都有值，也不能将两种读口径强行联立，更不能给 DRAM 请求一律乘 64。核对读、写、原子、缓存、回写是否覆盖同一窗口。确认分母前只报带单位的原始观察与差异。

## 3. 离线核对状态

`pmc_plan.py` 只解析一个 `GPU : N / Name : gfx1250 / pmc : ...` 清单。`--values` 可选，示意如下（**合成输入，不是性能数据**）：

```json
{"arch":"gfx1250", "device":0, "dispatch":"example-only", "values":{"SQ_WAIT_ANY":0}}
```

每个值须是该 dispatch 已核实维度/单位的非负有限数，保留原始来源；脚本不替你选择或合并实例。输出 `not_listed`（这份清单未列出）、`defined_not_collected`（有定义但未提供数据）、`collected`（含真正的 0）。清单不是同一设备、负数、空值、名单外读数或架构不匹配都拒绝。未列出不等于硬件没有。工具输出仅供制定计划，**不是**可同时采集的确认，也不是计时依据。
