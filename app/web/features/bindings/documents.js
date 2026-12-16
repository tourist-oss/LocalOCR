// 自动拆分自 shell/bindings.js 的「事件绑定」分区；只搬位置，行为不变。
import { $ } from "../../core/dom.js";
// import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../../core/constants.js";
// import { api, hasBridge, openImageViewer, openPath, pickFiles, pickFilesAny, pickFolder, pickImage, pickSaveDir, pickTextFile, readTextFile, saveTextFile, uploadDialog, whenBridgeReady } from "../../services/index.js";
// import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../../config.js";

export class DocumentsBindings {

  bindImagePane() {
    // 原图
    this.on($("btn-hide-image"), "click", () => this.toggleImage());
    this.on($("btn-popout"), "click", () => this.popoutImage());
    // 疑似润色行的折叠提示条
    this.on($("btn-polish-toggle"), "click", () => this.togglePolish());
    this.on($("btn-polish-close"), "click", () => this.hidePolish());
  }

  bindContextMenus() {
    // 右键菜单：编辑区 / 文档列表（列表在 sidebar.js 里回调）
    this.on(this.el.textarea, "contextmenu", (event) => {
      event.preventDefault();
      this.openEditorMenu(event.clientX, event.clientY);
    });
    // 行号槽右键：直接把这一行标为已核对（取消标红）
    this.on(this.el.gutter, "contextmenu", (event) => {
      const node = event.target.closest(".ln");
      if (!node) return;
      event.preventDefault();
      this.openGutterMenu(Number(node.dataset.line), event.clientX, event.clientY);
    });
    this.on(this.el.imageEl, "contextmenu", (event) => {
      event.preventDefault();
      this.openImageMenu(event.clientX, event.clientY);
    });
    this.on(document, "contextmenu", (event) => {
      // 其它地方右键不再弹系统菜单里一堆无关项，保持安静
      if (event.target.closest("#sidebar, #tabs, #statusbar")) event.preventDefault();
    });
    // 单击：跳到对应的文本行；双击：切换「适宽 / 放大」
    this.on(this.el.imageEl, "click", (event) => {
      if (this.overlayClickable()) {
        this.onImageClick(event);
        return;
      }
      this.toggleImageFit();
    });
    this.on(this.el.imageEl, "dblclick", (event) => {
      event.preventDefault();
      this.toggleImageFit();
    });
    this.on(this.el.imageEl, "load", () => this.scheduleOverlay());
    if (window.ResizeObserver) {
      this.imageObserver = new ResizeObserver(() => this.scheduleOverlay());
      this.imageObserver.observe(this.el.imageStage);
      this.imageObserver.observe(this.el.imageEl);
      this.cleanup(() => {
        this.imageObserver.disconnect();
        this.imageObserver = null;
      });
    }
    this.on($("image-stage"), "wheel", (event) => {
      if (event.ctrlKey) this.zoomImage(event);
    }, { passive: false });
  }

  bindOutputPanel() {
    // 输出面板
    this.on($("status-panel"), "click", () => this.togglePanel());
    this.on($("btn-panel-close"), "click", () => this.togglePanel());
    // 状态栏问题
    this.on($("status-problems"), "click", () => this.sidebar.setView("problems"));
    this.on($("status-lex"), "click", () => void this.startLexReview(false));
    this.on($("lr-pause"), "click", () => this.pauseLexReview());
    this.on($("lr-undo"), "click", () => void this.undoLexStep());
    this.on($("lr-apply"), "click", () => void this.applyContextEdit());
  }
}
