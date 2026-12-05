// 自动拆分自 shell/bindings.js 的「事件绑定」分区；只搬位置，行为不变。
import { $ } from "../../core/dom.js";
import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../../core/constants.js";
import { api, hasBridge, openImageViewer, openPath, pickFiles, pickFilesAny, pickFolder, pickImage, pickSaveDir, pickTextFile, readTextFile, saveTextFile, uploadDialog, whenBridgeReady } from "../../services/index.js";
import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../../config.js";

export class WelcomeBindings {

  bindWelcome() {
    // 欢迎页
    if ($("btn-welcome-new")) $("btn-welcome-new").addEventListener("click", () => this.createProjectFromWelcome());
    if ($("btn-welcome-open-folder")) $("btn-welcome-open-folder").addEventListener("click", () => this.createProjectWithImages());
    if ($("btn-welcome-skip")) $("btn-welcome-skip").addEventListener("click", () => this.hideWelcome());
    if ($("welcome-filter")) $("welcome-filter").addEventListener("input", (event) => this.filterWelcome(event.target.value));
    for (const nav of document.querySelectorAll(".welcome-nav")) {
      nav.addEventListener("click", () => {
        for (const other of document.querySelectorAll(".welcome-nav")) other.classList.toggle("active", other === nav);
        const help = nav.dataset.go === "help";
        $("welcome-help").hidden = !help;
        $("welcome-list").hidden = help;
        $("welcome-empty").hidden = help || this.welcomeProjects?.length > 0;
        $("welcome-filter").parentElement.hidden = help;
      });
    }
    $("btn-export-pick")?.addEventListener("click", async () => {
      const picked = await pickSaveDir();
      if (picked && picked.length) {
        $("export-dir").value = picked[0];
        this.settings.export_dir = picked[0];
        $("set-export").value = picked[0];
        this.persistSettings({ export_dir: picked[0] });
      }
    });
    document.querySelectorAll('input[name="export-mode"], input[name="export-pages"]').forEach((radio) => {
      radio.addEventListener("change", () => this.syncExportMode());
    });
    $("export-chapter-select")?.addEventListener("change", () => this.syncExportMode());
    $("btn-export-default")?.addEventListener("click", () => {
      const proj = this.snapshot?.project;
      if (!proj?.dir) return this.toast("先打开一个项目", true);
      $("export-dir").value = `${proj.dir}\\exports`;
    });
    $("btn-export-cancel").addEventListener("click", () => ($("export-dialog").hidden = true));
    $("btn-export-run").addEventListener("click", () => this.runExport());
    $("btn-clear").addEventListener("click", () => this.clearAll());
    $("btn-move-up").addEventListener("click", () => this.moveDoc(-1));
    $("btn-move-down").addEventListener("click", () => this.moveDoc(1));
  }
}
