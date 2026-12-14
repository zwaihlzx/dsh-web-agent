# dsh-web-agent

在终端里搜索公开网页、阅读正文和 PDF，生成可以回查原文的研究简报。

比如，核对一份奖学金公告时，你可能既想知道申请截止日期，也想确认工作经验要求究竟是怎么写的。用研究模式跑一次，打开简报就能从结论找到对应的引文和来源快照。公告更新后，还可以比较两次保存的版本。

[查看样例简报](docs/sample-report.md) · [快速开始](#快速开始) · [使用指南](docs/usage.md) · [源码阅读路线](docs/learning-guide.md)

| 你想做什么 | 使用方式 |
| --- | --- |
| 查一个问题，接着追问来源 | `npm run chat`，用 `/trace` 查看实际调用过的工具 |
| 核对公告、PDF 页码或相互矛盾的说法 | [研究模式](docs/research-demo.md)，保存快照并核对引文 |
| 在指定站点内批量收集页面 | [网站抓取](docs/usage.md#网站抓取)，限制范围、中断后恢复、导出报告 |

## 快速开始

在仓库根目录使用 Node.js **24.9 或更高版本**。先跑一次不需要密钥的离线演示：

```bash
npm run demo
```

```text
离线演示：模型与网页数据均为固定样例，不代表真实联网效果。
Agent
Agent 根据任务调用工具，并把结果交给模型继续处理。
来源：https://example.com/docs
工具顺序： web_search → web_fetch
```

[离线示例](examples/web-demo.ts)运行真实的工具调用循环，模型和网络响应使用固定数据。

要用真实模型提问，先安装开发工具和可选依赖。如果已有 `.env`，请保留原文件：

```bash
npm ci --legacy-peer-deps
cp -n .env.example .env
```

在 `.env` 中填写 `DEEPSEEK_API_KEY`、`DEEPSEEK_MODEL` 和 `TAVILY_API_KEY`。下面的命令会消耗模型和搜索额度：

```bash
npm start -- "查阅 Node.js 官方文档，解释 AbortSignal.timeout 的作用，附来源。"
npm run chat
```

### 生成第一份研究简报

配置好密钥后，运行仓库自带的公告核对任务。这一步也会使用联网额度：

```bash
npm run research -- run --task-file research/tasks/notice.json --root research/results
```

终端会打印运行 ID 和简报路径。打开 `report.md` 核对引文，在 `answer.md` 查看模型的回答。保留本地记录后，可以[离线重建简报或比较两次运行](docs/research-demo.md)。

## 一次网页研究怎么运行

工具底层是用 TypeScript 实现的 Agent Harness。模型决定接下来查什么，程序负责限制请求、检查网页内容并记录工具结果。比如，服务器可能返回 HTTP 200，页面却只有“请打开应用”。[读取工具](src/web/tools.ts)会在返回正文前检查内容质量，避免把下载成功直接算作读到了文章。

```mermaid
flowchart LR
  CLI[终端问答] --> Loop[Agent Loop]
  Loop <--> Model[模型]
  Loop --> Tools[搜索与读取工具]
  Tools --> Loop
  Loop --> Answer[回答与来源]
  Loop --> Session[会话事件]
  Task[研究任务] --> Runner[Research Runner]
  Runner --> Snap[来源快照]
  Snap --> Verify[核对引文与图片]
  Verify --> Report[研究报告]
```

普通问答适合快速查资料。需要事后复核时，使用独立的[研究工作流](docs/research-demo.md)。**聊天回答里有链接，不代表它经过了研究模式的引文核验。**

| 想了解的问题 | 从哪里开始 |
| --- | --- |
| 模型何时调用工具，何时停止？ | [Agent Loop](docs/agent-loop.md) |
| 怎样给 Agent 添加工具和提示段？ | [架构与插件](docs/architecture.md) |
| 哪些约束不能只写在提示词里？ | [提示词设计](docs/prompt-design.md) |
| 怎样区分下载成功和读到正文？ | [网页读取](docs/web-retrieval.md) |
| 怎样核对报告里的引文和原图？ | [证据核验](docs/evidence-verification.md) |
| 如何限定站点范围、恢复中断任务？ | [网站抓取](docs/usage.md#网站抓取) |

## 验证改动

```bash
npm test
npm run typecheck
npm run lint
```

默认测试不需要付费 API，部分测试会监听本机临时端口。真实 Chrome 测试需另行启用。另见[设计取舍](docs/engineering-decisions.md)与[评测方法](docs/evaluation.md)。

## 局限与下一步

普通网页问答以静态内容为主。独立抓取任务可以选择 Chrome 渲染，但不会自动为每次 `web_fetch` 启动浏览器。登录限制、验证码和网站访问规则仍然有效。引文匹配只能说明原文存在，不能证明结论成立。

接下来优先用未参与开发的网页验证正文质量判断，再评估动态渲染的收益与耗时。长会话压缩也需要先解决来源编号、原文片段和结论之间的关联保留问题。

## 参与开发

欢迎提交可离线复现的问题。请附上最小输入、预期行为和实际工具结果，移除密钥、私人会话和受限评测内容。改动读取逻辑时，请同时保留一个正常页面和一个失败页面作为回归用例。

## 项目来源与许可

项目从 dsh 最小核心起步，代码风格参考 DeepSeek Harness，搜索与读取设计参考 `ch5-writing-assistant` 的 `codex/research-agent-mvp` 分支。上游授权与本仓库的发布许可尚待核实，目前未授予开源许可。
