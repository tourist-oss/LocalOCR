// 大纲域：大纲树、节点布局、绑定章节、按大纲建章。
import { request, postJSON } from "./client.js";

export const outlineApi = {
  // 读取整棵大纲
  outline: () => request("/api/outline"),
  // 解析大纲文件（.md/.txt/.xmind）或按标题批量建章（同一后端接口）
  pagesOutline: (path, preview = true) => postJSON("/api/pages/outline", { path, preview }),
  createPages: (titles, chap = "") => postJSON("/api/pages/outline", { titles, chap }),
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
};
