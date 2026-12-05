# LocalOCR 文本工作台

离线手写稿数字化 + 写作校对工作台。Windows 桌面应用（pywebview + WebView2 外壳），识别、词库、校对全部在本机完成——**不联网、不上传图片**。

做成这样是因为：把一页手写稿变成可编辑的文档，OCR 只占一半时间，真正费时间的是识别之后的**校对**和**归档**。所以它把整条流程串在一起：导入扫描件 → 逐页校对（词库/专名/数字靶点）→ 归入「卷 → 章 → 稿」→ 导出 txt。

## 功能

| 分类 | 能力 |
| --- | --- |
| 识别 | RapidOCR（PP-OCR 系列 onnx）三档：`small` 快、`medium` 准、`hand` 针对连笔手写；预处理（EXIF 旋转、裁白边、对比度、纠偏）；低置信行二次识别 |
| 校对 | 词库波浪线（58 万词 + 1.4 万人名 + 4.5 万地名）、形近/同音建议词、整段匹配、逐条校对浮条（可手打替换、可撤销）、专名基准、待核靶点（数字/日期/生僻字/风格化写法） |
| 项目 | 「卷 → 章 → 稿」结构、手稿页拖拽归稿、导出构建器（逐章成文件或合并成一本） |
| 写作 | 大纲树 + 画布、节点与章节多对多绑定、输入补全（只补本书专名）、格式规范化 |
| 工具 | 原图与文本联动高亮、原文对照、批量重识别、每页独立撤销栈、设置导入导出 |

编辑区有几个和普通编辑器不同的地方，都是为长稿设计：

- **段号而不是行号**：一个自然段就是一行数据，长段自动折行显示；左侧编号是「第几段」，空行不编号。
- **软换行**：超长段落折到下一行显示，不会横向滚动，词级波浪线和行底色会跟着折行一起排。
- **底部留白**：滚到最后一段还能继续往下滚约半屏（`#editor` 的 `padding-bottom: 45vh`），最后几段不会贴着屏幕底边编辑。
- **标签栏横向滚动**：默认最多同时开 40 个页签（`app/web/config.js` 的 `TAB_LIMIT`），超出不压缩、横向滚动；鼠标滚轮在标签栏上直接左右滚，一次滚 2.5 倍。

项目头的字数只统计**稿子正文**（`drafts` 里每一稿的文本），扫描件识别出来的手稿正文另外计一份——「稿子 6859 字 · 手稿正文 7178 字」。这样改写稿子时字数不会因为还没校对的识别结果虚高。

词库校对对**稿子**同样生效：打开任一章稿，波浪线、逐条校对条、待核靶点都在，可以边写边把新人名、地名收进项目词库，不用等它们先进扫描件。稿子里只做字级建议（不做整段替换），因为手打文本没有 OCR 漏字，扩窗替换反而会吞字。

逐条校对的浮条里，中间那块**就是那一段原文，可以直接改**：改完回车（或点「替换整段」）整段写回正文；没改的话回车＝执行当前选中的按钮（采纳建议 / 加入词库 / 忽略）。旁边有「历史」和「撤销」，撤销按页独立记，能退到任意一步。

## 快速开始

前置：Windows 10/11、Python 3.11+（3.13 上验证）、[WebView2 运行时](https://developer.microsoft.com/microsoft-edge/webview2/)（Win11 自带）。

```powershell
git clone https://github.com/tourist-oss/LocalOCR.git
cd LocalOCR
python -m venv venv
.\venv\Scripts\pip install -r requirements.txt
```

启动（二选一）：

```powershell
.\启动OCR.bat                     # 双击也可以
.\venv\Scripts\python app\launcher.py
```

首次使用某个档位会自动下载对应模型（约 30–130 MB，走 ModelScope），之后离线可用。

## 技术栈

| 层 | 选型 | 说明 |
| --- | --- | --- |
| 识别 | [RapidOCR](https://github.com/RapidAI/RapidOCR) 3.10 + onnxruntime | 纯 CPU；三档通过 `ocr_version` / `model_type` 切换 |
| 外壳 | pywebview 6 + WebView2 | 一个原生窗口，里面是本地 HTTP 服务 |
| 前端 | 原生 HTML/CSS/ESM | 无框架、无构建步骤，改完刷新即生效 |
| 文本 | jieba / numpy / opencv-python-headless | 分词、图像预处理 |
| 数据 | pycorrector 词表（Apache-2.0） | 只取数据文件，不引入它的运行时 |

## 架构

单个进程里跑三件事：WebView2 窗口、`ThreadingHTTPServer`（只监听 `127.0.0.1`）、推理与状态在内存里。

```
前端 main.js ──registry──▶ features/* / ui/*（安装到 App）
      │
      └─ services/http|system ──fetch JSON──▶ app/routes/* ──▶ app/server.py
                                                         └──▶ ocr_core / model_v5 / lexicon / canon / format
```

前后端都按「一个功能一个文件」组织，详细开发说明见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

| 文件 | 职责 |
| --- | --- |
| `app/server.py` | HTTP 基座、静态文件、Handler、应用状态与导出工具 |
| `app/routes/` | `/api/*` 路由表，按域分文件（manuscript/projects/drafts/…） |
| `app/kernel.py` | 浏览器内核解析：随包 WebView2 固定版 → 系统内核回退 |
| `app/ocr_core.py` | 模型加载与推理、预处理、行级二次识别 |
| `app/model_v5.py` | 项目数据模型（volumes / chapters / drafts / pages）与迁移 |
| `app/lexicon.py` | 三层词表、未收录词检测、建议词、整段匹配、输入补全 |
| `app/confusion.py` | 同音字组、笔形聚类、笔顺相似度 |
| `app/canon.py` | 专名基准（`人物.md` / `设定.md`）比对 |
| `app/targets.py` | 数字/日期/生僻字/风格化写法的待核标记 |
| `app/format.py` | 引号、破折号、省略号、全半角、多余空白 |
| `app/launcher.py` | 选端口、起服务、开窗口、单实例、`--kernel/--doctor` |
| `app/web/main.js` | 前端入口：注册并安装功能模块 |
| `app/web/core/` | DOM、常量、事件总线、状态容器、特性注册表 |
| `app/web/services/` | 前端 API 层：`http/` 业务接口 + `system/` 文件与桌面桥 |
| `app/web/features/` | 功能模块，一个功能一个文件 |

## 目录结构

```
app/            后端（Python）
  routes/       /api/* 路由表（按域拆分，支持 plugins/<id>/backend.py）
  web/          前端（原生 ESM，无构建步骤）
    main.js     入口与功能装配
    core/       DOM / 常量 / 事件 / 状态 / 注册表
    services/   http 业务接口 + system 文件与桌面桥
    features/   一个功能一个文件
    ui/         提示、视图等轻 UI
    shell/      App 核心与 DOM 绑定
  server.py launcher.py kernel.py image_window.py
data/dict/      词表与形近同音数据（来源见 data/dict/NOTICE.md）
docs/           架构与开发指南
runtime/webview2/ 可选的随包 WebView2 固定版（大文件，勿提交）
projects/<项目>/  project.json、texts/、assets/、canon/   ← 含个人内容，勿提交
uploads/        导入的图片缓存                    ← 勿提交
tests            app/test_format.py、app/test_v5.py
```

`.gitignore` 已经把 `projects/`、`uploads/`、`settings.json`、`venv/`、模型与数据集挡在外面——这是个写作工具，仓库里不该出现用户的稿子。

## 词库与专名

词库分三层，越靠前优先级越高：项目词库 `projects/<项目>/lexicon.txt` → 我的词库 `lexicon/user.txt` → 基础词典 `data/dict/`；另有忽略表 `lexicon.ignore.txt`。

判定「未收录」用的是分词器产出的未登录词（`len≥2`、全 CJK、不在词表），不是滑窗匹配——中文跨词边界组合太多，滑窗误报能到每页上百处。**未收录 ≠ 错字**，所以它只画波浪线、不自动改；改动只有三种来源：点建议词、在校对条里手打、应用格式规范化。

专名基准是另一层：在 `projects/<项目>/canon/人物.md` 写清正确写法（支持 `- 名字（别名：…）`），正文里出现形近或同音的错误写法时报出来，告诉你「应该是什么」。

## 识别质量

用 CASIA-HWDB 2.0 测试集（415 页、83 位书写人、97,504 字）做基线，`small` 档：

| 指标 | 值 |
| --- | --- |
| 字错率（CER） | 10.5% |
| 中位页 | 6.2% |
| <5% 的页 | 43% |
| 书写人之间差距 | 0.8% – 34.5% |

难页（最差 10 页）三档对比：`medium` 36.4%、`hand` 38.6%、`small` 42.7%，但换档在整集上只差 1–2 个点——**笔迹本身的影响远大于模型档位**。

注意状态栏的「均分」是识别置信度，不等于准确率；它是用来发现「这页明显不对、值得换档重跑」的信号。

## 测试

```powershell
.\venv\Scripts\python app\test_format.py    # 格式规则（正例 + 幂等 + 不该动）
.\venv\Scripts\python app\test_v5.py        # 项目模型与 HTTP 端到端（自建临时项目）
```

两个脚本都会自建临时项目并在结束时删掉；`test_v5.py` 另外起两台独立服务，不碰 `projects/` 下已有项目。

## 已知限制

- **只有 Windows**：外壳依赖 WebView2，Win32 API 用于置顶小窗。
- **CPU 推理**：`small` 约 2 秒/页，`medium`/`hand` 约 8–10 秒/页；低端独显（DirectML）实测比 CPU 更慢，所以没接 GPU。
- **手写体差异大**：工整印刷体接近 99%，连笔草书可能只有 50–65%，且没有「一定对」的档位。
- **建议词靠不住**：只有字面证据（同音/同形）足够强、或整词词频足够高时才给，命中率约 50%；它只是提示，不是自动纠错。
- **专名识别需要喂**：新人名/地名第一次出现会被标红，点「加入词库」后全书生效。
- 词库与基准都是**文本文件**，可以直接用编辑器改；`.txt` 之外的格式（docx/pdf）需要先转图片。

## 许可

代码以 [MIT](LICENSE) 发布。`data/dict/` 来自 pycorrector（Apache-2.0），来源与文件清单见 [data/dict/NOTICE.md](data/dict/NOTICE.md)。
