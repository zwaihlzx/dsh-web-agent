# 源码阅读路线

先跑 `npm run demo`，把输出里的两个工具名记下来。不需要先通读整个 `src` 目录。下面每一步都可以独立验证。

| 顺序 | 打开 | 试着回答 |
| --- | --- | --- |
| 1 | [固定模型](../examples/web-demo.ts) | 第二次调用的 URL 从哪里来？ |
| 2 | [循环](../src/core/agent-loop/index.ts) | 工具结果如何成为下一次模型输入？ |
| 3 | [网页插件](../src/web/plugin.ts)和[提示段](../src/web/prompt.ts) | 换掉工具实现时，哪些提示还适用？ |
| 4 | [网页工具](../src/web/tools.ts) | 如果正文只有应用下载按钮，哪一步拒绝它？ |
| 5 | [研究核验](../src/research/verify.ts) | 如果引用文字正确、页码错误，报告还能通过吗？ |

## 两个离线练习

先读[质量测试](../tests/web-quality.test.ts)，挑一个短页面，预测它会被接受还是拒绝。再读[核验测试](../tests/research-verify.test.ts)，比较找不到来源和找不到引文时的返回值。

```bash
node --test tests/web-quality.test.ts tests/research-verify.test.ts
```

最后回到[真实 CLI](../src/cli.ts)，找出演示中被固定响应替代的部分。能解释为什么演示稳定通过、真实网页却可能失败，就可以继续读[设计取舍](engineering-decisions.md)。
