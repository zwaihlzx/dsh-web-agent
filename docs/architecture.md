# 架构与插件

从[单次问答入口](../src/cli.ts)往下读，可以看到两类职责：入口选择模型和工具，核心负责执行一轮对话。核心不需要知道搜索服务返回什么格式。

1. [Agent](../src/core/agent/index.ts) 组织会话、工具和提示段，调用 [Agent Loop](agent-loop.md)。
2. [插件](../src/core/plugins/index.ts) 通过 `registerTool` 和 `registerSection` 注册能力。[网页插件](../src/web/plugin.ts) 把工具与使用规则放在一起。
3. [Scope](../src/core/scope/index.ts) 决定当前可见的注册项。同一作用域不允许重名，子作用域可以遮蔽父级。卸载时按逆序清理，初始化失败则回滚注册。

新增工具时，先看 [web-plugin 测试](../tests/web-plugin.test.ts)：除了能调用，还要考虑卸载之后是否仍可见。只需要替换测试输入时，可像[离线演示](../examples/web-demo.ts)那样注入实现，不必增加插件。

## 三种状态不要混用

| 状态 | 要回答的问题 | 实现 |
| --- | --- | --- |
| 会话事件 | 这一轮模型和工具做了什么？ | [Session](../src/core/session/index.ts) |
| 抓取任务 | 遍历到哪里，中断后从哪里继续？ | [Crawl](../src/web/crawl/) |
| 研究记录 | 这条引文依据的是哪个版本的来源？ | [Ledger](../src/research/ledger.ts) |
