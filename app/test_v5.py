"""v5 后端 e2e：稿链 / 手稿域 / 归稿 / 导出构建器。纯 ASCII，进程内起服务。"""
import json
import shutil
import tempfile
import os
import sys
import threading
import time
import urllib.error
import urllib.request
import faulthandler, sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

# 关键：把数据目录挪到临时位置再 import server。
# 否则 e2e 里的「当前项目」会落在真实 projects\ 上，一次误操作就把稿子删了。
_DATA_DIR = tempfile.mkdtemp(prefix="localocr-test-")
os.environ["LOCALOCR_PROJECTS"] = str(Path(_DATA_DIR) / "projects")
os.environ["LOCALOCR_UPLOADS"] = str(Path(_DATA_DIR) / "uploads")

import server  # noqa: E402

PORT = 8833
BASE = f"http://127.0.0.1:{PORT}"
ROOT = Path(__file__).parent.parent
FAILED = []


def request(method, path, payload=None):
    data = None
    headers = {"X-OCR-Token": server.AUTH_TOKEN}
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json; charset=utf-8"
    req = urllib.request.Request(BASE + path, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            body = resp.read().decode("utf-8")
            return resp.status, json.loads(body) if body else {}
    except TimeoutError:
        faulthandler.dump_traceback(file=sys.stderr)
        raise
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8")
        try:
            return exc.code, json.loads(body)
        except json.JSONDecodeError:
            return exc.code, {"raw": body}


def check(cond, label):
    if cond:
        print(f"ok   {label}")
    else:
        print(f"FAIL {label}")
        FAILED.append(label)


FIXTURE = Path(tempfile.gettempdir()) / "localocr_v5_sample.png"


def ensure_image() -> str:
    """测试用样张：不存在就现画一张，避免依赖仓库里的 test.png。"""
    if FIXTURE.exists():
        return str(FIXTURE)
    from PIL import Image, ImageDraw, ImageFont

    image = Image.new("RGB", (900, 260), "white")
    draw = ImageDraw.Draw(image)
    FONT_CANDIDATES = [
        "C:/Windows/Fonts/msyh.ttc",
        "C:/Windows/Fonts/simhei.ttf",
        "C:/Windows/Fonts/arial.ttf",
    ]
    font = None
    for candidate in FONT_CANDIDATES:
        try:
            font = ImageFont.truetype(candidate, 44)
            break
        except Exception:
            continue
    if font is None:
        font = ImageFont.load_default()
    draw.text((30, 35), "本地OCR测试：中文识别 2026年", fill="black", font=font)
    draw.text((30, 130), "DeepSeek Harness / RapidOCR", fill="black", font=font)
    image.save(FIXTURE)
    return str(FIXTURE)


def main():
    print("DATA ROOT:", server.PROJECTS_DIR)
    for stale in Path(server.PROJECTS_DIR).glob("v5-e2e*"):
        shutil.rmtree(stale, ignore_errors=True)
    state = server.AppState()
    httpd, port = server.start_server(PORT, state)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    time.sleep(0.4)

    img = ensure_image()
    status, data = request("POST", "/api/project/new", {"name": "v5-e2e", "paths": [img]})
    check(status == 200 and data.get("ok"), "new project")
    slug = (data.get("project") or {}).get("slug", "")

    status, data = request("POST", "/api/volume/new", {"title": "第一卷"})
    check(status == 200, "new volume")
    vol = (data.get("volume") or {}).get("id", "")

    status, data = request("POST", "/api/chapter/new", {"vol": vol, "title": "第一章"})
    check(status == 200, "new chapter")
    chap = (data.get("chapter") or {}).get("id", "")
    check(bool((data.get("chapter") or {}).get("currentDraftId")), "chapter has a draft")

    status, snap = request("GET", "/api/state")
    check(len(snap.get("drafts") or []) == 1, "one draft in tree")
    check(len(snap.get("batches") or []) == 1, "one manuscript batch")
    draft_id = snap["drafts"][0]["id"]

    status, data = request("POST", "/api/draft/save", {"id": draft_id, "text": "第一段。"})
    check(status == 200 and data.get("ok"), "save draft text")
    status, data = request("GET", f"/api/draft?id={draft_id}")
    check(data.get("text") == "第一段。", "draft text roundtrip")

    status, data = request("POST", "/api/draft/duplicate", {"id": draft_id})
    second = (data.get("draft") or {}).get("id", "")
    check(status == 200 and second and second != draft_id, "duplicate draft")
    check((data.get("draft") or {}).get("revision") == 2, "revision increments")

    status, data = request("POST", "/api/draft/final", {"id": second})
    check(status == 200 and data.get("ok"), "set final draft")
    status, snap = request("GET", "/api/state")
    finals = [d for d in snap["drafts"] if d["status"] == "final"]
    check(len(finals) == 1 and finals[0]["id"] == second, "only one final per chapter")
    # 定稿要有正文，导出才会选它
    request("POST", "/api/draft/save", {"id": second, "text": "第一段（定稿）。"})

    # 手稿：识别一页再归稿
    status, data = request("POST", "/api/start", {"tier": "small", "ids": [snap["pages"][0]["id"]]})
    check(status == 200 and data.get("ok"), "recognize one page")
    for _ in range(120):
        time.sleep(0.5)
        _, snap = request("GET", "/api/state")
        if not snap.get("running"):
            break
    page_id = snap["pages"][0]["id"]
    check(snap["pages"][0]["status"] == "done", "page recognized")

    status, data = request("POST", "/api/draft/import", {"ids": [page_id], "chap": chap, "mode": "each"})
    check(status == 200 and data.get("ok"), "import page into chapter")
    check(len(data.get("drafts") or []) == 1, "created one draft from page")

    status, snap = request("GET", "/api/state")
    check(snap["pages"][0]["hand_status"] == "transferred", "page marked transferred")

    status, data = request("POST", "/api/draft/import", {"ids": [page_id], "chap": chap, "mode": "each"})
    check(status == 400 and "已归入" in (data.get("error") or ""), "duplicate transfer blocked")

    status, data = request("POST", "/api/export/build", {"scope": "chapter", "ids": [chap], "merge": True, "dir": str(ROOT / "exports" / "v5-e2e")})
    check(status == 200 and data.get("ok"), "export build by chapter")
    check(len(data.get("files") or []) == 1, "chapter export picks one draft (final)")
    check(not data.get("merged"), "single draft skips merged file")

    status, data = request("POST", "/api/chapter/new", {"vol": vol, "title": "第二章"})
    second_chap = (data.get("chapter") or {}).get("id", "")
    status, snap = request("GET", "/api/state")
    second_draft = next((d["id"] for d in snap["drafts"] if d["chapterId"] == second_chap), "")
    request("POST", "/api/draft/save", {"id": second_draft, "text": "另一章。"})
    status, data = request("POST", "/api/export/build", {"scope": "all", "merge": True, "dir": str(ROOT / "exports" / "v5-e2e")})
    check(status == 200 and bool(data.get("merged")), "merge across chapters")

    status, data = request("POST", "/api/chapter/delete", {"id": second_chap, "force": True})
    check(status == 200, "clean second chapter")

    status, data = request("POST", "/api/chapter/delete", {"id": chap})
    check(status == 400 and "还有" in (data.get("error") or ""), "delete chapter guarded")
    status, data = request("POST", "/api/chapter/delete", {"id": chap, "force": True})
    check(status == 200 and data.get("ok"), "delete chapter with force")
    status, snap = request("GET", "/api/state")
    check(snap["drafts"] == [], "drafts removed with chapter")

    texts = sorted(
        p.name for p in (Path(server.PROJECTS_DIR) / slug / "texts").glob("d*.txt")
    )
    check(texts == [], "draft texts cleaned up")

    httpd.shutdown()
    shutil.rmtree(Path(server.PROJECTS_DIR) / slug, ignore_errors=True)
    shutil.rmtree(ROOT / "exports" / "v5-e2e", ignore_errors=True)

    # ------------------------------------------------------------ 大纲（P3）
    # 用一台干净的服务测大纲，避免与前文的章节/稿状态互相影响
    from server import AppState, start_server
    o_state = AppState()
    # 大纲/卷章这套接口都作用「当前项目」，所以先建一个临时项目隔离，
    # 不能依赖「没有项目」的状态（那样测不出真实行为，也容易被别的实例写脏）
    o_state.new_project("v5-e2e-outline")
    o_httpd, o_port = start_server(0, o_state)
    o_base = f"http://127.0.0.1:{o_port}"
    threading.Thread(target=o_httpd.serve_forever, daemon=True).start()

    def oreq(method, path, payload=None):
        data = None
        headers = {"X-OCR-Token": server.AUTH_TOKEN}
        if payload is not None:
            data = json.dumps(payload).encode("utf-8")
            headers["Content-Type"] = "application/json; charset=utf-8"
        r = urllib.request.Request(o_base + path, data=data, headers=headers, method=method)
        with urllib.request.urlopen(r, timeout=20) as resp:
            body = resp.read().decode("utf-8")
            return json.loads(body) if body else {}

    tree = oreq("GET", "/api/outline")["outline"]
    check(isinstance(tree, dict) and tree.get("nodes") == [], "outline starts empty")

    root = oreq("POST", "/api/outline/add", {"parent": "", "title": "第一卷"})["outline"]["nodes"][-1]
    check(root["title"] == "第一卷", "outline add root")

    kid = oreq("POST", "/api/outline/add", {"parent": root["id"], "title": "开场"})["outline"]["nodes"][-1]["children"][-1]
    check(kid["title"] == "开场", "outline add child")

    r = oreq("POST", "/api/outline/rename", {"id": kid["id"], "title": "开场改"})
    check(r["outline"]["nodes"][-1]["children"][-1]["title"] == "开场改", "outline rename")

    second = oreq("POST", "/api/outline/add", {"parent": "", "title": "第二卷"})["outline"]["nodes"][-1]
    r = oreq("POST", "/api/outline/move", {"id": second["id"], "parent": root["id"], "index": 0})
    check(r["outline"]["nodes"][0]["children"][0]["title"] == "第二卷", "outline move into parent")

    r = oreq("POST", "/api/outline/collapse", {"id": root["id"], "collapsed": True})
    check(r["outline"]["nodes"][0]["collapsed"] is True, "outline collapse")

    r = oreq("POST", "/api/outline/block", {"id": root["id"], "text": "这一卷讲雨夜"})
    check(r["outline"]["nodes"][0]["blocks"][0]["text"] == "这一卷讲雨夜", "outline block")

    r = oreq("POST", "/api/outline/delete", {"id": root["id"]})
    check(all(n["title"] != "第一卷" for n in r["outline"]["nodes"]), "outline delete")

    # ------------------------------------------------------------ 绑定（P4）
    chaps = oreq("GET", "/api/state")["structure"]["chapters"]
    st = oreq("POST", "/api/volume/new", {"title": "卷A"})
    ovol = (st.get("volume") or {}).get("id", "")
    if not chaps:
        ch = oreq("POST", "/api/chapter/new", {"vol": ovol, "title": "章A"}).get("chapter") or {}
        oreq("GET", "/api/state")
        chaps = oreq("GET", "/api/state")["structure"]["chapters"]
    ochap = chaps[0]["id"]

    n1 = oreq("POST", "/api/outline/add", {"parent": "", "title": "绑定节点"})["outline"]["nodes"][-1]
    r = oreq("POST", "/api/outline/bind", {"node": n1["id"], "chap": ochap})
    check(r.get("ok") is True, "outline bind")
    check(len(r["outline"]["bindings"]) == 1, "bindings recorded")

    r = oreq("POST", "/api/outline/bind", {"node": n1["id"], "chap": ochap})
    check(r.get("ok") is True and len(r["outline"]["bindings"]) == 1, "bind is idempotent")

    status, _ = (200, None)
    try:
        oreq("POST", "/api/outline/bind", {"node": "nope", "chap": ochap})
        check(False, "bind unknown node should fail")
    except urllib.error.HTTPError as exc:
        check(exc.code == 400, "bind unknown node rejected")

    r = oreq("POST", "/api/outline/unbind", {"node": n1["id"], "chap": ochap})
    check(len(r["outline"]["bindings"]) == 0, "outline unbind")

    oreq("POST", "/api/outline/bind", {"node": n1["id"], "chap": ochap})
    r = oreq("POST", "/api/outline/delete", {"id": n1["id"]})
    check(len([b for b in r["outline"]["bindings"] if b["node"] == n1["id"]]) == 0, "delete node drops bindings")

    n2 = oreq("POST", "/api/outline/add", {"parent": "", "title": "另一节点"})["outline"]["nodes"][-1]
    oreq("POST", "/api/outline/bind", {"node": n2["id"], "chap": ochap})
    r = oreq("POST", "/api/chapter/delete", {"id": ochap, "force": True})
    check(r.get("ok") is True, "delete chapter with bindings")
    bindings = oreq("GET", "/api/outline")["outline"]["bindings"]
    check(all(b["chap"] != ochap for b in bindings), "delete chapter drops bindings")

    r = oreq("POST", "/api/outline/reset", {})
    check(r["outline"]["nodes"] == [], "outline reset")

    # ---- 纠错规则：成对引号 / 破折号 / 推荐规则 ----
    presets = oreq("GET", "/api/rules/presets")["presets"]
    check(len(presets) >= 3, "rule presets available")
    quote = next(p for p in presets if p["id"] == "quote-pair")
    dash = next(p for p in presets if p["id"] == "dash")
    check(quote["pair"] is True and quote["replacement2"] == "”", "quote preset is paired")

    saved = oreq("POST", "/api/rules", {"rules": [quote, dash]})["rules"]
    check(len(saved) == 2, "rules saved")
    check(saved[0]["name"] == quote["name"], "rule name kept")
    check(saved[0]["pair"] is True and saved[0]["replacement2"] == "”", "pair fields kept")

    from ocr_core import apply_rules
    out, hits = apply_rules('他说"走吧"。她答"好"。', saved)
    check(out == "他说“走吧”。她答“好”。", "paired quotes alternate")
    check(hits == 4, "paired quotes hit count")
    out2, _ = apply_rules("A--B --- C ———— D", saved)
    check(out2 == "A——B —— C —— D", "dashes normalized")
    check("“”" == apply_rules('""', saved)[0], "empty quote pair")

    oreq("POST", "/api/rules", {"rules": []})
    o_httpd.shutdown()
    shutil.rmtree(Path(server.PROJECTS_DIR) / "v5-e2e-outline", ignore_errors=True)

    if FAILED:
        print("FAILED:", len(FAILED))
        for item in FAILED:
            print(" -", item)
        return 1
    print("\nV5 E2E OK")
    return 0


def _tree_digest(root):
    import hashlib

    h = hashlib.sha256()
    if not root.is_dir():
        return "missing"
    for item in sorted(root.rglob("*")):
        if item.is_file():
            h.update(str(item.relative_to(root)).encode("utf-8"))
            h.update(item.read_bytes())
    return h.hexdigest()


def _guard_real_projects():
    """Back up the real projects dir and return (snapshot, digest).

    The e2e is supposed to run against a temp data dir; if anything still
    touches the real one, we put it back byte-for-byte afterwards.
    """
    real = ROOT / "projects"
    if not real.is_dir():
        return None, "missing"
    snap = Path(tempfile.mkdtemp(prefix="localocr-guard-")) / "projects"
    shutil.copytree(real, snap)
    return snap, _tree_digest(real)


def _restore_guarded(snap, digest):
    real = ROOT / "projects"
    if snap is None: 
        return
    now = _tree_digest(real)
    if now == digest:
        shutil.rmtree(snap.parent, ignore_errors=True)
        return
    print("WARNING: real projects/ changed during test; restoring backup")
    shutil.rmtree(real, ignore_errors=True)
    shutil.copytree(snap, real)
    shutil.rmtree(snap.parent, ignore_errors=True)


if __name__ == "__main__":
    _snap, _digest = _guard_real_projects()
    try:
        code = main()
    finally:
        _restore_guarded(_snap, _digest)
    sys.exit(code)
