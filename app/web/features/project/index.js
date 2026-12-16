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
      // 自动保存有 2.5s 防抖：先把手头没落盘的正文存掉，再建新项目
      if (this.currentId && this.editor.dirty) await this.saveCurrent(true);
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
      if (this.currentId && this.editor.dirty) await this.saveCurrent(true);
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
      if (this.currentId && this.editor.dirty) await this.saveCurrent(true);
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
      if (this.currentId && this.editor.dirty) await this.saveCurrent(true);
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

  openTreeMenu(node, x, y) {
    const structure = this.snapshot?.structure || { volumes: [], chapters: [] };
    const volumes = structure.volumes || [];
    const chapters = structure.chapters || [];
    const kind = node.kind || "root";
    const vol = volumes.find((v) => v.id === node.id);
    const chap = chapters.find((c) => c.id === node.id);
    const hasChapter = chapters.length > 0;
    const items = [];

    if (kind === "root" || kind === "body") {
      items.push(
        { label: "新建卷…", run: () => this.newVolume() },
        { label: "新建章…", run: () => this.newChapter(), disabled: !volumes.length },
        {
          label: "新建一稿…",
          run: () => this.newTextPage(node.kind === "body" ? "" : ""),
          disabled: !hasChapter,
        },
        { separator: true },
        { label: "导入 txt 成一稿…", run: () => this.importTxt() },
        { label: "按大纲批量建章…", run: () => this.outlineFromFile() }
      );
      if (kind === "root") {
        items.push(
          { separator: true },
          { label: "新建随手记…", run: () => this.newAsset("note") },
          { label: "新建脑图…", run: () => this.newAsset("map") },
          { label: "从磁盘添加资料…", run: () => this.addAssets() },
          { label: "刷新", run: () => { this.lastRev = 0; this.refresh(); } },
          { label: "切换 / 新建项目…", run: () => this.toggleProjectSwitch() },
          { label: "关闭项目", run: () => this.closeProject(), disabled: !this.snapshot?.project }
        );
      }
    } else if (kind === "vol" && vol) {
      items.push(
        { label: `在「${vol.title}」下新建章…`, run: () => this.newChapter(vol.id) },
        { label: "重命名这一卷…", run: () => this.renameVolume(vol) },
        { separator: true },
        { label: "删除这一卷", run: () => this.deleteVolume(vol) }
      );
    } else if (kind === "chap" && chap) {
      items.push(
        { label: "新建一稿…", run: () => this.newTextPage(chap.id) },
        { label: "导入 txt 到这一章…", run: () => this.importTxt(chap.id) },
        { separator: true },
        { label: "重命名这一章…", run: () => this.renameChapter(chap) },
        { label: "删除这一章…", run: () => this.deleteChapter(chap) }
      );
    } else if (kind === "outline" || kind === "maps" || kind === "notes") {
      items.push(
        { label: "新建脑图…", run: () => this.newAsset("map") },
        { label: "新建随手记…", run: () => this.newAsset("note") },
        { separator: true },
        { label: "从磁盘添加已有文件…", run: () => this.addAssets() },
        { label: "打开资料文件夹", run: () => this.revealAssets() }
      );
    } else {
      return;
    }
    this.menu.open(x, y, items);
  }

  async newAsset(kind) {
    const isMap = kind === "map";
    const title = window.prompt(isMap ? "新建脑图（文件名）" : "新建随手记（文件名）", isMap ? "人物关系" : "灵感记录");
    if (title == null || !title.trim()) return;
    try {
      const result = await api.assetNew(title.trim(), kind);
      this.lastRev = 0;
      await this.refresh();
      this.toast(`已新建${isMap ? "脑图" : "随手记"}：${result.name || title.trim()}`);
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async revealAssets() {
    const project = this.snapshot?.project;
    if (!project) {
      this.toast("先打开一个项目", true);
      return;
    }
    try {
      await api.openPath(`D:/LocalOCR/projects/${project.slug}/assets`);
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async renameVolume(vol) {
    const title = window.prompt("卷名", vol.title || "");
    if (title == null || !title.trim()) return;
    try {
      await api.volumeRename(vol.id, title.trim());
      this.lastRev = 0;
      await this.refresh();
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async deleteVolume(vol) {
    if (!window.confirm(`删除「${vol.title}」？卷里还有章的话会被拒绝。`)) return;
    try {
      await api.volumeDelete(vol.id);
      this.lastRev = 0;
      await this.refresh();
      this.toast("已删除这一卷");
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async renameChapter(chap) {
    const title = window.prompt("章名", chap.title || "");
    if (title == null || !title.trim()) return;
    try {
      await api.chapterRename(chap.id, title.trim());
      this.lastRev = 0;
      await this.refresh();
    } catch (error) {
      this.toast(error.message, true);
    }
  }

  async deleteChapter(chap) {
    try {
      await api.chapterDelete(chap.id, false);
      this.lastRev = 0;
      await this.refresh();
      this.toast("已删除这一章");
    } catch (error) {
      const message = error.message || "删除失败";
      if (!window.confirm(`${message}\n\n要连同里面的草稿一起删掉吗？`)) return;
      try {
        await api.chapterDelete(chap.id, true);
        this.lastRev = 0;
        await this.refresh();
        this.toast("已连同草稿一起删除");
      } catch (inner) {
        this.toast(inner.message, true);
      }
    }
  }

  toggleProjectSwitch() {
    const panel = $("proj-switch");
    if (!panel) return;
    panel.hidden = !panel.hidden;
    if (!panel.hidden) this.refreshProjects();
  }
}
