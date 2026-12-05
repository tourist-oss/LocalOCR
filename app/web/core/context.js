// 运行时上下文：插件和功能模块拿到的受控入口，而不是全局 window。
export function createContext(app) {
  return {
    app,
    api: app.api,
    bus: app.bus,
    store: app.store,
    ui: app.el,
    on: (...args) => app.bus.on(...args),
    emit: (...args) => app.bus.emit(...args),
  };
}
