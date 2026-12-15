# 任务 brief:<任务名>

每个 actor 的启动消息都带这份文件的内容。只写运行中不变的东西;改它需要人重新批准。

## 对象
- kernel family / kid:
- 源码仓库与基线 commit:
- 对标基线(后端、kernel 名、commit):
- dtype / scale 格式;布局(NT/NN/TT/TN);B 是否 preshuffle:

## bucket 与目标
| bucket | M×N×K | 角色(目标 / 守护) | 目标延迟 |
|---|---|---|---|

## 怎么构建、怎么测
- 构建命令(`build_co.py --family … --kids … --fail-on-spill`):
- 公开正确性测试(optimizer / worker 可以跑):
- 计时入口(包住 kernel 给 `perftest` 的那个 callable):
- 数值容差:

## GPU 与权限
- 授权使用的设备(HIP 设备号):
- 互斥方式(锁文件 / gpu-lock / 独占):
- 允许:构建、在上述设备上运行测试、rocprofv3 `--att` / `--pmc`。
- 不允许:改时钟 / 电压 / 寄存器、安装、重启、终止别人的作业、任何 push。

## 文件放哪
- 证据:`records/evidence/r<轮次>/`
- 隐藏测试:`records/sealed/`(只有 verifier)
- wiki 反馈:`records/wiki-feedback.md`
- 迭代日志:`records/iteration_log.md`(模板在 `skills/mi355-gemm-optimization/templates/`)
