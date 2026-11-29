// 命令面板：Ctrl+Shift+P
export class CommandPalette {
  constructor(elements, getCommands) {
    this.root = elements.root;
    this.input = elements.input;
    this.list = elements.list;
    this.getCommands = getCommands;
    this.items = [];
    this.index = 0;
    this.openFlag = false;

    this.input.addEventListener("input", () => this.render(this.input.value));
    this.input.addEventListener("keydown", (event) => this.onKey(event));
    this.root.addEventListener("mousedown", (event) => {
      if (event.target === this.root) this.close();
    });
  }

  get isOpen() {
    return this.openFlag;
  }

  open() {
    this.openFlag = true;
    this.root.hidden = false;
    this.input.value = "";
    this.render("");
    setTimeout(() => this.input.focus(), 20);
  }

  close() {
    this.openFlag = false;
    this.root.hidden = true;
    this.items = [];
  }

  toggle() {
    if (this.openFlag) this.close();
    else this.open();
  }

  render(query) {
    const needle = query.trim().toLowerCase();
    const commands = this.getCommands().filter((command) => {
      if (!needle) return true;
      return (
        command.label.toLowerCase().includes(needle) ||
        (command.keywords || "").toLowerCase().includes(needle)
      );
    });
    this.items = commands.slice(0, 40);
    this.index = 0;

    this.list.textContent = "";
    this.items.forEach((command, i) => {
      const li = document.createElement("li");
      if (i === 0) li.classList.add("sel");
      const label = document.createElement("span");
      label.textContent = command.label;
      const hint = document.createElement("span");
      hint.className = "hint";
      hint.textContent = command.hint || "";
      li.appendChild(label);
      li.appendChild(hint);
      li.addEventListener("mouseenter", () => this.select(i));
      li.addEventListener("click", () => {
        this.close();
        command.run();
      });
      this.list.appendChild(li);
    });
  }

  select(i) {
    if (!this.items.length) return;
    this.index = Math.max(0, Math.min(this.items.length - 1, i));
    [...this.list.children].forEach((node, key) => {
      node.classList.toggle("sel", key === this.index);
      if (key === this.index) node.scrollIntoView({ block: "nearest" });
    });
  }

  onKey(event) {
    if (event.key === "Escape") {
      event.preventDefault();
      this.close();
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      this.select(this.index + 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      this.select(this.index - 1);
    } else if (event.key === "Enter") {
      event.preventDefault();
      const command = this.items[this.index];
      if (command) {
        this.close();
        command.run();
      }
    } else if (event.key === "Tab") {
      event.preventDefault();
      this.select(this.index + 1);
    }
  }
}
