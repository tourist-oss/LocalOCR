# 从 server.py 的 if 链迁出：manuscript 域路由。
# `from server import *` 复用常量与工具函数；server 在文件末尾才导入本模块，
# 因此不会循环导入。
from routes import route
from server import *  # noqa: F401,F403


@route("GET", "/api/state")
def _get_api_state(h):
    return h.send_json(h.state.snapshot(int(h.query().get("rev") or 0)))

@route("GET", "/api/page")
def _get_api_page(h):
    payload = h.state.page_payload(h.query().get("id", ""))
    return h.send_json(payload) if payload else h.error("页面不存在", 404)

@route("GET", "/api/image")
def _get_api_image(h):
    raw = (h.query().get("raw") or "") in ("1", "true")
    return h.send_image(h.query().get("id", ""), thumb=False, raw=raw)

@route("GET", "/api/thumb")
def _get_api_thumb(h):
    try:
        size = max(48, min(320, int(h.query().get("size") or 96)))
    except ValueError:
        size = 96
    raw = (h.query().get("raw") or "") in ("1", "true")
    return h.send_image(h.query().get("id", ""), thumb=True, size=size, raw=raw)

@route("GET", "/api/search")
def _get_api_search(h):
    return h.send_json(
        {"items": h.state.search(h.query().get("q", ""), 200)}
    )

@route("GET", "/api/batches")
def _get_api_batches(h):
    return h.send_json({"items": h.state.batch_list()})

@route("GET", "/api/asset")
def _get_api_asset(h):
    target = h.state.asset_path(h.query().get("name", ""))
    if target is None:
        return h.error("资料不存在", 404)
    try:
        data = target.read_bytes()
    except OSError:
        return h.error("读取失败", 404)
    mime = IMAGE_MIME.get(target.suffix.lower(), "application/octet-stream")
    return h.send_bytes(data, mime, "max-age=3600")

@route("GET", "/api/logs")
def _get_api_logs(h):
    return h.send_json({"logs": h.state.logs[-200:]})

@route("POST", "/api/add")
def _post_api_add(h):
    data = h.body_json()
    raw = [str(p) for p in (data.get("paths") or []) if str(p).strip()]
    added, skipped = h.state.add(raw)
    return h.send_json({"added": added, "skipped": skipped})

@route("POST", "/api/upload")
def _post_api_upload(h):
    return h.handle_upload()

@route("POST", "/api/remove")
def _post_api_remove(h):
    return h.send_json({"removed": h.state.remove(h.body_json().get("ids") or [])})

@route("POST", "/api/clear")
def _post_api_clear(h):
    h.state.clear()
    return h.send_json({"ok": True})

@route("POST", "/api/start")
def _post_api_start(h):
    payload = h.body_json()
    tier = str(payload.get("tier") or h.state.tier)
    ids = [str(i) for i in (payload.get("ids") or [])]
    keep_text = bool(payload.get("keep_text"))
    overwrite = bool(payload.get("overwrite"))
    ok, message = h.state.start(
        tier, ids or None, keep_text=keep_text, overwrite=overwrite
    )
    return h.send_json({"ok": ok, "message": message}) if ok else h.error(message, 400)

@route("POST", "/api/stop")
def _post_api_stop(h):
    h.state.stop()
    return h.send_json({"ok": True})

@route("POST", "/api/page/save")
def _post_api_page_save(h):
    data = h.body_json()
    pid = str(data.get("id") or "")
    raw_path = h.state.has(pid)
    if not raw_path:
        return h.error("页面不存在", 404)
    text = str(data.get("text") if data.get("text") is not None else "")
    with h.state.lock:
        h.state.edited[raw_path] = text
        # 行数变了的话，超出的「已核对」行号就没意义了
        bucket = h.state.acked.get(raw_path)
        if bucket:
            bucket &= set(range(1, len(text.split("\n")) + 1))
            if not bucket:
                h.state.acked.pop(raw_path, None)
        h.state.bump()
    # 项目内自动保存：编辑内容立刻落盘到 texts/<id>.txt
    if h.state.project_slug:
        try:
            folder = PROJECTS_DIR / h.state.project_slug / "texts"
            folder.mkdir(parents=True, exist_ok=True)
            (folder / f"{pid}.txt").write_text(text, encoding="utf-8")
        except OSError:
            traceback.print_exc()
        h.state.save_project(force=True)
    return h.send_json({"ok": True})

@route("POST", "/api/line/ack")
def _post_api_line_ack(h):
    data = h.body_json()
    pid = str(data.get("id") or "")
    lines = data.get("lines")
    if lines is None:
        lines = [data.get("line")] if data.get("line") is not None else []
    acked = bool(data.get("acked", True))
    result = h.state.set_acked(pid, [int(n) for n in lines], acked)
    if result is None:
        return h.error("页面不存在", 404)
    return h.send_json(result)

@route("POST", "/api/retry")
def _post_api_retry(h):
    data = h.body_json() if h.headers.get("Content-Length") else {}
    ids = [str(i) for i in (data.get("ids") or [])]
    keep_text = bool(data.get("keep_text"))
    overwrite = bool(data.get("overwrite"))
    ok, message = h.state.retry(
        ids or None, keep_text=keep_text, overwrite=overwrite
    )
    return h.send_json({"ok": ok, "message": message, "total": h.state.total}) if ok else h.error(message, 400)

@route("POST", "/api/restore")
def _post_api_restore(h):
    restored = h.state.restore_removed()
    return h.send_json({"ok": True, "restored": restored})

@route("POST", "/api/open-path")
def _post_api_open_path(h):
    target = Path(str(h.body_json().get("path") or ""))
    if not target.exists():
        return h.error("路径不存在", 404)
    try:
        os.startfile(str(target if target.is_dir() else target.parent))  # type: ignore[attr-defined]
    except Exception:
        traceback.print_exc()
        return h.error("无法打开文件夹", 500)
    return h.send_json({"ok": True})

@route("POST", "/api/relink")
def _post_api_relink(h):
    data = h.body_json()
    new_path = str(data.get("path") or "")
    ok, message = h.state.relink(str(data.get("id") or ""), new_path)
    if not ok:
        return h.error(message, 400)
    # 换成真实图片后页 id 会变（id 由路径算），前端要换标签
    return h.send_json({"ok": True, "message": message, "id": page_id(new_path)})
