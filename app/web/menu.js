/**
 * 右键菜单：整个应用共用一个浮层，按需拼 items。
 * item = { label, hint?, run?: Function, disabled?: boolean, separator?: true }
 */

import { MENU_EDGE } from "./config.js";

const EDGE = MENU_EDGE;

export class ContextMenu {
  constructor() {
    this.root = document.createElement("div");
    this.root.className = "ctx-menu";
    this.root.hidden = true;
    document.body.appendChild(this.root);
    this.items = [];
    this.openedAt = 0;
    this._onDown = (event) => {
      if (!this.root.contains(event.target)) this.close();
    };
    this._onKey = (event) => {
      if (event.key === "Escape") this.close();
    };
    this._onScroll = () => this.close();
  }

  get visible() {
    return !this.root.hidden;
  }

  open(x, y, items) {
    this.items = items.filter((item) => item && (item.separator || item.label));
    if (!this.items.length) return;
    const frag = document.createDocumentFragment();
    let runnable = 0;
    this.items.forEach((item, index) => {
      if (item.separator) {
        const line = document.createElement("div");
        line.className = "ctx-sep";
        frag.append(line);
        return;
      }
      const row = document.createElement("button");
      row.className = "ctx-item";
      row.type = "button";
      row.dataset.index = String(index);
      const label = document.createElement("span");
      label.className = "ctx-label";
      label.textContent = item.label;
      row.append(label);
      if (item.hint) {
        const hint = document.createElement("span");
        hint.className = "ctx-hint";
        hint.textContent = item.hint;
        row.append(hint);
      }
      if (item.disabled) {
        row.disabled = true;
        row.classList.add("is-disabled");
      } else {
        runnable += 1;
      }
      row.addEventListener("mousedown", (event) => event.preventDefault());
      row.addEventListener("click", () => {
        this.close();
        if (typeof item.run === "function") item.run();
      });
      frag.append(row);
    });
    this.root.textContent = "";
    this.root.append(frag);
    this.root.hidden = false;
    this.root.style.left = "0px";
    this.root.style.top = "0px";

    const rect = this.root.getBoundingClientRect();
    const left = Math.max(EDGE, Math.min(x, window.innerWidth - rect.width - EDGE));
    const top = Math.max(EDGE, Math.min(y, window.innerHeight - rect.height - EDGE));
    this.root.style.left = `${Math.round(left)}px`;
    this.root.style.top = `${Math.round(top)}px`;

    this.openedAt = Date.now();
    document.addEventListener("mousedown", this._onDown, true);
    document.addEventListener("keydown", this._onKey, true);
    window.addEventListener("resize", this._onScroll);
    this.root.addEventListener("wheel", this._onScroll, { passive: true });
    if (!runnable) this.root.classList.add("all-disabled");
    else this.root.classList.remove("all-disabled");
  }

  close() {
    if (!this.visible) return;
    this.root.hidden = true;
    this.root.textContent = "";
    document.removeEventListener("mousedown", this._onDown, true);
    document.removeEventListener("keydown", this._onKey, true);
    window.removeEventListener("resize", this._onScroll);
    this.root.removeEventListener("wheel", this._onScroll);
  }

  /** Shift+F10 / 菜单键：在触发元素附近打开 */
  openFor(element, items) {
    const rect = element.getBoundingClientRect();
    this.open(rect.left + 12, rect.top + Math.min(rect.height, 24), items);
  }
}
