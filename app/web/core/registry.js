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
    /**
     * 逐个特性调用 mount()（有的话）。
     * 特性可以选择「构造时什么都不做，只在这里挂监听」，卸载时由 unmountAll 摘掉。
     */
    mountAll(app) {
      for (const [name, Feature] of features) {
        const mount = Feature && Feature.prototype && Feature.prototype.mount;
        if (typeof mount !== "function") continue;
        try {
          mount.call(app);
        } catch (error) {
          console.error(`[registry] 特性 ${name} 挂载失败`, error);
        }
      }
      return this;
    },
    unmountAll(app) {
      for (const [name, Feature] of features) {
        const unmount = Feature && Feature.prototype && Feature.prototype.unmount;
        if (typeof unmount !== "function") continue;
        try {
          unmount.call(app);
        } catch (error) {
          console.error(`[registry] 特性 ${name} 卸载失败`, error);
        }
      }
      return this;
    },
    commands: () => commands,
    views: () => views,
    names: () => [...features.keys()],
  };
}
