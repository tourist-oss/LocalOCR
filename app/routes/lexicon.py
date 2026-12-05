# 从 server.py 的 if 链迁出：lexicon 域路由。
# `from server import *` 复用常量与工具函数；server 在文件末尾才导入本模块，
# 因此不会循环导入。
from routes import route
from server import *  # noqa: F401,F403


@route("GET", "/api/lexicon")
def _get_api_lexicon(h):
    return h.send_json(h.state.lexicon_info())

@route("GET", "/api/canon")
def _get_api_canon(h):
    return h.send_json(h.state.canon_info())

@route("GET", "/api/canon/page")
def _get_api_canon_page(h):
    return h.send_json(h.state.canon_page(h.query().get("id", "")))

@route("GET", "/api/lexicon/lists")
def _get_api_lexicon_lists(h):
    return h.send_json(h.state.lexicon_lists())

@route("GET", "/api/lexicon/export")
def _get_api_lexicon_export(h):
    scope = (h.query().get("scope") or ["user"])[0]
    body = h.state.lexicon_export(scope).encode("utf-8")
    h.send_response(200)
    h.send_header("Content-Type", "text/plain; charset=utf-8")
    h.send_header("Content-Disposition", f'attachment; filename="lexicon-{scope}.txt"')
    h.send_header("Content-Length", str(len(body)))
    h.send_header("Cache-Control", "no-store")
    h.end_headers()
    h.wfile.write(body)
    return

@route("GET", "/api/lexicon/page")
def _get_api_lexicon_page(h):
    payload = h.state.lexicon_page(h.query().get("id", ""))
    return h.send_json(payload) if payload else h.error("页面不存在", 404)

@route("GET", "/api/lexicon/complete")
def _get_api_lexicon_complete(h):
    query = h.query()
    tail = query.get("tail") or query.get("prefix", "")
    return h.send_json(
        h.state.lexicon_complete(
            tail,
            str(query.get("manual", "")) in ("1", "true", "yes"),
        )
    )

@route("POST", "/api/lexicon/toggle")
def _post_api_lexicon_toggle(h):
    data = h.body_json()
    return h.send_json(h.state.lexicon_set_enabled(bool(data.get("enabled"))))

@route("POST", "/api/lexicon/add")
def _post_api_lexicon_add(h):
    data = h.body_json()
    words = [str(w) for w in (data.get("words") or []) if str(w).strip()]
    return h.send_json(h.state.lexicon_add(words, str(data.get("scope") or "project")))

@route("POST", "/api/lexicon/ignore")
def _post_api_lexicon_ignore(h):
    data = h.body_json()
    words = [str(w) for w in (data.get("words") or []) if str(w).strip()]
    return h.send_json(h.state.lexicon_ignore(words))

@route("POST", "/api/lexicon/remove")
def _post_api_lexicon_remove(h):
    data = h.body_json()
    return h.send_json(
        h.state.lexicon_remove(str(data.get("word") or ""), str(data.get("scope") or "project"))
    )

@route("POST", "/api/lexicon/import")
def _post_api_lexicon_import(h):
    data = h.body_json()
    return h.send_json(
        h.state.lexicon_import(str(data.get("path") or ""), str(data.get("scope") or "user"))
    )

@route("POST", "/api/lexicon/merge")
def _post_api_lexicon_merge(h):
    data = h.body_json()
    words = data.get("words")
    picked = [str(w) for w in words if str(w).strip()] if isinstance(words, list) else None
    return h.send_json(
        h.state.lexicon_merge(
            str(data.get("from") or "project"),
            str(data.get("to") or "user"),
            picked,
        )
    )

@route("POST", "/api/lexicon/unignore")
def _post_api_lexicon_unignore(h):
    data = h.body_json()
    words = [str(w) for w in (data.get("words") or []) if str(w).strip()]
    return h.send_json(h.state.lexicon_unignore(words))

@route("POST", "/api/canon/save")
def _post_api_canon_save(h):
    data = h.body_json()
    return h.send_json(
        h.state.canon_save(str(data.get("kind", "")), str(data.get("content", "")))
    )

@route("POST", "/api/complete/toggle")
def _post_api_complete_toggle(h):
    data = h.body_json()
    return h.send_json(h.state.complete_set_enabled(bool(data.get("enabled"))))

@route("POST", "/api/targets/toggle")
def _post_api_targets_toggle(h):
    data = h.body_json()
    return h.send_json(h.state.targets_set_enabled(bool(data.get("enabled"))))

@route("POST", "/api/format/plan")
def _post_api_format_plan(h):
    data = h.body_json()
    pid = str(data.get("page") or data.get("id") or "")
    raw_path = h.state.has(pid)
    if not raw_path:
        return h.error("页面不存在", 404)
    keys = data.get("rules")
    keys = [str(k) for k in keys] if isinstance(keys, list) else None
    with h.state.lock:
        text = h.state.page_text(raw_path)
    result = format_scan(text, keys)
    return h.send_json(
        {
            "ok": True,
            "rules": [
                {"key": rule.key, "label": rule.label, "desc": rule.desc}
                for rule in FORMAT_RULES
            ],
            "hits": result["hits"][:80],
            "stats": result["stats"],
        }
    )

@route("POST", "/api/format/apply")
def _post_api_format_apply(h):
    data = h.body_json()
    pid = str(data.get("page") or data.get("id") or "")
    raw_path = h.state.has(pid)
    if not raw_path:
        return h.error("页面不存在", 404)
    keys = data.get("rules")
    keys = [str(k) for k in keys] if isinstance(keys, list) else None
    with h.state.lock:
        text = h.state.page_text(raw_path)
    result = format_apply(text, keys)
    if not result["changed"]:
        return h.send_json({"ok": True, "changed": 0})
    with h.state.lock:
        h.state.edited[raw_path] = result["text"]
        bucket = h.state.acked.get(raw_path)
        if bucket:
            bucket &= set(range(1, len(result["text"].split("\n")) + 1))
            if not bucket:
                h.state.acked.pop(raw_path, None)
        h.state.bump()
    if h.state.project_slug:
        try:
            folder = PROJECTS_DIR / h.state.project_slug / "texts"
            folder.mkdir(parents=True, exist_ok=True)
            (folder / f"{pid}.txt").write_text(result["text"], encoding="utf-8")
        except OSError:
            traceback.print_exc()
        h.state.save_project(force=True)
    return h.send_json(
        {
            "ok": True,
            "changed": result["changed"],
            "stats": result["stats"],
            "text": result["text"],
        }
    )
