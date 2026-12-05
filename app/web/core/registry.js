// 特性注册表：主窗口负责加载并安装功能模块，也是未来插件的入口。
// 每个特性是一个类（方法混入 App 原型），或一个 { mount/unmount } 对象。

// 安装统计：留给启动自检用（哪个特性一个方法都没贡献，通常意味着文件缺失）。
export const installStats = new Map();

export function applyFeature(Target, Feature, name = "?") {
  if (!Feature) return 0;
  let added = 0;
  if (typeof Feature === "function" && Feature.prototype) {
    for (const key of Object.getOwnPropertyNames(Feature.prototype)) {
      if (key === "constructor") continue;
      Object.defineProperty(
        Target.prototype,
        key,
        Object.getOwnPropertyDescriptor(Feature.prototype, key)
      );
      added += 1;
    }
    installStats.set(name, added);
    return added;
  }
  if (typeof Feature.install === "function") {
    Feature.install(Target);
    added = 1;
  }
  installStats.set(name, added);
  return added;
}

export function createRegistry() {
  const features = new Map();
  const commands = [];
  const views = [];
  return {
    registerFeature(name, Feature) {
      if (features.has(name)) throw new Error(`特性重复注册：${name}`);
      features.set(name, Feature);
      return this;
    },
    registerCommand(command) {
      commands.push(command);
      return this;
    },
    registerView(view) {
      views.push(view);
      return this;
    },
    installInto(Target) {
      for (const [name, Feature] of features) applyFeature(Target, Feature, name);
      return this;
    },
    commands: () => commands,
    views: () => views,
    names: () => [...features.keys()],
  };
}
