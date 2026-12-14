# Web Reliability V1 Implementation Plan

> **For agentic workers:** 本计划由当前会话按 executing-plans 方式内联执行；用户明确禁止擅自启动其他 Agent。步骤使用 checkbox 跟踪，不执行 Git 提交。

**Goal:** 在不改变既有预算、安全边界、搜索策略和 Runner 协议的前提下，修复网页解压与字符解码，并在证据保存前拒绝无效正文、区分失败原因。

**Architecture:** 保留 `http.ts` 的 DNS pinning 和请求安全链路，用 `node:zlib` 流式解压及独立字符解码模块替换直接 TextDecoder。正文提取后、快照和预览前统一执行结构、字符与跳转信号组合的质量判断；逻辑读取诊断通过回调仅进入统计，不进入模型上下文。

**Tech Stack:** Node.js >=24.9、TypeScript、`node:test`、`node:zlib`、`node:stream`、内置 TextDecoder；无新增依赖。

**Spec:** `docs/网页信息获取能力专项优化方案.md`（仅 Phase 0–2）

## Global Constraints

- 保护基线 `/tmp/dsh-web-agent-v1-baseline-20261214-155812` 中的 176 个文件及 SHA-256 清单，不覆盖用户已有修改。
- 不运行官方 Bench、不访问真实外部网页、不调用付费 API、不安装依赖、不提交或推送 Git。
- 保持每题 120 秒、4 次搜索、5 次读取、单次读取 15 秒、robots 5 秒、网页 8,000,000 字节及模型请求 30 秒上限。
- 不修改生产提示词、搜索供应商、联合搜索策略、模型或 Runner 标准输出协议。
- 保留地址固定、私网拒绝、逐跳安全与 robots 校验、取消、有限重试、PDF、Crawl、图片证据和引文核验。
- 所有新样本使用虚构域名和独立合成内容，不复用官方题目或答案。

---

### Task 1: Phase 0 约束、基线与统计

**Files:**
- Create: `AGENTS.md`
- Create: `docs/superpowers/plans/2026-12-14-web-reliability-v1.md`
- Modify: `src/web/usage.ts`, `src/web/tools.ts`, `src/harness-bench.ts`, `src/research/runner.ts`
- Test: `tests/web-usage.test.ts`, `tests/web.test.ts`, `tests/harness-bench.test.ts`

**Interfaces:**
- Produces: `WebReadDiagnostic`（逻辑读取最终结果、扣额状态、物理请求/重试/跳转/缓存短路、传输/提取/质量结果、回退、耗时、返回字符和最后阶段）。
- Produces: `createWebTools({ onDiagnostic?: (value: WebReadDiagnostic) => void })`；诊断不进入工具输出。
- Preserves: `readCalls`、`successfulReads`、`readOutputChars` 等旧字段语义。

- [x] 记录 HEAD、工作树、锁文件哈希、176 个文件副本及校验值，排除 `.env`、`.vscode/` 和原始评测材料。
- [x] 记录基线：`npm test` 为 323 tests / 321 pass / 0 fail / 2 skipped；typecheck 和 lint 通过。
- [x] 创建 AGENTS.md，完整写入九条原则并保留既有默认流程。
- [x] 在 `web-usage.test.ts` 写入诊断聚合失败测试，覆盖有效、质量拒绝、robots 拒绝、超时、缓存短路和重试。
- [x] 运行 `node --experimental-strip-types --test tests/web-usage.test.ts`，确认因字段/接口缺失失败。
- [x] 实现只读统计聚合和工具诊断回调，保持工具返回 JSON 与 Runner `<hb_result>` 不变。
- [x] 运行统计、工具和 Runner 针对性测试，确认恢复全绿。

### Task 2: Phase 1 压缩、字符集和传输诊断

**Files:**
- Create: `src/web/decode.ts`
- Modify: `src/web/http.ts`, `src/web/tools.ts`
- Test: `tests/http.test.ts`, `tests/web-decode.test.ts`, `tests/web.test.ts`

**Interfaces:**
- Produces: 限量解压函数，接收压缩字节、`Content-Encoding`、AbortSignal 和 8,000,000 字节上限，返回解压后的原始文档字节。
- Produces: 文本解码函数，按 BOM → HTTP charset → HTML 头部 meta（有界探测）→ UTF-8 选择编码；不支持编码抛 `unsupported_encoding`。
- Produces: HTTP 阶段观察回调，报告 dns/connect/tls/response/download/decompress/decode 的可测耗时与最后阶段，不记录正文或查询内容。

- [x] 先用独立 gzip、Brotli、deflate、多层压缩、未压缩、错误声明、损坏数据、未知编码和解压炸弹样本写失败测试。
- [x] 确认测试因当前直接文本解码或接口缺失失败，再实现最多三层、逆序、每层限量且可取消的 `node:zlib` 解压。
- [x] 先写 BOM、UTF-8、UTF-16LE/BE、GBK、GB18030、Big5、windows-1252 和 meta charset 测试，再实现解码优先级。
- [x] 保留原始传输 8 MB 限制；解压后才区分 PDF 字节与文本；robots 解码错误不得放行。
- [x] 为本机 HTTP 服务器和模拟 socket 添加 DNS、连接、响应等待、下载、取消和超限资源释放测试；无法观测的 TLS 字段保持缺省。
- [x] 运行 `node --experimental-strip-types --test tests/http.test.ts tests/web-decode.test.ts tests/web.test.ts tests/doh-retry.test.ts tests/pdf.test.ts tests/crawl-runner.test.ts`，确认无新增失败。

### Task 3: Phase 2 通用正文质量门与失败去重

**Files:**
- Create: `src/web/content-quality.ts`
- Modify: `src/web/tools.ts`, `src/web/content.ts`（仅确有提取质量缺口时）, `src/web/usage.ts`
- Test: `tests/content-quality.test.ts`, `tests/web.test.ts`, `tests/research-runner.test.ts`, `tests/local-server.test.ts`, `tests/web-usage.test.ts`

**Interfaces:**
- Produces: `assessContentQuality(input)`，返回 `valid` / `uncertain` / `rejected` 及 `garbled_text`、`binary_content`、`no_static_text`、`js_shell`、`access_required`、`redirect_mismatch` 等原因和数值指标。
- Consumes: 提取后的 title/text、必要 HTML 结构、请求与最终 URL、内容类型；不读取官方题目、不使用域名或题目白名单。
- Preserves: 图片候选页可保存图片快照，但无有效文字时不计 `usableReads`；PDF 与渲染结果经过同一文字质量门。

- [x] 先为严重替换字符、控制字符/NUL、空正文、动态空壳、登录/权限墙写失败测试，同时加入短公告、数字单位、表格、多语言和正文提及登录的反例。
- [x] 为普通同源/跨域/移动版跳转与明显无关落地页写对照测试；跨域本身不得成为拒绝理由。
- [x] 实现多信号质量判断，不使用单一长度阈值、简单关键词黑名单或域名黑名单。
- [x] 在 `onRead`、预览和统计之前执行质量门；无效正文不保存快照、不生成可引用 `sourceId`、不返回大段异常预览。
- [x] 按工具实例和具体 URL 缓存确定性失败，第二次在扣额和物理请求前短路；瞬时不稳定错误及永久封域不在此机制内。
- [x] 验证 robots 禁止不会进入已有备用读取，访问权限和质量失败不启动浏览器或新增第三方提取。
- [x] 运行工具、研究快照/引文、本地服务、图片和 PDF 回归测试，确认失败分类与证据隔离。

### Task 4: V1 离线验收与交付停止

**Files:**
- Create: `docs/web-reliability-v1-report.md`（最终实测报告）

- [x] 运行所有新增及相关针对性测试，再运行 `npm test`、`npm run typecheck`、`npm run lint`。
- [x] 对比修改前后 tests/pass/fail/skipped 数量，检查 Git diff 不涉及提示词、模型、搜索策略、预算、锁文件或 Runner 协议。
- [x] 核验基线文件哈希和最终文件清单，记录未验证的真实网页、性能、内存、Token 与官方成绩。
- [x] 提交中文交付报告，说明逐文件回退方式及是否具备 Phase 3 条件；保留改动，不提交、不推送、不进入 Phase 3。
