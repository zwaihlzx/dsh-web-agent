# 本地发布收尾验收记录

> 2026-12-05 · 分支 `feat/research-workflow` · 两笔交付提交：`5e00ff8`（收尾修复）、`18195f1`（演示产物修复 + README 快速上手）

## 干净检出验收（按 README 从头操作）

在独立 git worktree（检出 `18195f1`，无个人 `.env`，`npm ci --legacy-peer-deps` 安装开发依赖）中实际执行：

| 项目 | 结果 |
| --- | --- |
| `npm run demo:visual`（README 入口） | 通过，11/11 断言。无需模型密钥与公网服务（模拟视觉 + 仓库内置海报样例 + 本地回环） |
| 复制输出中的 verify 命令 | `图像引用 1 条，文件、哈希与观察引文核验通过`，退出码 0 |
| 复制输出中的 compare 命令 | `内容变化 0，未变 1`；`图像证据：变化 1`（`~图 …/poster.png`），即正文未变、图像换图 |
| 损坏副本 verify | 退出码 1（非零），报「图片文件与账本哈希不符（证据 e1 已损坏）」；正式 A/B 产物在损坏检测后仍完好 |
| 两版简报与图片 | A 报告含 2026-12-31（3 处）、B 报告含 2027-03-01（3 处）；各自 `[本地图像](images/e1.png)` 相对链接指向的 `e1.png` 均在位 |
| `node evals/visual-fixed/run.mjs` | 18/18 场景全过：图像答案题 12/12（要求 ≥11）、换图 4/4、纯文本视觉调用为零 3/3 |
| `npm run lint` | 0 error |
| `npm run typecheck` | 通过 |
| `npm test` | 279 tests，277 pass，0 fail，2 skipped（默认跳过浏览器测试） |

## 可直接打开的 A/B 报告路径（本次干净检出演示产物）

```
/var/folders/r1/s5sg_yg15vsc6m5jb9gq5rp40000gn/T/visual-demo-4YmcFc/
  visual-demo/runs/run-9024cc9f-1940-4984-a0c0-3b7904405e9d/report.md   # A：2026-12-31（images/e1.png 为当版海报）
  visual-demo/runs/run-1dfee0dc-94f0-4858-bdc8-b3f56c1fd96a/report.md   # B：2027-03-01（images/e1.png 为换图后海报）
visual-demo-4YmcFc-corrupt/                                            # 损坏检测副本（e1.png 已故意损坏）
```
（系统临时目录，重启后可能被清理；重跑 `npm run demo:visual` 即可重新生成并拿到新路径。）

## 卖点一句话

网页换了图，旧报告依然能打开并核对它当时使用的证据：`verify` 从本地快照重建、按 SHA-256 核验图片，`compare` 指出正文未变、图像已换。
