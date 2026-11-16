# dsh 网页工具与命令行 Agent

在“实验三：dsh 最小 core”上接入网页搜索、网页正文读取和多轮聊天 CLI。沿用 TypeScript 的 Agent、Agent Loop、Session、LLM 和工具接口，运行时不引入第三方依赖。

老师截图明确提及的是简化 core、设计 web search / web fetch 和 CLI；本项目用网页问答演示这些模块协作。截图没有给出完整提交规范，本目录不代表已满足尚未公布的报告、视频或接口要求。

## 先试离线演示

需要 Node.js **24.9 或以上**，不需要 `npm install`。

在本目录打开终端：

```bash
npm run demo
npm test
npm start -- --help
npm run chat -- --help
```

`demo` 使用明确标记的固定模型、搜索和网页样例，展示 `web_search → web_fetch → 回答`。测试不调用付费 API；其中两个原 core 测试会监听临时本机 HTTP 端口。

## 真实联网运行

```bash
cp .env.example .env
```

编辑 `.env`，填写 `DEEPSEEK_API_KEY`、`TAVILY_API_KEY` 和你明确选择的 `DEEPSEEK_MODEL`；模型名应沿用自己已有项目的有效配置，不猜测、不自动切换。`DEEPSEEK_BASE_URL` 默认指向 DeepSeek。也可通过已有的环境变量配置。

```bash
npm start -- "搜索 Node.js 官方关于 AbortSignal.timeout 的文档，读取相关页面并解释其作用，附来源。"
```

也可以 `npm start` 后在终端输入一个问题。每次启动只处理一个任务，`Ctrl+C` 取消。工具过程输出到 stderr，最终答案输出到 stdout。程序不会修改 Codex 配置，不会自动复制旧项目密钥。

联网运行会使用搜索和模型 API 额度；没有自动重试。密钥保存在自己的环境或 `.env`，不要放进代码、截图或提交记录。

## 代码风格

TypeScript 风格对齐 [DeepSeek Harness 的官方风格规则](https://github.com/deepseek-ai/deepseek-harness/blob/master/.oxlintrc.json)（2026-11-16 核对），使用同款 Oxlint 与 Stylistic 插件。规则覆盖 `src`、`tests` 和 `examples`：两空格缩进、单引号、无语句分号、多行尾逗号、对象花括号内空格、LF 换行与文件末尾换行；单参数箭头函数只在块状函数体或类型标注需要时保留括号。代码行上限为 140，URL、字符串和模板字符串按官方规则豁免。

```bash
npm ci --legacy-peer-deps  # 仅开发检查需要，省略未使用的 ESLint/Vite peer 工具链
npm run lint    # 检查风格
npm run lint:fix
```

`.editorconfig` 提供编辑器基础设置，`.oxlintrc.json` 保存官方风格规则的适用子集；只添加开发依赖，运行和测试仍不需要安装依赖。保留当前命名、模块边界和 Node.js 直接运行 `.ts` 的方式。

## 工作流程

```text
CLI 输入问题
   ↓
Agent / Agent Loop 调用 LLM
   ↓ 模型提出工具调用
web_search(query) → 最多三条标题、链接、摘要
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

注意：`src/core/tools/fetch-page.ts` 是为原本地课堂演示保留的工具，允许访问本机，不能用于公网抓取场景。新 CLI 通过 `src/web/plugin.ts` 的 `web` 插件**只注册** `web_search` 与 `web_fetch`。

## 边界和限制

- 每个任务最多 2 次搜索、3 次网页读取尝试（失败也计次）、8 轮模型响应，总时限 120 秒。单轮模型请求 30 秒，单次搜索或网页读取 15 秒，模型输出最多 1500 tokens。
- 每次网页读取包含 robots 检查及正文请求；每份响应最多读取 1,000,000 字节，超限停止下载。正文最多保留 6000 字符，再保证序列化后的 JSON 不超过 12,000 字符，低于 core 的 20,000 字符截断上限。
- 抓取只支持 HTTP/HTTPS 标准端口，拒绝 URL 凭据、本机、私网及保留地址。DNS 解析结果全部检查，并连接已校验的具体地址。
- 不自动跟随重定向：返回新地址，后续重新请求时再检查该地址及其 robots 规则。跳转也消耗一次读取尝试；robots 自身重定向、读取失败或无法解析为纯文本时停止抓取。
- robots 支持通配组、指定组、Allow/Disallow、最长路径、通配符和路径编码规范化；这是教学用实现，没有进行完整 RFC 一致性认证，也不实现 robots 的扩展字段。
- 只读取静态 HTML 或纯文本，HTML 采用有限的文本清理；不运行 JavaScript，不处理登录、验证码、PDF 或复杂表格。复杂页面可能提取失败。
- 网页与搜索结果视作不可信资料，提示词要求忽略其中的指令；这不是对提示词注入的完全防护。CLI 不提供文件、命令执行或任意联网凭据工具。
- 来源由模型在回答中标注，尚未实现引用 URL 的自动核验；不能把“带链接”当作事实正确的证明。
- 不含数据库、网页界面、部署、批量爬虫、多 Agent 和跨次会话恢复。

## 多轮聊天

```bash
npm run chat
```

输入问题后可继续追问。`/exit` 退出；生成中按 Ctrl+C 取消本轮并继续聊天，空闲时按 Ctrl+C 退出；Ctrl+D 结束输入（已输入的问题仍会处理完）。空行忽略，每条问题最多 2000 字符。单轮出错或超过 120 秒会显示错误，再接受下一问。

各轮共用一个 Session，每轮创建并释放新的 Agent 和 web 插件，因此每轮都有搜索 2 次、读取 3 页、模型 8 步的独立预算。取消批量工具调用时，Agent Loop 为未执行的调用追加错误结果，避免下一轮历史缺少工具响应。

历史只保存在本进程内，退出后不保留；暂不做历史压缩，长对话会增加模型输入长度和费用，达到模型上下文限制时请退出重开。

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

本轮结果见 [VALIDATION.md](VALIDATION.md)。搜索请求格式依据 [Tavily 官方 Search API 文档](https://docs.tavily.com/documentation/api-reference/endpoint/search)，使用 basic 搜索、最多三个结果，不启用自动参数或生成式答案。
