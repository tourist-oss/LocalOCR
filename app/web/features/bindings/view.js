// 自动拆分自 shell/bindings.js 的「事件绑定」分区；只搬位置，行为不变。
import { $ } from "../../core/dom.js";
// import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../../core/constants.js";
// import { api, hasBridge, openImageViewer, openPath, pickFiles, pickFilesAny, pickFolder, pickImage, pickSaveDir, pickTextFile, readTextFile, saveTextFile, uploadDialog, whenBridgeReady } from "../../services/index.js";
// import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../../config.js";

export class ViewBindings {

  bindActivityBar() {
    // 活动栏
    for (const button of document.querySelectorAll(".act[data-view]")) {
      this.on(button, "click", () => {
        const view = button.dataset.view;
        if (view === "outline") {
          this.openOutlineTab();
          return;
        }
        if (view === "manuscript") {
          this.openHandDialog();
          return;
        }
        if (view === "settings") {
          this.sidebar.setView("settings");
          document.documentElement.style.setProperty(
            "--sidebar-w",
            `${this.settings.sidebar_width || 300}px`
          );
          void this.scanLegacy();
          return;
        }
        this.sidebar.setView(view);
      });
    }
    this.on($("btn-toggle-image"), "click", () => this.toggleImage());
    this.on($("btn-import-draft"), "click", () => this.importToDrafts());
    this.on($("btn-ack-page"), "click", () => this.ackWholePage());
    this.on($("btn-bind-close"), "click", () => this.closeBindDialog());
    this.on($("btn-bind-cancel"), "click", () => this.closeBindDialog());
    this.on($("bind-vol"), "change", () => this.renderBindChapters());
    this.on($("bind-chap"), "change", () => this.renderBindResults());
    this.on($("bind-search"), "input", () => this.renderBindResults());
    this.on($("btn-draft-cancel"), "click", () => { $("draft-dialog").hidden = true; });
    this.on($("btn-draft-run"), "click", () => this.runImportDrafts());
  }

  bindSplitters() {
    // 拖拽侧栏宽度
    this.bindSplitter($("splitter"), (event) => {
      const width = Math.max(220, Math.min(520, event.clientX));
      document.documentElement.style.setProperty("--sidebar-w", `${width}px`);
      this.settings.sidebar_width = width;
    }, () => this.persistSettings({ sidebar_width: this.settings.sidebar_width }));
    // 拖拽原图宽度（原图在右侧，向左拖变宽）
    this.bindSplitter($("split-image"), (event) => {
      const rect = $("editor-wrap").getBoundingClientRect();
      const percent = ((rect.right - event.clientX) / rect.width) * 100;
      const clamped = Math.max(18, Math.min(60, percent));
      document.documentElement.style.setProperty("--image-w", `${clamped}%`);
      this.settings.image_width = Math.round(clamped);
    }, () => this.persistSettings({ image_width: this.settings.image_width }));
  }

  bindWindowResize() {
    // 窗口尺寸变化 → 重绘 minimap
    this.on(window, "resize", () => {
      clearTimeout(this.resizeTimer);
      this.resizeTimer = setTimeout(() => this.editor.scheduleMinimap(0), 150);
    });
    // 关窗/刷新前把编辑器里没落盘的正文冲一次（自动保存有 2.5s 防抖，
    // 否则打完字马上关窗，最后几秒的内容会丢）
    this.on(window, "beforeunload", () => this.flushUnsaved());
    this.cleanup(() => clearTimeout(this.resizeTimer));
  }
}
