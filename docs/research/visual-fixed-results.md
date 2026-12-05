# 原图取证固定场景评测（18 例，离线确定性）

> 运行：`node evals/visual-fixed/run.mjs`；结果数据：`evals/results/visual-fixed.json`

## 汇总

- 场景总数 18，全部断言通过 18 个场景
- 图像答案题 12/12（要求 ≥ 11/12）
- 同址换图场景 4/4（要求 4/4）
- 纯文本场景视觉调用为零 3/3（要求 3/3）

## 逐场景

| 场景 | 类型 | 断言 | 结果 | 说明 |
| --- | --- | ---: | --- | --- |
| wp1 | web-image | 5/5 | PASS | — imageCalls=1 |
| wp2 | web-image | 4/4 | PASS | — imageCalls=1 |
| wp3 | web-image | 4/4 | PASS | — imageCalls=1 |
| wp4 | web-image | 3/3 | PASS | — imageCalls=1 |
| wp5 | web-image | 2/2 | PASS | — imageCalls=1 |
| wp6 | web-image | 2/2 | PASS | — imageCalls=1 |
| wp7 | web-image | 2/2 | PASS | — imageCalls=1 |
| wp8 | web-image | 2/2 | PASS | — imageCalls=1 |
| swap1 | same-url-swap | 5/5 | PASS | — imageCalls=2 |
| swap2 | same-url-swap | 5/5 | PASS | — imageCalls=2 |
| swap3 | same-url-swap | 4/4 | PASS | — imageCalls=1 |
| swap4 | same-url-swap | 3/3 | PASS | — imageCalls=1 |
| blur1 | blur | 5/5 | PASS | — imageCalls=1 |
| conflict1 | conflict | 2/2 | PASS | — imageCalls=1 |
| visionfail1 | vision-fail | 5/5 | PASS | — imageCalls=1 |
| pt1 | text-only | 2/2 | PASS | — imageCalls=0 |
| pt2 | text-only | 2/2 | PASS | — imageCalls=0 |
| pt3 | text-only | 3/3 | PASS | — imageCalls=0 |

## 发布标准对照（方案 §5）

- 网页原图 8 例、同址换图 4 例、模糊或冲突 3 例、纯文本回归 3 例 → 本固定场景集 18 例（动态页面/局部截图 6 例在阶段三确认前不实现，见 phase3 评估）。
- 12 道有明确图像答案的题至少答对 11 道、换图 4 道全部通过、纯文本视觉调用为零——以上汇总即验收口径。
