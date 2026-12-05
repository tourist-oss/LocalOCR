# VLM 档位接入方案 v2（三个模型都接 · 按需下载 · 禁止润色）

> 决策已定（m17380）：**三个模型一起接**；**模型由用户自己决定是否下载到本地**；
> **VLM 禁止润色原文**，不确定的字符要在输出里标出来。
> 本文只做设计，等点头再动手。

## 1. 三个后端一起接，但同一时刻只跑一个

| id | 模型 | GGUF（含 mmproj） | 许可 | 原生框 | 适配方式 |
|---|---|---|---|---|---|
| `dots` | dots.ocr 1.7B | [Q4_K_M / Q8_0 + mmproj q8](https://huggingface.co/prithivMLmods/dots.ocr-GGUF) | MIT | **有** | JSON 直接用 |
| `glm` | GLM-OCR 0.9B | [Q8_0 + mmproj](https://huggingface.co/ggml-org/GLM-OCR-GGUF) | MIT | 无 | 用 grammar 强制 JSON，框取自 RapidOCR det |
| `hunyuan` | HunyuanOCR 1B | [Q4_K_M 339 MB + mmproj](https://huggingface.co/AnandSingh/hunyuanocr-GGUF) | 腾讯许可（不随仓库分发） | 无 | 同上 |

- 三者共用同一个 `llama-server` 进程，**切换模型 = 重启进程**（约 3–5 s），不并行占显存。
- llama.cpp 只装一份预编译（版本 ≥ 支持 HunyuanOCR 的 build，见其[官方 llama.cpp 文档](https://github.com/Tencent-Hunyuan/HunyuanOCR/blob/main/docs/llama_cpp_zh.md)），CPU / CUDA 两包按显卡自动选。
- 接口只依赖 OpenAI 兼容 `/v1/chat/completions` + `/v1/models`，换/加模型不改业务代码。

## 2. 按需下载（不预置、不偷偷下）

设置 → 模型档位 → 三个模型各一行：

```
dots.ocr   1.7B   Q4_K_M   约 1.2 GB   MIT         [未下载]  [下载]
GLM-OCR    0.9B   Q8_0     约 0.95 GB  MIT         [已就绪]
HunyuanOCR 1B     Q4_K_M   约 0.34 GB  腾讯许可     [下载中 42%]
llama.cpp 运行时  CUDA 包   约 0.3 GB              [已就绪]
```

- 下载走 `hf-mirror.com`（实测通；huggingface.co 超时），支持 Range 断点续传，落盘 `models/vlm/<id>/`。
- 每个文件下载完校验大小 + SHA256（镜像提供），失败可重试、可中断续传。
- 未下载的档位在下拉里显示为灰色「需先下载」，点了跳到设置页，不报错。
- 磁盘占用合计约 **3–6 GB**（取决于是否三个都下 + mmproj 精度），下载前显示预计占用。

## 3. 输出契约：JSON + 字符级置信度

```json
{
  "size": [3024, 4032],
  "lines": [
    {
      "text": "她打开磨砂玻璃门走进屋里",
      "box": [120, 340, 2900, 420],
      "conf": 0.912,
      "chars": [{"c": "玻", "p": 0.58}, {"c": "璃", "p": 0.97}],
      "uncertain": [0]
    }
  ]
}
```

- `box`：dots.ocr 原生给；另外两个用 RapidOCR det 出框后按行对齐（行数不匹配 → `boxes_stale=true`，联动降级，不假装对齐）。
- `conf` = `exp(mean(该行 token logprob))`；`chars[].p` = 该字符所属 token 的概率（一个 token 多字时同分）。
- `uncertain`：`p < UNCERTAIN_P`（初值 0.6，评测后重标定）的字符下标；编辑器里这些字符画波浪线/底色，而不是整行标红。

**必须说清的一点**：字符级不确定度**只能**来自 logprobs（或多次采样的一致性），不能指望模型自述「这个字我不确定」——那本身就是幻觉。所以：

- 默认：logprobs → 字符概率 → 标黄。
- 「精细模式」（双采样判不确定）：**本期不做**，P1 评测时顺手测一次两次采样的不一致率，有数据再决定要不要加（决议 m17386）。

## 4. 「禁止润色」怎么保证

三道闸，缺一不可：

**① 提示词层**（逐字转写约束）

> 逐字转写图中的文字，禁止纠错、禁止改写、禁止补全省略号、禁止补标点、禁止合并或拆分行、禁止翻译。
> 看不清的字符保留你看到的字形；如果完全无法辨认，输出「□」。只输出 JSON，不要解释。

**② 解码层**

`temperature = 0`、`top_k = 1`、`repeat_penalty = 1.0`、`max_tokens` 按页字数上限、禁用 markdown（`response_format: json_object` 或 GBNF grammar 只允许我们约定的结构）。

**③ 后置闸门（服务端，最重要）**

| 检查 | 判定 | 处理 |
|---|---|---|
| 与 RapidOCR 逐字对齐后，**VLM 新增了图中不可能有的标点/序号** | 疑似润色 | 标 `suspect_polish`；显示方式由设置决定：默认**折叠**，可切成**标红显示**（两种都实现，m17386） |
| 该行字数与 det 框宽高比严重不符（±40%） | 疑似漏字或改写 | 同上 |
| 输出里出现解释性文字 / markdown 标记 | 违反契约 | 整页重试一次，仍失败则标 `contract_violation` |
| 任何情况下 | — | **VLM 文本永不自动写入正文/草稿**，只作为该页的一个「转写副本 + 字符标记」，由人决定是否采用 |

## 5. 与现有流程的关系

- 新增 `tier = vlm`（下拉里再分 `vlm-dots / vlm-glm / vlm-hunyuan`），默认档仍是 `small`，不影响老用户。
- 进程托管：首次选 vlm 档才拉起 `llama-server`（端口随机、失败回退 hand 并 toast）；应用退出时结束子进程。
- `Line.score` 语义不变（0–1），只是来源换成 logprob；`LOW_CONF_SCORE/REVIEW_SCORE/QUALITY_LOW` 用真实手稿重标定后再改，避免全页不标红或全页标红。
- 词库建议词权重依赖 score，VLM 档下需单独乘一个系数（评测时定）。

## 6. 阶段计划与验收

| 阶段 | 内容 | 验收 | 估时 |
|---|---|---|---|
| **P0 探针** | llama.cpp + 三个 GGUF；逐个验证「图 + logprobs + grammar JSON」 | 三个都能返回 JSON；`logprobs.content` 非空；记录 build/参数/显存/耗时 | 0.5–1 d |
| **P1 评测** | 30 页（HWDB 手写 10 / 真实手稿 10 / 印刷 10）三档 + 三模型 | CER、漏行率、**润色率**、字符级置信度与实际错误的 AUC、耗时 | 1 d |
| **P2 接入** | `app/vlm_ocr.py`（三个适配器）+ tier + JSON 契约 + 进程托管 + 回退 | 选图出文本和字符级标记；断服务有提示 | 2 d |
| **P3 下载与设置** | 模型管理器（下载/续传/校验/删除）+ 未下载态 | 下载中断可续；空间不足有提示 | 1 d |
| **P4 标定收尾** | 阈值、润色检测阈值、测试、文档 | 全绿 | 1 d |

合计约 **5–6 个工作日**。

**止损点**：任一模型拿不到逐 token logprob；或三个模型 CER 都不优于 hand 档（8.4%）；或 GT1030 单页 > 90 s 且 CPU 更慢。

## 7. 已定事项（m17386）

1. **精细模式（双采样）**：本期不做；P1 顺带测量「两次采样不一致率」，用数据决定后续是否加。
2. **疑似润色的显示**：两种都实现，由用户选 —— 设置项「疑似润色行」默认**折叠**，可切「标红显示」。
