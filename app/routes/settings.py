# 从 server.py 的 if 链迁出：settings 域路由。
# `from server import *` 复用常量与工具函数；server 在文件末尾才导入本模块，
# 因此不会循环导入。
from routes import route
from server import *  # noqa: F401,F403
# 星号导入不会带下划线开头的名字，这里显式取一下。
from server import _clean_rules  # noqa: F401


@route("GET", "/api/settings")
def _get_api_settings(h):
    return h.send_json(h.state.settings)

@route("GET", "/api/rules/presets")
def _get_api_rules_presets(h):
    return h.send_json({"ok": True, "presets": RULE_PRESETS})

@route("POST", "/api/rules")
def _post_api_rules(h):
    payload = h.body_json()
    with h.state.lock:
        h.state.settings["rules"] = _clean_rules(payload.get("rules"))
        save_settings(h.state.settings)
        rules = list(h.state.settings["rules"])
    return h.send_json({"ok": True, "rules": rules})

@route("POST", "/api/rules/apply")
def _post_api_rules_apply(h):
    pages, hits = h.state.apply_rules_all()
    return h.send_json({"ok": True, "pages": pages, "hits": hits})

@route("POST", "/api/preprocess/apply")
def _post_api_preprocess_apply(h):
    payload = h.body_json()
    keep_text = payload.get("keep_text")
    keep_text = True if keep_text is None else bool(keep_text)
    ok, message = h.state.reapply_preprocess(payload.get("ids") or None, keep_text)
    if not ok:
        return h.error(message, 400)
    return h.send_json({"ok": True, "total": h.state.total})

@route("POST", "/api/settings")
def _post_api_settings(h):
    data = h.body_json()
    with h.state.lock:
        for key, value in data.items():
            if key in DEFAULT_SETTINGS:
                h.state.settings[key] = value
        if h.state.settings.get("tier") in TIERS:
            h.state.tier = h.state.settings["tier"]
        # 预处理/规则一变，缩略图与"框是否过时"的缓存都必须失效
        h.state.thumb_cache.clear()
        h.state.stale_cache.clear()
        save_settings(h.state.settings)
    return h.send_json({"ok": True, "settings": h.state.settings})
