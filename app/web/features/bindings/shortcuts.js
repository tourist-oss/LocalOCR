// 自动拆分自 shell/bindings.js 的「事件绑定」分区；只搬位置，行为不变。
import { $ } from "../../core/dom.js";
// import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../../core/constants.js";
// import { api, hasBridge, openImageViewer, openPath, pickFiles, pickFilesAny, pickFolder, pickImage, pickSaveDir, pickTextFile, readTextFile, saveTextFile, uploadDialog, whenBridgeReady } from "../../services/index.js";
// import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../../config.js";

export class ShortcutsBindings {

  bindShortcuts() {
    // 全局快捷键
    this.on(document, "keydown", (event) => {
      const mod = event.ctrlKey || event.metaKey;
      const key = event.key;

      if (this.palette.isOpen) return;

      if (key === "Escape" && !$("bind-dialog").hidden) {
        event.preventDefault();
        this.closeBindDialog();
        return;
      }

      if (key === "F10" && event.shiftKey) {
        event.preventDefault();
        if (document.activeElement === this.el.textarea) {
          const rect = this.el.textarea.getBoundingClientRect();
          this.openEditorMenu(rect.left + 90, rect.top + 40);
        } else if (this.currentId) {
          const row = document.querySelector("#doc-list .row.active");
          const rect = row ? row.getBoundingClientRect() : null;
          this.openDocMenu(this.currentId, (rect?.left ?? 60) + 20, (rect?.top ?? 120) + 16);
        }
        return;
      }

      if (key === "F5" || (mod && key === "Enter")) {
        event.preventDefault();
        this.start();
      } else if (key === "Escape") {
        if (!$("hand-dialog").hidden) {
          this.closeHandDialog();
        } else if (!$("export-dialog").hidden) {
          $("export-dialog").hidden = true;
        } else if (!$("findbar").hidden) {
          this.closeFind();
        } else if (this.selectedIds.size) {
          this.clearDocSelection();
        } else if (!this.el.panel.hidden) {
          this.togglePanel();
        } else if (document.body.classList.contains("focus")) {
          this.toggleFocus();
        } else {
          this.stop();
        }
      } else if (key === "Delete" && this.selectedIds.size && document.activeElement !== this.el.textarea) {
        event.preventDefault();
        this.batchRemove();
      } else if (mod && !event.shiftKey && key.toLowerCase() === "n") {
        event.preventDefault();
        this.newTextPage();
      } else if (mod && !event.shiftKey && ["1", "2", "3"].includes(key)) {
        event.preventDefault();
        this.sidebar.setView({ 1: "project", 3: "problems" }[key] || "project");
      } else if (mod && event.shiftKey && key.toLowerCase() === "m") {
        event.preventDefault();
        this.toggleOcrPanel();
      } else if (mod && event.shiftKey && key.toLowerCase() === "v") {
        // Ctrl+Shift+V 在很多编辑器里是「粘贴为纯文本」，这里照办：
        // 焦点在正文里就插到光标处（不新建稿），焦点不在正文时才走「从剪贴板新建一稿」
        event.preventDefault();
        if (document.activeElement === this.el.textarea) {
          this.pasteIntoEditor();
        } else {
          this.clipboardTextPage();
        }
      } else if (mod && !event.shiftKey && key.toLowerCase() === "o") {
        event.preventDefault();
        this.addFiles();
      } else if (mod && event.shiftKey && key.toLowerCase() === "o") {
        event.preventDefault();
        this.addFolder();
      } else if (mod && key.toLowerCase() === "s") {
        event.preventDefault();
        this.saveCurrent();
      } else if (mod && key.toLowerCase() === "e") {
        event.preventDefault();
        this.exportNow();
      } else if (mod && key.toLowerCase() === "w") {
        event.preventDefault();
        this.tabs.closeActive();
      } else if (mod && key.toLowerCase() === "b") {
        event.preventDefault();
        this.toggleSidebar();
      } else if (mod && event.shiftKey && key.toLowerCase() === "f") {
        event.preventDefault();
        this.sidebar.focusSearch();
      } else if (mod && event.shiftKey && key.toLowerCase() === "p") {
        event.preventDefault();
        this.palette.toggle();
      } else if (mod && event.shiftKey && key.toLowerCase() === "r") {
        event.preventDefault();
        this.reocrCurrent();
      } else if (mod && !event.shiftKey && key.toLowerCase() === "p") {
        event.preventDefault();
        this.openHandDialog();
        $("doc-filter").focus();
        $("doc-filter").select();
      } else if (mod && key.toLowerCase() === "f") {
        event.preventDefault();
        this.openFind(false);
      } else if (mod && key.toLowerCase() === "h") {
        event.preventDefault();
        this.openFind(true);
      } else if (mod && key.toLowerCase() === "j") {
        event.preventDefault();
        this.nextReview();
      } else if (key === "F8") {
        event.preventDefault();
        this.nextReview();
      } else if (mod && event.altKey && key === "Enter") {
        event.preventDefault();
        this.ackWholePage();
      } else if (mod && event.altKey && key.toLowerCase() === "i") {
        event.preventDefault();
        this.toggleImage();
      } else if (mod && event.altKey && key.toLowerCase() === "m") {
        event.preventDefault();
        this.exportNow();
      } else if (mod && event.altKey && key.toLowerCase() === "p") {
        event.preventDefault();
        this.popoutImage();
      } else if (mod && event.altKey && key.toLowerCase() === "d") {
        event.preventDefault();
        this.toggleCompare();
        $("set-original").checked = this.compareOn;
      } else if (mod && event.altKey && key.toLowerCase() === "k") {
        event.preventDefault();
        if (this.lexReview && this.lexReview.pageId === this.currentId) {
          void this.startLexReview(true);
        } else {
          void this.startLexReview(false);
        }
      } else if (event.altKey && key === "ArrowUp") {
        event.preventDefault();
        this.moveDoc(-1);
      } else if (event.altKey && key === "ArrowDown") {
        event.preventDefault();
        this.moveDoc(1);
      } else if (key === "F11") {
        event.preventDefault();
        this.toggleFocus();
      } else if (mod && key === "Tab") {
        event.preventDefault();
        this.tabs.cycle(event.shiftKey ? -1 : 1);
      } else if (mod && (key === "=" || key === "+")) {
        event.preventDefault();
        const size = Math.min(28, Number(this.settings.font_size || 15) + 1);
        $("set-font").value = String(size);
        $("set-font-val").textContent = String(size);
        this.editor.setFontSize(size);
        this.persistSettings({ font_size: size });
      } else if (mod && key === "-") {
        event.preventDefault();
        const size = Math.max(10, Number(this.settings.font_size || 15) - 1);
        $("set-font").value = String(size);
        $("set-font-val").textContent = String(size);
        this.editor.setFontSize(size);
        this.persistSettings({ font_size: size });
      } else if (mod && key === "0") {
        event.preventDefault();
        $("set-font").value = "15";
        $("set-font-val").textContent = "15";
        this.editor.setFontSize(15);
        this.persistSettings({ font_size: 15 });
      }
    });
  }
}
