import { invoke } from "@tauri-apps/api/core";
import { isTauri } from "./env";

/** 协调真实窗口的保存与关窗、恢复、退出。 */
export function installDraftGuard(root: HTMLElement, flush: () => Promise<void> | void): void {
  if (!isTauri()) return;
  let active: number | undefined;
  let wasInert = false;
  let returnFocus: HTMLElement | null = null;
  window.addEventListener("xm-draft-flush", (event) => {
    const token: unknown = (event as CustomEvent).detail;
    if (typeof token !== "number" || active !== undefined) return;
    active = token;
    wasInert = root.inert;
    returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    root.inert = true;
    void (async () => {
      let error: string | null = null;
      try {
        await flush();
      } catch (reason) {
        error = reason instanceof Error ? reason.message : String(reason);
      }
      await invoke("acknowledge_draft_flush", { token, error });
    })().catch((error) => console.error("无法发送保存回执", error));
  });
  window.addEventListener("xm-draft-release", (event) => {
    if ((event as CustomEvent).detail !== active) return;
    active = undefined;
    root.inert = wasInert;
    if (!document.hidden && returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
    returnFocus = null;
  });
}
