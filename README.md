# dsh 网页工具与命令行 Agent

在“实验三：dsh 最小 core”上接入网页搜索、网页正文读取和单任务 CLI。沿用 TypeScript 的 Agent、Agent Loop、Session、LLM 和工具接口，不引入第三方依赖。

老师截图明确提及的是简化 core、设计 web search / web fetch 和 CLI；本项目用网页问答演示这些模块协作。截图没有给出完整提交规范，本目录不代表已满足尚未公布的报告、视频或接口要求。

## 先试离线演示

需要 Node.js **24.9 或以上**，不需要 `npm install`。

在本目录打开终端：

```bash
npm run demo
npm test
npm start -- --help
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
| `src/web/http.ts` | 公网地址校验、固定 DNS 解析地址、流式读取限制 |
| `src/web/content.ts` | 静态 HTML 提取、robots 规则匹配、完整 JSON 输出 |
| `src/web/prompt.ts` | 对资料使用、来源和失败说明的要求 |
| `src/core/llm/index.ts` | 原适配器增加输出 token 上限，错误不打印服务端响应正文 |
| `tests/web.test.ts` | 新增网页工具、闭环和 CLI 测试 |
| `examples/web-demo.ts` | 无密钥、无网络、无 API 费用的演示 |

原 Agent、Agent Loop、Session 和接口保持原样，已有 5 个 core 测试保留。`npm run demo:core` 仍运行原本地抓取演示。

注意：`src/core/tools/fetch-page.ts` 是为原本地课堂演示保留的工具，允许访问本机，不能用于公网抓取场景。新 CLI **只注册** `src/web/tools.ts` 的 `web_search` 与 `web_fetch`。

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

## 验证记录与接口依据

本轮结果见 [VALIDATION.md](VALIDATION.md)。搜索请求格式依据 [Tavily 官方 Search API 文档](https://docs.tavily.com/documentation/api-reference/endpoint/search)，使用 basic 搜索、最多三个结果，不启用自动参数或生成式答案。
