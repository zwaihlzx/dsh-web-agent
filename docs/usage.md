# 使用指南

以下命令均从仓库根目录执行。首次安装与离线示例见 [首页](../README.md)。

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

联网运行会使用搜索和模型 API 额度；部分瞬时错误可能触发重试。密钥保存在自己的环境或 `.env`，不要放进代码、截图或提交记录。

## 边界和限制

- 默认 CLI 每轮最多搜索 4 次、尝试读取 5 次、调用模型 8 步，总时限 120 秒。最后一步只作答。
- 搜索结果是候选线索。正文读取有独立的大小、时间和质量限制。

- 抓取只支持 HTTP/HTTPS 标准端口，拒绝 URL 凭据、本机、私网及保留地址。DNS 解析结果全部检查，并连接已校验的具体地址。连接层瞬断（`ECONNRESET`、TLS 握手中断、备用 DNS 暂时失败等）会重试一次，不额外消耗读取次数，也不重试 robots 规则或 HTTP 状态码确定的失败。
- 网页重定向逐跳检查目标地址和 robots 规则。明确禁止和规则暂时无法确认是两种不同的失败，均不能当作已读正文。
- 模型因长度上限截断（`finish_reason: length`）时保留已生成内容，并提示“回答未写完”；末尾残缺的链接不会显示为可点击引用。
- 追问可以引用同一会话中已完成轮次读到的正文，标为“此前已读”。PDF 页码须来自工具输出的结构化页码；旧记录缺少该数据时显示“页码未核实”。
- robots 支持通配组、指定组、Allow/Disallow、最长路径、通配符和路径编码规范化；没有进行完整 RFC 一致性认证，也不实现 robots 的扩展字段。
- 只读取静态 HTML、纯文本或有文字层的 PDF；不运行 JavaScript，不处理登录、验证码、扫描件 OCR 或复杂表格。复杂页面可能提取失败。
- 网页与搜索结果视作不可信资料，提示词要求忽略其中的指令；这不是对提示词注入的完全防护。CLI 不提供文件、命令执行或任意联网凭据工具。
- 来源由模型在回答中标注，尚未实现引用 URL 的自动核验；不能把“带链接”当作事实正确的证明。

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

## PDF 与来源核对

`web_fetch` 可读取有文字层的 PDF。优先使用 Poppler 的 `pdftotext`（可通过 `DSH_PDFTOTEXT` 指定路径），缺失时可回退到可选依赖 `unpdf`。扫描件不会自动进行 OCR。

可以在问题里要求「用两个独立来源核验」，模型会按提示区分已读正文、转载和搜索摘要，并说明证据不足或分歧。

## 研究工作流

`npm run research -- run --task-file research/tasks/notice.json --root research/results` 运行研究任务并生成可点击引文的 Markdown 简报。用 `verify` 从本地快照重建报告，用 `compare` 对比两次运行的来源变化。命令、另外两类任务及实测结果见[研究工作流演示](research-demo.md)。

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

真实网页读图使用真实视觉网关：在 `.env` 配置密钥后运行 `npm run research -- run --task-file <任务JSON> --root <账本> --visual`（跨域图片 CDN 用 `DSH_IMAGE_CDN_HOSTS` 加白名单）。真实网关验收与 xkcd 实测见[收尾验收](research/closeout.md)与[真实页面记录](research/phase2-live.md)，18 例离线固定场景评测见[固定场景结果](research/visual-fixed-results.md)。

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
