/**
 * 后端事件的统一订阅口。
 * - Tauri：监听 Rust 端 emit 的 notes-changed / settings-changed / reminder-due / note-focus；
 * - 浏览器 mock：监听 mock.ts 派发的同名 CustomEvent（同窗口/跨标签页都能收到）。
 * 事件名与 Rust 端保持一致，见 docs/ui-contract.md 与任务书。
 */
import { isTauri } from "./env";

export type Unlisten = () => void;

export async function onAppEvent<T = unknown>(name: string, cb: (payload: T) => void): Promise<Unlisten> {
  if (isTauri()) {
    const { listen } = await import("@tauri-apps/api/event");
    const un = await listen<T>(name, (event) => cb(event.payload));
    return () => un();
  }
  const handler = (event: Event) => cb((event as CustomEvent<T>).detail);
  const key = "xm-mock:" + name;
  window.addEventListener(key, handler);
  return () => window.removeEventListener(key, handler);
}

/**
 * 订阅事件，订阅失败只记一条警告，不影响页面本身。
 * 界面模块都用它，省得每个调用点都写一遍 .catch。
 */
export async function subscribe<T = unknown>(
  name: string,
  cb: (payload: T) => void,
): Promise<Unlisten> {
  try {
    return await onAppEvent<T>(name, cb);
  } catch (error) {
    console.warn("订阅事件失败：" + name, error);
    return () => {};
  }
}

/**
 * 只订阅发给当前窗口的事件（按窗口 label 过滤）。
 * 跨窗拖拽的落点事件是 Rust 用 emit_to 发给目标窗口的，
 * 但 listen 默认目标 Any 会把同一事件也收到；面板和日历都用它避免互相抢处理。
 */
export async function subscribeHere<T = unknown>(
  name: string,
  cb: (payload: T) => void,
): Promise<Unlisten> {
  try {
    if (isTauri()) {
      const [{ listen }, { getCurrentWindow }] = await Promise.all([
        import("@tauri-apps/api/event"),
        import("@tauri-apps/api/window"),
      ]);
      const un = await listen<T>(name, (event) => cb(event.payload), {
        target: getCurrentWindow().label,
      });
      return () => un();
    }
    return await onAppEvent<T>(name, cb);
  } catch (error) {
    console.warn("订阅窗口事件失败：" + name, error);
    return () => {};
  }
}
