/**
 * 跨窗口拖拽的公共小工具。
 *
 * 拖拽本身用浏览器原生 HTML5 drag：拖影、跨窗口移动光标都由系统处理。
 * 真正的难点是「松手时光标下面是哪个窗口」——别的 WebView2 窗口默认不接收 drop，
 * 所以这里在 dragend 时请 Rust 调 WindowFromPoint 解析落点，再让目标窗口自己处理。
 */
import { isTauri } from "./env";

export interface DragItem {
  /** note = 面板便签，event = 日历便签，sticky = 桌面便签窗口 */
  kind: "note" | "event" | "sticky";
  id: string;
  title: string;
  text: string;
  color: string;
  date: string | null;
  done: boolean;
  /** 发起拖拽的窗口 label */
  source: string;
}

/** 目标窗口收到的落点事件：clientX/clientY 是那个窗口里的 CSS 像素 */
export interface NoteDropPayload {
  item: DragItem;
  clientX: number;
  clientY: number;
}

export interface DragResult {
  target: string | null;
  screenX: number;
  screenY: number;
  clientX: number;
  clientY: number;
}

let cachedLabel: string | null = null;

/** 当前窗口 label；取不到就返回空串，Rust 端只把它当“不同窗口”比较。 */
export async function currentWindowLabel(): Promise<string> {
  if (cachedLabel !== null) return cachedLabel;
  if (!isTauri()) {
    cachedLabel = "";
    return cachedLabel;
  }
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    cachedLabel = getCurrentWindow().label;
  } catch {
    cachedLabel = "";
  }
  return cachedLabel;
}

/** 开始拖拽：把 JSON 放进 dataTransfer，让 Chrome 认为这是一次真实拖拽。 */
export function setDragData(event: DragEvent, item: DragItem, image?: HTMLElement): void {
  const transfer = event.dataTransfer;
  if (!transfer) return;
  transfer.effectAllowed = "copyMove";
  try {
    transfer.setData("application/x-xiaomeng-note", JSON.stringify(item));
    transfer.setData("text/plain", item.title || item.text || "便签");
  } catch {
    // 某些环境不允许写自定义类型，落点解析不依赖它，继续即可。
  }
  if (image) {
    try {
      transfer.setDragImage(image, 18, 16);
    } catch {
      // 拖影设置失败就用浏览器默认的。
    }
  }
}

/**
 * 给“桌面便签窗口”拖出时用的迷你拖影。
 * 便签窗口本身很大，直接拿整张纸当拖影会挡住落点，所以只画一张小纸条。
 */
export function miniDragImage(item: DragItem): HTMLElement {
  const ghost = document.createElement("div");
  ghost.className = "xm-drag-ghost";
  ghost.dataset.color = item.color || "yellow";
  const title = document.createElement("b");
  title.textContent = item.title || item.text.slice(0, 18) || "便签";
  ghost.append(title);
  document.body.append(ghost);
  window.setTimeout(() => ghost.remove(), 0);
  return ghost;
}

/** 请 Rust 解析落点；落在桌面时 target 为 null。 */
export async function finishNoteDrag(item: DragItem): Promise<DragResult> {
  if (!isTauri()) {
    return { target: null, screenX: 0, screenY: 0, clientX: 0, clientY: 0 };
  }
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<DragResult>("finish_note_drag", { item });
}

/** 判断这次 drop 是否被同一窗口里的某个 drop 区接手了（便签墙换日）。 */
export function dragWasHandled(event: DragEvent): boolean {
  return event.dataTransfer?.dropEffect !== "none";
}
