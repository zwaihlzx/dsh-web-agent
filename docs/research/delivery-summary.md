# dsh-web-agent 研究 CLI 文本证据与网页原图取证 交付汇总

> 2026-12-05 · 分支 `feat/research-workflow` · 基线 f7d8ec1 → 交付末次提交 3e43693（+ 后续文档提交）
> 实施计划：`docs/superpowers/plans/2026-12-05-research-evidence-and-visual-forensics.md`
> 复核、修复与补测见 [收尾验收](closeout.md)。本页测试数字为实施阶段记录。

## 1. 改动文件与入口

### 阶段一（文本证据与简报）

| 文件 | 改动 |
| --- | --- |
| `src/research/types.ts` | `ClaimBasis`（quoted/derived/deficient）、`reasoning`、`CitationRef.kind`、图像类型（`ImageCandidate`/`ImageEvidence`）、`ResearchTask.sourceUrl`、`ResearchRun.imageCalls` |
| `src/research/claims-tool.ts` | submit_claim 按 basis 分类提交；derived 必填推导过程；deficient 允许无引文；支持 kind=image 引用 |
| `src/research/verify.ts` | `verifyClaim`（同步、旧账本兼容默认 quoted）+ `verifyClaimsAsync`（图像引用离线核验：文件、SHA-256、状态，损坏报证据编号） |
| `src/research/report.ts` | 简报：资料获取小节（失败原因中文标签）、三类结论标注、推导过程行、「图像证据」节、图像引文行 |
| `src/research/runner.ts` | promptVersion research-v2 提示词；sourceUrl 校验与优先提示；失败原因入 fetches；`--visual` 集成 |
| `src/research/ledger.ts` | 图像证据落盘（images/ 字节 + evidence.json 元数据）；loadAnswer/loadReport/loadImageEvidence/loadImageFile |
| `src/research/diff.ts` | `diffImageEvidence`：URL 相同按 SHA-256 报换图；单边采到报「未采集」 |

### 阶段二（网页原图取证）

| 文件 | 改动 |
| --- | --- |
| `src/research/vision.ts` | `createOpenAiVision`（OpenAI vision 格式、超时/取消/畸形响应归 error 字段）+ `compileMockVision`（确定性模拟） |
| `src/research/vision-tool.ts` | `read_image`：按相关性排序选图（每页 3、每运行 6 预算）、先落盘再读图、证据编号与观察回传 |
| `src/web/images.ts` | `extractPageImages`（img/srcset/懒加载，同源+CDN 白名单）、`createImageSource`（robots 缓存、超时、错误分类） |
| `src/web/http.ts` | `readPublicImage`（DNS 固定、类型白名单 jpeg/png/webp/gif、5MB 限制、3 跳跟随）；`DSH_ALLOW_LOOPBACK=1` 仅本地演示放行回环 |
| `src/web/tools.ts` | `RawPage.html` 透传（候选图提取用） |
| `src/research/snapshot.ts` | 快照携带候选图片清单 |
| `src/research-cli.ts` | `run --visual`、`DSH_VISION_MOCK`/`DSH_VISION_MOCK_FILE`、`DSH_IMAGE_CDN_HOSTS`；compare 输出图像差异；verify 输出图像核验统计 |
| `scripts/png.ts` | 最小 PNG 生成器 + 5x7 位图字体（海报/柱状图/模糊图） |
| `scripts/vision-probe.ts` | 视觉网关三场景验证（正常/超时/取消） |
| `examples/visual-demo.ts` | 同址换图演示（9 项断言） |
| `examples/mock-llm.ts` | 演示/固定场景确定性 LLM |
| `evals/visual-fixed/run.mjs` | 18 场景固定评测 runner |

## 2. CLI 命令

```bash
npm run research -- run --task-file <任务JSON> --root <账本目录> [--visual]   # 研究运行（--visual 开启读图）
npm run research -- verify --task <id> --run <id> --root <账本目录>          # 断网重建简报 + 图像完整性核验
npm run research -- compare --task <id> --run-a <a> --run-b <b> --root <账本> # 正文与图像差异（含换图/未采集）
npm run demo:visual        # 同址换图演示（本地，9 项断言）
npm run vision:probe       # 视觉网关验证（真实网关 PASS）
node evals/visual-fixed/run.mjs   # 18 固定场景评测（离线确定性）
DSH_IMAGE_CDN_HOSTS=upload.wikimedia.org npm run research -- run … --visual   # 跨域 CDN 白名单
DSH_VISION_MOCK=1 DSH_VISION_MOCK_FILE=<观察表.json> npm run research -- run … --visual  # 模拟视觉
```

## 3. 文本改前改后简报对照

- 改前基线（research-v1）：`research/results/phase1-before/<taskId>/runs/<runId>/report.md`（git 忽略）
- 改后（research-v2）：`research/results/phase1-after/<taskId>/runs/<runId>/report.md`（git 忽略）
- 对照文档：[phase1-baseline.md](phase1-baseline.md)、[phase1-comparison.md](phase1-comparison.md)

关键变化：DART 推导可以离线重建；航班题的精确人数缺口以 deficient 写入简报；「资料获取」小节列出全部读取成败与原因。原交付版 DART 的区间错误见收尾验收。

## 4. 双版本图像简报与证据目录（同址换图演示）

- 演示通过（9/9 断言）：运行 `npm run demo:visual` 输出 A/B 两版目录（report.md + images/e1.png 各自保留字节）
- 验收点：A 答对 2026-12-31、B 答对 2027-03-01、断网各自重建、compare 报告换图；损坏检测在隔离账本副本执行（verify 返回非零退出码并指出证据 e1），正式产物不受影响

## 5. 逐题评测结果

### 18 固定场景（离线确定性，`node evals/visual-fixed/run.mjs`）

| 组 | 数量 | 结果 |
| --- | ---: | --- |
| 网页原图（wp1–wp8：海报/柱状图/干扰图/无 alt/后置/懒加载/CDN 白名单/srcset） | 8 | 8/8 全过 |
| 同址换图（swap1–swap4：换日期×2、撤图、上图） | 4 | 4/4 全过（runA/runB 各自答对、断网重建、compare 换图/未采集） |
| 模糊或冲突（blur1、conflict1、visionfail1） | 3 | 3/3 全过（无法确认、并列两来源、识别失败如实记录） |
| 纯文本回归（pt1–pt3） | 3 | 3/3 全过（视觉调用为 0） |
| **图像答案题** | 12 | **12/12 答对（要求 ≥11）** |
| 汇总数据 | — | `evals/results/visual-fixed.json`、[visual-fixed-results.md](visual-fixed-results.md) |

### 四类文本固定回归（真实联网）

| 题 | 改前 | 改后 |
| --- | --- | --- |
| claim-attribution 说法归属 | partial | partial（简报只留下「练薄肌」归属） |
| dart-period DART 数值区间 | 推导不进简报 | partial（可离线重建，区间有误） |
| flight-passengers 航班人数 | correct（缺口只在回答） | correct（deficient 记录精确人数不可核实） |
| latest-announcement 最新公告 | correct | correct |

### 真实公开网页（真实视觉网关）

- 维基 2024 选举页：答案正确（312/226），SVG 地图不可读已如实记录（deficient）
- APOD：真实读图成功两例（NASA 标志、数据图含图例刻度）；主图懒加载未抓到（选图缺口已记录）
- 明细：[phase2-live.md](phase2-live.md)

## 6. lint / typecheck / test 实际结果

```
npm run typecheck   # tsc --noEmit -p tsconfig.typecheck.json → 通过（无输出）
npm run lint        # oxlint src tests examples → 通过（0 error）
npm test            # 276 tests, 274 pass, 0 fail, 2 skipped（默认跳过浏览器测试）
```
专项测试：research-basis 4、research-vision 6、web-images 5、research-vision-tool 4、research-verify 5、research-report 9 等全部通过；旧账本（pdf/conflict/notice/evidence-versions/evidence-render-counter）离线 verify 全部成功重建。

## 7. 仍需实测 / 待确认的项目

1. **阶段三局部截图**：评估已交付（[phase3-screenshot-assessment.md](phase3-screenshot-assessment.md)），Canvas/SVG/懒加载样本、预计收益与接入范围已列，**等你确认后实现**。
2. 真实视觉网关的长期稳定性（probe 与 APOD 识别本次通过；个别图片返回空文本已按失败记录）。
3. 更大规模真实页面回归（本次 2 个真实页面 + 四类文本回归）。

## 8. 交付检查清单（对照任务提示词）

- [x] 阶段一：四类固定回归、改前记录、claims/verify/report/评测链路修复、旧账本 verify、原有回归、真实题补跑、改前改后对照
- [x] 阶段二：视觉网关验证（PASS）、run --visual + sourceUrl、原图采集限制与白名单、图像账本（字节/SHA-256/来源/时间/观察）、verify/compare 图像扩展、同址换图演示、18 固定场景、真实公开网页 2 例
- [x] 阶段三：评估报告（样本/收益/截图接入范围），未实现，等确认
- [x] 交付到本地工作区；单项外部依赖不可用时的降级（真实网关失败时已用模拟视觉完成集成测试，并在本表中标注）
