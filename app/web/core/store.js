// 极简状态容器：共享状态只从这里读写，订阅者根据变更重绘。
// 迁移期间它只保存少量全局字段（如 snapshot 摘要），后续功能逐步接入。
export function createStore(initial = {}) {
  let state = { ...initial };
  const listeners = new Set();

  return {
    get: () => state,
    update(patch, meta = {}) {
      state = { ...state, ...patch };
      for (const listener of [...listeners]) listener(state, meta);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    select(selector, listener) {
      let last = selector(state);
      return this.subscribe((next) => {
        const value = selector(next);
        if (value !== last) {
          last = value;
          listener(value);
        }
      });
    },
  };
}
