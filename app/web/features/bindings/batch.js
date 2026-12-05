// 自动拆分自 shell/bindings.js 的「事件绑定」分区；只搬位置，行为不变。
import { $ } from "../../core/dom.js";
import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../../core/constants.js";
import { api, hasBridge, openImageViewer, openPath, pickFiles, pickFilesAny, pickFolder, pickImage, pickSaveDir, pickTextFile, readTextFile, saveTextFile, uploadDialog, whenBridgeReady } from "../../services/index.js";
import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../../config.js";

export class BatchBindings {

  bindBatchBar() {
    // 批量条与空状态
    $("btn-batch-up").addEventListener("click", () => this.batchMove(-1));
    $("btn-batch-down").addEventListener("click", () => this.batchMove(1));
    $("btn-batch-reocr").addEventListener("click", () => this.batchReocr());
    $("btn-batch-export").addEventListener("click", () => this.batchExport());
    $("btn-batch-remove").addEventListener("click", () => this.batchRemove());
    $("btn-batch-clear").addEventListener("click", () => this.clearDocSelection());
    $("btn-empty-add").addEventListener("click", () => this.addFiles());
    $("btn-empty-folder").addEventListener("click", () => this.addFolder());
    const unsavedSave = $("btn-unsaved-save");
    if (unsavedSave) unsavedSave.addEventListener("click", () => this.saveAsProjectFromBanner());
    $("tier-select").addEventListener("change", () => this.setTier($("tier-select").value));
  }
}
