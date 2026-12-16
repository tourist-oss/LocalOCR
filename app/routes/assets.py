# 从 server.py 的 if 链迁出：assets 域路由。
# `from server import *` 复用常量与工具函数；server 在文件末尾才导入本模块，
# 因此不会循环导入。
from routes import route
from server import *  # noqa: F401,F403


@route("GET", "/api/assets")
def _get_api_assets(h):
    return h.send_json({"items": h.state.list_assets()})

@route("POST", "/api/asset/meta")
def _post_api_asset_meta(h):
    data = h.body_json()
    name = str(data.get("name") or "")
    chap = data.get("chap")
    ok = h.state.set_asset_meta(
        name,
        role=str(data.get("role") or ""),
        chap=None if chap is None else str(chap),
    )
    if not ok:
        return h.error("设置失败：文件或章节不存在", 400)
    return h.send_json({"ok": True, "items": h.state.list_assets()})

@route("POST", "/api/assets/add")
def _post_api_assets_add(h):
    paths = [str(p) for p in (h.body_json().get("paths") or []) if str(p).strip()]
    added, skipped, names = h.state.add_assets(paths)
    return h.send_json({"ok": True, "added": added, "skipped": skipped, "names": names, "items": h.state.list_assets()})

@route("POST", "/api/asset/new")
def _post_api_asset_new(h):
    data = h.body_json()
    ok, message, name = h.state.new_asset(str(data.get("title") or ""), str(data.get("kind") or "note"))
    if not ok:
        return h.error(message, 400)
    return h.send_json({"ok": True, "name": name, "items": h.state.list_assets()})

@route("POST", "/api/asset/rename")
def _post_api_asset_rename(h):
    data = h.body_json()
    ok, message, name = h.state.rename_asset(
        str(data.get("name") or ""), str(data.get("new") or "")
    )
    if not ok:
        return h.error(message, 400)
    return h.send_json({"ok": True, "name": name, "items": h.state.list_assets()})

@route("POST", "/api/asset/delete")
def _post_api_asset_delete(h):
    ok, message = h.state.delete_asset(str(h.body_json().get("name") or ""))
    if not ok:
        return h.error(message, 400)
    return h.send_json({"ok": True, "items": h.state.list_assets()})

@route("POST", "/api/assets/open")
def _post_api_assets_open(h):
    target = h.state.asset_path(str(h.body_json().get("name") or ""))
    if target is None:
        return h.error("资料不存在", 404)
    try:
        os.startfile(str(target))
    except OSError as exc:
        return h.error(f"打不开：{exc}")
    return h.send_json({"ok": True})
