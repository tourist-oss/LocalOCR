// 自动拆分自 shell/bindings.js 的「事件绑定」分区；只搬位置，行为不变。
import { $ } from "../../core/dom.js";
import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../../core/constants.js";
import { api, hasBridge, openImageViewer, openPath, pickFiles, pickFilesAny, pickFolder, pickImage, pickSaveDir, pickTextFile, readTextFile, saveTextFile, uploadDialog, whenBridgeReady } from "../../services/index.js";
import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../../config.js";

export class ViewBindings {

  bindActivityBar() {
    // 活动栏
    for (const button of document.querySelectorAll(".act[data-view]")) {
      button.addEventListener("click", () => {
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
    $("btn-toggle-image").addEventListener("click", () => this.toggleImage());
    $("btn-import-draft").addEventListener("click", () => this.importToDrafts());
    $("btn-ack-page")?.addEventListener("click", () => this.ackWholePage());
    $("btn-bind-close")?.addEventListener("click", () => this.closeBindDialog());
    $("btn-bind-cancel")?.addEventListener("click", () => this.closeBindDialog());
    $("bind-vol")?.addEventListener("change", () => this.renderBindChapters());
    $("bind-chap")?.addEventListener("change", () => this.renderBindResults());
    $("bind-search")?.addEventListener("input", () => this.renderBindResults());
    $("btn-draft-cancel").addEventListener("click", () => { $("draft-dialog").hidden = true; });
    $("btn-draft-run").addEventListener("click", () => this.runImportDrafts());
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
    window.addEventListener("resize", () => {
      clearTimeout(this.resizeTimer);
      this.resizeTimer = setTimeout(() => this.editor.scheduleMinimap(0), 150);
    });
  }
}
