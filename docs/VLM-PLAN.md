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

## 8. 实施现状（P0–P2 已完成，2026-12-05）

### 与最初设计的偏差（按实测调整）

| 原设计 | 实测结论 | 现在怎么做 |
| --- | --- | --- |
| `tier = vlm` 一个档，内部再分模型 | 三个模型体积/速度/性格差异大，用户要能直接选 | **三个独立档**：`hunyuan` / `glm` / `dots`，下拉里直接出现 |
| 让模型输出 JSON（bbox + text + chars） | llama.cpp 下 `response_format: json_object` 只吐 `{}`；grounding 模板不存在 | 模型**只出纯文本**；JSON 契约由服务端把 logprob 摊到字符上组装 |
| 框由模型给 | 三个 GGUF 在 llama.cpp 下都没有坐标输出 | 用 `small` 档 RapidOCR det 框 + DP 对齐（见下） |
| 文件 `app/vlm_ocr.py` | — | 实际为 `app/vlm.py` |
| 服务端端口随机 | 调试与日志需要固定端口 | 固定 `127.0.0.1:8099`（可用 `LOCALOCR_VLM_PORT` 覆盖），一个模型一个进程，切模型重启 |

### 关键实测数据（12 页 HWDB 2.0Test，严格提示词，max_side 1024）

| 模型 | CER 均 | CER 中位 | 行比 | 秒/页 | 字符阈值 | 行级阈值 |
| --- | --- | --- | --- | --- | --- | --- |
| hunyuan（Q8_0） | **6.33%** | **2.92%** | 0.20 | **20.3** | 0.70 | 0.92 |
| glm（Q8_0） | 8.92% | 5.86% | 0.67 | 25.8 | 0.70 | 0.90 |
| dots（Q4_K_M） | 16.33% | 6.57% | 0.39 | 46.4 | 0.60 | 0.86 |

对照：RapidOCR `small` 在 HWDB 415 页上 CER 10.52%。

字符概率分桶错字率（p 0–0.2 / 0.2–0.4 / 0.4–0.6 / 0.6–0.8 / 0.8–1.0）：

- hunyuan 75.0 / 30.8 / 20.0 / 7.48 / **0.67**
- glm 58.3 / 57.1 / 39.4 / 23.5 / **2.27**
- dots 77.4 / 65.5 / 35.8 / 19.3 / **8.87**

分桶单调，所以逐 token logprob 适合做「提示」；但大量错字落在 p>0.8，
**统一绝对阈值只能召回到 25–45%**，真正上线要配合行级排序与页内分位（P4 再调）。

推理配置（GT 1030 4 GB 实测最优）：**主模型跑 CPU（`-ngl 0`），视觉编码器留在 GPU**。
全 CUDA（`-ngl 99`）反而更慢：dots 同一页 CPU 79.0 s → CUDA 59.4 s → 混合 53.3 s。

### 对齐（没有模型框时的做法）

`app/vlm.py: align_boxes()`：RapidOCR det 框按 y 排序后，用动态规划把 VLM 的每一行
映射到连续的一段框，代价 `log((该行字数+1)/(段内框字数之和+1))²`，
这样「一行对一框」时代价 0，合并/拆分时按字数差惩罚。

三页真实手稿实测（glm）：26 行 / 28 框 → 匹配 0.853；6 行 / 8 框那页按比例 0.217，
DP 后 0.944（首行标题被并入第一段）。**行数差太大时对齐会退化**，P4 要补一个守卫：
`matched < 0.6` 或行数差 > 40% 时标 `boxes_stale`，提示用户改用逐行重识别。

### 验收方式

- `python app\test_vlm.py` → `VLM UNIT OK`（9 组：档位一致性、load 空转、字符概率、
  分行、对齐的 1:1/合并/拆分/空输入、`Line.to_dict` 两形态）
- 引擎端到端：`OcrEngine("hunyuan").recognize(<手写照片>)` → 9 行、mean 0.905、38.4 s
- 前端：无头 Edge 启动自检 `318 个方法 / 32 个元素`，三个 VLM 选项可选中，
  模型缺失时置灰并显示「（需先下载）」

### 待办

- **P4 标定**：`boxes_stale` 守卫、疑似润色折叠/标红（设置项）、更多真实手稿页面标定阈值。
- 精修档（`refine`）目前对 VLM 页无效：VLM 档没有逐行 confidence 的 rapidocr 语义，
  且重跑一页要 20–50 s，后续改成「只对低分行所在页整体重跑并比对」。

## 9. P3 下载器（已完成）

模型权重不进仓库，用户在**设置页 → 精修模型（VLM，按需下载）**里逐行下载。

- 清单：`app/vlm.py` 的 `MODELS[id]["files"]` 固定 `repo / file / bytes / sha256`
  （字节数与 sha256 取自 ModelScope 的 `repo/files` API，逐个核对过）。
- 来源：`download_urls()` 生成两个候选项，先 **ModelScope**
  （`modelscope.cn/models/<repo>/resolve/master/<file>`），失败自动退 **hf-mirror**
  （`hf-mirror.com/<repo>/resolve/main/<file>`）。
- 落盘：`models/vlm/<id>/<原文件名>`；下载中写 `<name>.part`，**长度与清单一致（容差 1%）**
  才原子改名，半截文件不会被当成可用模型。
- 状态机：`idle → running → done / error / cancelled`，全局 `_dl` 字典 + 后台线程，
  `done/total` 字节数驱动前端进度条。**取消不再删 `.part`**，重新点「继续」时从已有
  字节数续传。
- 完整性：`_file_ok()` 按清单字节数判定，`is_ready()` 要求 model 与 mmproj 都合格，
  所以「下了一半」「换了别名」都会被挡住，档位下拉相应置灰。
- 断点续传（P4 ④）：`_fetch()` 先读已有 `.part` 并喂进 sha256，有内容就带
  `Range: bytes=<have>-`；只有服务端回 `206` 才接着写（`ab`），否则截断重下并重置哈希。
  每块校验 `st["done"] = base + written`；跑完再核对**节点字节数**与**整文件 sha256**，
  任一不符就删 `.part` 报错（「校验失败（sha256 …）」/「大小不符」），不会留下坏文件。
- 接口：`GET /api/vlm/models`（带 `state/done/total/error/files/partial`）、
  `POST /api/vlm/download|cancel|delete`、`POST /api/vlm/stop`；`partial` 是磁盘上
  `.part` 之和，供前端显示「已下 X，可续传」并把按钮换成「继续」。
- 前端：`app/web/features/bindings/settings.js` 的 `renderVlmList()` 渲染三行
  （名称/大小/许可/进度条/状态/下载·继续·取消·删除），下载中每 1.2 s 轮询一次，
  完成后自动刷新档位下拉并解除置灰；路由在 `app/web/services/http/settings.js`。
- 验收：`python app\test_vlm.py` → `VLM UNIT OK`（清单合法性、file:// 回环下载、
  **Range 续传**（预置 200 KB `.part` → 断言服务端收到 `Range` 偏移、哈希与大小正确）、
  取消保留 `.part`、**sha256 不符**、大小不符、删除/幂等/取消）；端到端 `_e2e_vlm_dl.py` 实测
  「未下载 → 下载中 46%（580 MB / 1.22 GB）→ 取消 → 已暂停（已下 32 MB，可续传）→
  继续 → done 1,310,887,648 字节、`.part` 消失、mmproj 732,938,240 就绪」。

### 仍未做

- 许可提示只显示文本（腾讯许可的 HunyuanOCR 不随仓库分发，需用户自行确认用途）。

## 10. P4 可信度守卫（已完成）

VLM 档位的两个已知风险：**行框可能错位**、**模型偷偷把句子改写通顺**。P4 只做提示，绝不自动改字。

### 行框可信度

- `app/vlm.py` 的 `alignment_check(rows, det)` 比较「模型输出行数」与「RapidOCR 检测到的行数」：
  `score = min/max`；比值 `< 0.6` 或 `> 1.6` 时给出人话原因（例如
  「模型只识别出 6 行（检测到 8 行），行框可能错位」）。
- 结果写进 `Page.align_score / Page.align_note`；`app/server.py: page_payload()` 把它并进
  `boxes_stale` 字段（字符串即原因），前端 `updateStaleBadge()` 原样显示在标题里——
  已有的「框可能对不上」徽标直接复用，不再新加元素。
- 对齐算法拆成 `align_ranges()`（返回每行覆盖的 det 下标区间 [s,e)）+ `_union()`；
  `align_boxes()` 只是把区间并成框。`n_v > n_d` 时按字数摊派到单个框。

### 疑似润色行

- 判据（`polish_lines(rows, det)`）：这一行的字数 / 它覆盖的 det 框字数之和 `> POLISH_RATIO = 1.6`
  即怀疑被模型扩写（det 字数 < 2 的短行跳过）。只在有 det 框时生效，纯文本页恒为空。
- 数据：`Page.polish_lines`（0 起下标）→ `to_dict()` 与 `page_payload()` 都带出去。
- 显示（设置项 `polish_display`，默认 `collapse`）：
  - `collapse`：正文不动，编辑区右上角挂一条「N 行疑似被润色 · 查看 · 忽略」；
    点「查看」才在正文里标黄并跳到第一处，点「忽略」这一页不再提示。
  - `mark`：直接在正文里标黄（`#lex-layer .polish`，淡黄底 + 棕色虚线）。
  - `off`：不显示。
- 为什么折叠而不是真折叠：正文是单个 `textarea`，真正的「折叠行」会破坏文本与光标的对应；
  折叠成提示条既保留文本完整性，又不会让人误以为这些行已经核对过。
- 验收：`app/test_vlm.py` 新增 `align_ranges / alignment_check / polish_lines /
  page_vlm_fields` 四组；`_e2e_vlm_polish.py` 实测
  「折叠条出现但 0 个标记 → 点查看 2 个标记 → 忽略后清空 → mark 模式 1 个标记且设置落盘」，无 JS 异常。

### 仍未做

- VLM 页面的「精修档只重跑低分行所在页」：目前精修流程是 RapidOCR 专属，VLM 下不适用（用户已明确不做）。
- 字符级不确定度还没画到正文（`Line.chars/uncertain` 已在结果里，但 `page_payload` 的 `lines`
  只给 `{i,text,score,box,acked}`，前端没有渲染入口）。

## 11. P4 ④ 断点续传（已完成）

见第 9 节「断点续传（P4 ④）」：取消保留 `.part`、`Range` 续传、写完核对字节数 + sha256。
`app/test_vlm.py` 的 `test_download_resume` 覆盖两件事：预置半截文件后只请求剩余区间、
校验通过；取消时保留 `.part`，再次下载仍从已有偏移继续。


