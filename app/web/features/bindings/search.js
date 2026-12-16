// 自动拆分自 shell/bindings.js 的「事件绑定」分区；只搬位置，行为不变。
import { $ } from "../../core/dom.js";
// import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../../core/constants.js";
// import { api, hasBridge, openImageViewer, openPath, pickFiles, pickFilesAny, pickFolder, pickImage, pickSaveDir, pickTextFile, readTextFile, saveTextFile, uploadDialog, whenBridgeReady } from "../../services/index.js";
// import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../../config.js";

export class SearchBindings {

  bindFindBar() {
    // 查找栏
    this.on($("find-input"), "input", () => this.updateFindCount());
    this.on($("replace-input"), "input", () => this.updateFindCount());
    this.on($("find-input"), "keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        this.findStep(event.shiftKey);
      } else if (event.key === "Escape") {
        this.closeFind();
      }
    });
    this.on($("btn-find-next"), "click", () => this.findStep(false));
    this.on($("btn-find-prev"), "click", () => this.findStep(true));
    this.on($("btn-find-close"), "click", () => this.closeFind());
    this.on($("btn-replace-one"), "click", () => this.replaceOne());
    this.on($("btn-replace-all"), "click", () => this.replaceAll());
  }
}
