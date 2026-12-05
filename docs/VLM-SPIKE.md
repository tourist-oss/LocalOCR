# P0 探针记录：llama.cpp + 三个 OCR 模型

> 环境：Windows 10 / GT 1030 4 GB（驱动 582.66，CUDA 12.4 运行时）/ Ryzen 5 5600 / 16 GB RAM
> 运行时：llama.cpp **b13007**（`version: 1.1.1-dev, commit 8f50b1db9`）
> 目录：`runtime\llama`（CPU）、`runtime\llama-cuda`（CUDA 12.4 + cudart）、`runtime\llama-vulkan`（Vulkan）、`models\vlm\{dots,glm,hunyuan}`
> 模型下载：**ModelScope**（7–8 MB/s，稳定；hf-mirror 已不可用）

## 结论速览

| 问题 | 结果 |
|---|---|
| 带图请求能拿到逐 token logprobs 吗 | **能**。`choices[0].logprobs.content[]` 每项有 `token`/`logprob`/`top_logprobs` |
| 能让模型直接输出约定的 JSON 吗 | **不能**。改成「模型出文本 + 服务端用 logprobs 组装 JSON」 |
| dots.ocr 的原生 bbox 能用吗 | **不能**。llama.cpp 的 chat template 没有 grounding 支持 |
| 三个模型哪个最好 | 本页样本：**HunyuanOCR** 质量最好且最快，GLM 行结构最准，dots 最慢且错字贯穿 |
| GPU 加速有效吗 | **生成 14–20 tok/s（达到你说的 15 tok/s 量级）**，但整模型上 GPU 会让生成变慢，最佳是「主模型 CPU + 视觉编码器 GPU」 |

## 1. logprobs：可用（核心需求成立）

```
items: 360 个 token
mean prob: 0.894   min: 0.023
top_logprobs: 每个 token 3 个候选
样例：'当' -0.2523 | '阳' -0.0140 | '伊' -0.0045 | '还在' -0.0004
```

分布有真实区分度，可直接做字符级标黄。一个 token 含多字时这些字同分（够用）。

## 2. 强制 JSON：不可行，改由服务端组装

`response_format:{"type":"json_object"}` → 只输出 `{}`（22 token，均值 0.233）。

**决定**：模型只负责「逐行文本 + 每 token 概率」，服务端组装
`{"lines":[{"text","box","conf","chars":[{"c","p"}],"uncertain":[...]}]}`。

## 3. bbox：三个模型在 llama.cpp 下都是纯文本

`/props` 的 chat template 只有 `<|system|>/<|user|>/<|assistant|>`，没有 `<|img|>`、`<|grounding|>`；
传 `<|grounding|>Convert the document to markdown.` 也只有纯文本。

**改法**：框统一走 RapidOCR det，按行纵向重叠贴回；行数不匹配 → `boxes_stale=1` 降级。

## 4. 速度：三种后端配置（同一张 768×1024 手写页，dots.ocr Q4_K_M）

| 配置 | 视觉编码 | 生成 | 总计 | 显存 |
|---|---|---|---|---|
| 全 CPU（`-ngl 0`） | 52.5 s / 19.7 tok/s | 25.8 s / **14.4 tok/s** | 79.0 s | — |
| 全 CUDA（`-ngl 99`） | **24.8 s / 41.6 tok/s** | 33.9 s / 10.6 tok/s | 59.4 s | 3554 MiB |
| **混合（`-ngl 0` + mmproj 上 GPU）** | 26.9 s / 38.3 tok/s | 25.8 s / 14.2 tok/s | **53.3 s** | 2637 MiB |
| 全 Vulkan（`-ngl 99`） | — | — | 97.0 s | 3423 MiB |

**关于「权重是否真在显存」**：`-ngl 99` 时 `nvidia-smi` 显示 3554/4096 MiB 被占，日志
`failed to fit params to free device memory: n_gpu_layers already set by user to 99, abort`
—— 权重确实整体常驻显存，**没有「一半留在内存」**。

**但生成反而变慢**（14.4 → 10.6 tok/s）：GT 1030 的 384 核 / 48 GB/s 在 batch=1 的矩阵向量乘上打不过 6 核 Zen3。
所以最优解是**只把视觉编码器放 GPU**（`-ngl 0` 默认就会把 mmproj 放 GPU），两头的好处都拿到：53.3 s。

生成速度 14–20 tok/s，与你说的「3B 模型 15 tok/s」同一量级 —— GPU 是有效的，只是加速点在视觉编码而不是解码。

## 5. 三个模型横评（同一页，同一套严格提示词）

提示词（关键，直接决定是否润色）：

> 逐字转写图中全部文字。要求：1) 保留行结构，图上一行就是输出的一行；2) 不要纠错、不要补标点、不要改字、不要合并或拆分句子、不要总结或改写；3) 看不清的字输出□；4) 只输出转写文本，不要解释、不要JSON、不要代码块。

| 模型 | 量化 | 体积 | 总耗时 | 生成速度 | 行结构 | 本页主要错误 |
|---|---|---|---|---|---|---|
| **HunyuanOCR** | Q8_0 | 551 MB + mmproj 699 MB | **28.9 s** | **20.4 tok/s** | 中（约 10 段） | 「阴伊」1 处、「干辛苦」「小钟是轮」「目苗」 |
| **GLM-OCR** | Q8_0 | 906 MB + mmproj 462 MB | **32.1 s** | 18.0 tok/s | **最好**（逐行对应图上） | 「佳时而起」「往道」「窄窄阔阔」「分热闸」「小钟匙轮」 |
| **dots.ocr** | Q4_K_M | 1066 MB + mmproj 1282 MB | 56.0 s | 13.2 tok/s | 差（段落合并、插空行） | 「阻伊」贯穿全文、「住时而起」「映小钟起轮」 |

质量样例（原文：「早晨七点的钟声准时而起，本来冷清的街道顿时变得热闹，空阔的天空也满是驾驶着魔法飞行器的人们」）：

- HunyuanOCR：`早晨七点的钟声准时而起，本来冷清的街道顿时变得热闹，空阔的天空也满是驾驶着魔法飞行器的人们。` ✅ 几乎全对
- GLM-OCR：`早晨七点的钟声，佳时而起，本来冷清的往道顿时变得`（行结构对，字错得多）
- dots.ocr：`早晨七点的钟声，住时而起，本来冷清的街道顿时变得热闹，空阔的天空也满是驾驶着魔法飞行器的人们。`（只错「准时」，但全文把「阳伊」写成「阻伊」）

**HunyuanOCR 不加严格提示词会跑偏**：默认提示下它输出 `{"标题","内容","描述"}` 的 JSON 摘要，把「辛辛苦苦」改写成「干辛苦」、丢掉大量细节——严格提示词后完全服从。这正是「禁止润色第一道闸（提示词）」的作用证明。

## 6. 三个模型的取舍（建议）

- **HunyuanOCR**：最快、本页最准 → 精修档默认后端。注意许可非 MIT，不随仓库分发，用户自己下。
- **GLM-OCR**：唯一**逐行对齐**的（输出行数 ≈ 图上行数），做「框-文对齐」最省事 → 备选 / 行结构优先场景。
- **dots.ocr**：慢一倍、有贯穿性错字 → 暂不作为默认，保留接口。

## 7. 下载（已解决镜像问题）

hf-mirror 已不可用（大文件 0 字节卡死）。改用 **ModelScope**：

```
https://modelscope.cn/models/prithivMLmods/dots.ocr-GGUF/resolve/master/<file>
https://modelscope.cn/models/ggml-org/GLM-OCR-GGUF/resolve/master/<file>
https://modelscope.cn/models/ggml-org/HunyuanOCR-GGUF/resolve/master/<file>
```

列文件清单的 API：`https://modelscope.cn/api/v1/models/<ns>/<repo>/repo/files?Revision=master&Recursive=true`。
GitHub 资产（llama.cpp 运行时）走 `https://gh-proxy.com/https://github.com/...`，约 1.1–2 MB/s。

## 8. 复现命令（最佳配置）

```powershell
# 主模型 CPU + 视觉编码器 GPU
runtime\llama-cuda\llama-server.exe `
  -m models\vlm\hunyuan\HunyuanOCR-Q8_0.gguf `
  --mmproj models\vlm\hunyuan\mmproj-HunyuanOCR-Q8_0.gguf `
  -c 4096 -ngl 0 -t 6 -b 2048 -ub 1024 --host 127.0.0.1 --port 8099 --jinja

# 探针
venv\Scripts\python.exe -X utf8 _vlm_spike.py uploads\<图> --max-side 1024 --max-tokens 512 --prompt "<严格提示词>"
```

## 9. 待办（P1 起）

- 30 页评测（HWDB 手写 10 / 真实手稿 10 / 印刷 10）：CER、漏行率、**润色率**、字符置信度对错误的区分度
- 行结构对齐算法（优先 GLM 的逐行输出；其他模型按空行/长度切分后与 det 框匹配）
- 大图策略：A4 手写 1280px 已 ~1100 视觉 token，再大要分块
- 接入（P2）：`OcrEngine` 增加 `vlm` 档位，走 `llama-server` HTTP；`Line.score` 来自 `exp(mean(logprob))`
