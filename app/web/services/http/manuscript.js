// 手稿/识别域：图片页、识别任务、页面读写、核对、原图 URL。
import { request, postJSON, apiToken } from "./client.js";
import { THUMB_SIZE } from "../../config.js";

export const manuscriptApi = {
  state: (rev = 0) => request(`/api/state?rev=${rev}`),
  add: (paths) => postJSON("/api/add", { paths }),
  remove: (ids) => postJSON("/api/remove", { ids }),
  restore: () => postJSON("/api/restore", {}),
  clear: () => postJSON("/api/clear", {}),
  start: (tier, ids, keepText = false, overwrite = false) =>
    postJSON("/api/start", {
      tier,
      ...(ids && ids.length ? { ids } : {}),
      ...(keepText ? { keep_text: true } : {}),
      ...(overwrite ? { overwrite: true } : {}),
    }),
  stop: () => postJSON("/api/stop", {}),
  retry: (ids, keepText = false, overwrite = false) =>
    postJSON("/api/retry", {
      ...(ids && ids.length ? { ids } : {}),
      ...(keepText ? { keep_text: true } : {}),
      ...(overwrite ? { overwrite: true } : {}),
    }),
  page: (id) => request(`/api/page?id=${encodeURIComponent(id)}`),
  save: (id, text) => postJSON("/api/page/save", { id, text }),
  // 标记 / 取消标记「已人工核对」的行：不再标红、不进问题列表
  ackLines: (id, lines, acked = true) => postJSON("/api/line/ack", { id, lines, acked }),
  search: (q) => request(`/api/search?q=${encodeURIComponent(q)}`),
  newPage: (payload) => postJSON("/api/page/new", payload),
  importPage: (path, chap = "") => postJSON("/api/page/import", { path, chap }),
  renamePage: (id, name) => postJSON("/api/page/rename", { id, name }),
  movePages: (ids, chap) => postJSON("/api/pages/move", { ids, chap }),
  relink: (id, path) => postJSON("/api/relink", { id, path }),
  applyPreprocess: (ids = null, keepText = true) =>
    postJSON("/api/preprocess/apply", {
      ...(ids ? { ids } : {}),
      keep_text: keepText,
    }),
  imageUrl: (id, raw = false) => `/api/image?id=${encodeURIComponent(id)}&raw=${raw ? 1 : 0}&v=${Date.now()}`,
  thumbUrl: (id, size = THUMB_SIZE) => `/api/thumb?id=${encodeURIComponent(id)}&size=${size}`,
  async upload(file) {
    const response = await fetch(`/api/upload?name=${encodeURIComponent(file.name)}`, {
      method: "POST",
    headers: { "Content-Type": "application/octet-stream", "X-OCR-Token": apiToken() },
      body: file,
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || "上传失败");
    }
    return response.json();
  },
};
