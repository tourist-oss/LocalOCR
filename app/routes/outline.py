# 从 server.py 的 if 链迁出：outline 域路由。
# `from server import *` 复用常量与工具函数；server 在文件末尾才导入本模块，
# 因此不会循环导入。
from routes import route
from server import *  # noqa: F401,F403


@route("GET", "/api/outline")
def _get_api_outline(h):
    return h.send_json({"ok": True, "outline": h.state.outline_get()})

@route("POST", "/api/outline/add")
def _post_api_outline_add(h):
    data = h.body_json()
    idx = data.get("index")
    tree = h.state.outline_add(
        str(data.get("parent") or ""),
        -1 if idx is None else int(idx),
        str(data.get("title") or ""),
    )
    return h.send_json({"ok": True, "outline": tree})

@route("POST", "/api/outline/rename")
def _post_api_outline_rename(h):
    data = h.body_json()
    tree = h.state.outline_rename(str(data.get("id") or ""), str(data.get("title") or ""))
    return h.send_json({"ok": True, "outline": tree})

@route("POST", "/api/outline/delete")
def _post_api_outline_delete(h):
    tree = h.state.outline_delete(str(h.body_json().get("id") or ""))
    return h.send_json({"ok": True, "outline": tree})

@route("POST", "/api/outline/move")
def _post_api_outline_move(h):
    data = h.body_json()
    idx = data.get("index")
    tree = h.state.outline_move(
        str(data.get("id") or ""),
        str(data.get("parent") or ""),
        -1 if idx is None else int(idx),
    )
    return h.send_json({"ok": True, "outline": tree})

@route("POST", "/api/outline/collapse")
def _post_api_outline_collapse(h):
    data = h.body_json()
    tree = h.state.outline_collapse(
        str(data.get("id") or ""), bool(data.get("collapsed"))
    )
    return h.send_json({"ok": True, "outline": tree})

@route("POST", "/api/outline/block")
def _post_api_outline_block(h):
    data = h.body_json()
    tree = h.state.outline_block(str(data.get("id") or ""), str(data.get("text") or ""))
    return h.send_json({"ok": True, "outline": tree})

@route("POST", "/api/outline/bind")
def _post_api_outline_bind(h):
    data = h.body_json()
    ok, msg, tree = h.state.outline_bind(
        str(data.get("node") or ""), str(data.get("chap") or "")
    )
    if not ok:
        return h.error(msg or "绑定失败", 400)
    return h.send_json({"ok": True, "outline": tree})

@route("POST", "/api/outline/unbind")
def _post_api_outline_unbind(h):
    data = h.body_json()
    tree = h.state.outline_unbind(str(data.get("node") or ""), str(data.get("chap") or ""))
    return h.send_json({"ok": True, "outline": tree})

@route("POST", "/api/outline/reset")
def _post_api_outline_reset(h):
    return h.send_json({"ok": True, "outline": h.state.outline_reset()})

@route("POST", "/api/outline/attach")
def _post_api_outline_attach(h):
    data = h.body_json()
    return h.send_json(
        {"ok": True, "outline": h.state.outline_attach(str(data.get("node") or ""), str(data.get("name") or ""))}
    )

@route("POST", "/api/outline/detach")
def _post_api_outline_detach(h):
    data = h.body_json()
    return h.send_json({"ok": True, "outline": h.state.outline_detach(str(data.get("node") or ""))})

@route("POST", "/api/outline/positions")
def _post_api_outline_positions(h):
    data = h.body_json()
    return h.send_json({"ok": True, "outline": h.state.outline_set_positions(data.get("items") or [])})

@route("POST", "/api/outline/layout-reset")
def _post_api_outline_layout_reset(h):
    return h.send_json({"ok": True, "outline": h.state.outline_clear_positions()})
