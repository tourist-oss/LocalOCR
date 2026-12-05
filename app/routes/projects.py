# 从 server.py 的 if 链迁出：projects 域路由。
# `from server import *` 复用常量与工具函数；server 在文件末尾才导入本模块，
# 因此不会循环导入。
from routes import route
from server import *  # noqa: F401,F403


@route("GET", "/api/migrate/scan")
def _get_api_migrate_scan(h):
    h.send_json({"ok": True, "items": scan_legacy_projects()})
    return

@route("GET", "/api/projects")
def _get_api_projects(h):
    return h.send_json(
        {
            "items": list_projects(),
            "current": h.state.project_info(),
            "structure": h.state.structure(),
            "assets": h.state.list_assets(),
        }
    )

@route("GET", "/api/merge")
def _get_api_merge(h):
    query = h.query()
    sep = query.get("sep") or (h.state.project or {}).get("merge", {}).get("sep", "blank")
    marks = (query.get("marks") or "0") not in ("0", "false", "")
    return h.send_json(h.state.merge_text(sep, marks))

@route("POST", "/api/project/adopt")
def _post_api_project_adopt(h):
    name = str(h.body_json().get("name") or "")
    return h.send_json({"ok": True, "project": h.state.adopt_project(name)})

@route("POST", "/api/export")
def _post_api_export(h):
    return h.handle_export()

@route("POST", "/api/volume/new")
def _post_api_volume_new(h):
    vol = h.state.add_volume(str(h.body_json().get("title") or ""))
    return h.send_json({"ok": True, "volume": vol})

@route("POST", "/api/volume/rename")
def _post_api_volume_rename(h):
    data = h.body_json()
    ok = h.state.rename_volume(str(data.get("id") or ""), str(data.get("title") or ""))
    return h.send_json({"ok": True}) if ok else h.error("改名失败", 400)

@route("POST", "/api/volume/delete")
def _post_api_volume_delete(h):
    ok, message = h.state.delete_volume(str(h.body_json().get("id") or ""))
    return h.send_json({"ok": True}) if ok else h.error(message, 400)

@route("POST", "/api/chapter/new")
def _post_api_chapter_new(h):
    data = h.body_json()
    chap = h.state.add_chapter(
        str(data.get("vol") or ""), str(data.get("title") or "")
    )
    return h.send_json({"ok": True, "chapter": chap}) if chap else h.error("卷不存在", 400)

@route("POST", "/api/chapter/rename")
def _post_api_chapter_rename(h):
    data = h.body_json()
    ok = h.state.rename_chapter(str(data.get("id") or ""), str(data.get("title") or ""))
    return h.send_json({"ok": True}) if ok else h.error("改名失败", 400)

@route("POST", "/api/chapter/delete")
def _post_api_chapter_delete(h):
    data = h.body_json()
    ok, message = h.state.delete_chapter(
        str(data.get("id") or ""), force=bool(data.get("force"))
    )
    return h.send_json({"ok": True}) if ok else h.error(message, 400)

@route("POST", "/api/export/build")
def _post_api_export_build(h):
    data = h.body_json()
    result = h.state.export_build(
        scope=str(data.get("scope") or "all"),
        ids=[str(i) for i in (data.get("ids") or [])],
        sep=str(data.get("sep") or "blank"),
        marks=bool(data.get("marks")),
        target_dir=str(data.get("dir") or "") or None,
        merge=bool(data.get("merge")),
        filename=str(data.get("name") or ""),
    )
    if not result.get("ok"):
        return h.error(result.get("error") or "导出失败", 400)
    return h.send_json(result)

@route("POST", "/api/migrate/run")
def _post_api_migrate_run(h):
    payload = h.body_json()
    wanted = [str(x) for x in (payload.get("slugs") or [])]
    if not wanted:
        h.error("没有选中项目", 400)
        return
    current = h.state.project_slug
    results = []
    for slug in wanted:
        if slug == current:
            results.append({"slug": slug, "ok": False, "log": ["项目正在打开，请先关闭再迁移"]})
            continue
        folder = PROJECTS_DIR / slug
        if not (folder / "project.json").exists():
            results.append({"slug": slug, "ok": False, "log": ["项目不存在"]})
            continue
        try:
            log = model_v5.migrate_file(folder, apply=True)
            results.append({"slug": slug, "ok": True, "log": log})
        except Exception as exc:  # noqa: BLE001
            traceback.print_exc()
            results.append({"slug": slug, "ok": False, "log": [str(exc)]})
    h.send_json({"ok": True, "results": results, "items": scan_legacy_projects()})
    return

@route("POST", "/api/batch/rename")
def _post_api_batch_rename(h):
    data = h.body_json()
    ok = h.state.rename_batch(str(data.get("id") or ""), str(data.get("title") or ""))
    return h.send_json({"ok": True, "batches": h.state.batch_list()}) if ok else h.error("批次不存在或名字为空", 400)

@route("POST", "/api/projects")
def _post_api_projects(h):
    return h.send_json({"items": list_projects(), "current": h.state.project_info()})

@route("POST", "/api/project/new")
def _post_api_project_new(h):
    data = h.body_json()
    paths = [str(p) for p in (data.get("paths") or []) if str(p).strip()]
    info = h.state.new_project(str(data.get("name") or ""), paths)
    if info:
        h.state.save_project(force=True)
    return h.send_json({"ok": True, "project": info})

@route("POST", "/api/project/open")
def _post_api_project_open(h):
    ok, message = h.state.open_project(str(h.body_json().get("slug") or ""))
    return h.send_json({"ok": True, "project": h.state.project_info()}) if ok else h.error(message, 400)

@route("POST", "/api/project/close")
def _post_api_project_close(h):
    h.state.close_project()
    return h.send_json({"ok": True})

@route("POST", "/api/project/rename")
def _post_api_project_rename(h):
    ok = h.state.rename_project(str(h.body_json().get("name") or ""))
    return h.send_json({"ok": True, "project": h.state.project_info()}) if ok else h.error("改名失败")

@route("POST", "/api/project/delete")
def _post_api_project_delete(h):
    slug = str(h.body_json().get("slug") or "")
    if not slug:
        return h.error("缺少 slug")
    return h.send_json({"ok": h.state.delete_project(slug)})

@route("POST", "/api/project/merge")
def _post_api_project_merge(h):
    data = h.body_json()
    h.state.set_merge(
        str(data.get("sep") or "blank"),
        bool(data.get("marks")),
    )
    return h.send_json({"ok": True, "project": h.state.project_info()})

@route("POST", "/api/merge/export")
def _post_api_merge_export(h):
    data = h.body_json()
    try:
        target = h.state.export_merge(
            str(data.get("dir") or "") or None,
            str(data.get("name") or "") or None,
            str(data.get("sep") or "blank"),
            bool(data.get("marks")),
        )
    except OSError as exc:
        return h.error(f"写入失败：{exc}")
    return h.send_json({"ok": True, "path": target})

@route("POST", "/api/reorder")
def _post_api_reorder(h):
    ids = [str(i) for i in (h.body_json().get("ids") or [])]
    changed = h.state.reorder(ids)
    return h.send_json({"ok": True, "changed": changed})
