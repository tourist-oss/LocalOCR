# VLM 精修档：模型状态与推理服务生命周期。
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
