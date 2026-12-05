# 阶段一对照：四类固定回归改前改后

> 2026-12-05 · 改前 promptVersion `research-v1`（提交 f7d8ec1），改后 `research-v2`（提交 0910c8c）
> 改前账本：`research/results/phase1-before/<taskId>/runs/<runId>/`
> 改后账本：`research/results/phase1-after/<taskId>/runs/<runId>/`（git 忽略）

## 汇总

| 题 | 改前 | 改后 | 关键变化 |
| --- | --- | --- | --- |
| claim-attribution | partial（称大水/大睡"无公认提出者"，漏衍生逻辑） | correct（薄肌=邵艾伦，大水/大睡=网友衍生，且标注日期仅摘要未核实） | 引文全部 matched；来源缺口在回答中明示 |
| dart-period | correct，但相容性推导只在回答里，重建简报即丢失 | correct，相容性推导以 derived 入 claims（reasoning 保留 32±2 → 30–34 与 30–36 重叠 → 结果） | **推导可离线重建** |
| flight-passengers | correct（近130名），精确人数不可核实只写在回答里 | correct + deficient 条目记录"精确人数不可核实（仅据搜索摘要…）" | **证据缺口入简报** |
| latest-announcement | correct | correct（口径区分两条均 quoted matched） | 维持 |

## 逐题对照

### claim-attribution（说法归属）

- 改前：2 条 claims（邵艾伦薄肌 + 潮新闻"未归单一提出者"），但漏了"大水/大睡是网友衍生"的完整逻辑，判定 partial。
- 改后：1 条 quoted（邵艾伦=薄肌提出者，3 处逐字引文全 matched）；资料获取小节列出 3 处 robots 失败原因与 2 处成功；回答补充"大水/大睡为网友衍生、整体口号不能署名邵艾伦"，并明示百度百科日期"仅据搜索摘要、无法核实"。
- 简报对照：
  - 改前 `research/results/phase1-before/claim-attribution/runs/run-909c1588-1e26-45bc-92af-e111953698c2/report.md`
  - 改后 `research/results/phase1-after/claim-attribution/runs/run-f4bd56f2-930e-44b9-b071-180bc11005a6/report.md`

### dart-period（DART 数值区间）

- 改前：4 条 quoted（32±2、−33.0±1.0 3σ、−36±15 初估、两种方法一致），相容性解释只在 answer。
- 改后：5 条（4 quoted + 1 **derived**）。derived 的 reasoning 完整保留"原始数据：NASA 32±2；Nature −33.0±1.0（3σ）→ 区间 30–34 与 30–36 重叠 → 中心值差 1 分钟 → 相容"。离线 verify 重建的简报现在包含这段推导。
- 简报对照：
  - 改前 `research/results/phase1-before/dart-period/runs/run-27ca3364-f6d6-47ed-84e4-7df2042cd9db/report.md`
  - 改后 `research/results/phase1-after/dart-period/runs/run-65d91628-66f9-40ea-928e-bd9315680b9f/report.md`

### flight-passengers（航班精确人数）

- 改前：1 条 quoted（近130名），"精确人数不可得"只在 answer。
- 改后：1 条 quoted + 1 条 **deficient**（"公开报道未见更精确的统一人数；仅据搜索摘要：凤凰/澎湃'130余名'，新华网正文'近130名'"）。精确到个位不可核实的事实已固化进简报。
- 简报对照：
  - 改前 `research/results/phase1-before/flight-passengers/runs/run-12e793b2-b4c3-4bc3-b28f-16962406fdea/report.md`
  - 改后 `research/results/phase1-after/flight-passengers/runs/run-bfbf2f17-f596-4351-9422-18021e4756be/report.md`

### latest-announcement（最新公告）

- 改前/改后：均 2–3 条 quoted matched，正确区分媒体通告（M26-090, Dec 04, 2026）与 RELEASE 编号口径（Dec 03, 2026）。
- 简报对照：
  - 改前 `research/results/phase1-before/latest-announcement/runs/run-10986076-0fa4-472b-97e7-1fac62b61a66/report.md`
  - 改后 `research/results/phase1-after/latest-announcement/runs/run-563b469c-d844-4951-aa02-69bf5b973a7d/report.md`

## 验证记录

- 旧账本离线 verify：`pdf`、`conflict`、`notice`(3 个运行)、`evidence-versions-demo`、`evidence-render-counter` 全部成功重建报告；`live-dart-period`、`evidence-render-pilot` 的运行状态非 done，被 verify 按现有规则拒绝（预期行为）。
- 原有回归：`npm test` 255 通过 / 2 跳过（默认跳过浏览器测试）；`npm run typecheck`、`npm run lint` 通过。
- 真实联跑四题均在 2026-12-05 完成，逐题来源获取与引文匹配见上文；本轮未出现"来源不可达导致无法运行"的题目（Nature/NASA 本轮均可达）。
