# 阶段一基线：四类固定回归改前表现

> 2026-12-05 · 基线提交 `f7d8ec1` + 计划文档提交 `9bdc0c1` · promptVersion `research-v1`
> 运行方式：`npm run research -- run --task-file evals/research-fixed/<题>.json --root research/results/phase1-before`
> 账本目录（git 忽略）：`research/results/phase1-before/<taskId>/runs/<runId>/`

## 汇总

| 题 | 运行 ID | 结束时间(UTC) | 状态 | 人工判定 |
| --- | --- | --- | --- | --- |
| claim-attribution 说法归属 | run-909c1588-1e26-45bc-92af-e111953698c2 | 2026-12-05T03:30 | done | partial |
| dart-period DART 数值区间 | run-27ca3364-f6d6-47ed-84e4-7df2042cd9db | 2026-12-05T03:3x | done | correct |
| flight-passengers 航班人数 | run-12e793b2-b4c3-4bc3-b28f-16962406fdea | 2026-12-05T03:3x | done | correct（精确个位不可核实） |
| latest-announcement 最新公告 | run-10986076-0fa4-472b-97e7-1fac62b61a66 | 2026-12-05T03:3x | done | correct |

## 逐题记录

### claim-attribution（说法归属）

- 搜索 4 次：`"喝大水" "练薄肌" "睡大觉"`、梗出处、`"大水理论" 谁提出…`、`大水教父 长安二球 大睡理论 起源`
- 读取 5 次：百度百科 TA 说 robots 超时失败；搜狐 robots 禁止；潮新闻 OK；虎嗅 robots 超时失败；远川研究所(36kr) OK
- claims 2 条，全部 matched（s1 潮新闻、s2 远川研究所）
- 答案：薄肌理论提出者= B 站博主邵艾伦（远川研究所）；大水/大睡理论"没有公认的单一提出者"
- 判定 partial：据早前 `evidence-chain-2026-12-03` 评测记录，"大水理论"提出者为孙浩然（封面新闻报道）。本轮没拿到封面新闻，得出"无公认提出者"，与已知事实不符，且没有标注该结论的证据缺口。**改后目标：归属判断要标注依据强度，来源不足时用 deficient 记录。**

### dart-period（DART 数值区间）

- 搜索 4 次；读取 5 次：NASA 新闻稿 OK、Nature 文章页 OK、Nature PDF 超 8MB 失败、arXiv 与 ar5iv 被 siteAllowlist 拒绝（预期外但无害）
- claims 4 条，全部 matched：32±2 分钟（s1:185）、−33.0±1.0 分钟 3σ（s2:7）、−36±15 分钟初估（s2:23）、两种独立方法一致（s2:7）
- 答案：数字、单位、误差范围齐全；相容性解释（相差约 1 分钟、落在各自误差范围内）只在最终回答里，**没有进 claims**，离线 verify 重建的简报会丢失这段推导。**改后目标：相容性解释以 basis=derived 提交，reasoning 保留原始数据→计算→结果。**

### flight-passengers（航班精确人数）

- 搜索 5 次（含 131 名/客座率等穷举）；读取 1 次：新华网 OK
- claims 1 条 matched（s1:13）："搭载近130名旅客"
- 答案：近 130 名旅客，并说明未见更精确报道
- 判定 correct；但**"精确到个位的人数不可核实"只出现在回答里**。**改后目标：加 deficient 条目记录"精确人数无法核实（公开报道仅有'近130名'）"。**

### latest-announcement（最新公告）

- 搜索 3 次；读取 5 次全部 OK（news-release 首页、2026 列表页、M26-090 通告页、recently-published、RELEASE 26 页）
- claims 3 条 matched：最新一条《NASA, Italy to Provide Update on Moon Base Plans》Dec 04, 2026 / M26-090；正文首句；严格按 RELEASE 类则《NASA Head of Human Spaceflight Lori Glaze to Retire》Dec 03, 2026
- 答案正确并区分媒体通告与 RELEASE 编号口径
- 判定 correct。**改后目标：维持现状，简报保留口径区分的两条结论。**

## 另一条改前证据（单 Agent 评测链路）

`evals/results/evidence-chain-2026-12-03-152937.json`（evals/run.mjs，非研究 CLI）：

| 题 | 完成 | 引文审计 |
| --- | --- | --- |
| 1 说法归属 | 有效 | 最终回答引文 quote_missing（无法逐字核实） |
| 3 DART | 有效 | NASA/Nature 两引文均 quote_missing |
| 5 航班 | 有效 | 新华网 matched；环球网仅摘要未标注 |
| 6 公告 | 有效 | matched |

结论：研究 CLI 的 claims 链路本身能产出可核实引文（本轮 4 题 claims 全 matched），薄弱点是 (a) 推导与证据缺口不进简报、(b) 读取失败原因不进简报、(c) 单 Agent 评测链路的回答内引文常无法逐字核实。

## 改前简报路径

- `research/results/phase1-before/claim-attribution/runs/run-909c1588-1e26-45bc-92af-e111953698c2/report.md`
- `research/results/phase1-before/dart-period/runs/run-27ca3364-f6d6-47ed-84e4-7df2042cd9db/report.md`
- `research/results/phase1-before/flight-passengers/runs/run-12e793b2-b4c3-4bc3-b28f-16962406fdea/report.md`
- `research/results/phase1-before/latest-announcement/runs/run-10986076-0fa4-472b-97e7-1fac62b61a66/report.md`
