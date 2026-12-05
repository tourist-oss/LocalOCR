// 自动拆分自 shell/bindings.js 的「事件绑定」分区；只搬位置，行为不变。
import { $ } from "../../core/dom.js";
import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../../core/constants.js";
import { api, hasBridge, openImageViewer, openPath, pickFiles, pickFilesAny, pickFolder, pickImage, pickSaveDir, pickTextFile, readTextFile, saveTextFile, uploadDialog, whenBridgeReady } from "../../services/index.js";
import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../../config.js";

export class ManuscriptBindings {

  bindDocToolbar() {
    // 文档工具栏
    this.on($("btn-add-files"), "click", () => this.addFiles());
    this.on($("btn-add-folder"), "click", () => this.addFolder());
    this.on($("btn-export"), "click", () => this.exportNow());
    this.on($("btn-start"), "click", () => this.start());
    this.on($("btn-stop"), "click", () => this.stop());
    this.on($("btn-retry-failed"), "click", () => this.retry());
    this.on($("btn-retry-one"), "click", () => this.retry(this.currentId ? [this.currentId] : null));
    this.on($("status-panel"), "click", () => this.toggleOcrPanel());
    this.on($("btn-ocr-close"), "click", () => this.toggleOcrPanel(false));
    this.on($("btn-ocr-more"), "click", () => {
      this.openHandDialog();
      this.el.docList?.parentElement?.scrollIntoView({ block: "start" });
    });
    this.on($("btn-error-close"), "click", () => ($("error-bar").hidden = true));
    this.on($("btn-relink"), "click", () => this.relinkCurrent());
    this.on($("btn-new-text"), "click", () => this.newTextPage());
    this.on($("btn-import-txt"), "click", () => this.importTxt());
    this.on($("btn-outline"), "click", () => this.outlineFromFile());

    this.on($("btn-outline-add"), "click", () => this.addOutlineNode("", -1, ""));
    this.on($("btn-outline-expand"), "click", () => this.setOutlineCollapsedAll(false));
    this.on($("btn-outline-collapse"), "click", () => this.setOutlineCollapsedAll(true));
    this.on($("outline-filter"), "input", () => this.renderOutline());
    if ($("btn-empty-new")) this.on($("btn-empty-new"), "click", () => this.newTextPage());
  }

  bindDropFiles() {
    // 拖放图片
    this.on(document, "dragover", (event) => event.preventDefault());
    this.on(document, "drop", async (event) => {
      event.preventDefault();
      const files = [...(event.dataTransfer?.files || [])];
      const images = files.filter((file) => file.type.startsWith("image/"));
      if (!images.length) return;
      for (const file of images) {
        try {
          await api.upload(file);
        } catch (error) {
          this.toast(error.message, true);
        }
      }
      this.toast(`已添加 ${images.length} 张`);
      this.lastRev = 0;
      await this.refresh();
    });
  }
}
