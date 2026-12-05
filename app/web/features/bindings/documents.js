// 自动拆分自 shell/bindings.js 的「事件绑定」分区；只搬位置，行为不变。
import { $ } from "../../core/dom.js";
import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../../core/constants.js";
import { api, hasBridge, openImageViewer, openPath, pickFiles, pickFilesAny, pickFolder, pickImage, pickSaveDir, pickTextFile, readTextFile, saveTextFile, uploadDialog, whenBridgeReady } from "../../services/index.js";
import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../../config.js";

export class DocumentsBindings {

  bindImagePane() {
    // 原图
    $("btn-hide-image").addEventListener("click", () => this.toggleImage());
    $("btn-popout").addEventListener("click", () => this.popoutImage());
  }

  bindContextMenus() {
    // 右键菜单：编辑区 / 文档列表（列表在 sidebar.js 里回调）
    this.el.textarea.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      this.openEditorMenu(event.clientX, event.clientY);
    });
    // 行号槽右键：直接把这一行标为已核对（取消标红）
    this.el.gutter.addEventListener("contextmenu", (event) => {
      const node = event.target.closest(".ln");
      if (!node) return;
      event.preventDefault();
      this.openGutterMenu(Number(node.dataset.line), event.clientX, event.clientY);
    });
    this.el.imageEl.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      this.openImageMenu(event.clientX, event.clientY);
    });
    document.addEventListener("contextmenu", (event) => {
      // 其它地方右键不再弹系统菜单里一堆无关项，保持安静
      if (event.target.closest("#sidebar, #tabs, #statusbar")) event.preventDefault();
    });
    // 单击：跳到对应的文本行；双击：切换「适宽 / 放大」
    this.el.imageEl.addEventListener("click", (event) => {
      if (this.overlayClickable()) {
        this.onImageClick(event);
        return;
      }
      this.toggleImageFit();
    });
    this.el.imageEl.addEventListener("dblclick", (event) => {
      event.preventDefault();
      this.toggleImageFit();
    });
    this.el.imageEl.addEventListener("load", () => this.scheduleOverlay());
    if (window.ResizeObserver) {
      this.imageObserver = new ResizeObserver(() => this.scheduleOverlay());
      this.imageObserver.observe(this.el.imageStage);
      this.imageObserver.observe(this.el.imageEl);
    }
    $("image-stage").addEventListener("wheel", (event) => {
      if (event.ctrlKey) this.zoomImage(event);
    }, { passive: false });
  }

  bindOutputPanel() {
    // 输出面板
    $("status-panel").addEventListener("click", () => this.togglePanel());
    $("btn-panel-close").addEventListener("click", () => this.togglePanel());
    // 状态栏问题
    $("status-problems").addEventListener("click", () => this.sidebar.setView("problems"));
    $("status-lex").addEventListener("click", () => void this.startLexReview(false));
    $("lr-pause").addEventListener("click", () => this.pauseLexReview());
    $("lr-undo").addEventListener("click", () => void this.undoLexStep());
    $("lr-apply").addEventListener("click", () => void this.applyContextEdit());
  }
}
