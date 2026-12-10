# dsh 网页研究 Agent

基于 TypeScript 的本地网页研究 Agent：包含可扩展的最小 Agent core、网页搜索与正文读取、多轮 CLI、本地多账号界面，以及支持范围限制、恢复和报告导出的公开网站抓取。运行时不引入第三方依赖。

## 30 秒验证（无需密钥、无需安装依赖）

需要 Node.js **24.9 或以上**。克隆后在本目录直接执行：

```bash
npm run demo     # 离线演示 web_search → web_fetch → 回答 的完整闭环
npm test         # 运行自动化测试，真实 Chrome 用例默认跳过，无需付费 API
npm run chat     # 命令行多轮聊天（需要 .env 密钥，见下节）
```

启用 Chrome 后可运行完整浏览器测试：`DSH_TEST_BROWSER=1 npm test`。本项目的 GitHub Actions 另运行严格类型检查、lint 和默认测试；动态浏览器测试在本机单独验收。

| 核心模块 | 位置 | 作用 |
| --- | --- | --- |
| 最小 Agent | `src/core/` | Agent Loop、Session、LLM 适配、插件与作用域 |
| web_search | `src/web/tools.ts` | 搜索工具，限额与参数校验 |
| web_fetch | `src/web/tools.ts` | 抓取工具，SSRF/robots/PDF 防护 |
| 命令行聊天 | `src/chat.ts` | 多轮对话、`/trace`、会话恢复 |
| 本地网页版 | `src/local-server.ts` | 可选：多账号登录的浏览器界面 |
| 网站抓取 | `src/web/crawl/` | 同站范围、分页、可选 Chrome 渲染、任务恢复与四态报告 |
| 数据清理 | `src/data-cli.ts` | 统计本地会话/抓取占用，按保留天数预览或删除 |

## 架构概览

```mermaid
flowchart TD
  UI["CLI / 本地网页"] --> Agent
  Agent --> Loop["Agent Loop"]
  Agent --> Registry["Scope / Plugins"]
  Loop <--> LLM["LLM"]
  Loop --> Session["会话 JSONL"]
  Registry --> WebTools["web_search / web_fetch"]
  WebTools --> PublicWeb["公开网页 / robots / DNS 校验"]
  CrawlUI["抓取 CLI / 网页"] --> Runner["CrawlRunner"]
  Runner --> CrawlStore["抓取任务 JSONL"]
  Runner --> PublicWeb
  CrawlStore --> CrawlPlugin["crawl_query 插件"]
  CrawlPlugin --> Loop
```

作业要求的三件套——dsh 最小形态 agent、web-search / web-fetch 工具、命令行聊天——分别位于上表前四行，均被 `npm test` 覆盖。

老师截图明确提及的是简化 core、设计 web search / web fetch 和 CLI；本项目用网页问答演示这些模块协作。截图没有给出完整提交规范，本目录不代表已满足尚未公布的报告、视频或接口要求。

## 真实联网运行

`demo` 使用明确标记的固定模型、搜索和网页样例；测试不调用付费 API，其中两个原 core 测试会监听临时本机 HTTP 端口。联网聊天按下面配置密钥。

```bash
cp .env.example .env
```

编辑 `.env`，填写 `DEEPSEEK_API_KEY`、`TAVILY_API_KEY` 和你明确选择的 `DEEPSEEK_MODEL`；模型名应沿用自己已有项目的有效配置，不猜测、不自动切换。`DEEPSEEK_BASE_URL` 默认指向 DeepSeek。也可通过已有的环境变量配置。

```bash
npm start -- "搜索 Node.js 官方关于 AbortSignal.timeout 的文档，读取相关页面并解释其作用，附来源。"
```

也可以 `npm start` 后在终端输入一个问题。每次启动只处理一个任务，`Ctrl+C` 取消。工具过程输出到 stderr，最终答案输出到 stdout。程序不会修改 Codex 配置，不会自动复制旧项目密钥。

只查搜索、不调用模型：

```bash
npm run search -- "关键词"              # 标题、链接、摘要
npm run search -- --json "关键词"       # 完整 JSON
```

联网运行会使用搜索和模型 API 额度；没有自动重试。密钥保存在自己的环境或 `.env`，不要放进代码、截图或提交记录。

## Harness Bench 参赛终端入口

这是 WebSearch Bench 的单题终端入口，不需要 Web UI，也不上传项目源码。先按平台的 [Runner 下载](https://bench.ainami.tech:3071/#docs/download) 和 [认证说明](https://bench.ainami.tech:3071/#docs/login) 操作。终端登录时使用私有 User ID，不要截屏或发到聊天里。

在项目目录执行（Node.js ≥ 24.9，`harness-bench` 已加入 `PATH`）：

```bash
chmod +x src/harness-bench.ts
harness-bench run --data-id websearch-bench@v1 -- "$PWD/src/harness-bench.ts"
```

Runner 提供每道题的模型地址与临时凭据；入口沿用已有 `web_search` 和 `web_fetch`，搜索凭据从 `TAVILY_API_KEY` 环境变量或项目的 `.env` 读取，不使用普通 CLI 的模型密钥或模型名。每题从独立工作目录执行，Runner 读取并提交答案和脱敏后的 JSONL 轨迹；不上传无关本地文件。此入口按文本网页搜索题设计，保留原始题目与链接交给模型，不直接解析图片或其他附件。搜索会耗用 Tavily 额度。

参赛入口只对精确数字、日期或多问项等高风险题复核一次；只有能补一个具体证据缺口才多做一次搜索或读取，仍共用每题 4 次搜索、5 次读取和 120 秒总时限。补查失败保留初稿。诊断输出到 stderr，可在跑分前执行 `export DSH_BENCH_DIAGNOSTICS="$HOME/dsh-bench-diagnostics.jsonl"`，在本机额外保存每题耗时、工具次数、补查情况和截断标记，不包含题面、答案或凭据。

## 真实评测（可选，付费）

`evals/` 固定了 20 道真实网页研究题，用于比较提示词、搜索或抓取改动前后的效果。它不属于 `npm test`，只有手动执行才会调用付费 API：

```bash
npm run eval                       # 20 题，结果写 evals/results/last.json
npm run eval -- --only 1,6,11      # 只跑指定题
npm run eval:summarize -- evals/results/run.json
```

运行前需要与联网聊天相同的 `.env` 配置。逐题都会立即落盘，中途终止也保留已完成部分；`evals/results/` 已被 git 忽略。执行情况由汇总脚本统计，事实是否正确需要人工按 `evals/README.md` 的口径判定；2026-12-01 的基线记录在 `evals/baseline-2026-12-01.json`。

## 代码风格

TypeScript 风格对齐 [DeepSeek Harness 的官方风格规则](https://github.com/deepseek-ai/deepseek-harness/blob/master/.oxlintrc.json)（2026-11-16 核对），使用同款 Oxlint 与 Stylistic 插件。规则覆盖 `src`、`tests` 和 `examples`：两空格缩进、单引号、无语句分号、多行尾逗号、对象花括号内空格、LF 换行与文件末尾换行；单参数箭头函数只在块状函数体或类型标注需要时保留括号。代码行上限为 140，URL、字符串和模板字符串按官方规则豁免。

```bash
npm ci --legacy-peer-deps  # 仅开发检查需要，省略未使用的 ESLint/Vite peer 工具链
npm run lint    # 检查风格
npm run typecheck  # 严格检查 src 与 examples 的 TypeScript
npm run lint:fix
```

`npm run typecheck` 使用独立的 `tsconfig.typecheck.json`，覆盖应用源码和示例；测试文件由 Node 的测试运行器执行，但不纳入这项静态类型检查。

两种安装路径（锁文件已包含可选依赖 `playwright-core`，无需手动安装）：

```bash
# 轻量安装：不含浏览器渲染与 lint；基础测试可跑，Chrome 用例跳过
npm ci --legacy-peer-deps --omit=optional
npm test

# 完整安装：含 playwright-core 与 lint 工具链，跑全部测试（含真实 Chrome）
npm ci --legacy-peer-deps
npm run lint
DSH_TEST_BROWSER=1 npm test   # 「加载更多」用例必须通过才可交付
```

注：`npm ci` 需要 `--legacy-peer-deps` 跳过锁文件中 ESLint 相关的 peer 依赖冲突；轻量模式下 Oxlint 缺少原生组件，`npm run lint` 仅在完整安装下可用。运行和测试本身仍零依赖（Node.js 直接运行 `.ts`）。保留当前命名、模块边界和 Node.js 直接运行 `.ts` 的方式。

## 工作流程

```text
CLI 输入问题
   ↓
Agent / Agent Loop 调用 LLM
   ↓ 模型提出工具调用
web_search(query) → 最多五条标题、链接、摘要
web_fetch(url)    → 来源地址、标题、静态正文、截断标记
   ↓ 工具结果追加到 Session，交回模型
模型继续调用工具或返回最终回答
```

流程由真实模型决定下一步，不把“固定搜索三个产品”搬进作业。搜索和抓取设计参考 `ch5-writing-assistant` 的 `codex/research-agent-mvp` 分支；不迁移其数据库、固定候选、Streamlit 界面和报告流程。

## 本次改动范围

| 文件 | 用途 |
| --- | --- |
| `src/cli.ts` | 单次任务入口、配置检查、简要进度和取消 |
| `src/web/tools.ts` | 搜索和抓取两个工具、参数检查与调用预算 |
| `src/web/plugin.ts` | 把搜索和抓取注册为 `web` 插件 |
| `src/web/http.ts` | 公网地址校验、固定 DNS 解析地址、流式读取限制 |
| `src/web/content.ts` | 静态 HTML 提取、robots 规则匹配、完整 JSON 输出 |
| `src/web/prompt.ts` | 对资料使用、来源和失败说明的要求 |
| `src/core/llm/index.ts` | 原适配器增加输出 token 上限，错误不打印服务端响应正文 |
| `tests/web.test.ts` | 新增网页工具、闭环和 CLI 测试 |
| `examples/web-demo.ts` | 无密钥、无网络、无 API 费用的演示 |

保留原 `tools + systemPrompt` 用法及已有 5 个 core 测试。`npm run demo:core` 仍运行原本地抓取演示。

注意：`examples/fetch-page.ts` 是为原本地课堂演示保留的工具，允许访问本机，不能用于公网抓取场景。新 CLI 通过 `src/web/plugin.ts` 的 `web` 插件**只注册** `web_search` 与 `web_fetch`。

## 边界和限制

- 每个任务最多 4 次搜索、5 次网页读取尝试（失败也计次）、8 次模型调用，总时限 120 秒。最后一次模型调用不再提供工具，只生成最终回答，并在提示中告知模型工具额度已用尽；若返回内容仍夹带工具调用标记（如 `<｜｜DSML｜｜ …>`），会先清除再展示，只剩标记时显示「模型只返回了工具调用」。已有充分证据时可提前收尾。单轮模型请求 30 秒，单次搜索或网页读取 15 秒，模型输出最多 1500 tokens。
- 每次网页读取包含 robots 检查及正文请求；每份响应最多读取 1,000,000 字节，超限停止下载。正文最多保留 6000 字符，再保证序列化后的 JSON 不超过 12,000 字符，低于 core 的 20,000 字符截断上限。HTML 也返回少量带文字标签的同源链接，供助手发现实际存在的栏目入口。
- 网页问答先拆分事实点并寻找直接证据；事实缺漏或来源冲突时，才用不同关键词补查。搜索结果页和站内搜索页不作为正文读取；网络梗题会核对同音品牌的具体商品名，事件先后以原始视频或官方公告为准。回答首句先给结论，简单问题通常 2–4 句话，关键结论附来源；只有搜索摘要支持、未读到正文核实的结论标注「仅据搜索摘要」。
- 搜索每次取回 8 条候选，按归一化地址（忽略 `utm_*` 与 `from` 等追踪参数、空值参数、末尾斜杠、`www.` 和维基语言变体）去重后返回最多 5 条不同来源；搜索引擎结果页和站内搜索页会带 `hint` 标注，提示模型改读正文页。相同查询 120 秒内复用结果，不重复请求也不消耗搜索次数。401/403、429、5xx 分别报 `search_auth_failed`、`search_rate_limited`、`search_unavailable`，5xx 和网络错误自动重试一次。
- 抓取只支持 HTTP/HTTPS 标准端口，拒绝 URL 凭据、本机、私网及保留地址。DNS 解析结果全部检查，并连接已校验的具体地址。连接层瞬断（`ECONNRESET`、TLS 握手中断、备用 DNS 暂时失败等）会重试一次，不额外消耗读取次数，也不重试 robots 规则或 HTTP 状态码确定的失败。
- 同一次读取最多跟随 3 次跳转，整次只计一次读取尝试、共用 15 秒时限；每个跳转目标都重新校验公网地址、DNS 并检查其 robots 规则，被拦截时报 `redirect_blocked`，超过次数报 `redirect_limit`。robots 自身重定向、读取失败或无法解析为纯文本时停止抓取。
- 模型因长度上限截断（`finish_reason: length`）时保留已生成内容，并提示“回答未写完”；末尾残缺的链接不会显示为可点击引用。
- 追问可以引用同一会话中已完成轮次读到的正文，标为“此前已读”。PDF 页码须来自工具输出的结构化页码；旧记录缺少该数据时显示“页码未核实”。
- robots 支持通配组、指定组、Allow/Disallow、最长路径、通配符和路径编码规范化；这是教学用实现，没有进行完整 RFC 一致性认证，也不实现 robots 的扩展字段。
- 只读取静态 HTML、纯文本或有文字层的 PDF；不运行 JavaScript，不处理登录、验证码、扫描件 OCR 或复杂表格。复杂页面可能提取失败。
- 网页与搜索结果视作不可信资料，提示词要求忽略其中的指令；这不是对提示词注入的完全防护。CLI 不提供文件、命令执行或任意联网凭据工具。
- 来源由模型在回答中标注，尚未实现引用 URL 的自动核验；不能把“带链接”当作事实正确的证明。
- 不含数据库、公开部署、批量爬虫、多 Agent 或历史压缩。

## 多轮聊天

```bash
npm run chat
```

输入问题后可继续追问。`/trace` 列出本次会话的工具调用编号、工具名和状态，`/trace 1` 查看第 1 次调用的参数、返回结果或错误；尚未完成的调用显示“进行中”，过长详情会在终端截断。这两个命令只在本地读取当前会话，不会发送给模型或触发搜索。完整事件仍写入启动时显示的 `session.jsonl` 文件。

`/exit` 退出；生成中按 Ctrl+C 取消本轮并继续聊天，空闲时按 Ctrl+C 退出；Ctrl+D 结束输入（已输入的问题仍会处理完）。空行忽略，每条问题最多 2000 字符。单轮出错或超过 120 秒会显示错误，再接受下一问。

各轮共用一个 Session，每轮创建并释放新的 Agent 和 web 插件，因此每轮都有搜索 4 次、读取 5 次、模型 8 步的独立预算。失败、超时或取消的轮次保留在本地日志中，后续模型请求只带已完成的历史轮次和当前轮。

启动时会显示会话 ID，用 `npm run chat -- --resume <会话ID>` 恢复。旧版只记录工具事件的日志不能恢复对话。暂不做历史压缩，长对话会增加模型输入长度和费用。

同一 CLI 会话只能在一个终端中打开；网页服务写同一份会话记录时也持有同一把锁，CLI 与网页不能同时向一个会话写入（网页端报 `session_locked`）。正常退出后锁会释放。进程被强制结束时，先确认持锁的 CLI 已结束（锁文件中记录了它的 PID），再移除错误提示指向的 `session.jsonl.lock` 并重新恢复会话。

## 本地网页服务

### 创建账号并登录

本机打开登录页，点「注册账号」，填写账号和自设密码。注册成功会直接登录，历史会话和抓取任务按账号隔离。保留账号 `owner` 由管理员通过命令行创建。

```bash
npm run user:add -- owner
npm run user:add -- classmate
npm run local
```

创建命令会生成随机密码，仅在创建时显示。请保存好密码，并通过私下渠道交给对应的人。用 `owner` 登录可以继续打开原来的网页会话。其他账号从空列表开始，只能查看、发送和删除自己的会话。

管理员可以用 `npm run user:reset -- classmate` 生成新密码，或用 `npm run user:disable -- classmate` 停用账号。两项操作都会撤销该账号原有的网页登录，保留历史会话。对已停用的账号执行密码重置即可恢复使用，新密码只显示一次。

启动后在浏览器打开 [本地研究助手](http://127.0.0.1:8787)，登录后点击「新建」开始。登录有效期为 8 小时，退出或重启服务后需要重新登录。同一账号 15 分钟内连续输错密码 5 次会被暂时拒绝登录，成功登录后计数清零；其他账号不受影响。服务器保存会话历史，并使用同一套模型和搜索配置，为所有账号一次处理一轮问答。API 密钥只由服务端读取。

网页服务只监听 `127.0.0.1:8787`。如果让外部用户访问，在服务器上用 HTTPS 反向代理转发到这个地址，保留目标站点的 Host 并允许流式响应，再将 `DSH_PUBLIC_ORIGIN` 设成浏览器实际访问的 HTTPS 地址，例如 `https://research.example.org`。此模式下只接受该站点的同源写请求，并为登录 Cookie 加上 `Secure`。

HTTPS 代理模式默认关闭自助注册。管理员可设置 `DSH_ALLOW_REGISTRATION=1` 开放注册，注册用户会使用该实例共用的模型和搜索额度。

在会话列表点「删除」，确认后永久删除所选浏览器会话及其工具记录。不会删除其他会话或命令行历史。点「重命名」可以给会话改一个不超过 60 字符的自定义标题；标题保存在会话目录的 `title.txt` 侧车文件里，对话事件格式不变。

回答生成过程中，模型输出的文字会以增量流式显示在页面上（工具调用阶段暂停，完成后由最终结果替换草稿）。会话头部提供「导出」按钮，把当前会话下载为 Markdown 文件（含对话、失败占位与已读来源列表），也可直接请求 `GET /api/sessions/:id/export`。

读取 PDF 需要 `pdftotext` 在 PATH 中；若已有独立的可执行文件，可用 `DSH_PDFTOTEXT=/实际路径/pdftotext npm run local` 启动。不配置它仍可搜索和读取普通网页。

界面联调用 `/local-api.js` 提供的以下方法：

| 方法 | 请求 | 返回 |
| --- | --- | --- |
| `listSessions()` | `GET /api/sessions` | 按最近活动排列的会话摘要数组 |
| `getSession(id)` | `GET /api/sessions/:id` | 完整会话 |
| `createSession()` | `POST /api/sessions` | 新建的空会话 |
| `streamMessage(id, question, onEvent)` | `POST /api/sessions/:id/messages/stream` | ndjson 进度流：`start`、`text`（回答增量）、`progress`、`result`/`error` |
| `renameSession(id, title)` | `POST /api/sessions/:id/rename`，JSON `{ "content": "新标题" }` | `{ "renamed": true, "title": ... }` |
| `deleteSession(id)` | `DELETE /api/sessions/:id` | `{ "deleted": true }` |

会话包含 `messages`、`sources`、`tools`。网页把回答显示为段落、列表和表格，按回答生成时可用的来源核对 URL 和 PDF 页码。仅摘要或读取失败会另作标注；不验证引用是否充分支持结论。旧会话原文保留。未发送过消息的会话时间字段为 null。失败返回 `{ "error": "原因" }`；同一服务只运行一轮，避免重复写入。

发送消息返回的 `usage.search` 和 `usage.read` 各含 `used` 与 `limit`，只统计本轮实际开始的尝试，超限拦截不计入。部分资料读取失败时，有回答仍返回 HTTP 200；`sources[].issue` 提供 `code` 和适合页面展示的 `message`，原始错误保留在 `tools[].error`。整轮执行失败时，接口返回 `error`、`code` 和本轮 `usage`；模型请求失败对应 `model_request_failed`，本轮超时对应 `turn_timeout`。旧会话仍可打开，不追算旧轮次用量。

## 本次改动范围

| 模块 | 职责 |
| --- | --- |
| `core/scope` | 按 key 隔离、继承、遮蔽与释放注册 |
| `core/plugins` | apply 注册、逆序卸载、失败回滚 |
| `core/system-prompt` | 分段提示排序与作用域遮蔽 |
| `core/agent` | 每轮解析作用域工具与提示、释放插件 |
| `core/agent-loop` | 执行对话与工具循环，补齐中断时未完成的工具响应 |
| `web/plugin.ts` | 注册搜索、读取工具与网页提示段 |
| `cli.ts` / `chat.ts` | 共用配置校验和终端过滤，提供单任务与多轮入口 |

同一作用域内的工具名和提示段名不能重复；父子作用域仍允许同名遮蔽。插件通过 `ctx.registerTool` / `ctx.registerSection` 注册，不暴露可绕过撤销登记的原始作用域。卸载会逆序执行完所有清理；清理有错误时以 `AggregateError` 报告，具体错误保存在其 `errors` 中。初始化失败时会回滚本次注册，已有注册保留。

## 验证记录与接口依据

本轮结果见 [VALIDATION.md](VALIDATION.md)。搜索请求格式依据 [Tavily 官方 Search API 文档](https://docs.tavily.com/documentation/api-reference/endpoint/search)，使用 basic 搜索、最多五个结果，不启用自动参数或生成式答案。

## PDF 与来源核对

`web_fetch` 能提取公开 PDF 前八页的可选文字并标注页码。系统需要安装 Poppler 的 `pdftotext`，也可以用 `DSH_PDFTOTEXT` 指定其可执行文件。沿用网页抓取的 robots、1 MB、三次读取预算及超时限制。扫描件需要 OCR 时会提示无法提取文字。

可以在问题里要求「用两个独立来源核验」，模型会按提示区分已读正文、转载和搜索摘要，并说明证据不足或分歧。

## 研究工作流

`npm run research -- run --task-file research/tasks/notice.json --root research/results` 运行研究任务并生成可点击引文的 Markdown 简报。用 `verify` 从本地快照重建报告，用 `compare` 对比两次运行的来源变化。命令、另外两类任务及实测结果见[研究工作流演示](docs/research-demo.md)。

## 网页原图取证演示（本地、无需密钥）

研究 CLI 支持 `--visual`：读取网页后按相关性选图，把图片字节、SHA-256 和视觉观察写入运行账本，简报通过证据编号引用本地图片。核心卖点场景是「网页换了图，旧报告依然能打开并核对它当时使用的证据」。

一条命令跑通同址换图演示（要求 Node.js ≥ 24.9；使用仓库内置样例、模拟视觉模型和本地回环服务，不需要模型密钥或公网）：

```bash
npm run demo:visual
```

脚本会在系统临时目录生成两份账本，并输出可直接复制的命令。按它的输出操作即可：

1. **打开两版简报**：输出里的「A 运行」路径打开 `report.md`（答对 2026-12-31），「B 运行」路径打开 `report.md`（答对 2027-03-01）。同一网页 URL、同一图片 URL，两次运行之间只替换了海报字节；两份报告各自的 `images/e1.png` 都保留当时的图片。
2. **离线核验**：复制输出里的 `npm run research -- verify --task visual-demo --run <运行ID> --root <账本目录>`，从本地快照重建报告并核对图像文件与哈希（断网可用，报告与原文件一致）。
3. **对比换图**：复制输出里的 `npm run research -- compare --task visual-demo --run-a <A> --run-b <B> --root <账本目录>`，应显示正文未变、图像发生变化。
4. **损坏检测**：输出里的 `-corrupt` 副本中 `images/e1.png` 已故意损坏，对其运行 verify 会返回非零退出码并指出证据 e1；两个正式演示产物不受影响。

> 演示用 `DSH_ALLOW_LOOPBACK=1` 放行本地回环服务，仅限本地演示；生产部署不设置该变量。

真实网页读图使用真实视觉网关：在 `.env` 配置密钥后运行 `npm run research -- run --task-file <任务JSON> --root <账本> --visual`（跨域图片 CDN 用 `DSH_IMAGE_CDN_HOSTS` 加白名单）。真实网关验收与 xkcd 实测见[收尾验收](docs/research/closeout.md)与[真实页面记录](docs/research/phase2-live.md)，18 例离线固定场景评测见[固定场景结果](docs/research/visual-fixed-results.md)。

## 网站抓取

运行 `npm run local` 并登录，点「网站抓取」，输入公开网站或栏目的网址。页面会显示进度，支持停止、继续、预览和下载 JSON。抓取结果归当前账号。要让助手回答，回到研究会话输入页面显示的「查询抓取任务 <任务ID>」。

动态抓取需要安装 Google Chrome 和随 `npm install` 安装的可选依赖 `playwright-core`。它渲染 JavaScript，读取同源公开资源，支持普通分页链接和带有「加载更多」或「下一页」等名称的按钮。依赖跨域脚本、登录后内容或滚动触发的列表，可能只抓到部分页面。

CLI 也可独立建任务，打开动态抓取需加 `--browser`。

```bash
npm run crawl -- https://example.com/news/ --section /news/ --max-pages 30 --browser
npm run crawl -- --report <任务ID>    # 四态报告:已抓/跳过(带原因)/失败(带错误码)
npm run crawl -- --resume <任务ID>    # 中断后继续,已抓的不重抓
```

- CLI 任务记录在 `~/.dsh-web-agent/crawls/<任务ID>/task.jsonl`，逐页落盘，运行期间持有文件锁。单任务页数上限为 1000，避免误把站点拖成全量镜像。
- 链接发现做归一化(去 utm/hash)、范围限定(同 host,`--section`/表单留空时为同主机全站)、canonical 去重、分页(「下一页」/`rel=next`)识别;每条详情页记录发现它的列表页,便于查漏。带编码斜杠或反斜杠的路径按范围外处理,避免绕过栏目前缀。
- 抓取遵守 robots.txt、公网地址校验(与 `web_fetch` 同一规则)、同站限速、页数/时限预算。
- 结构化提取:标题、正文、栏目(面包屑)、日期、表格、附件链接。
- 在 `npm run chat` 中同样可按 ID 查询通过 CLI 创建的任务并要求附原文链接。
- 如果本机代理的 DNS 只返回 `198.18.0.0/15`，可用 `DSH_DOH_FALLBACK=1 npm run local` 启动，或在项目 `.env` 中设置 `DSH_DOH_FALLBACK=1` 后重启。此模式只在命中该地址段时把域名发给 Cloudflare 的 HTTPS DNS，解析结果仍需全部通过公网校验。聊天里的网页读取、网页抓取和 CLI 抓取共用此设置。

## 数据、备份与清理

本地数据默认在 `~/.dsh-web-agent`：

| 目录 | 内容 |
| --- | --- |
| `sessions/` | 命令行聊天会话 |
| `browser-sessions/` | 网页端 `owner` 的会话 |
| `browser-sessions-users/<账号>/` | 其他网页账号的会话 |
| `crawls/` | 命令行抓取任务 |
| `browser-sessions-crawls/<账号>/` | 网页端抓取任务 |
| `browser-sessions-accounts/` | 账号凭据（加盐哈希，不是明文密码） |

查看占用：

```bash
npm run data
npm run data -- --json
```

按最后更新时间清理旧记录，默认只预览、不删除：

```bash
npm run data -- prune --days 30
npm run data -- prune --days 30 --apply
```

`prune` 只处理超过保留天数的会话和已结束的抓取任务；持锁、未结束和无法解析的记录会跳过，账号和配置文件不会删除。删除网页会话同样只影响该账号自己的记录。

备份时先停止 `npm run local` 和所有 `npm run chat`，再打包整个数据目录：

```bash
tar -czf "dsh-data-$(date +%F).tar.gz" -C "$HOME" .dsh-web-agent
```

恢复时先停止服务，把归档解压回 `$HOME` 即可。API 密钥在项目的 `.env` 中，不在数据目录；归档包含历史会话、抓取结果和账号哈希，按敏感文件保管。
