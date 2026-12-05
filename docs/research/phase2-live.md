# 阶段二真实公开网页验证（真实视觉网关）

> 2026-12-05 · 网关 `http://127.0.0.1:3065/v1` · 模型 `deepseek-v4.1-flash`
> 命令：`npm run research -- run --task-file evals/research-fixed/<题>.json --root research/results/phase2-live --visual`
> 账本目录（git 忽略）：`research/results/phase2-live/<taskId>/runs/<runId>/`

## live-visual-1：维基百科 2024 美国总统选举页

- 运行 run-064dcc9f-9040-4448-96e1-a5b987d82440，耗时约 13 秒（抓取 1 次、读取成功）
- **来源获取**：`https://en.wikipedia.org/wiki/2024_United_States_presidential_election` OK（3131 片段，预览截断）
- **选图**：read_image 调用 1 次；结果地图为 SVG（`image/svg+xml`），下载层拒绝 → 无图像证据
- **识别**：未发生（SVG 不支持）。**归因：模块 `src/web/http.ts` readPublicImage 内容类型白名单**
- **引用**：两条 quoted 引文 matched（信息框「Electoral vote 312 226」、正文「Trump won…312…226」）
- **答案正确性**：正确（特朗普 312 / 哈里斯 226），且以 deficient 明确记录「SVG 无法识别、正文只支持文字数据」
- **调用量**：imageCalls=1（SVG 下载即失败，未到视觉调用）

## live-visual-2：APOD 天文图片页（真实读图成功）

- 运行 run-2f6e786c-a693-4abd-b7cf-dea0de0fced5，耗时约 39 秒
- **来源获取**：`https://apod.nasa.gov/apod/ap261201.html` OK（204 片段）
- **选图**：read_image 调用 2 次，抓到 3 张（e1 NASA 标志、e2 数据图、e3 暗夜轮图）。**主图未抓到**——APOD 主图在页面中为懒加载/JS 注入，静态 HTML 提取的候选只含装饰图。**归因：选图（`src/web/images.ts` extractPageImages 只有静态提取）**
- **识别**（真实网关）：
  - e1 NASA 标志：识别准确（深蓝圆底、白色 NASA 字样、红色流线、白色轨道线）
  - e2 数据图：识别出图例「Evapotranspiration (mm/day)」与刻度 0 / 4.5 / 9
  - e3：网关未返回观察文本 → `识别失败` 已记录
- **引用**：两条 quoted matched；deficient 记录「主图未取得，无法核实主图内容」
- **调用量**：imageCalls=2，图像证据 3 条全部落盘（e1.png、e2.webp、e3.webp + evidence.json）

## 真实样本小结（供阶段三）

| 现象 | 样本 | 失败归因模块 |
| --- | --- | --- |
| SVG 图不可读 | 维基百科选举结果地图 | `readPublicImage` 类型白名单（原图链路覆盖不了 SVG） |
| 主图懒加载不在静态 HTML | APOD 主图 | `extractPageImages` 静态提取（选图） |
| 个别图片网关返回空文本 | APOD e3 | `createOpenAiVision` 识别失败已记录（可接受） |

真实网关读图能力本身验证通过（probe PASS + APOD 两图识别内容可信）。剩余问题是**选图覆盖**与**SVG/Canvas 支持**，属于阶段三截图评估范围。
