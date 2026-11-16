# 交接文档（dsh-web-agent）

> 写给下一个接手这个项目的会话/人。读完这份就不需要旧聊天记录。

## 一句话

把 DeepSeek Harness 官方「一切皆插件 + 作用域注册」的思想，抽成一个零依赖的 TypeScript 最小 core，并接上真实网页搜索/抓取工具，做成可答辩的课程项目。

## 位置与状态

- 目录：`/Users/luzhenxiong/Claude code1/dsh-web-agent`
- 仓库：`zwaihlzx/dsh-web-agent`（私有），分支 `main`
- 初始提交：`d6540a3 feat: add dsh web tools and single-task CLI`；最新提交与同步状态以 `git log -1 --oneline`、`git status -sb` 为准。
- scope/plugins、多轮 CLI、代码风格对齐及必要审查修复已完成，随本轮提交交付。
- Node：v24.21.0（要求 >= 24.9），运行时零第三方依赖；运行和测试不需要 `npm install`
- 代码风格对齐 DeepSeek Harness 官方 `.oxlintrc.json` 的格式规则，新增 Oxlint 1.81.0 与 Stylistic 5.10.0 开发依赖。首次检查前运行 `npm ci --legacy-peer-deps`，之后使用 `npm run lint` / `npm run lint:fix`；配置覆盖源码、测试和示例。
- 已经用户授权复用已有项目配置创建 `.env`（权限 600，Git 忽略）；2026-11-16 真实多轮联网冒烟通过。不要展示或提交密钥。

常用命令：

```bash
npm test                 # 50 个测试，当前 50/50 通过
npm run demo             # 离线演示，无密钥、无网络
npm start -- "问题"       # 单任务联网问答
npm run chat             # 多轮聊天，共享历史、每轮独立预算
npm run demo:core        # 原课堂本地抓取演示
```

## 本轮完成的工作

按官方语义补齐并接入了三个 core 模块，web 能力改为插件：

| 文件 | 改动 |
| --- | --- |
| `src/core/scope/index.ts` | 新增。按 `ScopeKey` 隔离的注册作用域：工具/提示段注册、子作用域继承、近者遮蔽、`dispose()` 撤销 |
| `src/core/plugins/index.ts` | 新增。`AgentPlugin.apply(ctx)` 契约、注册收集、逆序卸载、apply 失败回滚、重名拒绝 |
| `src/core/system-prompt/index.ts` | 新增。`PromptSection{name, order, text}` 合并、order/名称排序、作用域遮蔽全局 |
| `src/core/types.ts` | 新增 `PromptSection` |
| `src/core/agent/index.ts` | 接入 scope/plugins：构造时建作用域并加载插件；每轮 `resolveTools()` / `resolveSystemPrompt()`；新增 `dispose()` |
| `src/core/index.ts` | 导出新模块 |
| `src/web/plugin.ts` | 新增。`webPlugin({ apiKey })` 注册 `web_search`、`web_fetch` 和 order=100 的提示段 |
| `src/cli.ts` | 从 `tools:` 改为 `plugins: [webPlugin(...)]`，不再直接传 `systemPrompt` |
| `README.md` | 同步 web 插件描述（两处） |

新增测试：

- `tests/framework.test.ts`（6）：scope 隔离/继承/遮蔽/dispose、提示排序、插件注册/卸载/回滚/重名
- `tests/agent-scope.test.ts`（4）：Agent 从作用域取工具、作用域提示遮蔽、插件随 dispose 撤销、外部 scope 不被释放
- `tests/web-plugin.test.ts`（1）：web 插件注册两个工具与提示段

## 当前架构

```text
core/
  agent         门面：持有 session/scope，解析工具与提示，dispose
  agent-loop    纯循环：LLM ↔ 工具，事件写入 session（未感知 scope）
  session       只追加事件日志
  scope         按 key 隔离的注册表（工具/提示段），继承 + 遮蔽 + dispose
  system-prompt 分段合并、排序、遮蔽
  plugins       apply(ctx) + 可逆注册
  llm           Llm 契约 + OpenAICompatibleLlm（DeepSeek 可直连）
  tools         原课堂本地演示工具（fetch_page / extract_links）
web/
  tools.ts      web_search / web_fetch 实现（自带搜索/读取预算）
  plugin.ts     把两个工具注册成 `web` 插件
  http.ts       公网校验、DNS 固定、流式读取限制
  content.ts    HTML 正文提取、robots 匹配
  prompt.ts     WEB_PROMPT 文案
cli.ts          单任务 CLI、共用配置校验与终端日志
chat.ts         多轮聊天，每轮新 Agent/web 插件，共用 Session
```

## 接口速览

```ts
// scope
const root = createScope({})          // key 是不透明对象
const child = createScope({}, root)   // 继承，同名近者遮蔽
const off = root.registerTool(tool)   // 返回撤销函数
root.registerSection({ name: 'base', order: 0, text: '…' })
root.tools(); root.sections(); root.dispose()

// plugins
const uninstall = applyPlugins([plugin], scope)

// Agent（兼容旧的 tools + systemPrompt）
const agent = new Agent({
  llm,
  plugins: [webPlugin({ apiKey })],
  scope,            // 可选，外部注入
  sections,         // 可选，全局提示段
  systemPrompt,     // 可选，会包装成 order 0 的 base 段
  session,
  maxSteps: 8,
  maxToolOutput: 20_000,
})
await agent.run(question)
agent.dispose()
```

## 未完成 / 下一步

按优先级：

1. **多轮聊天 CLI 已完成（2026-11-16）**
   - `npm run chat`；跨轮共用 Session，每轮新 Agent/plugin，预算不跨轮累计。
   - `/exit` 退出；生成中 Ctrl+C 取消本轮、空闲时退出；每轮新 AbortController + 120 秒时限。
   - 单轮错误、超时后可继续；支持 EOF、空行忽略、2000 字符校验与终端控制字符过滤。
   - Agent Loop 中断后补齐未执行的工具响应，防止下一轮发送不完整工具历史。
   - 新增 `tests/chat.test.ts` 的 6 个测试；当前完整测试 50/50 通过，离线 demo 和聊天帮助通过。
2. **验证与文档已更新**
   - `VALIDATION.md` 更新为 50 个测试，区分本轮离线验证与历史联网记录。
   - README 新增聊天用法、core 模块范围及内存历史限制。
3. **类型检查**：项目未安装 `tsc`，也从未跑过独立类型检查；运行验证依赖 Node 类型擦除
4. **真实联网冒烟已完成（2026-11-16）**：验证 `web_search → web_fetch → 回答`，随后追问正确复述上一问的 `AbortSignal.timeout(delay)` 方法名，`/exit` 正常退出。
5. **交付物**：实验报告（docx，封面用学籍信息）、答辩演示视频、课程平台提交
6. **git**：用户已要求上传本轮成果，代码、测试与开发检查配置一并提交；`.env` 和 `node_modules` 保持忽略。

## 关键决策与约束（不要轻易改）

- **scope 按官方语义**：`deepseek-ai/deepseek-harness` 的 `packages/core/scope` 是「按 agent/分组隔离的注册原语」，不是「工具运行上下文」。官方还有 Cordis 服务容器、事件路由、变量插值、动态上下文；本项目有意省略，只保留隔离、继承、遮蔽、可逆注册。
- **插件是 `apply(ctx)` + 可逆注册**，不是纯声明数组；`applyPlugins` 失败会回滚已注册内容。
- **审查修复已完成**：同层工具/提示段禁止重名，父子遮蔽保留；`PluginContext` 只提供可追踪注册方法，不暴露原始 scope。清理回调报错仍执行其余清理，以 `AggregateError.errors` 保留错误；Agent 始终释放自有作用域。robots 改用字符串分段匹配，搜索失败会取消响应流，Agent Loop 使用原生取消检查。新增 13 个测试，包括直接执行公网传输逻辑的 5 个边界模拟测试；未新增依赖。
- **system-prompt 是分段**（name/order），全局段被作用域同名段遮蔽；排序为 order 升序、再按名称码元序。
- **Agent 层做解析**，agent-loop 保持纯循环，不感知 scope。
- **兼容性**：旧用法 `new Agent({ tools, systemPrompt })` 必须继续工作；现有 20 个原始测试不能破坏。
- **安全边界不要放宽**：只读静态 HTML、拒绝私网/本机、DNS 固定、robots、1MB 读取上限、预算与时限、网页内容标记为不可信。

## 给新会话的起手话术

> 读 `/Users/luzhenxiong/Claude code1/dsh-web-agent/HANDOFF.md`。多轮 CLI 和必要审查修复已完成、50/50 测试通过，按「未完成 / 下一步」继续类型检查或配置后的真实联网冒烟。保留全部未提交改动。
