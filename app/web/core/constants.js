// 跨模块共享常量（原先散落在 app.js 顶部）。
export const MERGE_TAB_ID = "__merge__";
export const OUTLINE_TAB_ID = "__outline__";
export const LEAF_COLORS = ["#4f7cff", "#e08a2e", "#3aa675", "#b256e6", "#d2555a", "#4aa3c7"];

export const STATUS_LABEL = {
  pending: "待识别",
  running: "识别中",
  done: "已识别",
  error: "识别失败",
};
