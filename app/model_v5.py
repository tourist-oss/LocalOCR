"""v4 -> v5 数据模型迁移：扁平「页」拆成「手稿批次页」+「章→稿链」。

旧模型（schema <= 4）：
  pages[] 里混着两种东西 —— kind=image 的识别页，和 kind=text 的"草稿页"；
  两者共用一个扁平 order，卷/章只靠每页的 vol/chap 字段。

新模型（schema 5）：
  volumes[] / chapters[]（chapter 记 currentDraftId、finalDraftId）
  drafts[]  稿链，正文在 texts/<draftId>.txt
  batches[] 手稿批次，pageOrder 是页 id 顺序
  pages[]   只剩手稿页（图片），不再有 text 页
"""

from __future__ import annotations

import json
import os
import time
import uuid
from pathlib import Path

SCHEMA = 5


def _new_id(prefix: str) -> str:
    return prefix + uuid.uuid4().hex[:10]


def _read_text(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8")
    except Exception:
        return ""


def migrate(data: dict, texts_dir: Path) -> tuple[dict, list[str]]:
    """返回 (新数据, 日志)。不改磁盘，只重组 dict；稿正文由调用方按 draft text 落盘。"""
    log: list[str] = []
    schema = int(data.get("schema") or 1)
    if schema >= SCHEMA:
        return _normalize(data), ["已是 schema 5，只做字段补齐"]

    volumes = [dict(v) for v in (data.get("volumes") or []) if isinstance(v, dict)]
    chapters = [dict(c) for c in (data.get("chapters") or []) if isinstance(c, dict)]
    pages_old = [p for p in (data.get("pages") or []) if isinstance(p, dict)]
    order_old = [p for p in (data.get("order") or []) if isinstance(p, str)]

    if not volumes:
        volumes = [{"id": "v1", "title": "第一卷", "order": 1}]
    for i, vol in enumerate(volumes, 1):
        vol.setdefault("order", i)
    if not chapters:
        chapters = [{"id": "c1", "volumeId": volumes[0]["id"], "title": "第一章", "order": 1}]
    for i, chap in enumerate(chapters, 1):
        if "volumeId" not in chap and chap.get("vol"):
            chap["volumeId"] = chap.pop("vol")
        chap.pop("vol", None)
        chap.setdefault("volumeId", volumes[0]["id"])
        chap.setdefault("order", i)
        chap.setdefault("draftIds", [])

    # 旧页按 order 排序，保持原有先后
    by_id = {p.get("id"): p for p in pages_old if p.get("id")}
    seq = [by_id[i] for i in order_old if i in by_id] + [p for p in pages_old if p.get("id") not in set(order_old)]

    drafts: list[dict] = []
    pages: list[dict] = []
    per_chapter: dict[str, list[dict]] = {}

    for page in seq:
        kind = page.get("kind") or "image"
        if kind == "text":
            chap = page.get("chap") or ""
            if chap not in {c["id"] for c in chapters}:
                chap = chapters[0]["id"]
            draft_id = _new_id("d")
            text_file = texts_dir / f"{page.get('id')}.txt"
            text = _read_text(text_file)
            draft = {
                "id": draft_id,
                "chapterId": chap,
                "title": page.get("name") or "未命名稿",
                "revision": 0,
                "order": 0,
                "status": "draft",
                "chars": len(text.replace(" ", "").replace("\n", "")),
                "_text": text,
            }
            per_chapter.setdefault(chap, []).append(draft)
            continue
        if kind == "blank":
            # 占位页没有图，也没有正文，直接丢弃（旧模型遗留空节点）
            continue
        pages.append(page)

    for chap_id, items in per_chapter.items():
        items.sort(key=lambda d: (d.get("title") or ""))
        for idx, draft in enumerate(items, 1):
            draft["revision"] = idx
            draft["order"] = idx
            draft["title"] = draft["title"] if idx == 1 else f"{draft['title']}"
        drafts.extend(items)
        chap = next(c for c in chapters if c["id"] == chap_id)
        chap["draftIds"] = [d["id"] for d in items]
        chap["currentDraftId"] = items[-1]["id"]
        chap["finalDraftId"] = ""

    for chap in chapters:
        chap.setdefault("draftIds", [])
        chap.setdefault("currentDraftId", "")
        chap.setdefault("finalDraftId", "")

    for page in pages:
        page.pop("kind", None)
        for key in ("vol", "chap", "sources"):
            page.pop(key, None)
        page.setdefault("batchId", "")
        page.setdefault("status", "recognized" if page.get("status") == "done" else page.get("status", "pending"))
        page.setdefault("transferredTo", "")
        page.setdefault("rotation", 0)

    batch_id = _new_id("b")
    batch = {
        "id": batch_id,
        "title": time.strftime("%m-%d 手稿"),
        "created": data.get("created") or time.strftime("%Y-%m-%dT%H:%M:%S"),
        "pageOrder": [p["id"] for p in pages if p.get("id")],
    }
    for page in pages:
        page["batchId"] = batch_id

    merge = data.get("merge") or {"sep": "blank", "marks": False}
    new = {
        "schema": SCHEMA,
        "name": data.get("name") or "未命名项目",
        "created": data.get("created") or time.strftime("%Y-%m-%dT%H:%M:%S"),
        "updated": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "tier": data.get("tier") or "small",
        "volumes": volumes,
        "chapters": chapters,
        "drafts": drafts,
        "batches": [batch],
        "pages": pages,
        "assets": [],
        "asset_meta": data.get("asset_meta") or {},
        "export": {"sep": merge.get("sep") or "blank", "marks": bool(merge.get("marks"))},
        "chars": sum(d.get("chars", 0) for d in drafts),
    }
    log.append(f"text 页 → {len(drafts)} 个稿")
    log.append(f"image 页 → 批次「{batch['title']}」{len(pages)} 页")
    log.append(f"卷 {len(volumes)} / 章 {len(chapters)}")
    return _normalize(new), log


def _normalize(data: dict) -> dict:
    data.setdefault("schema", SCHEMA)
    data.setdefault("volumes", [])
    data.setdefault("chapters", [])
    data.setdefault("drafts", [])
    data.setdefault("batches", [])
    data.setdefault("pages", [])
    data.setdefault("assets", [])
    data.setdefault("asset_meta", {})
    data.setdefault("export", {"sep": "blank", "marks": False})
    for vol in data["volumes"]:
        vol.setdefault("order", 0)
    for chap in data["chapters"]:
        chap.setdefault("draftIds", [])
        chap.setdefault("currentDraftId", "")
        chap.setdefault("finalDraftId", "")
        if "vol" in chap and "volumeId" not in chap:
            chap["volumeId"] = chap.pop("vol")
    for batch in data["batches"]:
        batch.setdefault("pageOrder", [])
        batch.setdefault("created", time.strftime("%Y-%m-%dT%H:%M:%S"))
    return data


def dump_draft_text(draft: dict) -> str:
    return draft.pop("_text", "") if "_text" in draft else ""


def write_draft_texts(data: dict, texts_dir: Path) -> int:
    """把 migrate() 带出来的 _text 写到 texts/<draftId>.txt。"""
    n = 0
    for draft in data.get("drafts", []):
        if "_text" in draft:
            (texts_dir / f"{draft['id']}.txt").write_text(draft.pop("_text"), encoding="utf-8")
            n += 1
    return n


def migrate_file(project_dir: Path, apply: bool = False) -> list[str]:
    """就地迁移一个项目目录；apply=False 只报告。"""
    pj = project_dir / "project.json"
    data = json.loads(pj.read_text(encoding="utf-8"))
    texts = project_dir / "texts"
    texts.mkdir(exist_ok=True)
    new, log = migrate(data, texts)
    if not apply:
        log.append("dry-run：未写盘")
        return log
    backup = project_dir / f".backup-v4-{time.strftime('%Y%m%d-%H%M%S')}"
    backup.mkdir(exist_ok=True)
    (backup / "project.json").write_text(pj.read_text(encoding="utf-8"), encoding="utf-8")
    write_draft_texts(new, texts)
    tmp = pj.with_suffix(".json.tmp")
    tmp.write_text(json.dumps({k: v for k, v in new.items() if k != "asset_meta" or True}, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(pj)
    log.append(f"已写盘；旧文件备份在 {backup.name}/project.json")
    return log
