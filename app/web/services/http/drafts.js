// 正文域：章 → 稿链的读写与导入。
import { request, postJSON } from "./client.js";

export const draftsApi = {
  importDrafts: (payload) => postJSON("/api/draft/import", payload),
  draftUndo: (pageIds, draftIds) => postJSON("/api/draft/undo", { pageIds, draftIds }),
  draft: (id) => request(`/api/draft?id=${encodeURIComponent(id)}`),
  draftNew: (chap, title = "", text = "") => postJSON("/api/draft/new", { chap, title, text }),
  draftSave: (id, text) => postJSON("/api/draft/save", { id, text }),
  draftDuplicate: (id) => postJSON("/api/draft/duplicate", { id }),
  draftCurrent: (id) => postJSON("/api/draft/current", { id }),
  draftFinal: (id) => postJSON("/api/draft/final", { id }),
  draftRename: (id, title) => postJSON("/api/draft/rename", { id, title }),
  draftDelete: (id) => postJSON("/api/draft/delete", { id }),
};
