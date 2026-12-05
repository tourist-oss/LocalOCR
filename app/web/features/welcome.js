// 自动拆分自 app.js 的「欢迎页」分区；行为与拆分前一致。
import { $ } from "../core/dom.js";
import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../core/constants.js";
import { api, hasBridge, openImageViewer, openPath, pickFiles, pickFilesAny, pickFolder, pickImage, pickSaveDir, pickTextFile, readTextFile, saveTextFile, uploadDialog, whenBridgeReady } from "../services/index.js";
import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../config.js";

export class WelcomeFeature {
  // ------------------------------------------------------------ 欢迎页（项目选择）
  async showWelcome() {
    const box = $("welcome");
    if (!box) return;
    box.hidden = false;
    let items = [];
    try {
      const data = await api.projects();
      items = data.items || [];
    } catch {
      items = [];
    }
    this.welcomeProjects = items;
    this.renderWelcome(items);
    $("welcome-filter").value = "";
    setTimeout(() => $("welcome-filter").focus(), 40);
    void this.refreshAssets();
  }

  hideWelcome() {
    const box = $("welcome");
    if (box) box.hidden = true;
  }

  renderWelcome(items) {
    const list = $("welcome-list");
    list.textContent = "";
    for (const item of items) {
      const li = document.createElement("li");
      li.className = "welcome-item";
      const ico = document.createElement("div");
      ico.className = "w-ico";
      ico.textContent = "项";
      const col = document.createElement("div");
      const name = document.createElement("div");
      name.className = "w-name";
      name.textContent = item.name;
      const path = document.createElement("div");
      path.className = "w-path";
      path.textContent = `${item.pages} 页 · ${item.chars} 字 · ${item.updated || ""}`;
      col.appendChild(name);
      col.appendChild(path);
      li.appendChild(ico);
      li.appendChild(col);
      li.addEventListener("click", () => this.openProjectFromWelcome(item.slug));
      list.appendChild(li);
    }
    $("welcome-empty").hidden = items.length > 0;
  }

  filterWelcome(text) {
    const needle = (text || "").trim().toLowerCase();
    const items = (this.welcomeProjects || []).filter(
      (item) => !needle || item.name.toLowerCase().includes(needle) || item.slug.toLowerCase().includes(needle)
    );
    this.renderWelcome(items);
  }

  async openProjectFromWelcome(slug) {
    try {
      await this.openProject(slug);
      this.hideWelcome();
      this.lastRev = 0;
      await this.refresh(true);
      if (this.snapshot && this.snapshot.pages && this.snapshot.pages.length) {
        await this.openDoc(this.snapshot.pages[0].id);
      }
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async createProjectFromWelcome() {
    const name = window.prompt("项目名（一本书 / 一部作品）", `小说项目-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}`);
    if (!name) return;
    try {
      await api.projectNew(name.trim(), []);
      this.hideWelcome();
      this.lastRev = 0;
      await this.refresh(true);
      this.toast(`已新建项目「${name.trim()}」`);
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async createProjectWithImages() {
    const files = await pickFiles();
    if (!files || !files.length) return;
    const name = window.prompt("项目名", `小说项目-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}`);
    if (!name) return;
    try {
      await api.projectNew(name.trim(), files);
      this.hideWelcome();
      this.lastRev = 0;
      await this.refresh(true);
      this.toast(`已新建项目「${name.trim()}」，共 ${files.length} 张图`);
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async retry(ids = null) {
    try {
      const result = await api.retry(ids);
      this.toast(ids ? "已重新排队识别这一页" : `已重新排队 ${result.total} 页失败项`);
      this.lastRev = 0;
      await this.refresh();
    } catch (error) {
      this.toast(error.message, true);
    }
  }

}
