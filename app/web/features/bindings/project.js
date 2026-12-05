// 自动拆分自 shell/bindings.js 的「事件绑定」分区；只搬位置，行为不变。
import { $ } from "../../core/dom.js";
import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../../core/constants.js";
import { api, hasBridge, openImageViewer, openPath, pickFiles, pickFilesAny, pickFolder, pickImage, pickSaveDir, pickTextFile, readTextFile, saveTextFile, uploadDialog, whenBridgeReady } from "../../services/index.js";
import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../../config.js";

export class ProjectBindings {

  bindProjectPanel() {
    // 项目面板
    this.on($("btn-proj-new"), "click", () => this.createProject());
    this.on($("btn-proj-close"), "click", () => this.closeProject());
    const projBar = document.querySelector("#view-project .proj-bar");
    if (projBar) this.on(projBar, "contextmenu", (event) => {
      event.preventDefault();
      this.openTreeMenu({ kind: "root", id: "", title: "项目" }, event.clientX, event.clientY);
    });
    const tree = $("project-tree");
    if (tree) this.on(tree, "contextmenu", (event) => {
      // 节点的右键已经 stopPropagation，这里只剩空白处
      event.preventDefault();
      this.openTreeMenu({ kind: "root", id: "", title: "项目" }, event.clientX, event.clientY);
    });
    this.on($("project-chip"), "click", () => {
      this.sidebar.setView("project");
      this.refreshProjects();
    });
  }

  bindMergePanel() {
    // 拼接面板
    this.on($("merge-sep"), "change", async () => {
      await this.refreshMerge(true);
      if (this.snapshot?.project) await api.projectMerge(this.mergeSep(), this.mergeMarks());
    });
    this.on($("merge-marks"), "change", async () => {
      await this.refreshMerge(true);
      if (this.snapshot?.project) await api.projectMerge(this.mergeSep(), this.mergeMarks());
    });
    this.on($("btn-merge-refresh"), "click", () => this.refreshMerge());
    this.on($("btn-merge-copy"), "click", () => this.copyMerge());
    this.on($("btn-merge-export"), "click", () => this.exportMerge());
  }
}
