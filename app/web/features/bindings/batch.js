// 自动拆分自 shell/bindings.js 的「事件绑定」分区；只搬位置，行为不变。
import { $ } from "../../core/dom.js";
// import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../../core/constants.js";
// import { api, hasBridge, openImageViewer, openPath, pickFiles, pickFilesAny, pickFolder, pickImage, pickSaveDir, pickTextFile, readTextFile, saveTextFile, uploadDialog, whenBridgeReady } from "../../services/index.js";
// import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../../config.js";

export class BatchBindings {

  bindBatchBar() {
    // 批量条与空状态
    this.on($("btn-batch-up"), "click", () => this.batchMove(-1));
    this.on($("btn-batch-down"), "click", () => this.batchMove(1));
    this.on($("btn-batch-reocr"), "click", () => this.batchReocr());
    this.on($("btn-batch-export"), "click", () => this.batchExport());
    this.on($("btn-batch-remove"), "click", () => this.batchRemove());
    this.on($("btn-batch-clear"), "click", () => this.clearDocSelection());
    this.on($("btn-empty-add"), "click", () => this.addFiles());
    this.on($("btn-empty-folder"), "click", () => this.addFolder());
    const unsavedSave = $("btn-unsaved-save");
    if (unsavedSave) this.on(unsavedSave, "click", () => this.saveAsProjectFromBanner());
    this.on($("tier-select"), "change", () => this.setTier($("tier-select").value));
  }
}
