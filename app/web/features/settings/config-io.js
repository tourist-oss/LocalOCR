// 自动拆分自 app.js 的「配置导入导出」分区；行为与拆分前一致。
import { $ } from "../../core/dom.js";
import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../../core/constants.js";
import { api, hasBridge, openImageViewer, openPath, pickFiles, pickFilesAny, pickFolder, pickImage, pickSaveDir, pickTextFile, readTextFile, saveTextFile, uploadDialog, whenBridgeReady } from "../../services/index.js";
import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../../config.js";

export class ConfigIoFeature {
  // ------------------------------------------------------------ 配置导入导出（D5）
  async scanLegacy() {
    try {
      const r = await api.migrateScan();
      this.migItems = r.items || [];
      this.renderMigList();
    } catch (e) {
      this.toast(e.message, true);
    }
  }

  renderMigList() {
    const list = $("mig-list");
    const sum = $("mig-sum");
    const run = $("btn-mig-run");
    if (!list) return;
    const items = this.migItems || [];
    list.textContent = "";
    list.hidden = items.length === 0;
    if (run) run.hidden = items.length === 0;
    if (sum) sum.textContent = items.length ? `找到 ${items.length} 个旧项目` : "没有需要迁移的项目";
    for (const it of items) {
      const li = document.createElement("li");
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = true;
      cb.dataset.slug = it.slug;
      const name = document.createElement("span");
      name.className = "mig-name";
      name.textContent = it.name;
      name.title = it.slug;
      const meta = document.createElement("span");
      meta.className = "mig-meta";
      meta.textContent = `schema ${it.schema} · ${it.pages} 页${it.drafts ? ` · ${it.drafts} 稿` : ""}`;
      li.append(cb, name, meta);
      list.append(li);
    }
  }

  async runMigrate() {
    const slugs = [...document.querySelectorAll("#mig-list input:checked")].map((x) => x.dataset.slug);
    if (!slugs.length) {
      this.toast("先勾选要迁移的项目", true);
      return;
    }
    if (!window.confirm(`迁移 ${slugs.length} 个项目？迁移前会自动备份 project.json。`)) return;
    try {
      const r = await api.migrateRun(slugs);
      this.migItems = r.items || [];
      this.renderMigList();
      this.lastRev = 0;
      await this.refresh(true);
      const results = r.results || [];
      const bad = results.filter((x) => !x.ok);
      if (bad.length) this.toast(`${results.length - bad.length} 个已迁移，${bad.length} 个失败：${bad[0].log.join("；")}`, true);
      else this.toast(`已迁移 ${results.length} 个项目`);
    } catch (e) {
      this.toast(e.message, true);
    }
  }

  async exportSettingsFile() {
    const snapshot = Object.assign({}, this.settings, {
      rules: this.collectRules(),
      preprocess: this.readPrep(),
    });
    delete snapshot.recent_projects;
    delete snapshot.onboarded;
    const path = await saveTextFile("localocr-settings.json", JSON.stringify(snapshot, null, 2));
    if (path) this.toast(`设置已导出：${path}`);
  }

  async importSettingsFile() {
    const text = await readTextFile(".json,application/json");
    if (!text) return;
    let data;
    try {
      data = JSON.parse(text);
    } catch (error) {
      this.toast("这个文件不是有效的 JSON", true);
      return;
    }
    if (!data || typeof data !== "object") {
      this.toast("文件内容不像设置", true);
      return;
    }
    try {
      const saved = await api.saveSettings(data);
      this.applySettings(saved.settings || data);
      this.lastRev = 0;
      await this.refresh();
      this.toast("设置已导入");
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  persistSettings(patch, quiet = true) {    Object.assign(this.settings, patch);
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(async () => {
      try {
        await api.saveSettings(this.settings);
      } catch (error) {
        if (!quiet) this.toast(error.message, true);
      }
    }, 300);
  }

}
