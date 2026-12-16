// 自动拆分自 app.js 的「命令面板」分区；行为与拆分前一致。
import { $ } from "../core/dom.js";
// import { MERGE_TAB_ID, OUTLINE_TAB_ID, LEAF_COLORS, STATUS_LABEL } from "../core/constants.js";
// import { api, hasBridge, openImageViewer, openPath, pickFiles, pickFilesAny, pickFolder, pickImage, pickSaveDir, pickTextFile, readTextFile, saveTextFile, uploadDialog, whenBridgeReady } from "../services/index.js";
// import { LEX_DEBOUNCE, ONBOARD_DELAY, QUALITY_LOW, TAB_LIMIT } from "../config.js";

export class CommandsFeature {
  // ------------------------------------------------------------ 命令面板
  commands() {
    return [
      { label: "开始识别", hint: "F5", keywords: "start ocr run", run: () => this.start() },
      { label: "停止识别", hint: "Esc", keywords: "stop cancel", run: () => this.stop() },
      { label: "添加图片…", hint: "Ctrl+O", keywords: "add image", run: () => this.addFiles() },
      { label: "添加文件夹…", hint: "Ctrl+Shift+O", keywords: "add folder", run: () => this.addFolder() },
      { label: "新建章节（文本页）", hint: "Ctrl+N", keywords: "new text page chapter 新建 章节 文本 草稿", run: () => this.newTextPage() },
      { label: "新建卷", hint: "", keywords: "new volume 卷", run: () => this.newVolume() },
      { label: "新建章", hint: "", keywords: "new chapter 章", run: () => this.newChapter() },
      { label: "导入到项目草稿…", hint: "", keywords: "import draft 草稿 导入 正文", run: () => this.importToDrafts() },
      { label: "从剪贴板新建一稿…", hint: "Ctrl+Shift+V", keywords: "clipboard paste new 剪贴板 粘贴 新建", run: () => this.clipboardTextPage() },
      { label: "新建占位页（待补图片）", hint: "", keywords: "blank placeholder 占位", run: () => this.newBlankPage() },
      { label: "导入 txt / md 成为一篇稿…", hint: "", keywords: "import txt md 导入", run: () => this.importTxt() },
      {
        label: "把这稿移到其它章…",
        keywords: "move draft chapter 移章",
        run: () => this.moveDraft(),
        disabled: !(this.currentPage && this.currentPage.draft),
      },
      {
        label: "关闭项目",
        keywords: "close project 关闭项目",
        run: () => this.closeProject(),
        disabled: !(this.snapshot && this.snapshot.project),
      },
      { label: "按大纲批量建章…", hint: "", keywords: "outline bulk chapters 大纲", run: () => this.outlineFromFile() },
      { label: "资料 / 大纲…", hint: "", keywords: "assets outline mindmap 资料 大纲 脑图", run: () => { this.sidebar.setView("project"); this.settingsPanelOpen = false; this.addAssets(); } },
      { label: "添加资料…", hint: "", keywords: "assets add 资料", run: () => this.addAssets() },
      { label: "导出结果…", hint: "Ctrl+E", keywords: "export save", run: () => this.exportNow() },
      { label: "保存当前文件", hint: "Ctrl+S", keywords: "save", run: () => this.saveCurrent() },
      { label: "关闭当前标签", hint: "Ctrl+W", keywords: "close tab", run: () => this.tabs.closeActive() },
      { label: "下一个待复核行", hint: "Ctrl+J / F8", keywords: "next problem review", run: () => this.nextReview() },
      {
        label: "标记整页为已核对（批量取消标红）",
        hint: "Ctrl+Alt+Enter",
        keywords: "ack confirm page review 已核对 批量 整页",
        run: () => this.ackWholePage(),
        disabled: !(this.currentPage && this.currentPage.kind === "image" && this.editor.reviewLines.size),
      },
      {
        label: "恢复整页的复核标记",
        keywords: "unack restore review 恢复 复核",
        run: () => this.ackLines([...this.editor.ackedLines], false),
        disabled: !(this.currentPage && this.currentPage.kind === "image" && this.editor.ackedLines.size),
      },
      { label: "跨文件搜索", hint: "Ctrl+Shift+F", keywords: "search find", run: () => this.sidebar.focusSearch() },
      { label: "导出构建器…", hint: "Ctrl+E", keywords: "export 导出 合并", run: () => this.exportNow() },
      { label: "项目管理 / 新建项目", hint: "", keywords: "project new 项目", run: () => { this.sidebar.setView("project"); this.refreshProjects(); } },
      { label: "重新识别当前页", hint: "Ctrl+Shift+R", keywords: "reocr retry again 重识别 重跑", run: () => this.reocrCurrent() },
      { label: "重新指定当前页的图片…", hint: "", keywords: "relink missing image 图片 丢失 找不到", run: () => this.relinkCurrent() },
      { label: "导出设置…", hint: "", keywords: "settings export 配置 备份", run: () => this.exportSettingsFile() },
      { label: "导入设置…", hint: "", keywords: "settings import 配置 恢复", run: () => this.importSettingsFile() },
      { label: "把当前文件上移", hint: "Alt+↑", keywords: "move up order 顺序", run: () => this.moveDoc(-1) },
      { label: "把当前文件下移", hint: "Alt+↓", keywords: "move down order 顺序", run: () => this.moveDoc(1) },
      { label: "在文件中查找", hint: "Ctrl+F", keywords: "find", run: () => this.openFind(false) },
      { label: "查找替换", hint: "Ctrl+H", keywords: "replace", run: () => this.openFind(true) },
      { label: "切换原图分屏", hint: "Ctrl+Alt+I", keywords: "image preview", run: () => this.toggleImage() },
      { label: "原图在新窗口打开（置顶）", hint: "Ctrl+Alt+P", keywords: "popout float window on top 置顶 小窗 浮动", run: () => this.popoutImage() },
      { label: "切换侧栏", hint: "Ctrl+B", keywords: "sidebar", run: () => this.toggleSidebar() },
      { label: "显示/隐藏识别原文对照", hint: "Ctrl+Alt+D", keywords: "compare original diff 原文 对照 对比", run: () => { this.toggleCompare(); $("set-original").checked = this.compareOn; } },
      { label: "切换主题", hint: "", keywords: "theme dark light", run: () => this.toggleTheme() },
      { label: "输出面板", hint: "", keywords: "log output panel", run: () => this.togglePanel() },
      { label: "专注模式", hint: "F11", keywords: "focus zen", run: () => this.toggleFocus() },
      { label: "清空列表", hint: "", keywords: "clear reset", run: () => this.clearAll() },
      { label: "从列表移除当前文件", hint: "", keywords: "remove delete", run: () => this.removeActive() },
      { label: "全选文档", hint: "", keywords: "select all 多选", run: () => this.selectAllDocs() },
      { label: "取消选择", hint: "", keywords: "deselect clear selection", run: () => this.clearDocSelection() },
      { label: "删除选中的页", hint: "Delete", keywords: "remove selected batch 批量", run: () => this.batchRemove() },
      { label: "重新识别选中的页", hint: "", keywords: "rerun selected batch 批量", run: () => this.batchReocr() },
      { label: "档位：small", hint: "", keywords: "tier small", run: () => this.setTier("small") },
      { label: "档位：medium", hint: "", keywords: "tier medium", run: () => this.setTier("medium") },
      { label: "档位：tiny", hint: "", keywords: "tier tiny", run: () => this.setTier("tiny") },
    ];
  }

  setTier(tier) {
    $("tier-select").value = tier;
    $("set-tier").value = tier;
    this.persistSettings({ tier });
    $("status-tier").textContent = tier;
    this.toast(`档位已切换为 ${tier}`);
  }

}
