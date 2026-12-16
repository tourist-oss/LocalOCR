# 从 server.py 的 if 链迁出：drafts 域路由。
# `from server import *` 复用常量与工具函数；server 在文件末尾才导入本模块，
# 因此不会循环导入。
from routes import route
from server import *  # noqa: F401,F403


@route("GET", "/api/draft")
def _get_api_draft(h):
    payload = h.state.draft_payload(h.query().get("id", ""))
    return h.send_json(payload) if payload else h.error("稿不存在", 404)

@route("POST", "/api/page/new")
def _post_api_page_new(h):
    data = h.body_json()
    kind = str(data.get("kind") or "text")
    chap = str(data.get("chap") or "")
    if kind == "blank":
        row = h.state.new_blank_page(str(data.get("title") or ""), chap)
    else:
        row = h.state.new_text_page(
            str(data.get("title") or ""), str(data.get("text") or ""), chap
        )
    if row is None:
        return h.error("请先创建卷和章，草稿要挂在章下面", 400)
    return h.send_json({"ok": True, "page": row})

@route("POST", "/api/page/import")
def _post_api_page_import(h):
    data = h.body_json()
    ok, message, row = h.state.import_text_file(
        str(data.get("path") or ""), str(data.get("chap") or "")
    )
    return h.send_json({"ok": True, "draft": row}) if ok else h.error(message, 400)

@route("POST", "/api/page/rename")
def _post_api_page_rename(h):
    data = h.body_json()
    ok = h.state.rename_page(str(data.get("id") or ""), str(data.get("name") or ""))
    return h.send_json({"ok": True}) if ok else h.error("改名失败", 400)

@route("POST", "/api/pages/outline")
def _post_api_pages_outline(h):
    data = h.body_json()
    titles = [str(t).strip() for t in (data.get("titles") or []) if str(t).strip()]
    chap = str(data.get("chap") or "")
    src = str(data.get("path") or "")
    if src and not titles:
        ok, message, lines = h.state.read_outline(src)
        if not ok:
            return h.error(message, 400)
        if data.get("preview"):
            return h.send_json({"ok": True, "titles": lines, "mode": "preview"})
        titles = lines
    if not titles:
        return h.error("这个文件里没有可用的标题行", 400)
    rows = h.state.create_text_pages(titles, chap)
    return h.send_json({"ok": True, "created": len(rows), "pages": rows, "mode": "titles"})

@route("POST", "/api/pages/move")
def _post_api_pages_move(h):
    data = h.body_json()
    ids = [str(i) for i in (data.get("ids") or [])]
    moved = h.state.move_pages(ids, str(data.get("chap") or ""))
    return h.send_json({"ok": True, "moved": moved})

@route("POST", "/api/draft/undo")
def _post_api_draft_undo(h):
    data = h.body_json()
    ok, message = h.state.undo_import(
        [str(i) for i in (data.get("pageIds") or [])],
        [str(i) for i in (data.get("draftIds") or [])],
    )
    if not ok:
        return h.error(message, 400)
    return h.send_json({"ok": True, "message": message})

@route("POST", "/api/draft/import")
def _post_api_draft_import(h):
    data = h.body_json()
    ok, message, rows = h.state.import_to_drafts(
        [str(i) for i in (data.get("ids") or [])],
        str(data.get("chap") or ""),
        mode=str(data.get("mode") or "each"),
        draft_id=str(data.get("draft") or ""),
        title=str(data.get("title") or ""),
        keep_image=bool(data.get("keep_image", True)),
    )
    if not ok:
        return h.error(message, 400)
    # 「撤销」只允许删本次真正新建的稿；追加到已有稿的不算
    created = [d["id"] for d in rows if not d.get("appended")]
    return h.send_json({"ok": True, "drafts": rows, "created": created})

@route("POST", "/api/draft/new")
def _post_api_draft_new(h):
    data = h.body_json()
    entry = h.state.new_draft(
        str(data.get("chap") or ""),
        str(data.get("title") or ""),
        str(data.get("text") or ""),
    )
    if entry is None:
        return h.error("章不存在", 400)
    return h.send_json({"ok": True, "draft": entry})

@route("POST", "/api/draft/save")
def _post_api_draft_save(h):
    data = h.body_json()
    ok = h.state.save_draft(str(data.get("id") or ""), str(data.get("text") or ""))
    return h.send_json({"ok": True}) if ok else h.error("稿不存在", 404)

@route("POST", "/api/draft/duplicate")
def _post_api_draft_duplicate(h):
    entry = h.state.duplicate_draft(str(h.body_json().get("id") or ""))
    return h.send_json({"ok": True, "draft": entry}) if entry else h.error("稿不存在", 404)

@route("POST", "/api/draft/current")
def _post_api_draft_current(h):
    ok = h.state.set_current_draft(str(h.body_json().get("id") or ""))
    return h.send_json({"ok": True}) if ok else h.error("设置失败", 400)

@route("POST", "/api/draft/final")
def _post_api_draft_final(h):
    ok = h.state.set_final_draft(str(h.body_json().get("id") or ""))
    return h.send_json({"ok": True}) if ok else h.error("设置失败", 400)

@route("POST", "/api/draft/rename")
def _post_api_draft_rename(h):
    data = h.body_json()
    ok = h.state.rename_draft(str(data.get("id") or ""), str(data.get("title") or ""))
    return h.send_json({"ok": True}) if ok else h.error("改名失败", 400)

@route("POST", "/api/draft/delete")
def _post_api_draft_delete(h):
    ok, message = h.state.delete_draft(str(h.body_json().get("id") or ""))
    return h.send_json({"ok": True}) if ok else h.error(message or "删除失败", 400)
