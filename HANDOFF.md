# dsh-web-agent 交接文档

> 日期：2026-12-10 · 分支：`feat/research-workflow` · 状态：已回滚到 6/7 基线

## 1. 项目与目标

TypeScript 零运行时依赖的网页研究 agent（Node ≥ 24.9 直接跑 `.ts`）。目标是 Harness Bench（WebSearch Bench v1）官方 7 题**全部正确（7/7）**，并尽量逼近榜首的效率（约 83k token / 144s）。

## 2. 当前代码状态

已回滚到 6/7 基线：只有 `web_search` + `web_fetch` 两个工具。`research` 工具（合并搜读）实验失败已删除。

验证：`npm run typecheck`、`npm run lint`、`npm test`（301 tests / 299 pass / 0 fail）全绿。

## 3. 成绩记录

| 配置 | 分数 | 耗时 | 模型调用 |
|---|---|---|---|
| 基线 web_search+web_fetch | **6/7** | 291s | 30 |
| + research（弱引导） | 5/7 | 370s | 33 |
| + research（强引导，prompt 重写） | 5/7 | 587s | 39 |

## 4. 已试过的方向与结论（重要，别重蹈覆辙）

**research 工具（搜+读+提片段合并成一次调用）方向失败，已回滚。**

失败的根因不是「模型不采用」，而是结构性缺陷：

- `research` 自动读搜索结果的 top2，剥夺了模型「看摘要 → 挑候选 → 读正文」的判断力。
- 真实搜索的 top2 经常是导航页/聚合页（新华网首页、网易聚合页），不是正文页。
- `extractRelevant` 用关键词定位提片段，找不到关键词就退回正文开头，返回的是导航文字。
- 结果：模型拿到垃圾片段 → 换查询重试 → 额度用尽 → 超时。

**教训：不要用简单的关键词/启发式去替代 LLM 的内容相关性判断力。** 基线里「模型看摘要自己选候选」正是 LLM 最强的能力，不要去动它。

## 5. 下一步（冲 7/7 的正确方向）

正确率瓶颈是**搜索覆盖**，不是提效。具体卡在 Q7 这类题：Tavily 摘要缺关键事实 + 来源 robots 不可读。

建议顺序：

1. **离线复盘 Q7**（不跑分不花钱）：读上一轮 6/7 的 Q7 trace，看 Tavily 返回了什么候选、哪条摘要/正文缺了关键事实，确定是「关键词选错」还是「搜索源覆盖不到」。
2. 据此二选一：换/加更强搜索源（Serper Google，需在 serper.dev 注册 key），或改搜索策略。

> 完整攻坚方案见 [Q7-PLAN.md](Q7-PLAN.md)（三阶段：离线复盘 → 按诊断选 Serper/DDG/策略 → 一变量对照跑分）。

## 6. 硬约束（必须遵守）

- 不提交、不推送、不跑官方 benchmark，除非另行授权。
- 不打印/提交 `.env`、API key、模型 key、签名链接、benchmark 题面；只报告指标、错误码、域名。
- 保留 `DSH_DOH_FALLBACK`；不放松公网地址校验、DNS pinning、robots.txt 规则。
- 不绕过 robots.txt。
- 一次只改一个变量做对照。

## 7. 关键文件

- `src/web/tools.ts` — `web_search`/`web_fetch` 工具，`collectCandidates` 候选组装
- `src/web/prompt.ts` — `WEB_PROMPT`（拆题、时间范围、逐字引文、禁止读搜索引擎/社交页）
- `src/web/search-results.ts` — 去重、DuckDuckGo HTML 备用搜索、`hostOf`
- `src/web/http.ts` — DoH 重试、公网地址 BlockList、DNS pinning、SSRF 防御
- `src/web/content.ts` — 正文提取、`pagePreview`（12000 字符上限）
- `src/web/pdf.ts` — PDF 提取（pdftotext / unpdf 兜底）
- `src/harness-bench.ts` — 参赛终端入口（读 `.env` 的 TAVILY_API_KEY，不读模型密钥）

## 8. 跑分操作

```bash
# Runner 二进制在 ~/Downloads/harness-bench（已更新到 437987453ebffaeb，旧版备份为 harness-bench.old）
cd /Users/luzhenxiong/Claude\ code1/dsh-web-agent
"$HOME/Downloads/harness-bench" run --data-id websearch-bench@v1 --rerun -- "$PWD/src/harness-bench.ts"
```

- 必须带 `--rerun`，否则会复用「agent 可执行文件未变」的旧 run。
- 进度/诊断落在 `evals/results/run-*.log` 和 `evals/results/latest-diagnostics.jsonl`。
- 每题 trace 落在 `evals/results/latest-trace-*.jsonl`（含题面，勿提交/勿外发）。
- 查分：`/api/boards`（需 `~/.harness-bench/runner/session.json` 的 token，`Authorization: Bearer`）。
- 平台 502 用 `run --resume <run_id>` 续跑；409 表示 Runner 版本旧，去网页「文档 → 下载 Runner」更新。
