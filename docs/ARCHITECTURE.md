# 架构与开发指南（重构后）

本文档描述 `refactor/modular-frontend` 之后的代码组织方式。目标是把原来 6500 行的
`app/web/app.js` 拆成「一个功能一个文件」，并让前后端都具备可扩展的注册点，方便后续
加功能和做插件。

## 1. 启动链路

```
index.html
  └─ /web/main.js
       ├─ core/registry.js      注册并安装功能模块
       ├─ shell/app.js          App 核心（只保留 constructor + init）
       ├─ features/*, ui/*      功能方法（安装到 App.prototype）
       └─ services/index.js     前端 API 层
```

`main.js` 做三件事：

1. `createRegistry()`，把所有 feature 注册进去；
2. `registry.installInto(App)`，把各 feature 的方法安装到 `App.prototype`；
3. `new App()`，挂上 `api / bus / store / ctx`，最后 `app.init()`。

> 当前采用「特性混入」：每个 feature 是一个类，方法通过
> `Object.getOwnPropertyNames(Feature.prototype)` 复制到 `App.prototype`。
> 因此功能方法内部仍然可以用 `this.xxx()`，行为与拆分前完全一致。

## 2. 前端目录

```
app/web/
├─ main.js                  入口与装配
├─ core/
│  ├─ dom.js                $ / requireEls
│  ├─ constants.js          MERGE_TAB_ID / OUTLINE_TAB_ID / LEAF_COLORS / STATUS_LABEL
│  ├─ events.js             createBus（事件总线）
│  ├─ store.js              createStore（共享状态）
│  ├─ registry.js           applyFeature / createRegistry / installStats / mountAll
│  ├─ lifecycle.js          createLifecycle（监听登记与一次性摘除）
│  ├─ selfcheck.js          runSelfCheck（启动自检）
│  └─ context.js            createContext（给插件的受控入口）
├─ services/
│  ├─ http/                 后端业务接口，按域拆
│  │  ├─ client.js          request / postJSON / getJSON
│  │  ├─ manuscript.js  projects.js  drafts.js  outline.js
│  │  └─ lexicon.js  assets.js  settings.js
│  ├─ system/               与系统/桌面壳打交道
│  │  ├─ bridge.js          hasBridge / whenBridgeReady
│  │  ├─ files.js           pick* / readTextFile / saveTextFile / uploadDialog
│  │  └─ shell.js           openPath / openImageViewer
│  └─ index.js              统一出口 + 兼容的 `api` 扁平对象
├─ components/              可复用组件（仍在根目录）
│  editor.js  tabs.js  sidebar.js  command.js  menu.js
├─ ui/
│  ├─ toast.js              提示
│  └─ view.js               视图切换 / 分屏 / 分隔条
├─ features/                一个功能一个文件
│  ├─ onboarding.js  welcome.js  search.js  commands.js
│  ├─ settings/{index,recent,rules,config-io}.js
│  ├─ status/poll.js
│  ├─ manuscript/{index,actions}.js
│  ├─ outline/index.js
│  ├─ documents/{index,tools,batch,review-nav}.js
│  ├─ lexicon/{index,format,review}.js
│  ├─ writing/index.js
│  ├─ project/{index,merge}.js
│  └─ bindings/             事件绑定按域拆（每个文件一个 bindXxx 方法组）
│     ├─ view.js            bindActivityBar / bindSplitters / bindWindowResize
│     ├─ manuscript.js      bindDocToolbar / bindDropFiles
│     ├─ welcome.js         bindWelcome
│     ├─ batch.js           bindBatchBar
│     ├─ project.js         bindProjectPanel / bindMergePanel
│     ├─ settings.js        bindSettingsPanel
│     ├─ lexicon-ui.js      bindLexiconUi（词库开关 / 管理 / 专名 / 格式 / 撤销）
│     ├─ documents.js       bindImagePane / bindContextMenus / bindOutputPanel
│     ├─ review.js          bindReviewBar
│     ├─ search.js          bindFindBar
│     └─ shortcuts.js       bindShortcuts
└─ shell/
   ├─ app.js                App 核心
   └─ bindings.js           聚合器：mount() 按原顺序调用 17 个 bindXxx()，unmount() 一次摘干净
```

启动自检（`core/selfcheck.js`）在 `app.init()` 之后跑一遍，把三类问题直接打到控制台：

- `el.xxx` 为 null —— `index.html` 缺 id；
- 原型方法体里 `this.foo(...)` 却没有 `foo` —— 拆分/迁移漏方法（新分支曾漏了 12 个）；
- 某特性安装了 0 个方法 —— 文件没提交或导出改名。

导入约定：

- 功能文件只从 `core/`、`services/`、`config.js` 取依赖；
- 不要互相 import 其他 feature，跨功能调用先走 `this.xxx()`，后续再迁到事件；
- 不要直接 `document.getElementById`，用 `core/dom.js` 的 `$`。

生命周期（`core/lifecycle.js`）：

- 特性若定义了 `mount()`，`registry.mountAll(app)` 会在 `app.init()` 之前调用它；
- 监听一律用 `this.on(target, type, handler)` 登记，`ResizeObserver` 之类用 `this.cleanup(fn)` 登记；
- `this.unmountFeatures()` 先调每个特性的 `unmount()`，再 `lifecycle.dispose()` 倒序摘除全部监听；
- 卸载后监听数归零、界面无响应；再次 `registry.mountAll(app)` 可原样恢复（e2e 里有这条循环断言）。

## 3. 新增一个功能（前端）

以「导出统计」为例：

1. 新建 `app/web/features/export-stats.js`：

```js
import { $ } from "../core/dom.js";
import { api } from "../services/index.js";

export class ExportStatsFeature {
  async showExportStats() {
    const data = await api.state();
    $("#status").textContent = `共 ${data.pages.length} 页`;
  }
}
```

2. 在 `main.js` 注册：

```js
import { ExportStatsFeature } from "./features/export-stats.js";
// ...
registry.registerFeature("export-stats", ExportStatsFeature);
```

3. 如果需要按钮/快捷键，在 `shell/bindings.js` 的 `bind()` 里加一行：

```js
$("btn-export-stats").addEventListener("click", () => this.showExportStats());
```

> 说明：目前 DOM 绑定集中在 `shell/bindings.js`。功能方法本身放在 feature 文件里，
> 绑定入口暂时统一在 bindings，后续会随事件总线迁到各功能自己的 `mount()`。

## 4. 前端服务层规则

- **新增后端接口**：加到 `services/http/<域>.js`，用 `postJSON/getJSON`；
- **新增文件/系统能力**：加到 `services/system/files.js` 或 `shell.js`；
- 业务代码只 `import { api, ... } from "./services/index.js"`；
- 不要在前端业务里直接写 `fetch("/api/...")`（上传除外，已封装在 `manuscript.js`）。

这样以后换内核（WebView2 固定版 / QtWebEngine）只改 `services/system/`，
换后端协议只改 `services/http/client.js`。

## 5. 后端路由

`app/server.py` 只保留 HTTP 基座、静态文件、Handler 与工具函数。所有 `/api/*`
路由在 `app/routes/` 下按域注册：

```python
# app/routes/hello.py
from routes import route
from server import *  # noqa: F401,F403

@route("GET", "/api/hello")
def _get_api_hello(h):
    h.send_json({"ok": True})
```

然后在 `server.py` 末尾的导入清单里加一行：

```python
import routes.hello  # noqa: E402,F401
```

Handler 提供给路由函数的常用能力：

| 方法 | 用途 |
| --- | --- |
| `h.body_json()` | 读取并解析 JSON 请求体 |
| `h.send_json(obj)` | 返回 JSON |
| `h.error(message, code)` | 返回错误 |
| `h.query(name, default)` | 读 query 参数 |
| `h.state` | 应用状态（项目、页、稿等） |

特殊路由（`/`、`/web/`、`/window/image`）仍留在 `do_GET` 里，不进路由表。

**访问控制**：服务只绑定 `127.0.0.1`，每次启动生成 `AUTH_TOKEN`（写进 `index.html` 的
`meta[name="ocr-token"]`），所有 POST 必须带 `X-OCR-Token` 头（`sendBeacon` 走查询参数
`?token=`）；GET/POST 都校验 `Host` 在本机白名单内、带 `Origin` 时必须与 Host 同源。
浏览器扩展或本机别的程序拿不到令牌就调不了 `/api/*`。

### OCR 引擎与 VLM 档位

`app/ocr_core.py` 的 `TIERS` 同时包含 RapidOCR 档（`tiny/small/medium/hand`）与
VLM 档（`VLM_TIERS = ("hunyuan", "glm", "dots")`）。选择机制只有一处：

- `OcrEngine.load()` 遇到 VLM 档直接 `return`（不加载 onnxruntime 模型）；
- `OcrEngine.recognize()` 把参数转交给 `app/vlm.py` 的 `recognize()`，
  并且是**函数内局部 import**，这样没装 llama.cpp 时服务仍能起来。
- 因此上层（`AppState.start`、批次、精修、重识别）完全不用改，只要档位名合法。

`app/vlm.py` 负责四件事：

| 关注点 | 实现 |
| --- | --- |
| 模型清单 | `MODELS` 表：文件名、quant、大小、许可、默认置信度阈值 `uncertain_p`、行级阈值 `line_low`；`files` 里固定每份权重的 `repo/file/bytes/sha256` |
| 进程托管 | `ensure_server(model_id)` 起 `llama-server`（`--jinja`、`-ngl 0`、`-b 2048 -ub 1024`），同模型复用，300 s 健康检查，日志 `logs/vlm-<id>.log`；`atexit` 收尾 |
| 按需下载 | `start_download/cancel_download/delete_model`：后台线程，先 ModelScope 后 hf-mirror，写 `<name>.part`，大小与清单一致才改名；状态 `idle/running/done/error/cancelled` 供前端轮询 |
| 逐 token 置信度 | `/v1/chat/completions` 带 `logprobs + top_logprobs=3`，把 token 概率摊到字符上；一个 token 多字则同分 |
| 框 | 模型不给框（llama.cpp 下拿不到 grounding），用 `small` 档 RapidOCR 的 det 框 + DP 对齐：最小化 `log((该行字数+1)/(所覆盖框字数之和+1))²` |

`Line` 多了 `chars`（`[{"c","p"}]`）与 `uncertain`（低置信字符下标），
`Line.to_dict()` 只在 `chars` 非空时输出这两个键，所以旧数据与旧前端不受影响。

路由：`GET /api/vlm/models`（就绪状态、缺哪个文件、下载进度、默认阈值）、
`POST /api/vlm/download|cancel|delete|stop`。模型权重不进仓库（`.gitignore` 有 `models/`），
软件本身不附带任何权重。

**约束**：VLM 的输出永远只是「识别副本」，不会自动写进正文或草稿；是否采用由人决定。

**空闲回收**：`_server` 记录最后一次请求时间 `last`，后台 `vlm-idle` 线程每 30 s 检查一次，
超过 `IDLE_SECONDS = 600` 秒没有请求就停掉 `llama-server`（释放显存），下次用再按需拉起。
判定函数 `idle_expired(last, now, idle_seconds)` 是纯函数，可单测。

## 6. 插件基础

### 前端

`core/registry.js` 已提供注册点：

```js
registry.registerFeature("my-feature", MyFeature);
registry.registerCommand({ id: "my.cmd", title: "我的命令", run: () => {} });
registry.registerView({ id: "my.view", title: "我的视图" });
```

插件拿到的入口是 `app.ctx`（`core/context.js`），而不是全局 `window`。

### 后端

`server.py` 启动时会扫描 `plugins/<id>/backend.py` 并加载：

```python
# plugins/demo/backend.py
from routes import route

@route("GET", "/api/demo/ping")
def ping(h):
    h.send_json({"pong": True})
```

插件不修改 `server.py`，只需要放在 `plugins/` 下。

## 7. 浏览器内核

`app/kernel.py` 负责解析内核，优先级：

1. `LOCALOCR_WEBVIEW2_DIR` 指定的目录；
2. `<项目根>/runtime/webview2/`（随包分发的 WebView2 Fixed Version）；
3. 系统 WebView2 / Edge / 默认浏览器（回退）。

```bash
python app/launcher.py --doctor             # 查看解析结果
python app/launcher.py --kernel bundled     # 强制随包内核（缺运行时会报错）
python app/launcher.py --kernel system      # 强制系统内核
```

`image_window.py` 复用同一个 `kernel.configure()`。

## 8. 验证

最低限度每次改完跑：

```bash
# 1. Python 编译
python3 -m py_compile app/server.py app/routes/*.py app/kernel.py app/launcher.py app/image_window.py

# 2. JS 语法（Node）
for f in $(find app/web -name '*.js'); do node --input-type=module --check < "$f" || exit 1; done

# 3. 服务冒烟
python3 app/launcher.py --no-window --port 8799
curl -s http://127.0.0.1:8799/api/state | head -c 200
```

自动化测试（Windows，`venv` 里跑）：

```powershell
.\venv\Scripts\python app\test_format.py
.\venv\Scripts\python app\test_safety.py
.\venv\Scripts\python app\test_vlm.py
.\venv\Scripts\python app\test_ui.py --screenshot docs/screenshots/ui_e2e.png
.\venv\Scripts\python app\test_v5.py
```

`test_safety.py` 覆盖令牌/Origin/Host 拒绝、只写变更文件（同内容保存 mtime 不变）、
原子替换无 `.tmp` 残留、VLM 空闲过期；`test_ui.py` 用系统 Edge 无头 + CDP 跑前端冒烟
（并验证启动自检与控制台零错误）。CI 见 `.github/workflows/ci.yml`。

手工回归清单：导入图片 → 识别 → 编辑 → 保存 → 导出 → 重开项目 → 大纲绑定
→ 词库校对 → 逐条校对 → 拼接。

## 9. 当前状态与后续

已完成：

- `app.js` / `api.js` 删除，功能拆分到 25 个文件，297 个方法零丢失；
- 后端 104 个 `/api/*` 分支迁入路由表；
- 插件前后端注册点、内核解析就绪。

后续建议按顺序：

1. 把 `core/store.js` 与 `core/events.js` 真正接入：先迁移状态栏与轮询，
   再让功能通过事件通信，最终去掉「混入」；
2. 把 `shell/bindings.js` 的监听拆到各 feature 的 `mount()/unmount()`；
3. 将 WebView2 固定版运行时放入 `runtime/webview2/` 并做 Windows 实测；
4. 如需跨平台自主内核，再评估 QtWebEngine 外壳迁移。

注意：当前 `app.bus / app.store` 是在 `new App()` 之后挂上的，所以 `bind()` 里
暂时不要依赖它们；跨功能调用仍走 `this.xxx()`。
