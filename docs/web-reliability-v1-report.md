# dsh-web-agent 网页信息获取能力专项优化 V1 交付报告

日期：2026-12-14｜范围：Phase 0 → Phase 1 → Phase 2｜状态：已完成本批离线开发与验证，停止等待复核

## 1. 本次完成情况

- Phase 0：新建根 `AGENTS.md`，保留既有默认工作流程并完整写入九条禁止评测特化原则；建立项目外文件级基线；保留旧统计并增加逻辑读取、扣额、物理正文请求、传输、提取、有效正文、拒绝、规则阻止、超时、备用、耗时和返回字符诊断。
- Phase 1：使用 `node:zlib` 实现 gzip、Brotli、deflate、identity、多层逆序解压和缺失声明时的有限 gzip 特征兼容；实现 BOM、HTTP charset、HTML meta charset 和默认 UTF-8 解码；保留原始 8 MB 限制并增加每层解压后 8 MB 限制；增加 DNS、连接、TLS、响应等待、下载、解压、解码、提取和总耗时的脱敏诊断。
- Phase 2：新增通用正文质量门，在证据保存、预览和有效统计之前拒绝严重乱码、二进制、空正文、JS 空壳、权限要求和明显无关跳转；同一质量门覆盖 HTML、纯文本、PDF 和已有可选渲染结果；按任务及具体 URL 短路确定性失败，不封域。
- 未实施 Phase 3–7，未修改生产提示词、搜索供应商/策略、模型、Runner 标准输出协议或任何次数与时间上限。

## 2. 开发前代码基线及恢复方法

- 基线目录：`/tmp/dsh-web-agent-v1-baseline-20261214-155812`
- HEAD：`4fac582a28dbbd7be75bc0096c2f30431005330a`
- 分支：`feat/research-workflow`
- Node：`v24.21.0`
- `files/` 保存当时 176 个已跟踪及未跟踪源码、测试、文档和锁文件副本；`manifest.json` 保存逐文件 SHA-256、当时 Git 状态和非敏感环境信息。
- `manifest.json` SHA-256：`7ec605de7a17d511d5b7bfca49b4f374e88d13287d2d173b47f3a02da3ead24e`
- `package-lock.json` SHA-256：`a5fab12e829813582c90af96a72d5c0121e57f9ab3d6505c4277955fdd9a8696`；最终复核未变化。
- `git-diff-binary.patch` 保存当时未提交差异；测试日志也保存在该目录。
- 快照排除了 `.env`、`.vscode/`、原始评测结果、轨迹和诊断材料。HEAD 不是完整基线，不能用其覆盖当时的未提交工作。
- 恢复时先比较当前文件与基线，确认没有其他后续修改，再仅复制本报告列出的“修改文件”的基线版本；仅删除本报告列出的“新增文件”。不得执行 `git reset --hard` 或整目录覆盖。

## 3. 修改和新增文件清单

### 修改（相对于开发前工作区，不是相对于 HEAD）

- `src/web/http.ts`：限量解压、字符解码、阶段观察、下载取消原因保留。
- `src/web/tools.ts`：逻辑读取诊断、质量门、失败分类与具体 URL 失败复用。
- `src/web/usage.ts`：新增脱敏诊断类型和聚合指标，保留旧字段。
- `src/harness-bench.ts`：把诊断接入既有 stderr/文件统计，不改 `<hb_result>`。
- `src/research/runner.ts`：研究模式接入同一统计。
- `tests/http.test.ts`：压缩、PDF、meta、阶段、真实本机 socket 和取消测试。
- `tests/web.test.ts`：读取诊断、超时阶段、robots 解码失败及权限错误码测试。
- `tests/web-usage.test.ts`：统计聚合测试。
- `tests/research-runner.test.ts`：研究统计接线测试。
- `tests/harness-bench.test.ts`：Runner 诊断兼容性测试。

### 新增

- `AGENTS.md`
- `docs/superpowers/plans/2026-12-14-web-reliability-v1.md`
- `src/web/decode.ts`
- `src/web/content-quality.ts`
- `tests/web-decode.test.ts`
- `tests/content-quality.test.ts`
- `tests/web-quality.test.ts`
- `docs/web-reliability-v1-report.md`（本报告）

`src/web/content.ts` 和 `src/local-session-view.ts` 无需修改：现有提取、错误来源状态和引用核验链路足以接入质量门。

## 4. 技术缺陷及对应解决方法

| 已有缺陷 | 解决方法 | 验证 |
|---|---|---|
| 请求 identity 后直接 TextDecoder，压缩字节可能进入正文 | 在文本/PDF 分流前按 Content-Encoding 解压；未知或损坏格式明确失败 | 三种压缩、多层、错误声明、损坏样本 |
| 只读 HTTP charset，缺 BOM/meta 与多字节编码处理 | BOM → HTTP charset → 有界 HTML meta → UTF-8 | UTF-8、UTF-16LE/BE、GBK、GB18030（含四字节）、Big5、windows-1252、ISO-8859-1 |
| 只有传输 8 MB 限制，存在解压膨胀缺口 | 每层 zlib 流后接独立限量 Transform；pipeline 负责取消和销毁 | 8,000,001 字节解压样本及预取消 |
| 超时阶段与传输/提取/有效正文不可区分 | 可选 HTTP 观察回调和逻辑读取最终诊断 | 模拟 DNS/响应/下载及本机连接、下载取消 |
| 非空文本即工具成功，乱码/空壳/登录墙可进入证据 | 在 `onRead`、预览和 `usable` 标记前执行多信号质量判断 | 无效样本不调用 `onRead`，正常反例保留 |
| 401/403 与登录墙缺少权限分类 | 统一为 `access_required`，不进入备用读取 | HTTP 状态与 200 登录墙测试 |
| PDF 和已有渲染结果绕过统一质量判断 | 所有 `previewContent` 路径先过同一质量门 | 乱码 PDF、乱码渲染均被拒绝 |
| 同一无效 URL 可重复扣额 | 实例内 `failedUrls` 仅缓存确定性失败；瞬时错误不缓存，其他路径不受影响 | 两次同 URL 仅一次扣额/正文请求；同站正常 URL 仍可读 |

## 5. 关键实现设计和选择理由

- 仅使用 Node 内置 `node:zlib`、`node:stream` 和 TextDecoder，无新增依赖。运行时已实际验证所列字符集。
- 最多三层压缩，按声明逆序解压；仅在声明完全缺失且存在 `1f 8b 08` 时兼容 gzip，不猜测其他格式、不重复解压。
- 下载阶段先对压缩字节流式计数并限量；随后用流式 pipeline 解压，每个中间层和最终输出分别限量。未把下载与解压组成单一并发管道，原始和解压后上限均为 8,000,000 字节。
- PDF 在解压后保留原始文档字节，不做文本解码；普通文本才进入字符集识别。
- 质量判断综合替换字符比例、控制字符、有效文字、HTML 结构、权限表单、加载容器、链接数量和跳转目标。跨域、短文本或单个关键词本身都不是拒绝理由。
- 权限判断保护长正文及带多段/表格/代码结构的技术正文，降低把登录说明误判为登录墙的概率。
- 图片候选页保留既有图片快照路径，但 `usableReads` 不计为有效文字正文；旧 `successfulReads` 仍表示工具完成，语义不变。
- 诊断只含数值、阶段和错误码，不记录正文、查询或密钥；观察回调异常不会改变工具结果。

## 6. 实际执行的测试命令

主要基线与最终验收命令：

```bash
# 开发前
npm test
npm run typecheck
npm run lint

# 新增针对性测试（均先运行观察预期失败，再实现并复跑）
node --experimental-strip-types --test tests/web-usage.test.ts tests/web.test.ts
node --experimental-strip-types --test tests/web-decode.test.ts
node --experimental-strip-types --test tests/http.test.ts
node --experimental-strip-types --test tests/content-quality.test.ts
node --experimental-strip-types --test tests/web-quality.test.ts

# Phase 1 相关回归
node --experimental-strip-types --test tests/http.test.ts tests/web-decode.test.ts tests/web.test.ts tests/doh-retry.test.ts tests/pdf.test.ts tests/crawl-runner.test.ts tests/crawl-pages.test.ts tests/web-images.test.ts tests/research-snapshot.test.ts tests/research-verify.test.ts tests/research-vision-tool.test.ts tests/harness-bench.test.ts

# Phase 2 相关回归
node --experimental-strip-types --test tests/content-quality.test.ts tests/web-quality.test.ts tests/web.test.ts tests/web-usage.test.ts tests/http.test.ts tests/web-decode.test.ts tests/doh-retry.test.ts tests/pdf.test.ts tests/crawl-runner.test.ts tests/crawl-pages.test.ts tests/web-images.test.ts tests/research-runner.test.ts tests/research-snapshot.test.ts tests/research-verify.test.ts tests/research-vision-tool.test.ts tests/local-server.test.ts tests/answer.test.ts tests/quote.test.ts tests/harness-bench.test.ts

# 最终验收
node --experimental-strip-types --test tests/content-quality.test.ts tests/web-quality.test.ts tests/http.test.ts tests/web-decode.test.ts tests/web.test.ts tests/web-usage.test.ts
npm test
npm run typecheck
npm run lint
git diff --check
```

最终 `npm test` 通过环境移除了 API key 和 `DSH_TEST_BROWSER`，避免真实付费调用和浏览器测试。另用独立本机 HTTP 服务及模拟 DNS/HTTPS 响应验证，未访问真实外部网站。

## 7. 测试通过、失败、跳过的准确数量

- 最终完整套件：**355 tests / 353 pass / 0 fail / 0 cancelled / 2 skipped / 0 todo**。
- 最终核心针对性套件：**97 tests / 97 pass / 0 fail / 0 skipped**。
- Phase 2 大组相关回归：201 tests / 200 pass / 0 fail / 1 skipped。
- Phase 1 大组相关回归：122 tests / 121 pass / 0 fail / 1 skipped。
- 最终 typecheck：通过；lint：通过；`git diff --check`：通过。
- 两个跳过项均为既有 `DSH_TEST_BROWSER=1` 才启用的真实 Chrome 场景：动态列表加载详情，以及抓取页浏览器交互。按本批禁止浏览器读取的要求未启用。

## 8. 开发前后测试结果对比

| 口径 | 开发前 | 开发后 | 变化 |
|---|---:|---:|---:|
| 完整 tests | 323 | 355 | +32 |
| pass | 321 | 353 | +32 |
| fail | 0 | 0 | 0 |
| skipped | 2 | 2 | 0 |
| cancelled / todo | 0 / 0 | 0 / 0 | 0 / 0 |
| typecheck / lint | 通过 / 通过 | 通过 / 通过 | 无新增失败 |

开发前完整测试耗时 9,772.63 ms，最终为 9,736.04 ms；套件内容和本机负载不同，该差值不能作为性能提升证据。

## 9. 新增测试样本及覆盖范围

所有样本均为独立合成内容、虚构域名或本机服务器，不包含官方题目、答案、人物或解题路径。

- 压缩：gzip、Brotli、deflate、identity、未压缩、多层、缺失声明 gzip、未知格式、损坏数据、解压超限、预取消。
- 编码：UTF-8 BOM、UTF-16LE/BE BOM 和声明、GBK、GB18030 中文及四字节 emoji、Big5、windows-1252、ISO-8859-1、两种 meta 写法和优先级。
- 质量：高比例替换字符、NUL、控制字符、偶发未知符号、空页、root/app 动态壳、加载占位、纯标点、登录墙、权限表单、技术正文中的登录与密码框示例。
- 正常反例：中英文及多语言短公告、数字单位、公式、表格、同源/跨域/移动版跳转、同站其他正常 URL。
- 无关跳转：跨站深层链接落到多链接导航首页、域名停放/出售页。
- 证据与安全：无效 HTML/PDF/渲染不调用 `onRead`，图片候选不计有效文字，robots 禁止不进入备用，重复失败不重复扣额。
- 资源与协议：真实本机 socket 下载取消、DNS 取消、8 MB 原始限制、Runner 脱敏输出、研究统计、PDF/Crawl/图片/引文回归。

## 10. 对耗时、内存、Token 和 API 消耗的影响

- 实测：本批外部 API、模型、搜索和付费消耗均为 **0**；未运行官方 Bench。
- 预期：解压增加少量 CPU；原始字节、最终字节和流式中间层同时受限，但具体峰值内存未测量，不能给出 MB 数值。
- 预期：质量判断的字符指标采样上限为 200,000 个文本字符和 500,000 个 HTML 字符，另有全文长度、段落拆分等线性处理，会增加少量本地计算；普通网页 P95 未测量。
- 合成用例证明同一无效 URL 第二次读取不扣额、不发正文请求；真实任务重复读取下降比例未测量。
- 无效正文在预览前被拒绝，预期减少这类内容进入模型的 Token；未做真实 Token 对照，不能声称达到方案期望百分比。有效正文预览和证据保留上限未降低。

## 11. 是否改变原有安全限制

未放松任何安全限制。保留 identity 请求、公网地址校验、DNS pinning、DoH 条件回退、逐跳 robots、重定向上限、主机白名单、取消、有限重试和全部预算。新增解压后大小限制及更严格的权限/无效正文拒绝。未绕过 robots、登录、验证码或权限，不新增浏览器或第三方提取通道。

## 12. 尚未验证的问题及剩余风险

- 未访问真实外部网页；真实站点压缩变体、TLS 握手阶段计时、编码声明异常和跳转质量仍待独立联网验收。
- 未启用真实 Chrome，两个既有浏览器场景保持跳过；Crawl 仅通过离线回归。
- 未测量真实 P95、峰值内存、Token、官方成绩或泛化提升；不能推断 Bench 分数变化。
- 质量门是保守启发式：极隐蔽的乱码、复杂权限墙或语义无关但非导航/停放形态的落地页仍可能漏判；特殊短页仍可能误判，需要独立样本复核。
- 站点判断使用主机名后两段作辅助信号，对复杂公共后缀及非常规迁移的判断有限；跨域本身不会直接拒绝。
- 标准 zlib-wrapped deflate 已验证；真实服务器可能使用的非标准 raw deflate 未验证。
- 未验证多实例并发下的全局性能；失败缓存仅在单个工具实例内生效，不跨任务持久化。

## 13. 与原方案存在差异的地方及原因

- 增加了实施计划与本报告文档，属于 Phase 0 执行和交付记录，不改变技术路线。
- 未修改候选文件 `content.ts`、`local-session-view.ts`，因为现有提取和证据状态没有需要本批改动的缺口，遵守最小改动。
- 统计额外加入 `chargedReads`、`physicalReadRequests`、`readRetries`、`redirectCount`、`cacheShortCircuits` 等字段，用于明确方案要求的逻辑读取、物理请求和缓存短路口径。
- 401/403 的工具错误码由 `http_error` 细分为方案要求的 `access_required`，相应更新了一条既有测试期望；其余 HTTP 语义不变。
- 下载与解压采用两个各自限量的阶段，而非下载同时解压的单一管道；原因是在保留现有传输限制和 PDF 分流的前提下缩小改动，解压本身仍逐层流式限量并支持取消。

## 14. 如何单独回退本次修改

1. 先检查其他 Agent/用户是否又修改了下列文件；若有后续修改，不得直接覆盖。
2. 对第 3 节 10 个“修改文件”，从 `/tmp/dsh-web-agent-v1-baseline-20261214-155812/files/<相对路径>` 逐文件复制恢复。`src/web/usage.ts` 和 `tests/web-usage.test.ts` 虽在 Git 中未跟踪，但开发前已存在，必须恢复基线副本而不是删除。
3. 仅删除第 3 节由本批新增的 8 个文件；不要删除开发前已经存在的未跟踪文件、原始日志或其他文档。
4. 回退后运行 `npm test`、`npm run typecheck`、`npm run lint`，并与开发前 323/321/0/2 的口径比较。
5. 若只回退质量门，可先恢复 `src/web/tools.ts`、删除 `src/web/content-quality.ts` 及两个质量测试文件，并同步恢复 `tests/web.test.ts` 等相关测试，再保留 HTTP 修复单独验证；若只回退 HTTP，则还需同时恢复 `src/web/tools.ts` 的观察回调接线及相关测试，避免接口不匹配。

## 15. 是否具备进入 Phase 3 的条件

本批 Phase 0–2 的离线实现和验收已完成，**具备提交项目主导 Agent 复核并申请 Phase 3 授权的条件**。这不等于已获 Phase 3 授权，也不代表真实网页收益已经证明。下一阶段仍应先冻结独立复杂正文样本，证明现有提取器的具体缺口，再决定是否增强提取或引入依赖。

本报告完成后停止开发；代码保留在工作区，未提交、未推送、未运行官方 Bench。
