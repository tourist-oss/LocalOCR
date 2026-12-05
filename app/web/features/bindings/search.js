// 自动拆分自 shell/bindings.js 的「事件绑定」分区；只搬位置，行为不变。
import { $ } from "../../core/dom.js";
import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../../core/constants.js";
import { api, hasBridge, openImageViewer, openPath, pickFiles, pickFilesAny, pickFolder, pickImage, pickSaveDir, pickTextFile, readTextFile, saveTextFile, uploadDialog, whenBridgeReady } from "../../services/index.js";
import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../../config.js";

export class SearchBindings {

  bindFindBar() {
    // 查找栏
    $("find-input").addEventListener("input", () => this.updateFindCount());
    $("replace-input").addEventListener("input", () => this.updateFindCount());
    $("find-input").addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        this.findStep(event.shiftKey);
      } else if (event.key === "Escape") {
        this.closeFind();
      }
    });
    $("btn-find-next").addEventListener("click", () => this.findStep(false));
    $("btn-find-prev").addEventListener("click", () => this.findStep(true));
    $("btn-find-close").addEventListener("click", () => this.closeFind());
    $("btn-replace-one").addEventListener("click", () => this.replaceOne());
    $("btn-replace-all").addEventListener("click", () => this.replaceAll());
  }
}
