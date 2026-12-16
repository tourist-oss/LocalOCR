// 自动拆分自 app.js 的「提示」分区；行为与拆分前一致。
import { $ } from "../core/dom.js";
// import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../core/constants.js";
// import { api, hasBridge, openImageViewer, openPath, pickFiles, pickFilesAny, pickFolder, pickImage, pickSaveDir, pickTextFile, readTextFile, saveTextFile, uploadDialog, whenBridgeReady } from "../services/index.js";
// import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../config.js";

export class ToastFeature {
  // ------------------------------------------------------------ 提示
  toast(message, isError = false, action = null) {
    const node = $("toast");
    node.textContent = "";
    node.appendChild(document.createTextNode(message));  // R7：一律 textContent，绝不拼 innerHTML
    if (action && typeof action.run === "function") {
      const button = document.createElement("button");
      button.className = "toast-action";
      button.textContent = action.label;
      button.addEventListener("click", () => {
        node.classList.remove("show");
        setTimeout(() => (node.hidden = true), 200);
        action.run();
      });
      node.appendChild(button);
    }
    node.className = isError ? "err show" : "show";
    node.hidden = false;
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => {
      node.classList.remove("show");
      setTimeout(() => (node.hidden = true), 220);
    }, isError ? 4200 : action ? 6000 : 2400);
  }

  updateStatusBar() {
    // 光标与字数由 editor.onCursor 更新，这里只处理保存态提示
    const engine = $("status-engine");
    if (this.editor.dirty) {
      engine.textContent = "● 未保存";
      engine.classList.add("busy");
    } else if (this.snapshot && !this.snapshot.running) {
      engine.classList.remove("busy");
      engine.textContent = this.snapshot.pages.length ? "就绪" : "空列表";
    }
  }

}
