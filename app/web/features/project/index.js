// 自动拆分自 app.js 的「项目」分区；行为与拆分前一致。
import { $ } from "../../core/dom.js";
import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../../core/constants.js";
import { api, hasBridge, openImageViewer, openPath, pickFiles, pickFilesAny, pickFolder, pickImage, pickSaveDir, pickTextFile, readTextFile, saveTextFile, uploadDialog, whenBridgeReady } from "../../services/index.js";
import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../../config.js";

export class ProjectFeature {
  // ------------------------------------------------------------ 项目
  suggestProjectName() {
    const now = new Date();
    const pad = (value) => String(value).padStart(2, "0");
    return `小说项目-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  }

  async refreshProjects() {
    try {
      const data = await api.projects();
      const items = data.items || [];
      this.projects = items;
      this.sidebar.renderProjects(items, (data.current && data.current.slug) || null);
      this.sidebar.setProject(data.current || null);
      if (this.lastMerge) this.renderMergePreview(this.lastMerge);
      this.renderRecent(this.settings.recent_projects || []);
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async createProject() {
    const name = window.prompt("项目名称（按书名或章节命名）", this.suggestProjectName());
    if (name === null) return;
    try {
      const result = await api.projectNew((name || "").trim(), []);
      this.tabs.items.slice().forEach((item) => this.tabs.close(item.id));
      this.currentId = null;
      this.editor.clear();
      this.el.imageEl.removeAttribute("src");
      this.sidebar.setProject(result.project);
      this.toast(`已新建项目「${result.project.name}」，添加图片即可自动保存`);
      this.lastRev = 0;
      await this.refresh();
      await this.refreshProjects();
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  /** 提醒条上的「存为项目」：把当前列表直接存成项目，不清空页（评审 P0-1） */
  async saveAsProjectFromBanner() {
    const name = window.prompt("存为项目，名称（按书名或章节命名）", this.suggestProjectName());
    if (name === null) return;
    try {
      const result = await api.projectAdopt((name || "").trim());
      this.sidebar.setProject(result.project);
      this.toast(`已保存为项目「${result.project.name}」，之后会自动保存`);
      this.lastRev = 0;
      await this.refresh();
      await this.refreshProjects();
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async openProject(slug) {
    try {
      const result = await api.projectOpen(slug);
      this.tabs.items.slice().forEach((item) => this.tabs.close(item.id));
      this.currentId = null;
      this.editor.clear();
      this.el.imageEl.removeAttribute("src");
      this.sidebar.setProject(result.project);
      this.toast(`已打开「${result.project.name}」，编辑内容会自动保存`);
      this.lastRev = 0;
      await this.refresh();
      await this.refreshProjects();
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async closeProject() {
    if (!this.snapshot?.project) return;
    if (!window.confirm("关闭当前项目？（内容已自动保存）")) return;
    try {
      await api.projectClose();
      this.tabs.items.slice().forEach((item) => this.tabs.close(item.id));
      this.currentId = null;
      this.editor.clear();
      this.sidebar.setProject(null);
      this.toast("项目已关闭");
      this.lastRev = 0;
      await this.refresh();
      await this.refreshProjects();
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async renameProject() {
    const current = this.snapshot?.project;
    if (!current) return;
    const name = window.prompt("新的项目名称", current.name);
    if (name === null || !name.trim()) return;
    try {
      const result = await api.projectRename(name.trim());
      this.sidebar.setProject(result.project);
      this.toast("已改名");
      this.lastRev = 0;
      await this.refresh();
      await this.refreshProjects();
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async deleteProject(slug, name) {
    if (!window.confirm(`删除项目「${name}」？\n已保存的文本会一并删除，无法恢复。`)) return;
    try {
      await api.projectDelete(slug);
      if (this.snapshot?.project?.slug === slug) {
        this.tabs.items.slice().forEach((item) => this.tabs.close(item.id));
        this.currentId = null;
        this.editor.clear();
      }
      this.toast("项目已删除");
      this.lastRev = 0;
      await this.refresh();
      await this.refreshProjects();
    } catch (error) {
      this.toast(error.message, true);
    }
  }

}
