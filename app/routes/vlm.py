# VLM 精修档：模型状态、按需下载、推理服务生命周期。
from routes import route
from server import *  # noqa: F401,F403


@route("GET", "/api/vlm/models")
def _get_api_vlm_models(h):
    import vlm

    return h.send_json({"ok": True, "items": vlm.models_status()})


@route("POST", "/api/vlm/stop")
def _post_api_vlm_stop(h):
    import vlm

    vlm.stop_server()
    return h.send_json({"ok": True})


@route("POST", "/api/vlm/download")
def _post_api_vlm_download(h):
    import vlm

    payload = h.body_json() or {}
    model_id = str(payload.get("id") or "")
    ok, msg = vlm.start_download(model_id)
    return h.send_json({"ok": ok, "message": msg, "items": vlm.models_status()})


@route("POST", "/api/vlm/cancel")
def _post_api_vlm_cancel(h):
    import vlm

    payload = h.body_json() or {}
    model_id = str(payload.get("id") or "")
    ok, msg = vlm.cancel_download(model_id)
    return h.send_json({"ok": ok, "message": msg})


@route("POST", "/api/vlm/delete")
def _post_api_vlm_delete(h):
    import vlm

    payload = h.body_json() or {}
    model_id = str(payload.get("id") or "")
    ok, msg = vlm.delete_model(model_id)
    return h.send_json({"ok": ok, "message": msg, "items": vlm.models_status()})

