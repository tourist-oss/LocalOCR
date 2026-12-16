// 自动拆分自 app.js 的「视图」分区；行为与拆分前一致。
import { $ } from "../core/dom.js";
// import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../core/constants.js";
// import { api, hasBridge, openImageViewer, openPath, pickFiles, pickFilesAny, pickFolder, pickImage, pickSaveDir, pickTextFile, readTextFile, saveTextFile, uploadDialog, whenBridgeReady } from "../services/index.js";
// import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../config.js";

export class ViewFeature {
  // ------------------------------------------------------------ 视图
  toggleSidebar() {
    this.sidebarHidden = !this.sidebarHidden;
    $("sidebar").hidden = this.sidebarHidden;
    $("splitter").hidden = this.sidebarHidden;
    document.documentElement.style.setProperty(
      "--sidebar-w",
      this.sidebarHidden ? "0px" : `${this.settings.sidebar_width || 300}px`
    );
  }

  toggleImage() {
    const pane = this.el.imagePane;
    pane.hidden = !pane.hidden;
    this.settings.show_image = !pane.hidden;
    $("set-image").checked = !pane.hidden;
    this.persistSettings({ show_image: !pane.hidden });
    if (!pane.hidden && this.currentId) this.showImage(this.currentId, this.el.imageName.textContent);
  }

  togglePanel() {
    this.el.panel.hidden = !this.el.panel.hidden;
    if (!this.el.panel.hidden && this.snapshot) this.renderLogs(this.snapshot.logs || []);
  }

  toggleTheme() {
    const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    $("set-theme").value = next;
    this.persistSettings({ theme: next });
    this.editor.scheduleMinimap(0);
  }

  toggleFocus() {
    document.body.classList.toggle("focus");
    setTimeout(() => this.editor.scheduleMinimap(0), 120);
  }

  zoomImage(event) {
    if (!this.currentId) return;
    event.preventDefault();
    const img = this.el.imageEl;
    const current = img.getBoundingClientRect().width || img.naturalWidth;
    const next = Math.max(80, Math.min(4000, current * (event.deltaY < 0 ? 1.15 : 0.87)));
    img.style.maxWidth = "none";
    img.style.width = `${next}px`;
    this.scheduleOverlay();
  }

  bindSplitter(node, onMove, onEnd) {
    node.addEventListener("mousedown", (event) => {
      event.preventDefault();
      node.classList.add("dragging");
      const move = (moveEvent) => onMove(moveEvent);
      const up = () => {
        node.classList.remove("dragging");
        document.removeEventListener("mousemove", move);
        document.removeEventListener("mouseup", up);
        onEnd();
        this.editor.scheduleMinimap(0);
      };
      document.addEventListener("mousemove", move);
      document.addEventListener("mouseup", up);
    });
  }
}
