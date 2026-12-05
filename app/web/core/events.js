// 极简事件总线：功能之间只通过固定事件通信，替代跨模块直接调用。
export function createBus() {
  const listeners = new Map();
  return {
    on(type, handler) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(handler);
      return () => this.off(type, handler);
    },
    once(type, handler) {
      const off = this.on(type, (payload) => {
        off();
        handler(payload);
      });
      return off;
    },
    off(type, handler) {
      listeners.get(type)?.delete(handler);
    },
    emit(type, payload) {
      for (const handler of [...(listeners.get(type) || [])]) {
        try {
          handler(payload);
        } catch (error) {
          console.error(`[bus] ${type} 处理失败`, error);
        }
      }
    },
  };
}
