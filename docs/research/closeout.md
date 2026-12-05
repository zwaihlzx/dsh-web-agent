# 文本与原图版本收尾验收

分支 `feat/research-workflow`。复核范围为 `f7d8ec1` 之后 21 个本地提交中的研究 CLI、文本和图像证据流。

## 文本简报

原交付版的说法归属、DART 和航班人数判分已重新核对。[改前改后对照](phase1-comparison.md) 保留历史运行和修订后的判定。区间比较可以通过 `submit_claim` 的 `intervalComparison` 按输入数值直接计算，原文的 `3σ` 等不确定度标签会进入简报。DART 专项测试覆盖程序计算的 `30–34` 与 `32–34` 分钟区间。对实际简报运行 `node evals/research-fixed/check-dart.mjs <report.md>` 可检查此题。使用真实模型和两份原文复跑后，此断言通过，账本位于 `research/results/closeout-text`（运行 `run-891a4b71-9499-4cff-8516-748a63df0cf5`）。

## 真实网页原图

用项目真实视觉网关读取 xkcd 的公开漫画 [Ten Thousand](https://xkcd.com/1053/)。问题要求按最后一格的可见画面判断人数和建筑，网页转录有人物对话，但画面中是否出现建筑需要看图。人工对照本地保存的原图，最后一格绘有两个人，商店只在对话中提及。简报的两条图像引文都指向实际目标图 `e1`。断网核验后，简报与原文件逐字节一致。

账本位于 `research/results/closeout-live`（本地忽略目录），运行编号 `run-bbb92196-15c4-43e5-ab86-e0d92f867d07`。

```bash
DSH_IMAGE_CDN_HOSTS=imgs.xkcd.com npm run research -- run \
  --task-file evals/research-fixed/live-image-only.json --root research/results/closeout-live --visual
npm run research -- verify --task live-image-only \
  --run run-bbb92196-15c4-43e5-ab86-e0d92f867d07 --root research/results/closeout-live
```

## 图像链路复核

- 纯图页面在视觉模式下仍可创建来源快照。有候选图片下载失败时继续剩余候选。单页和单次运行预算按尝试数累积。
- robots 按站点缓存规则、逐路径判定。图片跳转继续检查域名和访问规则。证据记录最终下载地址。
- 图像引文要匹配已保存的观察。离线核验发现引用缺失、文件损坏或观察不匹配时，报告证据编号并返回非零退出码。纯文本旧账本仍可核验。

## 发布边界

当前交付为文本与网页原图。归属题的整体口号出处、航班的精确人数、更大规模的真实网页覆盖和截图实现仍待后续验证。
