// DOM 访问收口：功能模块统一从这里拿元素，避免各自 document.getElementById。
export const $ = (id) => document.getElementById(id);

/** 启动时校验必需元素，缺了就尽早报错，而不是运行时静默失效。 */
export function requireEls(ids, root = document) {
  const missing = ids.filter((id) => !root.getElementById(id));
  if (missing.length) {
    throw new Error(`缺少必需的 DOM 元素：${missing.join(", ")}`);
  }
}
