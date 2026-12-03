import { api } from "../shared/api";
import { installDraftGuard } from "../shared/draft-guard";
import { closeCurrent } from "../shared/window";
import type { Note } from "../shared/types";

/**
 * 快速记录浮层（契约 §16.4）。
 * 一个只有输入框的小窗：Enter 保存并打开便签，Shift+Enter 换行，Esc 直接关。
 * 不套窗口壳，窗体和纸面都在 .xm-quick 里，样式由 paper.css 负责。
 */
export function mount(root: HTMLElement): void {
  root.innerHTML = `
    <div class="xm-quick">
      <div class="xm-quick__paper">
        <div
          class="xm-quick__input"
          contenteditable="true"
          role="textbox"
          aria-multiline="true"
          aria-label="快速记录"
          data-placeholder="记点什么…"
          spellcheck="false"
        ></div>
        <div class="xm-quick__bar">
          <span class="xm-quick__hint">Enter 保存 · Shift+Enter 换行 · Esc 关闭</span>
          <div class="xm-quick__actions">
            <button class="xm-btn" type="button" data-act="save">记下来</button>
            <button class="xm-btn xm-btn--ghost" type="button" data-act="close">取消</button>
          </div>
        </div>
      </div>
    </div>
  `;

  // 模板就在上面，节点一定存在；这里用断言免得闭包里反复判空
  const input = root.querySelector<HTMLElement>(".xm-quick__input")!;
  const hint = root.querySelector<HTMLElement>(".xm-quick__hint")!;
  const saveBtn = root.querySelector<HTMLButtonElement>('[data-act="save"]')!;
  const closeBtn = root.querySelector<HTMLButtonElement>('[data-act="close"]')!;

  const defaultHint = hint.textContent ?? "";
  let busy = false;
  let closing = false;
  let savedNote: Note | undefined;
  installDraftGuard(root, () => {
    if (busy || (!closing && input.innerText.trim())) {
      throw new Error("快速记录还有未保存的内容，请先保存或取消。");
    }
  });

  function placeCaretAtEnd(): void {
    const range = document.createRange();
    range.selectNodeContents(input);
    range.collapse(false);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  }

  function setBusy(next: boolean): void {
    busy = next;
    input.contentEditable = next ? "false" : "true";
    saveBtn.disabled = next;
    closeBtn.disabled = next;
    saveBtn.textContent = next ? "保存中…" : "记下来";
    hint.textContent = next ? "正在保存…" : defaultHint;
  }

  async function close(): Promise<void> {
    if (closing) return;
    closing = true;
    try {
      await api.closeQuick();
    } catch (error) {
      console.error("关闭快速记录失败", error);
      await closeCurrent();
    } finally {
      closing = false;
    }
  }

  async function cancel(): Promise<void> {
    if (busy || closing) return;
    try {
      await close();
      savedNote = undefined;
      input.textContent = "";
    } catch (error) {
      console.error("取消快速记录失败", error);
    }
  }

  async function save(): Promise<void> {
    if (busy || closing) return;
    const content = input.innerText.replace(/\u00a0/g, " ").trim();
    if (!content) {
      // 空内容不建便签，直接关掉（契约 §16.4）
      await cancel();
      return;
    }
    setBusy(true);
    try {
      if (!savedNote) {
        const { settings } = await api.getSnapshot();
        savedNote = await api.createMemoCopy({ title: "", content, color: settings.default_color });
      } else if (content !== savedNote.content) {
        savedNote = await api.saveNote({ ...savedNote, content }, savedNote);
      }
      await api.openNoteWindow(savedNote.id);
      await close();
      savedNote = undefined;
      input.textContent = "";
      setBusy(false);
    } catch (error) {
      console.error("快速记录保存失败", error);
      setBusy(false);
      hint.textContent = savedNote ? "已保存，再按一次 Enter 打开便签" : "没存上，再按一次 Enter 试试";
      input.focus();
    }
  }

  function focusOnReopen(): void {
    requestAnimationFrame(() => {
      input.focus();
      placeCaretAtEnd();
    });
  }
  window.addEventListener("xm-quick-open", focusOnReopen);

  input.addEventListener("keydown", (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      void cancel();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void save();
    }
  });

  input.addEventListener("paste", (event) => {
    const text = event.clipboardData?.getData("text/plain");
    if (text == null) return;
    event.preventDefault();
    document.execCommand("insertText", false, text);
  });

  saveBtn.addEventListener("click", () => void save());
  closeBtn.addEventListener("click", () => void cancel());

  requestAnimationFrame(() => {
    input.focus();
    placeCaretAtEnd();
  });
  window.addEventListener(
    "focus",
    () => {
      if (document.activeElement !== input && !busy) input.focus();
    },
    { once: true },
  );
}
