// 前端集中常量：所有「魔法数」都放这里，页面/模块只引用不写死
// 注意：置信度阈值的权威值在后端（/api/state.thresholds），这里只是页面尚未拿到状态时的兜底
export const THRESHOLDS = { review: 0.9, low: 0.8 };

// 大纲画布几何（单位：CSS px，除 scale 外都是「逻辑坐标」）
export const OUTLINE_STYLE = {
  originX: 24,        // 第一列起点
  originY: 24,        // 第一行起点
  gapX: 62,           // 列间距
  gapY: 16,           // 行间距
  rowH: 34,           // 普通节点高
  rowHWithFile: 48,   // 带关联文件的节点高
  minW: 96,           // 节点最小宽
  maxW: 300,          // 节点最大宽
  padX: 10,           // 节点内左右留白
  radius: 6,          // 节点圆角
  edgePad: 40,        // 画布四周留白
  minScale: 0.15,
  maxScale: 2.5,
  wheelStep: 1.12,    // 滚轮每格缩放倍率
  hideTextBelow: 0.5, // 低于这个缩放只画框
};

// 手稿缩略图默认边长（后端按最长边等比缩放）
export const THUMB_SIZE = 96;

// 状态轮询间隔（毫秒）
export const POLL = { running: 400, idle: 1500 };

// 新建项目时的默认名字前缀（日期后缀由页面拼）
export const PROJECT_PREFIX = "小说项目-";

// 项目树/大纲树的缩进步长
export const TREE_STEP = 18;

// 标签页上限
export const TAB_LIMIT = 40;

// 侧栏搜索防抖（毫秒）
export const SEARCH_DEBOUNCE = 300;

// 右键菜单离视口边缘的最小间距（px）
export const MENU_EDGE = 8;

// 词库：正文改动后多久重算未收录词（毫秒）
export const LEX_DEBOUNCE = 1200;

// 首启时「命令面板」气泡的延迟（毫秒）
export const ONBOARD_DELAY = 1200;

// 页面识别均分低于这个值，状态栏会提示「可以换更准的档位重识」
export const QUALITY_LOW = 0.85;
