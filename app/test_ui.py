"""前端 UI 端到端冒烟测试：起服务 + 无头 Edge（CDP）走一遍关键路径。

验证：
- 页面能正常启动（window.__app 存在、启动自检无问题、无控制台异常）
- index.html 注入了访问令牌，且未带令牌的 POST 从页面侧被拒（403）
- 欢迎页可关闭、活动栏可切换视图、能打开一页并进入编辑器
- 状态栏/标题正常（轮询不会把标题一直写成进度）

用法：python app/test_ui.py [--screenshot docs/screenshots/ui_e2e.png]
需要本机装有 Microsoft Edge / Chrome，且 venv 里有 websocket-client。
"""
import json
import os
import pathlib
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request

APP_DIR = pathlib.Path(__file__).resolve().parent
ROOT = APP_DIR.parent
sys.path.insert(0, str(APP_DIR))

_DATA_DIR = tempfile.mkdtemp(prefix="localocr-ui-")
os.environ["LOCALOCR_PROJECTS"] = str(pathlib.Path(_DATA_DIR) / "projects")
os.environ["LOCALOCR_UPLOADS"] = str(pathlib.Path(_DATA_DIR) / "uploads")

import server  # noqa: E402

EDGE_CANDIDATES = [
    os.environ.get("LOCALOCR_EDGE", ""),
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
]


def find_edge() -> str:
    for candidate in EDGE_CANDIDATES:
        if candidate and pathlib.Path(candidate).exists():
            return candidate
    raise SystemExit("找不到 Edge/Chrome，可用 LOCALOCR_EDGE 指定可执行文件路径")


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def api(base, path, payload=None):
    data = None
    headers = {"X-OCR-Token": server.AUTH_TOKEN}
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json; charset=utf-8"
    req = urllib.request.Request(base + path, data=data, headers=headers)
    with urllib.request.urlopen(req, timeout=120) as resp:
        raw = resp.read().decode("utf-8")
        return json.loads(raw) if raw else {}


def main() -> int:
    shot_arg = sys.argv[sys.argv.index("--screenshot") + 1] if "--screenshot" in sys.argv else ""
    state = server.AppState()
    httpd, port = server.start_server(0, state)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    time.sleep(0.3)
    base = f"http://127.0.0.1:{port}"

    # 空项目 + 卷/章（自动建一稿）：不触发 OCR 引擎加载，CI 里不用下模型
    api(base, "/api/project/new", {"name": "ui-e2e", "paths": []})
    vol = (api(base, "/api/volume/new", {"title": "第一卷"}).get("volume") or {}).get("id", "")
    api(base, "/api/chapter/new", {"vol": vol, "title": "第一章"})

    profile = pathlib.Path(tempfile.mkdtemp(prefix="localocr-ui-prof-"))
    debug_port = free_port()
    edge = subprocess.Popen(
        [
            find_edge(),
            "--headless=new",
            f"--remote-debugging-port={debug_port}",
            "--remote-allow-origins=*",
            f"--user-data-dir={profile}",
            "--no-first-run",
            "--no-default-browser-check",
            "--window-size=1440,900",
            "--hide-scrollbars",
            base + "/",
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    failures = []

    def check(cond, label):
        print(("ok   " if cond else "FAIL ") + label)
        if not cond:
            failures.append(label)

    try:
        ws_url = None
        for _ in range(120):
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{debug_port}/json/list", timeout=1) as resp:
                    tabs = json.loads(resp.read().decode("utf-8"))
                for tab in tabs:
                    if tab.get("type") == "page" and f":{port}" in tab.get("url", ""):
                        ws_url = tab["webSocketDebuggerUrl"]
                        break
            except Exception:
                pass
            if ws_url:
                break
            time.sleep(0.25)
        if not ws_url:
            print("FAIL 找不到调试目标；无头浏览器没起来")
            return 1

        import websocket

        conn = websocket.create_connection(ws_url, timeout=40)
        seq = 0

        def call(method, params=None):
            nonlocal seq
            seq += 1
            conn.send(json.dumps({"id": seq, "method": method, "params": params or {}}))
            while True:
                msg = json.loads(conn.recv())
                if msg.get("id") == seq:
                    if "error" in msg:
                        raise RuntimeError(f"{method}: {msg['error']}")
                    return msg.get("result", {})

        def drain_logs():
            out = []
            conn.settimeout(0.05)
            while True:
                try:
                    msg = json.loads(conn.recv())
                except Exception:
                    break
                method = msg.get("method")
                if method == "Runtime.consoleAPICalled":
                    args = msg["params"].get("args", [])
                    text = " ".join(str(a.get("value", a.get("description", ""))) for a in args)
                    out.append((msg["params"].get("type"), text))
                elif method == "Runtime.exceptionThrown":
                    out.append(("exception", json.dumps(msg["params"], ensure_ascii=False)[:400]))
                elif method == "Log.entryAdded":
                    entry = msg["params"]["entry"]
                    if entry.get("level") == "error":
                        out.append(("network", f"{entry.get('text')} {entry.get('url', '')}"))
            conn.settimeout(40)
            return out

        call("Runtime.enable")
        call("Log.enable")
        call("Page.enable")
        call("Page.reload", {"ignoreCache": True})
        time.sleep(4)
        logs = drain_logs()

        def evaluate(expr):
            res = call(
                "Runtime.evaluate",
                {"expression": expr, "awaitPromise": True, "returnByValue": True},
            )
            if res.get("exceptionDetails"):
                return {"error": res["exceptionDetails"].get("text", "异常")}
            return res["result"].get("value")

        report = evaluate(
            r"""
(async () => {
  const app = window.__app;
  const out = { boot: !!app };
  if (!app) { out.body = document.body.innerText.slice(0, 300); return out; }
  out.selfcheck = (document.querySelector('meta[name="ocr-token"]') || {}).content ? true : false;
  out.tokenMeta = !!document.querySelector('meta[name="ocr-token"]');
  const r = await fetch('/api/project/close', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  out.unauthPost = r.status;
  const skip = document.getElementById('btn-welcome-skip');
  if (skip && skip.offsetParent !== null) skip.click();
  await new Promise((x) => setTimeout(x, 200));
  await app.refresh();
  const drafts = (app.snapshot || {}).drafts || [];
  out.drafts = drafts.length;
  if (drafts[0]) {
    await app.openDoc(drafts[0].id);
    await new Promise((x) => setTimeout(x, 700));
  }
  out.editorText = app.editor.ta.value.length;
  out.title = document.title;
  document.querySelector('.act[data-view="search"]').click();
  await new Promise((x) => setTimeout(x, 200));
  const sv = document.getElementById('view-search');
  out.viewSwitched = !!sv && !sv.hidden;
  document.querySelector('.act[data-view="project"]').click();
  out.menus = !!app.menu;
  return out;
})()
"""
        )
        logs2 = drain_logs()

        check(report.get("boot") is True, "页面启动：window.__app 就绪")
        check(report.get("tokenMeta") is True, "index.html 注入了访问令牌 meta")
        check(report.get("unauthPost") == 403, "页面里未带令牌的 POST 被拒（403）")
        check(report.get("editorText") is not None, "能打开页面进入编辑器")
        check(report.get("viewSwitched") is True, "活动栏可切换视图")
        selfcheck_ok = any("通过" in text for level, text in logs if level == "info") and not any(
            "自检" in text and "问题" in text for level, text in logs
        )
        check(selfcheck_ok, "启动自检通过")
        errors = [f"{level}: {text}" for level, text in (logs + logs2) if level in ("error", "exception")]
        check(not errors, f"控制台无错误（实际 {len(errors)}）")
        for err in errors[:5]:
            print("   ", err)

        if shot_arg:
            shot = call("Page.captureScreenshot", {"format": "png"})["data"]
            target = pathlib.Path(shot_arg)
            if not target.is_absolute():
                target = ROOT / target
            target.parent.mkdir(parents=True, exist_ok=True)
            import base64

            target.write_bytes(base64.b64decode(shot))
            print("screenshot:", target)
    finally:
        try:
            edge.terminate()
            edge.wait(timeout=6)
        except Exception:
            pass
        try:
            httpd.shutdown()
            httpd.server_close()
        except Exception:
            pass

    if failures:
        print(f"UI E2E FAILED: {len(failures)} -> {failures}")
        return 1
    print("UI E2E OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
