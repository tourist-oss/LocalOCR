// 资料库域：项目内 assets 的增删改与打开。
import { request, postJSON } from "./client.js";

export const assetsApi = {
  assetMeta: (name, patch) => postJSON("/api/asset/meta", { name, ...patch }),
  assets: () => request("/api/assets"),
  addAssets: (paths) => postJSON("/api/assets/add", { paths }),
  assetNew: (title, kind = "note") => postJSON("/api/asset/new", { title, kind }),
  assetRename: (name, next) => postJSON("/api/asset/rename", { name, new: next }),
  assetDelete: (name) => postJSON("/api/asset/delete", { name }),
  openAsset: (name) => postJSON("/api/assets/open", { name }),
};
