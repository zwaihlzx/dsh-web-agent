# 真实联网评测

固定 20 道网页研究题，用于比较提示词、搜索、抓取或模型配置改动前后的效果。题目和判定口径不变，结果才可横向比较。

**这不是 CI 测试。** 运行会真实调用模型和 Tavily，消耗付费额度；默认 `npm test` 不会执行这里的任何脚本。

## 准备

在项目根目录按 `.env.example` 配置 `.env`：

- `DEEPSEEK_API_KEY`
- `DEEPSEEK_MODEL`
- `TAVILY_API_KEY`
- 可选 `DEEPSEEK_BASE_URL`
- 若本机 DNS 只返回 `198.18.0.0/15`，可设 `DSH_DOH_FALLBACK=1`

脚本不会打印或写入密钥；结果文件只有问题、回答、工具调用和耗时。

## 运行

```bash
npm run eval
npm run eval -- --only 1,6,11
npm run eval -- --limit 3 --out evals/results/smoke.json
```

默认读取 `evals/questions.json`，每题最多 8 次模型调用、180 秒，结果写入 `evals/results/last.json`。每题结束都会立即落盘，中途终止也能保留已完成部分。`--help` 查看全部参数。

每次运行同时生成 `<结果文件>.meta.json`，记录运行时间、提交、跟踪文件的未提交变更状态、模型及端点来源、题集哈希和题号、预算，以及用于评测的 DNS 和 PDF 开关。模型密钥、搜索密钥、端点凭据和本机 PDF 工具路径均不进入元数据。逐题结果仍是原有 JSON 数组，新增模型、搜索和网页读取耗时，包含相应阶段的重试时间。

汇总：

```bash
npm run eval:summarize
npm run eval:summarize -- evals/results/run.json
```

汇总显示有效完成、搜索次数、正文读取成功数/尝试数、读取失败分类、P50/P90 和分段耗时。引用核对另外统计已读来源的引文匹配、缺失和找不到引文的次数，匹配到的原句保存在逐题结果的 `evidence` 字段。历史运行缺少元数据时仍可汇总。

## 判定

自动汇总只反映执行情况，不判断事实是否正确。每轮结果需要人工逐题判定，再合并进汇总：

1. 复制 `evals/scorecard.example.json` 为 `evals/scorecards/<run>.json`。
2. 按回答与来源填写 `verdict`。
3. 运行：

```bash
npm run eval:summarize -- evals/results/<run>.json --scorecard evals/scorecards/<run>.json
```

判定标准：

| 判定 | 含义 |
| --- | --- |
| `correct` | 关键事实完整、顺序正确，来源能支持结论；允许无关紧要的补充 |
| `partial` | 主结论正确，但缺少题目要求的关键事实，或关键事实顺序/归因有误 |
| `wrong` | 主结论与证据相反，或把没有来源支持的说法当作事实 |
| `unfinished` | 报错、超时、空回答，或只返回工具调用标记 |

判定时对照回答中引用的原始页面，不以“带链接”或“回答长”作为正确依据；只有搜索摘要支持、未读正文的结论应标注「仅据搜索摘要」。题目涉及会变化的实时信息（价格、销量、赛事、任期），跨日期运行不能直接比较。

## 基线

`evals/baseline-2026-12-01.json` 记录修复 DSML 泄漏、读取率和事实顺序后的完整重跑：19 题答对、1 题部分正确（第 6 题），0 题答错、0 题未完成。该轮的搜索/读取/耗时统计见 [VALIDATION.md](../VALIDATION.md)。

## 结果文件

`evals/results/` 已被 git 忽略。结果可能较大，且包含模型完整回答；不要提交到仓库，也不要放进公开截图。每条结果包含 `searches`、`fetches`（失败项带错误码 `code` 和分类 `reason`）、`citationAudit`（逐条引用状态）与完整回答。需要长期保留的判定文件放在 `evals/scorecards/`，其中不含密钥。
