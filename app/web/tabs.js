// 标签栏：多文档编辑，上限见 config.TAB_LIMIT（超出时旧标签横向滚动，不做覆盖）
import { TAB_LIMIT } from "./config.js";

export class Tabs {
  constructor(root, options = {}) {
    this.root = root;
    this.onActivate = options.onActivate || (() => {});
    this.onClose = options.onClose || (() => {});
    this.onMenu = options.onMenu || null;
    this.limit = options.limit || TAB_LIMIT;
    this.items = [];
    this.activeId = null;
  }

  get active() {
    return this.items.find((item) => item.id === this.activeId) || null;
  }

  get count() {
    return this.items.length;
  }

  open(meta) {
    const existing = this.items.find((item) => item.id === meta.id);
    if (existing) {
      existing.name = meta.name || existing.name;
      this.activate(existing.id);
      return existing;
    }
    if (this.items.length >= this.limit) {
      return null;
    }
    const item = {
      id: meta.id,
      name: meta.name || meta.id,
      dirty: false,
      scrollTop: 0,
      caret: 0,
    };
    this.items.push(item);
    this.activeId = item.id;
    this.render();
    this.onActivate(item.id);
    return item;
  }

  activate(id) {
    if (this.activeId === id) return;
    if (!this.items.some((item) => item.id === id)) return;
    this.activeId = id;
    this.render();
    this.onActivate(id);
  }

  close(id) {
    const index = this.items.findIndex((item) => item.id === id);
    if (index < 0) return;
    const item = this.items[index];
    if (item.dirty && !window.confirm(`《${item.name}》有未保存的修改，仍要关闭吗？`)) {
      return;
    }
    this.items.splice(index, 1);
    if (this.activeId === id) {
      const next = this.items[index] || this.items[index - 1] || null;
      this.activeId = next ? next.id : null;
      this.render();
      this.onClose(id);
      if (next) this.onActivate(next.id);
      else this.onActivate(null);
    } else {
      this.render();
    }
  }

  closeActive() {
    if (this.activeId) this.close(this.activeId);
  }

  cycle(delta) {
    if (this.items.length < 2) return;
    const index = this.items.findIndex((item) => item.id === this.activeId);
    const next = (index + delta + this.items.length) % this.items.length;
    this.activate(this.items[next].id);
  }

  setDirty(id, dirty) {
    const item = this.items.find((entry) => entry.id === id);
    if (!item || item.dirty === dirty) return;
    item.dirty = dirty;
    this.render();
  }

  setTitle(id, name) {
    const item = this.items.find((entry) => entry.id === id);
    if (!item) return;
    item.name = name;
    this.render();
  }

  saveScroll(id, scrollTop, caret) {
    const item = this.items.find((entry) => entry.id === id);
    if (!item) return;
    item.scrollTop = scrollTop;
    item.caret = caret;
  }

  render() {
    this.root.textContent = "";
    for (const item of this.items) {
      const tab = document.createElement("div");
      tab.className = "tab" + (item.id === this.activeId ? " active" : "");
      tab.title = item.name;

      const name = document.createElement("span");
      name.className = "tab-name";
      name.textContent = item.name;
      tab.appendChild(name);

      if (item.dirty) {
        const dot = document.createElement("span");
        dot.className = "dirty";
        dot.textContent = "●";
        tab.appendChild(dot);
      }

      const close = document.createElement("button");
      close.className = "tab-close";
      close.innerHTML = '<svg><use href="#i-close"/></svg>';
      close.title = "关闭（Ctrl+W）";
      close.addEventListener("click", (event) => {
        event.stopPropagation();
        this.close(item.id);
      });
      tab.appendChild(close);

      tab.addEventListener("mousedown", (event) => {
        if (event.button === 1) {
          event.preventDefault();
          this.close(item.id);
          return;
        }
        if (event.button === 0) this.activate(item.id);
      });

      tab.addEventListener("contextmenu", (event) => {
        event.preventDefault();
        this.activate(item.id);
        if (this.onMenu) this.onMenu(item.id, event.clientX, event.clientY);
      });

      this.root.appendChild(tab);
    }
  }
}
