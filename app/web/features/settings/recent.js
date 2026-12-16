// 自动拆分自 app.js 的「最近项目」分区；行为与拆分前一致。
import { $ } from "../../core/dom.js";
// import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../../core/constants.js";
// import { api, hasBridge, openImageViewer, openPath, pickFiles, pickFilesAny, pickFolder, pickImage, pickSaveDir, pickTextFile, readTextFile, saveTextFile, uploadDialog, whenBridgeReady } from "../../services/index.js";
// import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../../config.js";

export class RecentFeature {
  // ------------------------------------------------------------ 最近项目（D5）
  renderRecent(slugs) {
    const box = $("set-recent");
    box.textContent = "";
    const known = new Map((this.projects || []).map((item) => [item.slug, item]));
    const list = slugs.map((slug) => known.get(slug)).filter(Boolean);
    if (!list.length) {
      const empty = document.createElement("div");
      empty.className = "hint";
      empty.textContent = "还没有打开过项目。识别前先「新建项目」，内容会自动存盘。";
      box.appendChild(empty);
      return;
    }
    list.forEach((item) => {
      const row = document.createElement("button");
      row.className = "recent-row";
      row.type = "button";
      const name = document.createElement("span");
      name.className = "r-name";
      name.textContent = item.name;
      const meta = document.createElement("span");
      meta.className = "r-meta";
      meta.textContent = `${item.pages} 页 · ${item.chars} 字`;
      row.append(name, meta);
      row.addEventListener("click", () => this.openProject(item.slug));
      box.appendChild(row);
    });
  }

}
