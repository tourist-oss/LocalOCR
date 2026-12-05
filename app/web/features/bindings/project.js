// 自动拆分自 shell/bindings.js 的「事件绑定」分区；只搬位置，行为不变。
import { $ } from "../../core/dom.js";
import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../../core/constants.js";
import { api, hasBridge, openImageViewer, openPath, pickFiles, pickFilesAny, pickFolder, pickImage, pickSaveDir, pickTextFile, readTextFile, saveTextFile, uploadDialog, whenBridgeReady } from "../../services/index.js";
import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../../config.js";

export class ProjectBindings {

  bindProjectPanel() {
    // 项目面板
    $("btn-proj-new").addEventListener("click", () => this.createProject());
    $("btn-proj-close").addEventListener("click", () => this.closeProject());
    const projBar = document.querySelector("#view-project .proj-bar");
    if (projBar) projBar.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      this.openTreeMenu({ kind: "root", id: "", title: "项目" }, event.clientX, event.clientY);
    });
    const tree = $("project-tree");
    if (tree) tree.addEventListener("contextmenu", (event) => {
      // 节点的右键已经 stopPropagation，这里只剩空白处
      event.preventDefault();
      this.openTreeMenu({ kind: "root", id: "", title: "项目" }, event.clientX, event.clientY);
    });
    $("project-chip").addEventListener("click", () => {
      this.sidebar.setView("project");
      this.refreshProjects();
    });
  }

  bindMergePanel() {
    // 拼接面板
    $("merge-sep").addEventListener("change", async () => {
      await this.refreshMerge(true);
      if (this.snapshot?.project) await api.projectMerge(this.mergeSep(), this.mergeMarks());
    });
    $("merge-marks").addEventListener("change", async () => {
      await this.refreshMerge(true);
      if (this.snapshot?.project) await api.projectMerge(this.mergeSep(), this.mergeMarks());
    });
    $("btn-merge-refresh").addEventListener("click", () => this.refreshMerge());
    $("btn-merge-copy").addEventListener("click", () => this.copyMerge());
    $("btn-merge-export").addEventListener("click", () => this.exportMerge());
  }
}
