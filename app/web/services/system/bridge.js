// 桌面壳桥：检测 pywebview 注入的 API 是否可用。
// 换内核（WebView2 固定版 / QtWebEngine）时，这一层是唯一需要改的地方之一。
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
