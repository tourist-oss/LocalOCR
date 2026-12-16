"""本机服务的安全与写盘行为测试（纯 ASCII，进程内起服务，不碰真实 projects/）。

覆盖：
- POST 无令牌 / 错令牌 / 跨站 Origin / 非本机 Host 一律 403
- 带正确令牌的 POST 正常
- 内容未变的保存不重写文件（mtime 不变）；内容变了才写
- vlm.idle_expired 纯函数
"""
import json
import os
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

_DATA_DIR = tempfile.mkdtemp(prefix="localocr-safety-")
os.environ["LOCALOCR_PROJECTS"] = str(Path(_DATA_DIR) / "projects")
os.environ["LOCALOCR_UPLOADS"] = str(Path(_DATA_DIR) / "uploads")

import server  # noqa: E402
import vlm  # noqa: E402

PORT = 8844
BASE = f"http://127.0.0.1:{PORT}"
FAILED = []


def check(cond, label):
    print(("ok   " if cond else "FAIL ") + label)
    if not cond:
        FAILED.append(label)


def call(method, path, payload=None, headers=None, token=True):
    body = None
    hdrs = dict(headers or {})
    if token:
        hdrs.setdefault("X-OCR-Token", server.AUTH_TOKEN)
    if payload is not None:
        body = json.dumps(payload).encode("utf-8")
        hdrs.setdefault("Content-Type", "application/json; charset=utf-8")
    req = urllib.request.Request(BASE + path, data=body, headers=hdrs, method=method)
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            raw = resp.read().decode("utf-8")
            return resp.status, (json.loads(raw) if raw else {})
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", "replace")
        try:
            data = json.loads(raw)
        except Exception:
            data = {"raw": raw}
        return exc.code, data


def main():
    state = server.AppState()
    httpd, port = server.start_server(PORT, state)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    time.sleep(0.3)

    # --- 鉴权 ---
    status, _ = call("POST", "/api/project/new", {"name": "safety", "paths": []}, token=False)
    check(status == 403, "POST without token is rejected (403)")
    status, _ = call("POST", "/api/project/new", {"name": "safety", "paths": []},
                     headers={"X-OCR-Token": "wrong"}, token=False)
    check(status == 403, "POST with wrong token is rejected (403)")
    status, _ = call("POST", "/api/project/new", {"name": "safety", "paths": []},
                     headers={"Origin": "https://evil.example"})
    check(status == 403, "cross-site Origin is rejected (403)")
    status, _ = call("POST", "/api/project/new", {"name": "safety", "paths": []},
                     headers={"Host": "evil.example"})
    check(status == 403, "non-loopback Host is rejected (403)")
    status, data = call("POST", "/api/project/new", {"name": "safety", "paths": []})
    check(status == 200 and data.get("ok"), "POST with token is accepted (200)")

    status, _ = call("GET", "/api/state", token=False,
                     headers={"Origin": "https://evil.example"})
    check(status == 403, "cross-site GET is rejected (403)")

    # --- 写盘：内容没变不重写 ---
    status, data = call("POST", "/api/volume/new", {"title": "第一卷"})
    vol = (data.get("volume") or {}).get("id", "")
    status, data = call("POST", "/api/chapter/new", {"vol": vol, "title": "第一章"})
    chap = (data.get("chapter") or {}).get("id", "")
    status, snap = call("GET", "/api/state")
    draft_id = (snap.get("drafts") or [{}])[0].get("id", "")
    check(bool(chap and draft_id), "volume/chapter/draft created")

    text_path = Path(server.PROJECTS_DIR) / state.project_slug / "texts" / f"{draft_id}.txt"
    status, data = call("POST", "/api/draft/save", {"id": draft_id, "text": "第一段。"})
    check(status == 200 and data.get("ok"), "draft save (1st)")
    mtime1 = text_path.stat().st_mtime_ns

    time.sleep(0.05)
    status, data = call("POST", "/api/draft/save", {"id": draft_id, "text": "第一段。"})
    check(status == 200, "draft save (same content)")
    mtime2 = text_path.stat().st_mtime_ns
    check(mtime1 == mtime2, "identical save does not rewrite the file")

    time.sleep(0.05)
    status, data = call("POST", "/api/draft/save", {"id": draft_id, "text": "第二段。"})
    check(status == 200, "draft save (changed content)")
    mtime3 = text_path.stat().st_mtime_ns
    check(mtime3 != mtime2, "changed save rewrites the file")
    check(text_path.read_text(encoding="utf-8") == "第二段。", "file content is the new text")
    leftovers = [p.name for p in text_path.parent.iterdir() if p.name.endswith(".tmp")]
    check(not leftovers, "no .tmp leftovers after atomic writes")

    # --- 空闲阈值纯函数 ---
    check(not vlm.idle_expired(1000.0, 1000.0 + 599.0), "idle 599s -> not yet")
    check(vlm.idle_expired(1000.0, 1000.0 + 600.0), "idle 600s -> expired")
    check(vlm.idle_expired(1000.0, 1000.0 + 601.0), "idle 601s -> expired")
    check(not vlm.idle_expired(0.0, 99999.0), "last=0 (never used) never expires")

    if FAILED:
        print(f"SAFETY FAILED: {len(FAILED)} -> {FAILED}")
        return 1
    print("SAFETY OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
