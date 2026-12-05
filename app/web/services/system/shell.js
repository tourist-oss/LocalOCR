// 打开本地资源：导出目录、独立原图窗。桌面壳优先走原生，浏览器回退到后端/新标签。
import { postJSON } from "../http/client.js";
import { hasBridge } from "./bridge.js";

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
