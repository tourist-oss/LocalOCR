// 自动拆分自 shell/bindings.js 的「事件绑定」分区；只搬位置，行为不变。
import { $ } from "../../core/dom.js";
import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../../core/constants.js";
import { api, hasBridge, openImageViewer, openPath, pickFiles, pickFilesAny, pickFolder, pickImage, pickSaveDir, pickTextFile, readTextFile, saveTextFile, uploadDialog, whenBridgeReady } from "../../services/index.js";
import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../../config.js";

export class ManuscriptBindings {

  bindDocToolbar() {
    // 文档工具栏
    $("btn-add-files").addEventListener("click", () => this.addFiles());
    $("btn-add-folder").addEventListener("click", () => this.addFolder());
    $("btn-export").addEventListener("click", () => this.exportNow());
    $("btn-start").addEventListener("click", () => this.start());
    $("btn-stop").addEventListener("click", () => this.stop());
    $("btn-retry-failed").addEventListener("click", () => this.retry());
    $("btn-retry-one").addEventListener("click", () => this.retry(this.currentId ? [this.currentId] : null));
    $("status-panel")?.addEventListener("click", () => this.toggleOcrPanel());
    $("btn-ocr-close")?.addEventListener("click", () => this.toggleOcrPanel(false));
    $("btn-ocr-more")?.addEventListener("click", () => {
      this.openHandDialog();
      this.el.docList?.parentElement?.scrollIntoView({ block: "start" });
    });
    $("btn-error-close").addEventListener("click", () => ($("error-bar").hidden = true));
    $("btn-relink").addEventListener("click", () => this.relinkCurrent());
    $("btn-new-text").addEventListener("click", () => this.newTextPage());
    $("btn-import-txt").addEventListener("click", () => this.importTxt());
    $("btn-outline").addEventListener("click", () => this.outlineFromFile());

    $("btn-outline-add")?.addEventListener("click", () => this.addOutlineNode("", -1, ""));
    $("btn-outline-expand")?.addEventListener("click", () => this.setOutlineCollapsedAll(false));
    $("btn-outline-collapse")?.addEventListener("click", () => this.setOutlineCollapsedAll(true));
    $("outline-filter")?.addEventListener("input", () => this.renderOutline());
    if ($("btn-empty-new")) $("btn-empty-new").addEventListener("click", () => this.newTextPage());
  }

  bindDropFiles() {
    // 拖放图片
    document.addEventListener("dragover", (event) => event.preventDefault());
    document.addEventListener("drop", async (event) => {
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
