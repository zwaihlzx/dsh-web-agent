# 如何判断一次改动是否有效

先固定代码版本、样本和预算。先跑离线回归，再用没参与开发的页面验证。联网请求与官方评测属于独立步骤，默认测试不会启动它们。

```bash
node --test tests/web-decode.test.ts tests/web-quality.test.ts tests/web-dedupe.test.ts tests/web-usage.test.ts
npm test
npm run typecheck
npm run lint
```

## 记录什么

| 问题 | 口径 |
| --- | --- |
| 工具有没有执行完？ | 完成任务数 / 启动任务数，另列取消和超时 |
| 有没有读到目标正文？ | 人工确认与目标相关的正文数 / 逻辑读取尝试数；单列规则限制和质量拒绝 |
| 引文是否能复查？ | 按来源、位置、引文分别记录核验结果，不代替事实判定 |
| 回答是否正确？ | 独立标注或平台评分；只有总分时，不推断具体错题 |
| 成本变了多少？ | 分列工具调用、实际请求、搜索扣额、Token、耗时与峰值内存；缺失值不填零 |

## 一个对照实验

验证解码改动时，先把同一份 HTML 分别制成未压缩、gzip、Brotli 和 deflate 样本，要求正文一致。再加入损坏的压缩数据，确认不会把乱码当正文。最后换用未见过的短公告、普通文章和应用空壳，分别记录误拒与误收。

两版使用相同配置；记录页面采集时间，避免把网页更新误算成代码收益。正常文章退化、访问限制失效或超出既定预算时，先回退改动再排查。原始评测输入、密钥与含私人信息的轨迹不随报告发布。

## 从失败记录到回归测试

例如，发现网页内容像乱码时，先检查响应压缩与字符集，再构造与原问题无关的字节样本复现。修复后用新网页复核，并保留普通页面作为对照。Bench 用来发现工具缺陷，不把题目、答案或专用解法写入生产逻辑。

## Harness Bench 终端入口

这是 WebSearch Bench 的单题终端入口，不需要 Web UI，也不上传项目源码。先按平台的 [Runner 下载](https://bench.ainami.tech:3071/#docs/download) 和 [认证说明](https://bench.ainami.tech:3071/#docs/login) 操作。终端登录时使用私有 User ID，不要截屏或发到聊天里。

在项目目录执行（Node.js ≥ 24.9，`harness-bench` 已加入 `PATH`）：

```bash
chmod +x src/harness-bench.ts
harness-bench run --data-id websearch-bench@v1 -- "$PWD/src/harness-bench.ts"
```

Runner 提供模型地址和临时凭据。搜索读取环境或 `.env` 中的 `TAVILY_API_KEY`、`SERPER_API_KEY`，至少提供一个。运行会消耗搜索额度，并向平台提交答案和运行轨迹。

如需本地诊断，设置 `DSH_BENCH_DIAGNOSTICS` 为私有 JSONL 文件路径。不要提交运行记录。

## 真实评测（可选，付费）

`evals/` 固定了 20 道真实网页研究题，用于比较提示词、搜索或抓取改动前后的效果。它不属于 `npm test`，只有手动执行才会调用付费 API：

```bash
npm run eval                       # 20 题，结果写 evals/results/last.json
npm run eval -- --only 1,6,11      # 只跑指定题
npm run eval:summarize -- evals/results/run.json
```

运行前需要与联网聊天相同的 `.env` 配置。逐题都会立即落盘，中途终止也保留已完成部分；`evals/results/` 已被 git 忽略。执行情况由汇总脚本统计，事实是否正确需要人工按 `evals/README.md` 的口径判定；2026-12-01 的基线记录在 `evals/baseline-2026-12-01.json`。
