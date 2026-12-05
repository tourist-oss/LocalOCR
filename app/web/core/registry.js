// 特性注册表：主窗口负责加载并安装功能模块，也是未来插件的入口。
// 每个特性是一个类（方法混入 App 原型），或一个 { mount/unmount } 对象。
export function applyFeature(Target, Feature) {
  if (!Feature) return;
  if (typeof Feature === "function" && Feature.prototype) {
    for (const key of Object.getOwnPropertyNames(Feature.prototype)) {
      if (key === "constructor") continue;
      Object.defineProperty(
        Target.prototype,
        key,
        Object.getOwnPropertyDescriptor(Feature.prototype, key)
      );
    }
    return;
  }
  if (typeof Feature.install === "function") {
    Feature.install(Target);
  }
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
      for (const Feature of features.values()) applyFeature(Target, Feature);
      return this;
    },
    commands: () => commands,
    views: () => views,
    names: () => [...features.keys()],
  };
}
