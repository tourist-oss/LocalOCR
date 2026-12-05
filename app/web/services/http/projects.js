// 项目域：项目增删改查、卷/章结构、导出、拼接、迁移、排序。
import { request, postJSON } from "./client.js";

export const projectsApi = {
  exportTo: (payload) =>
    postJSON("/api/export", typeof payload === "string" ? { dir: payload } : payload),
  exportBuild: (payload) => postJSON("/api/export/build", payload),
  projects: () => request("/api/projects"),
  projectNew: (name, paths = []) => postJSON("/api/project/new", { name, paths }),
  projectAdopt: (name) => postJSON("/api/project/adopt", { name }),
  projectOpen: (slug) => postJSON("/api/project/open", { slug }),
  projectClose: () => postJSON("/api/project/close", {}),
  projectRename: (name) => postJSON("/api/project/rename", { name }),
  projectDelete: (slug) => postJSON("/api/project/delete", { slug }),
  projectMerge: (sep, marks) => postJSON("/api/project/merge", { sep, marks }),
  reorder: (ids) => postJSON("/api/reorder", { ids }),
  volumeNew: (title) => postJSON("/api/volume/new", { title }),
  volumeRename: (id, title) => postJSON("/api/volume/rename", { id, title }),
  volumeDelete: (id) => postJSON("/api/volume/delete", { id }),
  chapterNew: (vol, title) => postJSON("/api/chapter/new", { vol, title }),
  chapterRename: (id, title) => postJSON("/api/chapter/rename", { id, title }),
  chapterDelete: (id, force = false) => postJSON("/api/chapter/delete", { id, force }),
  batches: () => request("/api/batches"),
  batchRename: (id, title) => postJSON("/api/batch/rename", { id, title }),
  migrateScan: () => request("/api/migrate/scan"),
  migrateRun: (slugs) => postJSON("/api/migrate/run", { slugs }),
  merge: (sep = "blank", marks = false) =>
    request(`/api/merge?sep=${encodeURIComponent(sep)}&marks=${marks ? 1 : 0}`),
  mergeExport: (payload) => postJSON("/api/merge/export", payload),
};
