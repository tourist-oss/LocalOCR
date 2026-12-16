// 启动自检：把「只在用到时才炸」的缺失提前到控制台。
// 三类问题：元素表为空、this.xxx() 引用悬空、特性一个方法都没装上。
import { installStats } from "./registry.js";

const MAX_CALLERS = 3;

export function runSelfCheck(app) {
  const problems = [];
  const el = app.el || {};

  // 1) 构造时 $("id") 拿到 null —— index.html 缺 id 或改了名
  for (const [key, node] of Object.entries(el)) {
    if (!node) problems.push(`元素 el.${key} 为 null：index.html 里对应的 id 缺失或被改名`);
  }

  // 2) 原型方法体里 this.xxx(...) 的引用是否存在
  const proto = Object.getPrototypeOf(app);
  const names = new Set();
  for (let p = proto; p && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
    for (const n of Object.getOwnPropertyNames(p)) names.add(n);
  }
  const missing = new Map();
  for (const name of names) {
    const fn = proto[name];
    if (typeof fn !== "function") continue;
    let source = "";
    try {
      source = Function.prototype.toString.call(fn);
    } catch {
      continue;
    }
    for (const match of source.matchAll(/this\.([A-Za-z_$][\w$]*)\s*\(/g)) {
      const ref = match[1];
      if (names.has(ref) || ref in app) continue;
      if (!missing.has(ref)) missing.set(ref, []);
      const callers = missing.get(ref);
      if (!callers.includes(name)) callers.push(name);
    }
  }
  for (const [ref, callers] of missing) {
    const more = callers.length > MAX_CALLERS ? " 等" : "";
    problems.push(
      `this.${ref}() 未定义，但被 ${callers.slice(0, MAX_CALLERS).join(" / ")}${more} 调用`
    );
  }

  // 3) 装了 0 个方法的特性 —— 文件缺失、导出改名、循环依赖都会这样
  for (const [name, added] of installStats) {
    if (added === 0) problems.push(`特性 ${name} 没有安装任何方法`);
  }

  if (problems.length) {
    console.error(`[自检] ${problems.length} 个问题`);
    for (const p of problems) console.error("  -", p);
  } else {
    console.info(`[自检] 通过：${names.size} 个方法 / ${Object.keys(el).length} 个元素`);
  }
  return problems;
}
