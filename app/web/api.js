// 与本地 HTTP 服务通信 + pywebview 原生桥
import { THUMB_SIZE } from "./config.js";

async function request(url, options = {}) {
  const response = await fetch(url, options);
  const type = response.headers.get("content-type") || "";
  const data = type.includes("application/json")
    ? await response.json().catch(() => ({}))
    : await response.text();
  if (!response.ok) {
    const message = (data && data.error) || `请求失败（${response.status}）`;
    throw new Error(message);
  }
  return data;
}

function postJSON(url, body) {
  return request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body || {}),
  });
}

function getJSON(url) {
  return request(url);
}

export const api = {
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
  // 词库：像输入法词库一样维护「认识的字词」，不认识的标出来
  lexicon: () => request("/api/lexicon"),
  lexiconPage: (id) => request(`/api/lexicon/page?id=${encodeURIComponent(id)}`),
  lexiconToggle: (enabled) => postJSON("/api/lexicon/toggle", { enabled }),
  lexiconAdd: (words, scope = "project") => postJSON("/api/lexicon/add", { words, scope }),
  lexiconIgnore: (words) => postJSON("/api/lexicon/ignore", { words }),
  lexiconRemove: (word, scope = "project") => postJSON("/api/lexicon/remove", { word, scope }),
  lexiconLists: () => request("/api/lexicon/lists"),
  lexiconMerge: (from, to, words = null) =>
    postJSON("/api/lexicon/merge", { from, to, words }),
  lexiconUnignore: (words) => postJSON("/api/lexicon/unignore", { words }),
  lexicalExportUrl: (scope = "user") =>
    `/api/lexicon/export?scope=${encodeURIComponent(scope)}`,
  lexiconImport: (path, scope = "user") => postJSON("/api/lexicon/import", { path, scope }),
  lexiconComplete: (tail, manual = false) =>
    request(`/api/lexicon/complete?tail=${encodeURIComponent(tail)}${manual ? "&manual=1" : ""}`),
  completeToggle: (enabled) => postJSON("/api/complete/toggle", { enabled }),
  targetsToggle: (enabled) => postJSON("/api/targets/toggle", { enabled }),
  // 专名基准（人物 / 设定）：正文里形近、同音的错写会被标出来
  canon: () => request("/api/canon"),
  canonPage: (id) => request(`/api/canon/page?id=${encodeURIComponent(id)}`),
  canonSave: (kind, content) => postJSON("/api/canon/save", { kind, content }),
  formatPlan: (id, rules) => postJSON("/api/format/plan", { page: id, rules }),
  formatApply: (id, rules) => postJSON("/api/format/apply", { page: id, rules }),
  settings: () => request("/api/settings"),
  saveSettings: (data) => postJSON("/api/settings", data),
  exportTo: (payload) =>
    postJSON("/api/export", typeof payload === "string" ? { dir: payload } : payload),
  projects: () => request("/api/projects"),
  projectNew: (name, paths = []) => postJSON("/api/project/new", { name, paths }),
  projectAdopt: (name) => postJSON("/api/project/adopt", { name }),
  projectOpen: (slug) => postJSON("/api/project/open", { slug }),
  projectClose: () => postJSON("/api/project/close", {}),
  projectRename: (name) => postJSON("/api/project/rename", { name }),
  projectDelete: (slug) => postJSON("/api/project/delete", { slug }),
  projectMerge: (sep, marks) => postJSON("/api/project/merge", { sep, marks }),
  reorder: (ids) => postJSON("/api/reorder", { ids }),
  // 写作：文本页 / 占位页 / 导入 / 大纲 / 卷章 / 资料
  newPage: (payload) => postJSON("/api/page/new", payload),
  importPage: (path, chap = "") => postJSON("/api/page/import", { path, chap }),
  renamePage: (id, name) => postJSON("/api/page/rename", { id, name }),
  outline: (path, preview = true) => postJSON("/api/pages/outline", { path, preview }),
  createPages: (titles, chap = "") => postJSON("/api/pages/outline", { titles, chap }),
  movePages: (ids, chap) => postJSON("/api/pages/move", { ids, chap }),
  volumeNew: (title) => postJSON("/api/volume/new", { title }),
  volumeRename: (id, title) => postJSON("/api/volume/rename", { id, title }),
  volumeDelete: (id) => postJSON("/api/volume/delete", { id }),
  chapterNew: (vol, title) => postJSON("/api/chapter/new", { vol, title }),
  chapterRename: (id, title) => postJSON("/api/chapter/rename", { id, title }),
  chapterDelete: (id, force = false) => postJSON("/api/chapter/delete", { id, force }),
  importDrafts: (payload) => postJSON("/api/draft/import", payload),
  draftUndo: (pageIds, draftIds) => postJSON("/api/draft/undo", { pageIds, draftIds }),
  draft: (id) => getJSON(`/api/draft?id=${encodeURIComponent(id)}`),
  draftNew: (chap, title = "", text = "") => postJSON("/api/draft/new", { chap, title, text }),
  draftSave: (id, text) => postJSON("/api/draft/save", { id, text }),
  draftDuplicate: (id) => postJSON("/api/draft/duplicate", { id }),
  draftCurrent: (id) => postJSON("/api/draft/current", { id }),
  draftFinal: (id) => postJSON("/api/draft/final", { id }),
  draftRename: (id, title) => postJSON("/api/draft/rename", { id, title }),
  draftDelete: (id) => postJSON("/api/draft/delete", { id }),
  batches: () => getJSON("/api/batches"),

  outline: () => getJSON("/api/outline"),
  migrateScan: () => getJSON("/api/migrate/scan"),
  migrateRun: (slugs) => postJSON("/api/migrate/run", { slugs }),
  outlineAdd: (parent = "", index = -1, title = "") =>
    postJSON("/api/outline/add", { parent, index, title }),
  outlineRename: (id, title) => postJSON("/api/outline/rename", { id, title }),
  outlineDelete: (id) => postJSON("/api/outline/delete", { id }),
  outlineMove: (id, parent = "", index = -1) =>
    postJSON("/api/outline/move", { id, parent, index }),
  outlineCollapse: (id, collapsed) => postJSON("/api/outline/collapse", { id, collapsed }),
  outlineBlock: (id, text) => postJSON("/api/outline/block", { id, text }),
  outlineAttach: (node, name) => postJSON("/api/outline/attach", { node, name }),
  outlineDetach: (node) => postJSON("/api/outline/detach", { node }),
  outlinePositions: (items) => postJSON("/api/outline/positions", { items }),
  outlineResetLayout: () => postJSON("/api/outline/layout-reset", {}),
  outlineBind: (node, chap) => postJSON("/api/outline/bind", { node, chap }),
  outlineUnbind: (node, chap) => postJSON("/api/outline/unbind", { node, chap }),
  exportBuild: (payload) => postJSON("/api/export/build", payload),
  assetMeta: (name, patch) => postJSON("/api/asset/meta", { name, ...patch }),
  assets: () => request("/api/assets"),
  addAssets: (paths) => postJSON("/api/assets/add", { paths }),
  assetNew: (title, kind = "note") => postJSON("/api/asset/new", { title, kind }),
  assetRename: (name, next) => postJSON("/api/asset/rename", { name, new: next }),
  assetDelete: (name) => postJSON("/api/asset/delete", { name }),
  batchRename: (id, title) => postJSON("/api/batch/rename", { id, title }),
  openAsset: (name) => postJSON("/api/assets/open", { name }),
  merge: (sep = "blank", marks = false) =>
    request(`/api/merge?sep=${encodeURIComponent(sep)}&marks=${marks ? 1 : 0}`),
  mergeExport: (payload) => postJSON("/api/merge/export", payload),
  saveRules: (rules) => postJSON("/api/rules", { rules }),
  rulePresets: () => getJSON("/api/rules/presets"),
  applyRules: () => postJSON("/api/rules/apply", {}),
  applyPreprocess: (ids = null, keepText = true) =>
    postJSON("/api/preprocess/apply", {
      ...(ids ? { ids } : {}),
      keep_text: keepText,
    }),
  relink: (id, path) => postJSON("/api/relink", { id, path }),
  imageUrl: (id, raw = false) => `/api/image?id=${encodeURIComponent(id)}&raw=${raw ? 1 : 0}&v=${Date.now()}`,
  thumbUrl: (id, size = THUMB_SIZE) => `/api/thumb?id=${encodeURIComponent(id)}&size=${size}`,
  async upload(file) {
    const response = await fetch(`/api/upload?name=${encodeURIComponent(file.name)}`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: file,
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || "上传失败");
    }
    return response.json();
  },
};

// ------------------------------------------------------------ pywebview 桥
export function hasBridge() {
  return !!(window.pywebview && window.pywebview.api);
}

export function whenBridgeReady(callback, timeout = 1500) {
  if (hasBridge()) {
    callback();
    return;
  }
  let done = false;
  const fire = () => {
    if (done || !hasBridge()) return;
    done = true;
    callback();
  };
  window.addEventListener("pywebviewready", fire);
  setTimeout(fire, timeout);
}

export async function pickFiles() {
  if (!hasBridge()) return null;
  return (await window.pywebview.api.pick_files()) || [];
}

export async function pickFolder() {
  if (!hasBridge()) return null;
  return (await window.pywebview.api.pick_folder()) || [];
}

export async function pickSaveDir() {
  if (!hasBridge()) return null;
  return (await window.pywebview.api.pick_save_dir()) || [];
}

// 选单张图片：桌面壳用原生对话框，浏览器里走上传（上传后落在临时目录，路径仍可用）
export async function pickImage() {
  if (hasBridge() && typeof window.pywebview.api.pick_image === "function") {
    const picked = (await window.pywebview.api.pick_image()) || [];
    return picked[0] || "";
  }
  const results = await uploadDialog(false);
  const ok = results.find((item) => item.ok && item.path);
  return ok ? ok.path : "";
}

// 保存一份文本到用户选的位置（设置导出用）；返回路径，取消返回空串
export async function saveTextFile(name, content) {
  if (hasBridge() && typeof window.pywebview.api.save_json === "function") {
    return (await window.pywebview.api.save_json(name, content)) || "";
  }
  const blob = new Blob([content], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  return name;
}

// 选一个 JSON 文件读回文本（设置导入用）
export function readTextFile(accept = ".json") {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.style.display = "none";
    document.body.appendChild(input);
    input.addEventListener("change", async () => {
      const file = (input.files || [])[0];
      input.remove();
      if (!file) return resolve("");
      resolve(await file.text());
    });
    input.click();
  });
}

// 打开导出目录（桌面壳里用资源管理器；浏览器回退时由后端尽力而为）
export async function openPath(path) {
  if (!path) return false;
  if (hasBridge() && typeof window.pywebview.api.open_path === "function") {
    try {
      await window.pywebview.api.open_path(path);
      return true;
    } catch {
      /* 落到下面的后端接口 */
    }
  }
  try {
    await postJSON("/api/open-path", { path });
    return true;
  } catch {
    return false;
  }
}

// 选一个文本文件（导入章节 / 大纲建章用）
export async function pickTextFile(accept = ".txt,.md,.markdown") {
  if (hasBridge() && typeof window.pywebview.api.pick_text === "function") {
    const picked = (await window.pywebview.api.pick_text()) || [];
    return picked[0] || "";
  }
  const results = await uploadDialog(false, accept);
  const ok = results.find((item) => item.ok && item.path);
  return ok ? ok.path : "";
}

// 资料库：任意类型、可多选
export async function pickFilesAny() {
  if (hasBridge() && typeof window.pywebview.api.pick_any === "function") {
    return (await window.pywebview.api.pick_any()) || [];
  }
  const results = await uploadDialog(true, "");
  return results.filter((item) => item.ok && item.path).map((item) => item.path);
}

// 在独立置顶小窗里打开原图（桌面壳新开一个 WebView2 窗口；浏览器里退化成新标签）
export async function openImageViewer(id, name = "", raw = false) {
  const query = `id=${encodeURIComponent(id)}${raw ? "&raw=1" : ""}${name ? `&name=${encodeURIComponent(name)}` : ""}`;
  const url = `${location.origin}/window/image?${query}`;
  if (hasBridge() && typeof window.pywebview.api.open_image_window === "function") {
    try {
      const ok = await window.pywebview.api.open_image_window(url, name || "原图");
      if (ok) return true;
    } catch {
      /* 落到下面的浏览器回退 */
    }
  }
  const win = window.open(url, `localocr-image-${id}`, "popup,width=620,height=520");
  return Boolean(win);
}

// 浏览器回退：<input type=file> 上传
export function uploadDialog(multiple = true, accept = "image/*") {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.multiple = multiple;
    input.style.display = "none";
    document.body.appendChild(input);
    input.addEventListener("change", async () => {
      const files = Array.from(input.files || []);
      input.remove();
      const results = [];
      for (const file of files) {
        try {
          results.push(await api.upload(file));
        } catch (error) {
          results.push({ ok: false, error: error.message });
        }
      }
      resolve(results);
    });
    input.click();
  });
}
