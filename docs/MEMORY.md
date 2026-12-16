# 项目记忆（LocalOCR 文本工作台）

> 更新于 2026-12-16。给后续接手的人/会话看：项目现在是什么样、哪些规则不能破、踩过哪些坑。

## 1. 定位

- **离线手写稿数字化 + 写作校对工作台**，Windows 桌面应用（pywebview + WebView2 外壳、本地 `ThreadingHTTPServer` 只监听 127.0.0.1）。识别、词库、校对全在本机，不联网、不上传图片。
- 主流程：导入扫描件 → 逐页 OCR 与校对（词库波浪线 / 专名基准 / 待核靶点）→ 归入「卷 → 章 → 稿」→ 导出 txt。
- 项目重心是**写作工作台**：项目为入口、OCR 退居流程、资料并入项目、问题并入校对、受限文件树（正文 卷→章→稿 / 大纲 脑图+随手记）。

## 2. 仓库与分支

- 仓库 `https://github.com/tourist-oss/LocalOCR`（Public / MIT）。
- 工作分支 **`refactor/modular-frontend`**（远端已同步），`main` 停在 `5692dd0`（旧单体前端），**不要切回 main**。
- 最近关键提交（从新到旧）：
  - 本轮（安全与性能加固）：本机访问令牌 + Host/Origin 校验、只写变更的正文文件（摘要比对 + 原子替换）、`detect_cached` 单次查表、VLM 空闲 600 s 回收、轮询分区渲染与签名缓存、全仓未用 import 清理（33 文件 664 处）、`tools/` 与 `docs/screenshots/` 整理、新增 `test_safety.py`/`test_ui.py` 与 CI（`.github/workflows/ci.yml`）
  - `db9e7b9` 编辑器滚动时段号槽/复核红带改用平移跟随
  - `2b02244` README 更新（VLM、数据安全、测试、目录）
  - `76e3037` 写盘失败可见 / 缺正文文件告警 / 唯一稿不可删
  - `06323ee` 第二轮丢稿加固（撤销归稿安全阀、追加不可撤销、删卷拦章、切项目先落盘、关窗冲刷）
  - `bb03cb6` `draftAsDoc` 带回 chapterId
  - `28f7a93` 稿子消失的四处根因
  - `2ff463c` VLM 下载断点续传；`0623e6b` 可信度守卫；`6ba5033` 下载器；`db1e6dd` VLM 三档；`6d5c84a` VLM 评测；`5faa1fb` VLM 探针
  - `404efe4` 生命周期化；`31e7407` 行为层重构（bindings 按域拆）+ 启动自检
- 工作树应保持干净；临时脚本一般以 `_` 开头且被 `.gitignore` 的 `/_*.py` 忽略，用完删。
- 评测/对齐/下载脚本在 `tools/`（`vlm_eval.py` `vlm_align.py` `vlm_report.py` `vlm_dl.py` `vlm_spike.py` `eval_*.py`）；界面截图在 `docs/screenshots/`（`.gitignore` 已用 `!docs/screenshots/**` 放行）。

## 3. 运行与验证

```powershell
cd D:\LocalOCR
.\启动OCR.bat                                   # 或 .\venv\Scripts\python app\launcher.py
.\venv\Scripts\python app\test_core.py          # 核心
.\venv\Scripts\python app\test_format.py        # 格式规则
.\venv\Scripts\python app\test_v5.py            # 项目模型 + HTTP 端到端
.\venv\Scripts\python app\test_vlm.py           # 行对齐/润色守卫/下载器（不访问外网）
```

- 测试都用临时项目目录（`LOCALOCR_PROJECTS` / 临时 AppState），不会动真实 `projects/`；但跑之前最好关掉应用。
- 新增测试：`app/test_safety.py`（令牌/Origin/Host、同内容不重写、无 `.tmp`、VLM 空闲判定）、`app/test_ui.py`（无头 Edge CDP 冒烟，`--screenshot` 可出图；用空项目 + 卷章，不触发 OCR 模型加载）。
- CI：`.github/workflows/ci.yml`（windows-latest，py3.13，`node --check` → `test_format`/`test_safety`/`test_vlm` → `test_ui`）。
- 前端验证用无头 Edge + CDP 脚本（历史的 `_e2e_split.py` 模式：起 `server.py --port ... --no-window`、Edge `--remote-debugging-port`，`Runtime.evaluate` 驱动 `window.__app`）。前端语法只靠 `node --check` 不够（模块级语法错误会让整页白屏，需 CDP 捕获）。

## 4. 后端架构（`app/`）

- `server.py`：HTTP 基座、静态文件、Handler、`AppState`（全部业务状态）。`routes/*` 每个域一个文件，用 `@route(method, path)` 注册；`server.py` 用 `dispatch(self, "GET"/"POST", path)`。
- `routes/`：`assets drafts lexicon manuscript outline projects settings vlm`。
- 核心模块：`ocr_core.py`（RapidOCR 三档 small/medium/hand + 预处理/二次识别/行框）、`model_v5.py`（项目模型与 v4→v5 迁移）、`lexicon.py`（三层词表/未登录词/建议词/整段匹配/输入补全）、`confusion.py`（同音/笔形/笔顺）、`canon.py`（专名基准）、`targets.py`（待核靶点）、`format.py`（格式规则）、`vlm.py`（VLM 三档）、`lm.py`、`kernel.py`、`image_window.py`、`launcher.py`。
- 数据：`projects/<slug>/project.json`（schema 5：`volumes`、`chapters`、`drafts`、`pages`、`batches`、`transferred`、`current_draft`）、`texts/<draftId>.txt`、`assets/`、`canon/`；`uploads/` 图片缓存；`lexicon/` 我的词库；`data/dict/` 词表。
- 项目数据模型关键点：
  - 页在 `pages[]`（每页有 `order`、`kind`），**快照里没有 `order` 字段**；稿在 `drafts[]`，正文文件 `texts/<draftId>.txt`。
  - `add_chapter` 会自动建一篇「一稿」；`_ensure_structure()` 惰性补骨架。
  - **每章至少保留一篇稿**：`delete_draft` 返回 `(bool, msg)`，最后一篇拒绝删除；`delete_volume` 若还有章则拒绝。
  - 归稿撤销 `undo_import` 安全阀：无 `importHash` / 文字被改过 / 已定稿的稿不删；`append` 不可撤销，只有 `each` 新建的稿可撤销。
  - 写盘失败不再静默：`AppState.save_error` + `logs`，`snapshot()` 带 `save_error` 与 `warnings`；缺 `texts/*.txt` 打开项目时记 `warnings` 并写 error 日志。
  - 导出：正文稿 → 文件（默认 `项目/exports`）；手稿页正文 → 写入章节稿（空章自动建一稿、已归稿拦截、可撤销）。

## 4.1 访问控制与写盘

- `server.py` 启动生成 `AUTH_TOKEN = secrets.token_urlsafe(24)`，`serve_static` 给 `index.html` 注入 `<meta name="ocr-token">`；前端 `services/http/client.js` 的 `postJSON` 自动带 `X-OCR-Token`，`manuscript.js` 的 `upload` 与 `documents/index.js` `flushUnsaved()` 的 `sendBeacon`（用 `?token=`）也带。
- Handler：`_is_loopback/_host_ok/_origin_ok/_token_ok`（`hmac.compare_digest`）；非本机 Host / 跨站 Origin / 缺令牌 → 403。
- `save_project`：`_written_texts` 记每份稿上次写入的摘要（`text_digest`），内容没变不写；写用 `atomic_write_text`（`.tmp` + `replace`）；`open_project`/`new_project` 种入磁盘摘要作为基准。`self.save_error` 仍可见。
- 前端轮询：`features/status/poll.js` 用 `POLL.running/idle`，`regionChanged(key, value)` 对页面/草稿/问题/项目/手稿/识别面板的签名比较后才调对应渲染；标题只在非 running 时更新。
- `vlm.py` 空闲回收：`IDLE_SECONDS = 600`、`_IDLE_CHECK = 30`、`idle_expired(last, now, idle_seconds)`、`_start_idle_watch()`；`ask()` 成功调 `touch()`。

## 5. 前端架构（`app/web/`）

- `main.js` 入口：`createRegistry().registerFeature("...", FeatureClass)`，再 `installInto(App)` → `new App()` → `registry.mountAll(app)`。`core/registry.js` 的 `applyFeature` 把 `Feature.prototype` 方法混入 `App.prototype`（名义模块化、跨 feature 可互调，漏方法只在运行时炸）。
- `core/`：`dom.js`（`$`）、`constants.js`、`events.js`（事件总线）、`store.js`、`context.js`、`registry.js`（含 `installStats`、`mountAll/unmountAll`）、`lifecycle.js`（`createLifecycle()` 的 `on/cleanup/dispose/size` 与 `LifecycleFeature.unmountFeatures()`）、`selfcheck.js`（启动自检：空元素 id / 悬空 `this.xxx(` / 0 方法特性）。
- `features/`：`bindings/`（按域 DOM 绑定：`view manuscript welcome batch project settings lexicon-ui documents review search shortcuts`）、`documents/`、`lexicon/`、`manuscript/`、`outline/`、`project/`、`settings/`、`status/`、`writing/`；`shell/` 放 `app.js` 与聚合器 `bindings.js`。`bindings.js` 只按序调用各 `bindXxx()`。
- `services/http/*`（按域 API 封装）、`services/system/*`（bridge/files/shell）；`editor.js` 独立内核（段号、软换行、波浪线层、配合 minimap、查找、补全浮窗）。
- 编辑器要点：
  - 段号不是行号（空行不编号）；软换行由隐藏 `.editor-probe` 实际 DOM 测量折行数，**不要**用 canvas 估算（行首标点禁则会差几行）。
  - 滚动跟随：段号槽（`.gutter-inner`）、红带层（`#highlight`）、词库层（`#lex-layer`）都用 `transform: translateY(-scrollTop)`，**不要用 `scrollTop`**（`#editor` 有 `45vh` 底部留白，其它层内容短会被钳成 0）。`syncScroll()` 统一处理。
  - 词库/靶点/润色三类标记都在 `#lex-layer`（`.lex` / `.tgt` / `.polish`）。
  - 页面级撤销等状态记在 feature 内；`setAcked()` 会影响 review/strong 判定。

## 6. VLM 档位（可选）

- 三个档位：`hunyuan`（HunyuanOCR 1B Q8_0）、`glm`（GLM-OCR 0.9B Q8_0）、`dots`（dots.ocr 1.7B Q4_K_M）；模型放 `models/vlm/<id>/`，运行时 `runtime/llama/`（llama.cpp b13007），都被 `.gitignore` 忽略。
- 设置页按需下载：ModelScope → hf-mirror 回退，`.part` 保留、Range 断点续传、字节数与 sha256 校验、取消/删除/进度条（`/api/vlm/*`）。
- 推理走本地 `llama-server`（127.0.0.1:8099，同一时刻只跑一个模型；`ensure_server()`，混合 offload `-ngl 0` + mmproj 走 GPU 最快）。
- 输出契约：`lines[].text/box/conf/chars/uncertain`；`conf = exp(mean(token logprob))`；`uncertain` 阈值 `0.6`。
- **禁止润色三道闸**：严格提示词（逐字转写、禁纠错/补标点/合并、看不清 `□`）→ 解码 `temperature 0/top_k 1` → 后置守卫（与 RapidOCR 检测框 DP 对齐得 `align_score`，疑似润色行 `polish_lines` 可在编辑器折叠/标红，设置项 `set-polish` 默认折叠）。VLM 文本**永不自动写进正文/草稿**。
- 评测：12 页 CASIA-HWDB 2.0Test 手写（印刷页本轮未测）见 `docs/VLM-EVAL.md`；hunyuan 6.33% / glm 8.92% / dots 16.33% CER，20–46 秒/页（样本不同不可与 RapidOCR 415 页 10.52% 直接比）。
- 引擎入口：`OcrEngine(tier)` → `load()` / `recognize(path)` 返回 `Page(tier, lines, size, raw, ...)`，VLM 档在 `recognize()` 里走 `vlm.recognize()` 再 `align_ranges` + `alignment_check` + `polish_lines`。
- 文档：`docs/VLM-PLAN.md`（方案）、`docs/VLM-SPIKE.md`（探针）、`docs/VLM-EVAL.md`（评测）。

## 7. 硬规则与约定

- **不自动改稿子**：词库/靶点/润色只提示，改动只有用户点建议、手打替换、应用格式规则三种来源。
- 改 py/js 一律用 `edit`/`write` 工具或 Python UTF-8 读写，**不要**用 PowerShell `Get-Content -Raw` + `Set-Content`（GBK 二次编码会写坏中文，犯过两次）；PowerShell here-string 里 `$(...)` 会被求值。
- 批量改 JS import 别用正则 `\b` 匹配（`$` 不是单词字符会被误删），且 `Path.write_text` 默认会改行尾（LF→CRLF）；脚本自己维护时用 `newline="\n"`。
- `Path.write_text(..., newline="\n")` 参数不能写成字面 `\\n`（会先截断文件）。
- 前端模块级语法错误不触发 `window.onerror`、`node --check` 查不出；要 CDP `Log.enable`/`Network.enable` + reload 捕获。
- 启动自检必须过（空元素、悬空方法引用、0 方法特性），自检数量应随功能变化更新。
- 测试不要碰真实项目；临时脚本用完删除；不要提交 `projects/`、`uploads/`、`models/`、`runtime/`、`settings.json`、`ui_*.png`、`/lexicon/`。
- 用户偏好：界面能自己点就自己点；不确定就问；改完跑测试并报告具体验证结果；commit message 写清改了什么。

## 8. 踩过的坑（速查）

- 丢稿事故曾有四次根因（`28f7a93`）：追加归稿撤销删原稿、清空列表连带删稿、章节点稿仍是 v4 语义、大纲建章走虚拟文本页；后又在第二轮补 5 处加固（`06323ee`）与第三轮 3 处（`76e3037`）。
- `test_v5.py` 的第二个 `AppState()` 曾写坏真实项目 → 已加 `LOCALOCR_PROJECTS` 临时目录 + 守卫；别在测试里用默认目录。
- `.gitignore` 的 `lexicon/` 曾误伤 `app/web/features/lexicon/` → 改成 `/lexicon/`；`_*.py` 曾误伤 `routes/__init__.py` → 末尾加 `!**/__init__.py`。
- 全局 `svg` 样式会命中 `#outline-svg` 导致大纲文字变粗 → 用 `svg:not(#outline-svg)`；`<g> scale()` 会重采样发糊 → 用屏幕坐标重排 + `vector-effect: non-scaling-stroke`。
- 原生 `Goto/` 旧入口已移到 `_legacy/` 并打 zip 归档，**不再使用旧入口**。
- GitHub 推送需要凭据；旧泄露 token（`ghp_Sgs…`）应已撤销。
- 云端 ModelScope 实例实测：pypi/GitHub 基本不通、只有 ModelScope 可下（`docs/VLM-PLAN.md` 记录），后来放弃云端评测，改为本地。

## 9. 待办 / 可继续的方向

- 编辑器：滚动同步已改 `transform`（`db9e7b9`），尚未在真实 WebView2 窗口里人工验证长稿手感。
- VLM 档位已在本地下载好三套模型（`models/vlm`），但 P4 后的真实页面跑档位尚未再做一轮截图验收。
- `docs/ARCHITECTURE.md` 可能落后于 `features/bindings/lexicon-ui.js`、`lifecycle.js` 等最新改动，继续改代码时顺带维护。
- 前端特性仍是原型混入而非真正插件生命周期，若继续重构可沿 `mount/unmount` 深化。
- 仍未做：`server.py` 仍是 3.6k 行上帝对象（路由已拆，`AppState` 没拆）、`registry` 原型混入未改、`window.__app` 仍常驻（调试方便）、`test_v5.py` 未进 CI（要下 OCR 模型）。
