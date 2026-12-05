# 阶段三评估：局部截图（等待确认后实现）

> 2026-12-05 · 原图链路（阶段二）已交付并验收；本评估按任务要求给出样本、预计收益与截图接入范围，**经确认后才实现截图版本**。

## 1. 真实页面失败原因汇总（归因到模块）

| 类别 | 现象 | 样本（URL） | 失败码/错误 | 对应模块 |
| --- | --- | --- | --- | --- |
| 选图 | 主图懒加载/JS 注入，静态 HTML 只含装饰图 | APOD `apod.nasa.gov/apod/ap261201.html`（301 → science.nasa.gov/apod/） | 静态 img 候选 0–3 张全是 UI 装饰图 | `src/web/images.ts` extractPageImages（只有静态提取） |
| 选图 | SVG 图不可作为原图读取；页面候选只有 UI 图标 | 维基百科 2024 选举页（静态 img 候选 8 张全为 UI 图标） | — | 同上 + `src/web/http.ts` readPublicImage 只收 jpeg/png/webp/gif |
| 网络/内容类型 | SVG 下载被类型白名单拒绝 | 维基结果地图 `image/svg+xml` | `图片仅支持 jpeg/png/webp/gif` | `readPublicImage` 类型白名单 |
| 识别 | 个别真实图片网关返回空文本 | APOD e3（darkskywheel-a.png） | `视觉模型未返回观察文本`（已按失败记录） | `src/research/vision.ts`（已处理为 evidence.failed，无需改动） |

结论：原图链路在「页面把图放在 `<img>` 且为光栅格式」时完整可用（probe PASS、APOD 两图识别可信、同址换图演示 9 断言全过）。**剩余缺口集中在选图覆盖（Canvas/SVG/懒加载）**，这正是局部截图的收益点。

## 2. Canvas / SVG / 动态内容样本

静态探针（`readPublicPage` + `extractPageImages`）实测：

- **Canvas 图表**：`https://echarts.apache.org/examples/zh/editor.html?c=bar-simple` — 静态 HTML 候选 1 张（站点 logo），Canvas 柱状图完全不可见。原图路径无法覆盖。
- **SVG 图**：`https://en.wikipedia.org/wiki/2024_United_States_presidential_election` — 静态候选 8 张全部是 UI 图标；结果地图以 SVG 内联/资源存在，原图路径不可读。
- **懒加载主图**：APOD（见上）主图不在静态 HTML。

## 3. 预计收益

- 覆盖动态渲染页（Canvas 图表、SVG 图、懒加载图），把「选图」失败从「页面结构依赖」变为「渲染后 DOM 依赖」：
  - 演示场景与固定场景中「图表相关区域完整、标签和单位可复核」的 6 例动态/局部截图题可以落地（当前方案 §5 的 6 例缺口）。
  - 真实公开页面中 Canvas/SVG 类图表从「无法取证」变为「截图取证」，维基类地图页可读。
- 成本：每个截图一次 Playwright 渲染（秒级）+ 一次视觉调用；沿用阶段二的预算（每页 3 张、每运行 6 张）无需放大。

## 4. 截图接入范围（确认后实施）

- **渲染**：复用 `src/web/crawl/browser.ts` 的受控 Playwright（代理锁定、同源路由、无 WebSocket），对已读来源做一次渲染；从渲染后 DOM 提取 `<img>`、`<canvas>`、`<svg>` 候选及各自位置。
- **截图**：对候选元素用 `element.screenshot()`（优先整页/区域：把标题、图例、数值、单位包含进同一截图）；元素不可截图时回退视口区域截图；记录视口与区域。
- **留存**：截图字节作为新的 `ImageEvidence`（`method: 'screenshot'`，含 `viewport`/`region` 字段）进入同一 `images/` 账本与证据编号，复用 verify 哈希、报告、compare 全链路。
- **调度**：仍走 `read_image`（正文优先、图片缺失事实才调用）；截图失败保留已有证据并写明缺口。
- **预算与安全**：沿用 3/6 张预算、5MB/10s 限制、同源与 CDN 白名单；Playwright 沙箱与路由约束不变。

## 5. 待确认事项

1. 是否按上述范围实现截图版本（`run --visual` 内的元素/区域截图路径）。
2. 截图是否也纳入 18 固定场景（新增 6 例动态/局部截图题，合计 24 例，对齐方案 §5）。
3. 真实 Canvas 样本验收页的选择（echarts 官方示例或自建本地 Canvas 样本）。

在确认前，阶段三不写实现代码。
