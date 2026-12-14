# dsh-web-agent 能力差距与演进框架

> 2026-12-03 · 基于今日时效性诊断、多模态探测与 source-origin 评测证据

## 0. 一句话现状

已具备：插件化单 Agent、联网检索（search/fetch/crawl）、引用与核验链、研究型工作流（task/snapshot/claims/verify）、本地多用户 Web UI、真实联网评测、线上部署。
暴露的痛点：**时效性不足、读不到页面正文、无多模态**。

关键结论：三个痛点有**共同根因**——`web_fetch` 只能读静态正文，JS 渲染页（抖音/B站/微博、交互式新闻稿）读不出，导致出处类、精确数字类问题退化为"仅据搜索摘要"；同一处投入（正文获取升级 + 截图进视觉模型）可同时缓解三个痛点。

## 1. 差距清单（对标开源生态）

| 域 | 现状 | 差距 | 参考项目 | 优先级 |
|---|---|---|---|---|
| 正文获取 | 静态 HTML 提取 + robots + DoH 兜底 + PDF 前 8 页 | JS 渲染页读不到；无截图能力 | [firecrawl](https://github.com/firecrawl/firecrawl)、[crawl4ai](https://github.com/unclecode/crawl4ai)、[trafilatura](https://github.com/adbar/trafilatura)、[readability](https://github.com/mozilla/readability)、[jina-ai/reader](https://github.com/jina-ai/reader) | **P0** |
| 时效性 | 工具联网能力完整 | 无日期注入；搜索不感知时间；无新鲜度偏好 | [node-DeepResearch](https://github.com/jina-ai/node-DeepResearch)（Tavily 深度研究闭环）、[gpt-researcher](https://github.com/assafelovic/gpt-researcher) | **P0**（方案已暂存，见附录） |
| 多模态 | 纯文本（`Message.content: string`） | 网关已实测支持 vision（`deepseek-v4.1-flash` 读图通过） | [smolagents](https://github.com/huggingface/smolagents)（多模态 agent 消息结构）、OpenAI 兼容 vision 格式 | **P1**（CLI MVP 设计已备） |
| 浏览器交互 | 无 | 登录墙/强交互站点（表单、滚动、点击）无法研究 | [browser-use](https://github.com/browser-use/browser-use)、[playwright](https://github.com/microsoft/playwright) | P1（先只做渲染+截图，不做全交互） |
| 评测自动化 | 题目集/跑分/patch 对比齐全，**判分靠人工 verdict** | LLM-judge 自动判分、回归集 + CI | [promptfoo](https://github.com/promptfoo/promptfoo)、[DeepEval](https://github.com/confident-ai/deepeval) | P1 |
| 长期记忆 | 仅会话内多轮 + 文件存盘 | 跨会话用户偏好/事实沉淀 | [Mem0](https://github.com/mem0ai/mem0)、[Letta](https://github.com/letta-ai/letta) | P2 |
| 工具生态 | 内置工具 + 插件注册机制 | 接外部工具生态（MCP client） | [modelcontextprotocol](https://github.com/modelcontextprotocol)、[tavily-mcp](https://github.com/tavily-ai/tavily-mcp) | P2 |
| 可观测/成本 | 每轮 search/read 计数有 | token 费用、延迟、工具失败率统计 | [Langfuse](https://github.com/langfuse/langfuse) | P2 |
| 编排/多智能体 | 单 Agent + research 工作流 | 复杂任务目前不需要（YAGNI） | [LangGraph](https://github.com/langchain-ai/langgraph)、[crewAI](https://github.com/crewAIInc/crewAI)、[MetaGPT](https://github.com/geekan/MetaGPT)、[Qwen-Agent](https://github.com/QwenLM/Qwen-Agent) | P3（观望） |
| 工程化 | lint/typecheck/test 脚本齐，真实联网评测已规范 | CI 流水线、评测回归自动跑 | — | P1 |

## 2. 架构演进框架

原则：**core 循环与插件体系不动**，新能力一律以 plugin 或新增 tool 挂载；唯一例外是 `Message` 接口扩 `images`（多模态必需的接口演化）。

```
入口：cli / chat / web UI / research CLI
            │
Agent core（步进循环 / 会话事件溯源 / 插件 scope）
            │  → 内置：日期注入提示段（order 0）★新增
            │  → Message.images（多模态唯一 core 改动）★新增
            ├─ web 插件（现有）：web_search + Tavily time_range ★扩展
            │        web_fetch ★升级：渲染兜底（见下方取舍 1）
            │        crawl_query（现有）
            ├─ browser 插件 ★新增：渲染页读取 + 截图（回喂 vision）
            ├─ memory 插件 ★P2：跨会话记忆
            └─ research 工作流（现有，组合以上工具）
评测层：eval harness + LLM-judge 自动判分 + 回归 CI ★扩展
```

## 3. 路线图

### P0 —— 两个痛点一起收口（1–2 周）

**3.1 时效性三件套**（方案已定稿、用户暂存）

1. `webPlugin` 注入当前日期提示段（北京时间），四个入口统一生效；
2. `WEB_PROMPT` 加时间敏感搜索规则（query 带当前年份、偏好最新发布）；
3. `web_search` 加可选 `timeRange` 参数透传 Tavily。

验收：`npm run eval -- --file evals/questions-source-origin.json` 前后对比，Q1/Q3/Q5 不再出现"仅据搜索摘要"降级或过时来源。

**3.2 正文获取升级（读不到正文 = 头号结构短板）**

先走轻量路线（取舍 1 的 A 方案）：`web_fetch` 对静态提取失败的页面调用渲染服务兜底（如 Jina Reader，数秒级返回渲染后的可读正文）；够用则停。不够再上本地 Playwright（B 方案）。
配套：截图字段进 `RawPage` 类型，为 P1 多模态铺路。

验收：source-origin Q1 的抖音/B站出处页、Q3 的 NASA 新闻稿能拿到正文并逐字引文。

**3.3 多模态 CLI MVP**（设计已评审备好）

`types.ts`（`Message.images`）→ `llm/index.ts`（content 数组序列化）→ `agent/index.ts`（`run` 第三参）→ `cli.ts`（`--image`）。TDD：序列化单测 + CLI 参数测试 + 真实图端到端。

### P1 —— 把 P0 成果沉淀成体系（2–4 周）

1. Web UI 图片上传/粘贴（复用 CLI 能力）；
2. browser 插件第一期：渲染截图工具（喂给 vision 模型"看"交互页）；
3. 评测自动化：LLM-judge 判分（规则 + 模型混合，人工 verdict 保留兜底）+ GitHub Actions 跑评测回归（现有 `lint/typecheck/test` 接入 CI）；
4. 成本统计：LLM 层记录 token/latency，UI usage 面板扩展。

### P2 —— 视真实使用情况再决定

- 长期记忆（取舍 2：先摘要式，无 embedding 成本）；
- MCP client（外部工具生态）；
- 多轮会话也支持图片（需解决 session 存盘膨胀）。

### P3 —— 观望

多智能体编排、代码执行沙箱、浏览器全交互（表单/点击）。出现真实场景再立项。

## 4. 需要你拍板的取舍

1. **正文获取路线**：A) 渲染服务（Jina Reader，零运维、单页计量、延迟略高）→ 先试这个；B) 本地 Playwright（完全可控、隐私最好、带上百 MB 依赖和运维）。建议 A 起步、留 B 接口。
2. **长期记忆形态**：摘要式（省、隐私好）vs 向量检索式（准、要 embedding 服务）。建议前者先做。
3. **截图进模型之前，浏览器兜底要不要默认对全部站点开**（成本考量：渲染按页计费）。

## 附录：待办清单索引

- 时效性三件套：已在本机 Claude 记忆留档（`dsh-web-agent-timeliness-plan`：日期注入 / 时间敏感搜索 / 可选 Tavily time_range），与本文 §3.1 一致。
- 多模态 CLI MVP：本文 §3.3 设计（gateway 实测：base64 data URL 格式可用，推理模型需给思考留 token 余量）。

## 参考项目

[gpt-researcher](https://github.com/assafelovic/gpt-researcher) · [browser-use](https://github.com/browser-use/browser-use) · [STORM](https://github.com/stanford-oval/storm) · [open_deep_research](https://github.com/langchain-ai/open_deep_research) · [node-DeepResearch](https://github.com/jina-ai/node-DeepResearch) · [AutoGPT](https://github.com/Significant-Gravitas/AutoGPT) · [firecrawl](https://github.com/firecrawl/firecrawl) · [crawl4ai](https://github.com/unclecode/crawl4ai) · [trafilatura](https://github.com/adbar/trafilatura) · [readability](https://github.com/mozilla/readability) · [jina-ai/reader](https://github.com/jina-ai/reader) · [Mem0](https://github.com/mem0ai/mem0) · [Letta](https://github.com/letta-ai/letta) · [smolagents](https://github.com/huggingface/smolagents) · [LangGraph](https://github.com/langchain-ai/langgraph) · [crewAI](https://github.com/crewAIInc/crewAI) · [MetaGPT](https://github.com/geekan/MetaGPT) · [Qwen-Agent](https://github.com/QwenLM/Qwen-Agent) · [modelcontextprotocol](https://github.com/modelcontextprotocol) · [Langfuse](https://github.com/langfuse/langfuse) · [promptfoo](https://github.com/promptfoo/promptfoo) · [playwright](https://github.com/microsoft/playwright)