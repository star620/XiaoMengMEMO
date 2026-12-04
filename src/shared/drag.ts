import { invoke } from "@tauri-apps/api/core";
import { isTauri } from "./env";
import type { CalendarEventWire } from "./calendar-api";

export interface DragItem {
  kind: "note" | "event" | "sticky";
  id: string;
  title: string;
  text: string;
  color: string;
  date: string | null;
  done: boolean;
  source: string;
  event?: CalendarEventWire;
}

export interface NoteDropPayload {
  item: DragItem;
  clientX: number;
  clientY: number;
}

export interface DragResult {
  target: string | null;
  destination: "invalid" | "desktop" | "window";
  sourceHit: boolean;
  screenX: number;
  screenY: number;
  clientX: number;
  clientY: number;
}

interface DragSource {
  element: HTMLElement;
  item: DragItem;
}

interface NoteDragOptions {
  start(event: PointerEvent): DragSource | null;
  move?(source: DragSource, event: PointerEvent): void;
  end?(source: DragSource): void;
  drop(source: DragSource, event: PointerEvent): void;
}

/** 指针捕获能区分实际松手、Esc 和系统取消。只在实际松手时交给 Rust。 */
export function installNoteDrag(container: HTMLElement, options: NoteDragOptions): () => void {
  const lifetime = new AbortController();
  let cancelGesture: (() => void) | undefined;
  container.addEventListener("pointerdown", (down) => {
    if (!down.isTrusted || !down.isPrimary || down.pointerType !== "mouse" || down.button !== 0 || cancelGesture) return;
    const source = options.start(down);
    if (!source) return;
    const gesture = new AbortController();
    const signal = gesture.signal;
    let ghost: HTMLElement | undefined;

    function finish(): boolean {
      gesture.abort();
      cancelGesture = undefined;
      if (!ghost) return false;
      ghost.remove();
      source!.element.classList.remove("is-dragging");
      options.end?.(source!);
      if (container.hasPointerCapture(down.pointerId)) container.releasePointerCapture(down.pointerId);
      return true;
    }
    cancelGesture = () => { finish(); };

    window.addEventListener("pointermove", (move) => {
      if (move.pointerId !== down.pointerId) return;
      if (!source.element.isConnected || (move.buttons & 1) === 0) {
        finish();
        return;
      }
      if (!ghost) {
        if (Math.hypot(move.clientX - down.clientX, move.clientY - down.clientY) < 5) return;
        try {
          container.setPointerCapture(down.pointerId);
        } catch {
          finish();
          return;
        }
        ghost = miniDragImage(source.item);
        source.element.classList.add("is-dragging");
      }
      move.preventDefault();
      ghost.style.left = move.clientX + 12 + "px";
      ghost.style.top = move.clientY + 12 + "px";
      options.move?.(source, move);
    }, { signal });
    window.addEventListener("pointerup", (up) => {
      if (up.pointerId !== down.pointerId || up.button !== 0) return;
      if (finish() && up.isTrusted && source.element.isConnected) options.drop(source, up);
    }, { signal });
    window.addEventListener("pointercancel", (event) => {
      if (event.pointerId === down.pointerId) finish();
    }, { signal });
    container.addEventListener("lostpointercapture", (event) => {
      if (event.pointerId === down.pointerId) finish();
    }, { signal });
    window.addEventListener("blur", finish, { signal });
    window.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      if (finish()) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    }, { signal, capture: true });
  }, { signal: lifetime.signal });

  return () => {
    cancelGesture?.();
    lifetime.abort();
  };
}

let cachedWindowLabel: string | null = null;

/** 当前窗口 label；非 Tauri 返回空串。 */
export async function currentWindowLabel(): Promise<string> {
  if (cachedWindowLabel !== null) return cachedWindowLabel;
  if (!isTauri()) return "";
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    cachedWindowLabel = getCurrentWindow().label;
  } catch {
    cachedWindowLabel = "";
  }
  return cachedWindowLabel;
}

/** 原生 HTML5 拖拽写入负载；setDragImage 用系统拖影，能跟出窗口。 */
export function setDragData(event: DragEvent, item: DragItem, image?: HTMLElement): void {
  const data = event.dataTransfer;
  if (!data) return;
  data.effectAllowed = "copyMove";
  data.setData("application/x-xiaomeng-note", JSON.stringify(item));
  data.setData("text/plain", item.title || item.text || "");
  if (image) data.setDragImage(image, 18, 16);
}

export function miniDragImage(item: DragItem): HTMLElement {
  const ghost = document.createElement("div");
  ghost.className = "xm-drag-ghost";
  ghost.dataset.color = item.color || "yellow";
  const title = document.createElement("b");
  title.textContent = item.title || item.text.slice(0, 18) || "便签";
  ghost.append(title);
  document.body.append(ghost);
  return ghost;
}

/** event 省略时由 Rust 读系统光标；原生 HTML5 拖拽在窗口外松手拿不到指针事件。 */
export function finishNoteDrag(
  item: DragItem,
  event?: { clientX: number; clientY: number; screenX?: number; screenY?: number },
): Promise<DragResult> {
  if (!isTauri()) {
    return Promise.resolve({
      target: null, destination: "invalid", sourceHit: true,
      screenX: event?.screenX ?? 0, screenY: event?.screenY ?? 0,
      clientX: event?.clientX ?? 0, clientY: event?.clientY ?? 0,
    });
  }
  return event
    ? invoke<DragResult>("finish_note_drag", { item, release: { x: event.clientX, y: event.clientY } })
    : invoke<DragResult>("finish_note_drag", { item });
}
