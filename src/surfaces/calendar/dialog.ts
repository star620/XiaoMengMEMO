/**
 * 日历 C/E 共用的新建/编辑弹层。
 *
 * C 的月历和 E 的便签墙都只发事件，这里负责表单、校验和“保存中”状态；
 * 真正落库由外壳 index.ts 调 calendar-api 完成，弹层不直接碰 Tauri。
 */
import { toDateTimeLocalValue, fromDateTimeLocalValue } from "../../shared/format";
import { CALENDAR_EVENT_NOTE_LIMIT, COURSE_COLORS, SECTION_TIMES, weekdayCN } from "../../shared/calendar";
import type { CalendarEvent, Course, CourseColor } from "../../shared/calendar";
import "../../styles/calendar-dialog.css";

const EXIT_MS = 90;
const SAVING_DELAY_MS = 150;

const EVENT_COLORS = ["yellow", "pink", "mint", "sky", "lavender", "rose"] as const;
const EVENT_COLOR_LABELS: Record<string, string> = {
  yellow: "暖黄",
  pink: "樱粉",
  mint: "薄荷",
  sky: "天蓝",
  lavender: "香芋",
  rose: "玫瑰",
};
const COURSE_COLOR_LABELS: Record<CourseColor, string> = {
  blue: "雾蓝",
  pink: "樱粉",
  green: "松绿",
  orange: "杏橙",
  purple: "香芋",
  teal: "青瓷",
};

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function num(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function eventColorOptions(selected: string): string {
  return EVENT_COLORS.map((color) => {
    const active = color === selected ? ' data-selected="1"' : "";
    return (
      '<button class="xm-cal-dialog__swatch" type="button" data-color="' +
      color +
      '" title="' +
      EVENT_COLOR_LABELS[color] +
      '" aria-label="' +
      EVENT_COLOR_LABELS[color] +
      '"' +
      active +
      "></button>"
    );
  }).join("");
}

interface OverlayOptions {
  /** 有未保存改动时，关闭前先确认，不能一次误点就丢草稿。 */
  isDirty?: () => boolean;
  restoreFocus?: () => HTMLElement | null;
}

function focusableIn(overlay: HTMLElement): HTMLElement[] {
  const selector =
    'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';
  return Array.from(overlay.querySelectorAll<HTMLElement>(selector)).filter(
    (element) => element.getClientRects().length > 0,
  );
}

function mountOverlay(
  inner: string,
  options: OverlayOptions = {},
) {
  const overlay = document.createElement("div");
  overlay.className = "xm-cal-dialog";
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.tabIndex = -1;
  overlay.style.setProperty("--xm-cal-dialog-out", EXIT_MS + "ms");
  overlay.innerHTML = inner;
  document.body.appendChild(overlay);

  // 弹层打开时把背后的窗口设为不可交互，键盘焦点也不会跑出去。
  const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const siblings = Array.from(document.body.children)
    .filter((element): element is HTMLElement => element instanceof HTMLElement && element !== overlay)
    .map((element) => ({
      element,
      inert: element.inert,
      ariaHidden: element.getAttribute("aria-hidden"),
    }));
  for (const item of siblings) {
    item.element.inert = true;
    item.element.setAttribute("aria-hidden", "true");
  }

  const form = overlay.querySelector("form")!;
  let closed = false;
  let confirmEl: HTMLElement | null = null;
  let confirmReturnFocus: HTMLElement | null = null;

  function restoreBackground(): void {
    for (const item of siblings) {
      item.element.inert = item.inert;
      if (item.ariaHidden === null) item.element.removeAttribute("aria-hidden");
      else item.element.setAttribute("aria-hidden", item.ariaHidden);
    }
  }

  function close(afterClose?: () => void): void {
    if (closed) return;
    closed = true;
    confirmEl?.remove();
    confirmEl = null;
    overlay.classList.add("is-closing");
    const finish = (): void => {
      overlay.remove();
      restoreBackground();
      const back = trigger?.isConnected && trigger !== document.body ? trigger : options.restoreFocus?.();
      back?.focus({ preventScroll: true });
      afterClose?.();
    };
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) finish();
    else window.setTimeout(finish, EXIT_MS);
  }

  function dismissConfirm(): void {
    confirmEl?.remove();
    confirmEl = null;
    const back = confirmReturnFocus;
    confirmReturnFocus = null;
    if (back?.isConnected) back.focus();
  }

  function showConfirm(message: string, keep: string, accept: string, onAccept: () => void): void {
    if (confirmEl) return;
    confirmReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    confirmEl = document.createElement("div");
    confirmEl.className = "xm-cal-dialog__confirm";
    confirmEl.setAttribute("role", "alertdialog");
    confirmEl.setAttribute("aria-label", message);
    confirmEl.innerHTML =
      '<span>' + escapeHtml(message) + '</span>' +
      '<span class="xm-cal-dialog__confirm-actions">' +
      '<button class="xm-btn" type="button" data-act="keep">' + keep + '</button>' +
      '<button class="xm-btn xm-btn--danger" type="button" data-act="confirm">' + accept + '</button>' +
      "</span>";
    confirmEl.addEventListener("click", (event) => {
      const act = (event.target as HTMLElement).closest<HTMLElement>("[data-act]")?.dataset.act;
      if (act === "confirm") {
        onAccept();
        return;
      }
      if (act === "keep") dismissConfirm();
    });
    overlay.querySelector(".xm-cal-dialog__foot")?.before(confirmEl);
    confirmEl.querySelector<HTMLButtonElement>('[data-act="keep"]')?.focus();
  }

  function requestClose(): void {
    if (closed || form.dataset.busy === "1") return;
    if (confirmEl) return;
    if (options.isDirty?.()) {
      showConfirm("还有没保存的修改。", "继续编辑", "放弃修改", () => close());
      return;
    }
    close();
  }

  overlay.addEventListener("keydown", (event) => {
    if (closed) return;
    if (event.key === "Escape") {
      event.preventDefault();
      if (confirmEl && form.dataset.busy !== "1") dismissConfirm();
      else requestClose();
      return;
    }
    if (event.key === "Tab") {
      const list = focusableIn(overlay);
      if (!list.length) {
        event.preventDefault();
        return;
      }
      const first = list[0];
      const last = list[list.length - 1];
      const active = document.activeElement as HTMLElement | null;
      if (!active || active === overlay || !overlay.contains(active)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }
      if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
      return;
    }
    if (event.isComposing) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      if (form.dataset.busy !== "1") form.requestSubmit();
    }
  });

  overlay.addEventListener("click", (event) => {
    if (event.target === overlay) requestClose();
  });

  return { overlay, form, close, requestClose, showConfirm };
}

function setError(overlay: HTMLElement, message: string): void {
  const el = overlay.querySelector<HTMLElement>("[data-role=error]");
  if (el) {
    el.textContent = message;
    el.hidden = !message;
  }
}

async function runWrite(
  overlay: HTMLElement,
  form: HTMLFormElement,
  write: () => Promise<void>,
  onSuccess: () => void,
  saving = false,
): Promise<void> {
  if (form.dataset.busy === "1" || overlay.classList.contains("is-closing")) return;
  const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const enabled = form.querySelectorAll<HTMLInputElement | HTMLButtonElement | HTMLSelectElement | HTMLTextAreaElement>(
    "input:enabled, button:enabled, select:enabled, textarea:enabled",
  );
  form.dataset.busy = "1";
  setError(overlay, "");
  enabled.forEach((control) => { control.disabled = true; });
  overlay.focus({ preventScroll: true });

  const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]');
  const progress = form.querySelector<HTMLElement>("[data-role=progress]");
  const timer = saving ? window.setTimeout(() => {
    if (submit) submit.textContent = "保存中…";
    if (progress) progress.textContent = "保存中…";
  }, SAVING_DELAY_MS) : undefined;

  try {
    await write();
  } catch (error) {
    form.dataset.busy = "0";
    enabled.forEach((control) => { control.disabled = false; });
    if (submit) submit.textContent = "保存";
    if (progress) progress.textContent = "";
    setError(overlay, error instanceof Error ? error.message : String(error));
    if (focused?.isConnected) focused.focus({ preventScroll: true });
    return;
  } finally {
    window.clearTimeout(timer);
  }
  onSuccess();
}

function readField(form: HTMLFormElement, name: string): HTMLInputElement {
  return form.elements.namedItem(name) as HTMLInputElement;
}

// ---------- 日历便签 ----------

export interface EventDraft {
  id?: string;
  title: string;
  date: string | null;
  done: boolean;
  color: string;
  remindAt: number | null;
  note: string;
}

export interface EventEditorOptions {
  event?: CalendarEvent;
  date: string;
  onSave(draft: EventDraft, initial: EventDraft): Promise<void>;
  onDelete?(): Promise<void>;
  onSaved?(): void;
  onDeleted?(): void;
  restoreFocus?(): HTMLElement | null;
}

/** 新建/编辑一条日历便签。 */
export function openEventEditor(options: EventEditorOptions): void {
  const event = options.event;
  const date = event ? event.date ?? "" : options.date;
  const color = event?.color ?? "yellow";
  const inner =
    '<form class="xm-cal-dialog__card" novalidate>' +
    '<header class="xm-cal-dialog__head"><h2>' +
    (event ? "编辑便签" : "新建便签") +
    '</h2><button class="xm-cal-dialog__x" type="button" data-act="cancel" aria-label="关闭">×</button></header>' +
    '<label class="xm-cal-dialog__field"><span>要记什么</span>' +
    '<input name="title" type="text" maxlength="120" autocomplete="off" placeholder="例如：周三前把设计稿发出去" required></label>' +
    '<div class="xm-cal-dialog__row">' +
    '<label class="xm-cal-dialog__field"><span>日期</span><input name="date" type="date"></label>' +
    '<label class="xm-cal-dialog__field"><span>提醒</span><input name="remind" type="datetime-local"></label>' +
    "</div>" +
    '<label class="xm-cal-dialog__field"><span>备注（可选）</span>' +
    '<textarea name="note" rows="2" placeholder="可选，补充一句或贴链接"></textarea></label>' +
    '<div class="xm-cal-dialog__field"><span>纸色</span><div class="xm-cal-dialog__swatches" role="group" aria-label="便签纸色">' +
    eventColorOptions(color) +
    "</div></div>" +
    '<label class="xm-cal-dialog__check"><input name="done" type="checkbox"> 已完成</label>' +
    '<p class="xm-cal-dialog__error" data-role="error" role="alert" hidden></p>' +
    '<span class="xm-cal-dialog__progress" data-role="progress" role="status"></span>' +
    '<footer class="xm-cal-dialog__foot">' +
    (event && options.onDelete
      ? '<button class="xm-btn xm-btn--danger xm-cal-dialog__delete" type="button" data-act="delete">删除</button>'
      : "<span></span>") +
    '<span class="xm-cal-dialog__foot-right">' +
    '<button class="xm-btn" type="button" data-act="cancel">取消</button>' +
    '<button class="xm-btn xm-btn--primary" type="submit">保存</button>' +
    "</span></footer></form>";

  let initialSnapshot = "";
  const snapshot = (): string =>
    JSON.stringify([titleInput.value, dateInput.value, remindInput.value, noteInput.value, doneInput.checked, pickedColor]);
  const { overlay, form, close, requestClose } = mountOverlay(inner, {
    isDirty: () => snapshot() !== initialSnapshot,
    restoreFocus: options.restoreFocus,
  });
  const titleInput = readField(form, "title");
  const dateInput = readField(form, "date");
  const remindInput = readField(form, "remind");
  const noteInput = form.elements.namedItem("note") as HTMLTextAreaElement;
  const doneInput = readField(form, "done");

  titleInput.value = event?.title ?? "";
  dateInput.value = date;
  remindInput.value = event?.remindAt ? toDateTimeLocalValue(event.remindAt) : "";
  noteInput.value = event?.note ?? "";
  doneInput.checked = Boolean(event?.done);
  if (event?.done) remindInput.disabled = true;

  let pickedColor = color;
  initialSnapshot = snapshot();
  const initial: EventDraft = {
    id: event?.id,
    title: titleInput.value.trim(),
    date: dateInput.value || null,
    done: doneInput.checked,
    color: pickedColor,
    remindAt: doneInput.checked || !remindInput.value ? null : fromDateTimeLocalValue(remindInput.value),
    note: noteInput.value.trim(),
  };
  const swatches = Array.from(overlay.querySelectorAll<HTMLButtonElement>(".xm-cal-dialog__swatch"));
  swatches.forEach((swatch) => {
    swatch.addEventListener("click", () => {
      pickedColor = swatch.dataset.color ?? "yellow";
      swatches.forEach((item) => item.toggleAttribute("data-selected", item === swatch));
    });
  });

  form.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const act = target.closest<HTMLElement>("[data-act]")?.dataset.act;
    if (act === "cancel") requestClose();
    if (act === "delete" && options.onDelete) {
      void runWrite(overlay, form, options.onDelete, () => close(options.onDeleted));
    }
  });

  doneInput.addEventListener("change", () => {
    remindInput.disabled = doneInput.checked;
    if (doneInput.checked) remindInput.value = "";
  });

  form.addEventListener("submit", (submitEvent) => {
    submitEvent.preventDefault();
    if (form.dataset.busy === "1") return;
    const title = titleInput.value.trim();
    if (!title) {
      setError(overlay, "先写一句要记的事吧。");
      titleInput.focus();
      return;
    }
    const remindAt = remindInput.value ? fromDateTimeLocalValue(remindInput.value) : null;
    if (remindInput.value && remindAt === null) {
      setError(overlay, "提醒时间看不懂，换一个时间试试。");
      return;
    }
    const note = noteInput.value.trim();
    if (note !== (event?.note ?? "").trim() && Array.from(note).length > CALENDAR_EVENT_NOTE_LIMIT) {
      setError(overlay, "备注最多 " + CALENDAR_EVENT_NOTE_LIMIT + " 字。");
      noteInput.focus();
      return;
    }
    const draft: EventDraft = {
      id: event?.id,
      title,
      date: dateInput.value || null,
      done: doneInput.checked,
      color: pickedColor,
      remindAt: doneInput.checked ? null : remindAt,
      note,
    };
    void runWrite(overlay, form, () => options.onSave(draft, initial), () => close(options.onSaved), true);
  });

  titleInput.focus();
}

// ---------- 课程 ----------

function formatWeeks(weeks: number[]): string {
  const sorted = Array.from(new Set(weeks)).sort((a, b) => a - b);
  const parts: string[] = [];
  let start = 0;
  while (start < sorted.length) {
    let end = start;
    while (end + 1 < sorted.length && sorted[end + 1] === sorted[end] + 1) end += 1;
    parts.push(start === end ? String(sorted[start]) : sorted[start] + "-" + sorted[end]);
    start = end + 1;
  }
  return parts.join(",");
}

function parseWeeks(text: string, totalWeeks: number): number[] {
  const weeks = new Set<number>();
  const chunks = text.split(/[,，、;；\s]+/).filter(Boolean);
  for (const chunk of chunks) {
    const clean = chunk.replace(/周/g, "").trim();
    if (!clean) continue;
    const range = clean.match(/^(\d+)\s*[-–—~至]\s*(\d+)$/);
    if (range) {
      const from = Number(range[1]);
      const to = Number(range[2]);
      if (!Number.isFinite(from) || !Number.isFinite(to)) continue;
      const lo = Math.max(1, Math.min(from, to));
      const hi = Math.min(totalWeeks, Math.max(from, to));
      for (let week = lo; week <= hi; week += 1) weeks.add(week);
    } else if (/^\d+$/.test(clean)) {
      const week = Number(clean);
      if (week >= 1 && week <= totalWeeks) weeks.add(week);
    }
  }
  return Array.from(weeks).sort((a, b) => a - b);
}

export interface CourseDraft {
  id?: string;
  name: string;
  teacher: string;
  location: string;
  day: number;
  startSection: number;
  endSection: number;
  weeks: number[];
  color: CourseColor;
  note: string;
}

export interface CourseEditorOptions {
  course?: Course;
  /** 新建时用选中日期预填星期几 */
  date: string;
  totalWeeks: number;
  onSave(draft: CourseDraft): Promise<void>;
  onDelete?(): Promise<void>;
  onSaved?(): void;
  onDeleted?(): void;
  restoreFocus?(): HTMLElement | null;
}

export function openCourseEditor(options: CourseEditorOptions): void {
  const course = options.course;
  const totalWeeks = Math.max(1, options.totalWeeks || 20);
  const defaultDay = new Date(options.date + "T12:00:00").getDay();
  const day = course?.day ?? ((defaultDay + 6) % 7) + 1;
  const startSection = course?.startSection ?? 1;
  const endSection = course?.endSection ?? Math.min(5, startSection);
  const weeks = course?.weeks?.length ? formatWeeks(course.weeks) : "1-" + totalWeeks;

  const dayOptions = [1, 2, 3, 4, 5, 6, 7]
    .map(
      (value) =>
        '<option value="' + value + '"' + (value === day ? " selected" : "") + ">" +
        weekdayCN(value) +
        "</option>",
    )
    .join("");
  const sectionOptions = (selected: number): string =>
    SECTION_TIMES.map(
      (time, index) =>
        '<option value="' + (index + 1) + '"' + (index + 1 === selected ? " selected" : "") + ">第 " +
        (index + 1) +
        " 节 " +
        time.start +
        "–" +
        time.end +
        "</option>",
    ).join("");
  const colorOptions = COURSE_COLORS.map(
    (value) =>
      '<option value="' + value + '"' + (course?.color === value ? " selected" : "") + ">" +
      COURSE_COLOR_LABELS[value] +
      "</option>",
  ).join("");

  const inner =
    '<form class="xm-cal-dialog__card xm-cal-dialog__card--course" novalidate>' +
    '<header class="xm-cal-dialog__head"><h2>' +
    (course ? "编辑课程" : "添加课程") +
    '</h2><button class="xm-cal-dialog__x" type="button" data-act="cancel" aria-label="关闭">×</button></header>' +
    '<label class="xm-cal-dialog__field"><span>课程名</span>' +
    '<input name="name" type="text" maxlength="60" autocomplete="off" placeholder="例如：高等数学 A（一）" required></label>' +
    '<div class="xm-cal-dialog__row">' +
    '<label class="xm-cal-dialog__field"><span>星期</span><select name="day">' + dayOptions + "</select></label>" +
    '<label class="xm-cal-dialog__field"><span>纸色</span><select name="color">' + colorOptions + "</select></label>" +
    "</div>" +
    '<div class="xm-cal-dialog__row">' +
    '<label class="xm-cal-dialog__field"><span>开始节次</span><select name="startSection">' + sectionOptions(startSection) + "</select></label>" +
    '<label class="xm-cal-dialog__field"><span>结束节次</span><select name="endSection">' + sectionOptions(endSection) + "</select></label>" +
    "</div>" +
    '<label class="xm-cal-dialog__field"><span>上课周次</span>' +
    '<input name="weeks" type="text" autocomplete="off" placeholder="例如：1-16,18" value="' + escapeHtml(weeks) + '">' +
    "<small>例：1-16、1-16,18</small></label>" +
    '<div class="xm-cal-dialog__row">' +
    '<label class="xm-cal-dialog__field"><span>老师</span><input name="teacher" type="text" maxlength="40" autocomplete="off"></label>' +
    '<label class="xm-cal-dialog__field"><span>地点</span><input name="location" type="text" maxlength="40" autocomplete="off"></label>' +
    "</div>" +
    '<label class="xm-cal-dialog__field"><span>备注（可选）</span>' +
    '<textarea name="note" rows="2" maxlength="500"></textarea></label>' +
    '<p class="xm-cal-dialog__error" data-role="error" role="alert" hidden></p>' +
    '<span class="xm-cal-dialog__progress" data-role="progress" role="status"></span>' +
    '<footer class="xm-cal-dialog__foot">' +
    (course && options.onDelete
      ? '<button class="xm-btn xm-btn--danger xm-cal-dialog__delete" type="button" data-act="delete">删除</button>'
      : "<span></span>") +
    '<span class="xm-cal-dialog__foot-right">' +
    '<button class="xm-btn" type="button" data-act="cancel">取消</button>' +
    '<button class="xm-btn xm-btn--primary" type="submit">保存</button>' +
    "</span></footer></form>";

  let initialSnapshot = "";
  const snapshot = (): string =>
    JSON.stringify([
      nameInput.value,
      (form.elements.namedItem("teacher") as HTMLInputElement).value,
      (form.elements.namedItem("location") as HTMLInputElement).value,
      (form.elements.namedItem("note") as HTMLTextAreaElement).value,
      readField(form, "day").value,
      readField(form, "startSection").value,
      readField(form, "endSection").value,
      readField(form, "weeks").value,
      readField(form, "color").value,
    ]);
  const { overlay, form, close, requestClose, showConfirm } = mountOverlay(inner, {
    isDirty: () => snapshot() !== initialSnapshot,
    restoreFocus: options.restoreFocus,
  });
  const nameInput = readField(form, "name");
  const weeksInput = readField(form, "weeks");
  nameInput.value = course?.name ?? "";
  (form.elements.namedItem("teacher") as HTMLInputElement).value = course?.teacher ?? "";
  (form.elements.namedItem("location") as HTMLInputElement).value = course?.location ?? "";
  (form.elements.namedItem("note") as HTMLTextAreaElement).value = course?.note ?? "";
  initialSnapshot = snapshot();

  form.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const act = target.closest<HTMLElement>("[data-act]")?.dataset.act;
    if (act === "cancel") requestClose();
    const deleteCourse = options.onDelete;
    if (act === "delete" && deleteCourse) {
      showConfirm("将删除这门课的所有周次。", "保留课程", "删除整门课", () => {
        void runWrite(overlay, form, deleteCourse, () => close(options.onDeleted));
      });
    }
  });

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (form.dataset.busy === "1") return;
    const name = nameInput.value.trim();
    if (!name) {
      setError(overlay, "课程名不能为空。");
      nameInput.focus();
      return;
    }
    const start = num(Number(readField(form, "startSection").value), 1);
    const end = num(Number(readField(form, "endSection").value), start);
    const parsedWeeks = parseWeeks(weeksInput.value, totalWeeks);
    if (parsedWeeks.length === 0) {
      setError(overlay, "周次没填对，例如 1-16,18。");
      weeksInput.focus();
      return;
    }
    if (end < start) {
      setError(overlay, "结束节次不能早于开始节次。");
      return;
    }
    const draft: CourseDraft = {
      id: course?.id,
      name,
      teacher: (form.elements.namedItem("teacher") as HTMLInputElement).value.trim(),
      location: (form.elements.namedItem("location") as HTMLInputElement).value.trim(),
      day: num(Number(readField(form, "day").value), 1),
      startSection: start,
      endSection: end,
      weeks: parsedWeeks,
      color: (readField(form, "color").value || "blue") as CourseColor,
      note: (form.elements.namedItem("note") as HTMLTextAreaElement).value.trim(),
    };
    void runWrite(overlay, form, () => options.onSave(draft), () => close(options.onSaved), true);
  });

  nameInput.focus();
}
