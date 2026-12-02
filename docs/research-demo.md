# 研究工作流演示

## 运行

在项目根目录运行。联网命令复用 .env 的模型与搜索配置。PDF 默认通过 Poppler 的 pdftotext 读取前八页内的可提取文字。

~~~sh
npm run research -- run --task-file research/tasks/notice.json --root research/results
npm run research -- run --task-file research/tasks/pdf.json --root research/results
npm run research -- run --task-file research/tasks/conflict.json --root research/results
~~~

每次运行打印 run ID 和简报路径。账本保存任务配置、运行状态、模型和提示词版本、搜索词及读取结果。report.md 记录模型提交的事实和程序核过的引文，answer.md 保存模型的最终回答及其说明。报告中的「引文已匹配」表示引文位于指定的快照片段或页码，可结合上下文判断它是否支持事实。

## 真实任务结果

2026 年 12 月 1 日，使用项目配置的 deepseek-v4.1-flash 模型执行。以下报告链接指向本机账本目录。

| 任务 | 实际核对结果 | 核验简报 |
| --- | --- | --- |
| 公开报名公告 | 报名截止于 2026 年 10 月 6 日。公告限定印度公民，并要求完成本科学位后至少两年工作经验。核对了片段 12 和 16。 [GOV.UK 报名公告](https://www.gov.uk/government/news/applications-open-for-2027-to-2028-chevening-scholarships-to-study-in-the-uk) | [公告简报](../research/results/notice/runs/run-c6fab637-3abd-462f-99a3-d439560fd6c5/report.md) |
| 公开 PDF | 第 1 页支持 2015 年 8 月出版，第 4 页支持该历史版本列出的算法范围，两条引文都能跳到对应 PDF 页。 [NIST 原始 PDF](https://nvlpubs.nist.gov/nistpubs/FIPS/NIST.FIPS.180-4.pdf) | [PDF 简报](../research/results/pdf/runs/run-01baedc1-e974-4dcd-ad3a-3950c6d37234/report.md) |
| 两种说法核对 | ESA 片段 9 支持 7 月 11 日白宫先发布单张图像。NASA 片段 184 与该新闻稿日期共同支持 7 月 12 日发布首批全彩图像与光谱资料。 [ESA 媒体公告](https://www.esa.int/Newsroom/Press_Releases/Updated_Media_Advisory_Webb_telescope_s_first_images) · [NASA 发布新闻稿](https://www.nasa.gov/news-release/nasa-reveals-webb-telescopes-first-images-of-unseen-universe/) | [双来源简报](../research/results/conflict/runs/run-b51b3fff-6752-4e56-bde1-8e9254fd655e/report.md) |

公告任务再跑了一次，第二次调用了搜索工具，正文与第一份快照相同。比较结果为「新增 0，内容变化 0，缺失 0，未变 1」。两次运行的结论分条不同，各自的证据可以独立回查。 [公告重跑简报](../research/results/notice/runs/run-edb579db-44be-4782-a924-f657e85bd6d0/report.md)

本机实际使用临时 macOS PDFKit 适配器来执行 PDF 任务。随本机结果保留了工具和源码，复跑时可以在 PDF 命令前加 DSH_PDFTOTEXT="$PWD/research/results/tools/pdfkit-text"。其他环境使用已安装的 pdftotext 即可。

## 离线核验和比较

在有四份实测账本的本机，可以直接重建报告和重跑对比。

~~~sh
npm run research -- verify --task notice \
  --run run-c6fab637-3abd-462f-99a3-d439560fd6c5 --root research/results

npm run research -- compare --task notice \
  --run-a run-c6fab637-3abd-462f-99a3-d439560fd6c5 \
  --run-b run-edb579db-44be-4782-a924-f657e85bd6d0 \
  --root research/results
~~~

两条命令只读取本地账本。验收时在无服务凭据的网络受限环境中重新生成四份选定报告，重建前后的内容逐字节一致。新检出的项目运行任务后，使用命令打印的 run ID。
