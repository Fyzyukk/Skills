---
name: kernel-wiki
description: 按架构查询 GPU kernel 优化的硬件事实、瓶颈症状和已有优化手段(目前只有 mi355 / gfx950)。single loop 里每个 actor 每轮必须自己取的 wiki 回执就是由这里的 scripts/query.py 产生的。需要一个硬件数字、要解释 profile 里看到的症状、要找"这个问题别人怎么修的"、或 loop_cli 的 receipt --kind wiki 被拒绝时使用。
---

# kernel-wiki

一个查询层,不是另一份知识。mi355 的页面就是 `mi355-gemm-optimization` 和 `mi355-profiling` 两个 skill 里 markdown 文件的**章节**,由 `wiki/sources.json` 列出;这里不复制内容,所以一个事实只在一个地方写。

## 查询

```bash
cd skills/kernel-wiki
python3 scripts/query.py "LDS bandwidth"                         # 搜索(中英文都可以)
python3 scripts/query.py "symptom: ds_read_b128 普遍慢"          # 按症状查:症状表的行 + 它指向的页
python3 scripts/query.py "page: 04 §3.3"                         # 取一页;也可以写 gemm:04-pipeline-scheduling#3.3 或 04#3.3
python3 scripts/query.py --page 05                               # 只给文件名:返回概述和章节目录
python3 scripts/query.py --list                                  # 全部页面 ID
python3 scripts/query.py --validate                              # 检查 ID 唯一、症状表可解析、`NN` §x 引用都能落到页面
```

加 `--json` 得到账本用的输出;`--arch` 默认取 `sources.json` 的 `default_arch`(mi355,别名 mi350 / mi355x / gfx950 / cdna4);`--top N`、`--max-chars N` 控制返回量。

| 退出码 | 含义 |
|---|---|
| 0 | 有结果 |
| 1 | 没查到。这是一个 wiki 缺口,照实记录,不要换一个架构的数来填 |
| 2 | 架构没有页面,或配置错误。**跨架构查询一律拒绝** |

## 在 single loop 里

回执必须经账本取,账本自己跑查询并记下输出的 sha256:

```bash
LC receipt --kind wiki --name "symptom: MFMA 之间有 v_accvgpr_mov"
LC receipt --kind skill --name mi355-gemm-optimization
```

直接在 shell 里跑 `query.py`、或用 Read 打开页面,都**不产生回执**;它们用来在取了回执之后读全文。

| 什么时候 | 查什么 | 写到哪 |
|---|---|---|
| optimizer 拿到 profile 之后 | `symptom:` 查看到的现象;`page:` 取对应的硬件页和优化手段页 | `analysis.json` 里每个 proposal 的 `wiki_basis` |
| worker 改代码之前 | 自己方向对应的页(optimizer 的回执不算它的) | `result.json` 的 `wiki_basis` |
| verifier 记录证据之前 | 计时与测量方法:`page: 02 §1.4`、`profiling:benchmarking_methodology` | `verdict.json` 的 `method_basis` |
| 量到的和页面不一致 | — | 任务目录的 `records/wiki-feedback.md`,**不改 wiki** |

`wiki_basis` 每条四项:页面 ID、`confidence.caveats`、用到的那句原话或那个数、有没有冲突或未决。

## 读结果

- `id`:`<来源>:<文件>#<章节>`。章节号取自标题(`3.3`、`A`、`P0`、`step3`、`pr8283`),没有编号的用标题文字。
- `path` + `lines`:相对 `skills/` 的文件和行号,可以直接打开。
- `confidence.source`:这一页来自哪里。`confidence.caveats`:页面里出现的"推断 / 未验证 / 建议值 / 校准"一类标记;非空就表示这页有结论**没有被量过**,第一次用之前拿 trace 或计数器对一遍。
- `symptom:` 返回的行是假设,不是诊断:先确认触发条件在你的 kernel 上成立。

## 加内容、改内容

- 改事实:改来源 skill 里的那个文件;流程见 `wiki/mi355/corrections-ledger.md` 和仓库的 [docs/rsi-loop.md](../../docs/rsi-loop.md)。
- 加一个来源或一个架构:在 `wiki/sources.json` 里加一项,然后跑 `--validate` 和 `python3 tests/test_query.py`。
- 英文查不到中文页面:在 `wiki/glossary.json` 里加一组同义词。

## 边界

- 只有 mi355。mi400 / gfx1250 的页面不在这个仓库里,查询会以退出码 2 拒绝。
- 检索是词法的(BM25 + 同义词表),没有语义理解:查不到时换一个页面里会出现的词(指令名、PR 号、计数器名)。
- 回执证明"这个 actor 让账本跑过这次查询",不证明模型读懂了结果。
