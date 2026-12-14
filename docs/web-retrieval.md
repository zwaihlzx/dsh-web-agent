# 从候选链接到可用正文

[搜索结果处理](../src/web/search-results.ts)减少重复链接，但两个不同网址也可能转载同一篇稿件。普通 CLI 要求 Tavily；[评测入口](../src/harness-bench.ts)可配置 Tavily、Serper 或两者。不要把评测入口的配置直接套到聊天命令上。

## 一次读取的检查点

1. [工具层](../src/web/tools.ts)检查参数、剩余额度和网站规则。跳转到新目标时重新检查，不能沿用上一站的许可。
2. [HTTP 层](../src/web/http.ts)校验公网地址并限制下载。[解码层](../src/web/decode.ts)处理压缩和字符编码。压缩字节无法直接当作 HTML 文本。
3. [正文提取](../src/web/content.ts)和[质量判断](../src/web/content-quality.ts)检查返回内容。当前 `previewContent` 只接受 `valid`，不确定的页面也不会作为有效正文交给模型。

## 为什么返回 200 仍会失败？

假设目标地址跳转到了应用首页，最后的服务器正常返回 HTML。下载没有失败，但标题、目标地址与内容都可能偏离原文。应先检查跳转链，再看提取结果，不能把它记成网络超时。

`site_blocked` 表示规则明确禁止，`site_rules_unavailable` 表示未能确认规则。两者都停止当前读取。前者应换来源，后者可在规则恢复后重新判断。不要切换到浏览器规避限制。

对照测试：[压缩与编码](../tests/web-decode.test.ts) · [质量判断](../tests/web-quality.test.ts) · [失败去重](../tests/web-dedupe.test.ts)。
