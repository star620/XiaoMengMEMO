import "../../styles/calendar.css";
import { parseYmd, startOfWeek, toYmd } from "../../shared/calendar";
import type { CalendarData, CalendarEvent, Course } from "../../shared/calendar";
import { buildDemoCalendar } from "../../shared/calendar-mock";
import {
  calendarErrorMessage as messageOf,
  deleteCalendarEvent,
  deleteCourse,
  getCalendarOpenTarget,
  isCalendarRevisionConflict,
  loadCalendar,
  saveCalendarEvent,
  saveCourse,
} from "../../shared/calendar-api";
import { api } from "../../shared/api";
import { normalizeNoteColor } from "../../shared/colors";
import { isTauri } from "../../shared/env";
import { subscribe, subscribeHere } from "../../shared/events";
import type { NoteDropPayload } from "../../shared/drag";
import type { Note } from "../../shared/types";
import { closeCurrent, minimizeCurrent, startDragging } from "../../shared/window";
import type { CalendarViewContext } from "./types";
import { mountCalendarMonth } from "./month";
import { mountCalendarWall } from "./wall";
import { openCourseEditor, openEventEditor } from "./dialog";
import type { CourseDraft, EventDraft } from "./dialog";

type View = "month" | "wall";
const CLOSE_HINT_KEY = "xm-calendar-close-hint-seen";
const UNDO_MS = 7000;

interface CalendarOpenPayload {
  view?: "month" | "week";
  date?: string | null;
}

interface AddPayload {
  date?: string;
  kind?: "event" | "course";
}

let demoSeq = 0;

/** 桌面端读不到日历时的占位数据：只让外壳有学期信息，绝不拿来当可编辑的演示日历。 */
function emptyCalendar(today: string): CalendarData {
  return {
    semester: {
      name: "未设置学期",
      startDate: toYmd(startOfWeek(parseYmd(today))),
      totalWeeks: 20,
    },
    courses: [],
    events: [],
  };
}

/**
 * 日历窗口外壳：只负责 C/E 的切换、选中日期和真实读写，不负责两个视图内部布局。
 * 桌面端从 get_calendar 读数据；浏览器开发时 calendar-api 退回演示数据。
 */
export async function mount(root: HTMLElement): Promise<void> {
  const browserPreview = !isTauri();
  let initialError: unknown = null;
  const [loaded, openTarget] = await Promise.all([
    loadCalendar().catch((error) => {
      initialError = error;
      console.warn("读取日历数据失败", error);
      return null;
    }),
    getCalendarOpenTarget().catch(() => null),
  ]);

  const todayYmd = toYmd(new Date());
  const data0: CalendarData = loaded
    ? loaded.data
    : browserPreview
      ? buildDemoCalendar()
      : emptyCalendar(todayYmd);
  let data: CalendarData = data0;
  let revision = loaded?.revision ?? 0;
  let today = loaded?.today ?? todayYmd;
  /** 只有浏览器预览才用可编辑的演示数据；桌面端读不到时必须停下，不能假装存成功。 */
  let demo = loaded ? loaded.demo : browserPreview;
  let loadFailed = !loaded && !browserPreview;
  let loadErrorText = loadFailed ? messageOf(initialError) : "";
  let view: View = openTarget?.view === "week" ? "wall" : "month";
  let selectedDate = openTarget?.date || today;
  let weekStart = toYmd(startOfWeek(parseYmd(selectedDate)));

  root.classList.add("xm-cal");
  root.innerHTML =
    '<header class="xm-cal__head">' +
    '  <div class="xm-cal__brand">小梦备忘录 <span>· 日历</span></div>' +
    '  <div class="xm-cal__tabs" role="tablist" aria-label="日历视图">' +
    '    <button class="xm-cal__tab" id="xm-cal-tab-month" type="button" role="tab" data-view="month" aria-controls="xm-cal-panel">月历</button>' +
    '    <button class="xm-cal__tab" id="xm-cal-tab-wall" type="button" role="tab" data-view="wall" aria-controls="xm-cal-panel">便签墙</button>' +
    '  </div>' +
    '  <div class="xm-cal__campus" data-role="semester">高要校区</div>' +
    '  <div class="xm-cal__actions">' +
    '    <button class="xm-winbtn xm-winbtn--min" type="button" data-act="win-min" aria-label="最小化" title="最小化"></button>' +
    '    <button class="xm-winbtn xm-winbtn--close" type="button" data-act="win-close" aria-label="收起日历" title="收起日历"></button>' +
    '  </div>' +
    '</header>' +
    '<div class="xm-cal__view" id="xm-cal-panel" role="tabpanel" aria-labelledby="xm-cal-tab-month"></div>' +
    '<div class="xm-cal__toast" role="status" data-show="0"></div>' +
    '<div class="xm-cal__receipt" role="status" data-show="0"></div>' +
    '<div class="xm-cal__undo-list"></div>';

  const viewEl = root.querySelector<HTMLElement>(".xm-cal__view");
  const semesterEl = root.querySelector<HTMLElement>('[data-role="semester"]');
  const toastEl = root.querySelector<HTMLElement>(".xm-cal__toast")!;
  const receiptEl = root.querySelector<HTMLElement>(".xm-cal__receipt")!;
  const undoList = root.querySelector<HTMLElement>(".xm-cal__undo-list")!;
  const tabsEl = root.querySelector<HTMLElement>(".xm-cal__tabs");
  const tabs = Array.from(root.querySelectorAll<HTMLButtonElement>(".xm-cal__tab"));
  if (!viewEl) return;

  // 无边框固定大小纸窗的标题条：整条顶栏都能拖，按钮除外。
  const headEl = root.querySelector<HTMLElement>(".xm-cal__head");
  const actionsEl = root.querySelector<HTMLElement>(".xm-cal__actions");
  if (headEl) {
    headEl.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("button, a, input, textarea, select, [data-no-drag]")) return;
      event.preventDefault();
      void startDragging();
    });
  }
  actionsEl?.addEventListener("pointerdown", (event) => event.stopPropagation());
  actionsEl?.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-act]");
    if (!button) return;
    event.preventDefault();
    if (button.dataset.act === "win-min") {
      void minimizeCurrent();
      return;
    }
    if (button.dataset.act === "win-close") void foldCalendar(button);
  });

  let toastTimer = 0;
  let receiptTimer = 0;
  let disposeWallMenu: (() => void) | undefined;
  const desktopCopyRequests = new Map<string, Promise<boolean>>();
  /** 打开失败或清理失败时，重试沿用本次创建的便签。 */
  const desktopCopies = new Map<string, { note: Note; saved: boolean }>();
  let closeHintSeen = false;
  try {
    closeHintSeen = window.localStorage.getItem(CLOSE_HINT_KEY) === "1";
  } catch { /* 本次打开期间仍只提示一次。 */ }

  function toast(message: string, duration = 3200): void {
    toastEl.textContent = message;
    toastEl.dataset.show = "1";
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => {
      toastEl.dataset.show = "0";
      toastEl.textContent = "";
    }, duration);
  }

  async function foldCalendar(button: HTMLButtonElement): Promise<void> {
    if (!closeHintSeen) {
      button.disabled = true;
      closeHintSeen = true;
      try {
        window.localStorage.setItem(CLOSE_HINT_KEY, "1");
      } catch { /* 本次打开期间仍只提示一次。 */ }
      toast("从托盘或面板的『日历』找回", 1500);
      await new Promise<void>((resolve) => window.setTimeout(resolve, 1500));
      button.disabled = false;
      // 提示时如果用户已经开始编辑，让编辑器保持在前台。
      if (root.inert) return;
    }
    await closeCurrent();
  }

  function calendarFocus(): HTMLElement | null {
    return viewEl!.querySelector<HTMLElement>(
      view === "month" ? '.xm-month__day[tabindex="0"]' : ".xm-wall__head-new",
    ) ?? tabs.find((tab) => tab.dataset.view === view) ?? null;
  }

  function actionAnchor(date: string) {
    const active = document.activeElement;
    const trigger = active instanceof HTMLElement && viewEl!.contains(active) ? active : null;
    const action = trigger?.dataset.act;
    const item = trigger?.dataset.eventId ?? trigger?.dataset.courseId ?? trigger?.dataset.id;
    const attribute = trigger?.hasAttribute("data-event-id") ? "data-event-id"
      : trigger?.hasAttribute("data-course-id") ? "data-course-id" : "data-id";
    const actionSelector = action === "new-note" && trigger?.dataset.date
      ? '.xm-wall__empty[data-date="' + CSS.escape(trigger.dataset.date) + '"]'
      : action ? '[data-act="' + CSS.escape(action) + '"]' : "";
    const dateSelector = '.xm-month__day[data-date="' + CSS.escape(date) + '"], ' +
      '.xm-wall__colhead[data-date="' + CSS.escape(date) + '"]';
    const resolve = (): HTMLElement | null => (trigger?.isConnected ? trigger : null) ??
      (item ? viewEl!.querySelector<HTMLElement>('[' + attribute + '="' + CSS.escape(item) + '"]') : null) ??
      (actionSelector ? viewEl!.querySelector<HTMLElement>(actionSelector) : null) ??
      viewEl!.querySelector<HTMLElement>(dateSelector) ?? calendarFocus();
    const original = resolve()?.getBoundingClientRect();
    return { resolve, original };
  }

  function showSaved(anchor: ReturnType<typeof actionAnchor>, id: string, kind: "event" | "course"): void {
    const match = kind === "event" ? "[data-event-id], [data-id]" : "[data-course-id]";
    const entries = viewEl!.querySelectorAll<HTMLElement>(match);
    const item = Array.from(entries).find((el) => (el.dataset.eventId ?? el.dataset.id ?? el.dataset.courseId) === id);
    const rect = item?.getBoundingClientRect() ?? anchor.resolve()?.getBoundingClientRect() ?? anchor.original;
    receiptEl.textContent = "已保存";
    const width = receiptEl.offsetWidth;
    const height = receiptEl.offsetHeight;
    const left = rect ? rect.right - width : (window.innerWidth - width) / 2;
    const top = rect ? rect.top - height - 4 : window.innerHeight - height - 20;
    receiptEl.style.left = Math.max(8, Math.min(left, window.innerWidth - width - 8)) + "px";
    receiptEl.style.top = Math.max(8, Math.min(top, window.innerHeight - height - 8)) + "px";
    receiptEl.dataset.show = "1";
    window.clearTimeout(receiptTimer);
    receiptTimer = window.setTimeout(() => {
      receiptEl.dataset.show = "0";
      receiptEl.textContent = "";
    }, 2000);
  }

  function offerUndo(event: CalendarEvent, message = "已删除便签"): void {
    const row = document.createElement("div");
    row.className = "xm-cal__undo";
    row.innerHTML = '<span role="status"></span><button class="xm-btn" type="button">撤销</button>' +
      '<button class="xm-btn xm-btn--ghost" type="button" hidden aria-label="关闭撤销提示">×</button>';
    const status = row.querySelector("span")!;
    const [undo, dismiss] = row.querySelectorAll("button");
    undo.setAttribute("aria-label", "撤销删除便签：" + event.title);
    const remove = (): void => {
      if (row.contains(document.activeElement)) calendarFocus()?.focus();
      row.remove();
    };
    undoList.append(row);
    status.textContent = message;
    undo.focus({ preventScroll: true });
    const timer = window.setTimeout(remove, UNDO_MS);
    dismiss.addEventListener("click", remove);
    undo.addEventListener("click", async () => {
      window.clearTimeout(timer);
      const hadFocus = document.activeElement === undo;
      undo.disabled = true;
      dismiss.hidden = true;
      status.textContent = "正在恢复…";
      try {
        // 现有保存接口用空 id 新建，恢复删除前的全部便签字段。
        await saveEventDraft({ ...event, id: undefined });
        remove();
        if (hadFocus && document.activeElement === document.body) calendarFocus()?.focus();
        toast("已恢复便签");
      } catch (error) {
        status.textContent = "恢复失败，请重试";
        console.warn("撤销删除便签失败", error);
        undo.disabled = false;
        dismiss.hidden = false;
        if (hadFocus && document.activeElement === document.body) undo.focus();
      }
    });
  }

  function hasSemester(): boolean {
    const name = data.semester.name.trim();
    return name.length > 0 && name !== "未设置学期";
  }

  function setSemesterChip(): void {
    if (!semesterEl) return;
    const name = data.semester.name.trim();
    semesterEl.textContent = hasSemester() ? name : "高要校区";
    semesterEl.title = data.semester.name + " · 第 1–" + data.semester.totalWeeks + " 周";
  }

  /** 首次读取失败后的重试：只有真的读到后端数据才回到日历，否则继续停在错误页。 */
  async function retryLoad(): Promise<void> {
    try {
      const next = await loadCalendar();
      data = next.data;
      revision = next.revision;
      today = next.today;
      demo = next.demo;
      loadFailed = false;
      loadErrorText = "";
      ctx.data = data;
      render();
    } catch (error) {
      loadFailed = true;
      loadErrorText = messageOf(error);
      render();
    }
  }

  function bumpDemo(): void {
    revision += 1;
    ctx.data = data;
    render();
  }

  async function refresh(showFailure = false): Promise<void> {
    if (demo) return;
    try {
      const next = await loadCalendar();
      if (next.revision < revision || (!loadFailed && next.revision === revision && next.today === today)) return;
      data = next.data;
      revision = next.revision;
      today = next.today;
      demo = next.demo;
      loadFailed = false;
      loadErrorText = "";
      ctx.data = data;
      render();
    } catch (error) {
      console.warn("刷新日历失败", error);
      if (showFailure) toast("刷新日历失败，先显示上一次的内容。");
    }
  }

  /**
   * 把后端错误变成弹层里能读的一句话；版本冲突先重新载入，再让用户重试。
   * 返回 Error 而不是直接 throw，调用方 throw await ...
   */
  async function normalizeError(error: unknown): Promise<Error> {
    if (isCalendarRevisionConflict(error)) {
      await refresh();
      return new Error("日历已更新，请再试一次。");
    }
    return new Error(messageOf(error));
  }

  function requestDesktopCopy(
    id: string,
    at?: { x: number; y: number },
    move = false,
  ): Promise<boolean> {
    const pending = desktopCopyRequests.get(id);
    if (pending) return pending;
    const request = copyEventToDesktop(id, at, move).finally(() => desktopCopyRequests.delete(id));
    desktopCopyRequests.set(id, request);
    return request;
  }

  async function copyEventToDesktop(
    id: string,
    at?: { x: number; y: number },
    move = false,
  ): Promise<boolean> {
    const event = data.events.find((item) => item.id === id);
    if (!event) {
      toast("这条便签已经不在日历里了。");
      return false;
    }
    let copy = desktopCopies.get(id);
    try {
      if (!copy) {
        copy = { note: await api.createNote("memo"), saved: false };
        desktopCopies.set(id, copy);
      }
      if (!copy.saved) {
        await api.saveNote({
          ...copy.note,
          title: event.title,
          content: event.note ?? "",
          color: normalizeNoteColor(event.color),
          pinned: false,
          reminder_at: null,
          updated_at: Date.now(),
        });
        copy.saved = true;
      }
      await api.openNoteWindow(copy.note.id);
      // 拖到桌面时把复制出来的便签直接放到松手的位置
      if (at) await api.placeNoteWindow(copy.note.id, at.x, at.y);
      desktopCopies.delete(id);
      if (move) {
        // 从便签墙拖出 = 移动：桌面便签落好后再删原事件，失败时至少不丢内容。
        const moved = await removeEvent(id);
        toast("已移到桌面");
        offerUndo(moved, "已移到桌面");
        return true;
      }
      toast(at ? "已放到桌面 · 日历里的保留" : "已贴到桌面 · 日历里的保留");
      return true;
    } catch (error) {
      if (copy?.saved) {
        toast("桌面便签已保存，打开失败：" + messageOf(error));
        return false;
      }
      if (copy) {
        try {
          await api.deleteNote(copy.note.id);
          desktopCopies.delete(id);
        } catch (cleanupError) {
          console.warn("清理空便签失败", cleanupError);
          toast("保存失败，空便签清理失败：" + messageOf(cleanupError));
          return false;
        }
      }
      toast("贴到桌面失败：" + messageOf(error));
      return false;
    }
  }

  async function saveEventDraft(draft: EventDraft, moving = false): Promise<CalendarEvent> {
    if (demo) {
      const next: CalendarEvent = {
        id: draft.id ?? "demo-event-" + Date.now() + "-" + demoSeq++,
        title: draft.title,
        date: draft.date,
        done: draft.done,
        color: draft.color,
        remindAt: draft.remindAt,
        note: draft.note,
      };
      const index = draft.id ? data.events.findIndex((item) => item.id === draft.id) : -1;
      if (index >= 0) data.events[index] = next;
      else data.events.push(next);
      revision += 1;
      if (!moving || view === "month") render();
      return next;
    }
    try {
      const result = await saveCalendarEvent(
        {
          id: draft.id,
          title: draft.title,
          date: draft.date,
          done: draft.done,
          color: draft.color,
          remindAt: draft.remindAt,
          note: draft.note,
        },
        revision,
      );
      if (result.revision >= revision) {
        revision = result.revision;
        const index = data.events.findIndex((event) => event.id === result.event.id);
        if (index < 0) data.events.push(result.event);
        else data.events[index] = result.event;
        if (!moving || view === "month") render();
      }
      return result.event;
    } catch (error) {
      throw await normalizeError(error);
    }
  }

  async function removeEvent(id: string): Promise<CalendarEvent> {
    const event = data.events.find((item) => item.id === id);
    if (!event) throw new Error("这条便签已经不在日历里了。");
    if (demo) {
      data.events = data.events.filter((item) => item.id !== id);
      bumpDemo();
      return event;
    }
    try {
      const written = await deleteCalendarEvent(id, revision);
      if (written >= revision) {
        revision = written;
        data.events = data.events.filter((item) => item.id !== id);
        render();
      }
      return event;
    } catch (error) {
      throw await normalizeError(error);
    }
  }

  async function saveCourseDraft(draft: CourseDraft): Promise<Course> {
    if (demo) {
      const next: Course = {
        id: draft.id ?? "demo-course-" + Date.now() + "-" + demoSeq++,
        name: draft.name,
        teacher: draft.teacher,
        location: draft.location,
        day: draft.day,
        startSection: draft.startSection,
        endSection: draft.endSection,
        weeks: draft.weeks,
        color: draft.color,
        note: draft.note,
      };
      const index = draft.id ? data.courses.findIndex((item) => item.id === draft.id) : -1;
      if (index >= 0) data.courses[index] = next;
      else data.courses.push(next);
      bumpDemo();
      return next;
    }
    try {
      const result = await saveCourse(
        {
          id: draft.id,
          name: draft.name,
          teacher: draft.teacher,
          location: draft.location,
          day: draft.day,
          startSection: draft.startSection,
          endSection: draft.endSection,
          weeks: draft.weeks,
          color: draft.color,
          note: draft.note,
        },
        revision,
      );
      if (result.revision >= revision) {
        revision = result.revision;
        const index = data.courses.findIndex((course) => course.id === result.course.id);
        if (index < 0) data.courses.push(result.course);
        else data.courses[index] = result.course;
        render();
      }
      return result.course;
    } catch (error) {
      throw await normalizeError(error);
    }
  }

  async function removeCourse(id: string): Promise<void> {
    if (demo) {
      data.courses = data.courses.filter((course) => course.id !== id);
      bumpDemo();
      return;
    }
    try {
      const written = await deleteCourse(id, revision);
      if (written >= revision) {
        revision = written;
        data.courses = data.courses.filter((course) => course.id !== id);
        render();
      }
    } catch (error) {
      throw await normalizeError(error);
    }
  }

  /** 便签换了日子，提醒若原本就在旧日期当天，就跟着挪到新日期的同一时刻。 */
  function shiftReminder(remindAt: number | null, from: string | null, to: string): number | null {
    if (remindAt === null || !from || from === to) return remindAt;
    if (toYmd(new Date(remindAt)) !== from) return remindAt;
    const days = Math.round((parseYmd(to).getTime() - parseYmd(from).getTime()) / 86400000);
    return remindAt + days * 86400000;
  }

  async function moveEvent(id: string, date: string): Promise<void> {
    const event = data.events.find((item) => item.id === id);
    if (!event) {
      toast("这条便签已经不在日历里了。");
      throw new Error("日历便签不存在");
    }
    if (event.date === date) return;
    const remindAt = shiftReminder(event.remindAt, event.date, date);
    try {
      await saveEventDraft({ ...event, date, remindAt }, true);
    } catch (error) {
      toast(messageOf(error));
      throw error;
    }
  }

  function openEvent(id?: string, date?: string): void {
    if (loadFailed) {
      toast("日历还没读出来，先点重试。");
      return;
    }
    const event = id ? data.events.find((item) => item.id === id) : undefined;
    if (id && !event) {
      toast("这条便签已经不在日历里了。");
      void refresh(true);
      return;
    }
    const editorDate = event?.date ?? date ?? selectedDate;
    const anchor = actionAnchor(editorDate);
    let savedId = "";
    let deleted: CalendarEvent | undefined;
    openEventEditor({
      event,
      date: editorDate,
      restoreFocus: anchor.resolve,
      onSave: async (draft) => { savedId = (await saveEventDraft(draft)).id; },
      onSaved: () => showSaved(anchor, savedId, "event"),
      onDelete: event ? async () => { deleted = await removeEvent(event.id); } : undefined,
      onDeleted: () => { if (deleted) offerUndo(deleted); },
    });
  }

  function openCourse(id?: string, date?: string): void {
    if (loadFailed) {
      toast("日历还没读出来，先点重试。");
      return;
    }
    const course = id ? data.courses.find((item) => item.id === id) : undefined;
    if (id && !course) {
      toast("这门课已经不在课表里了。");
      void refresh(true);
      return;
    }
    // 没有学期就没有周次，课程存不进去；先让用户去设置里确认学期，别让他白填一遍。
    if (!course && !hasSemester()) {
      toast("先在设置里确认学期。");
      void api.openSettings();
      return;
    }
    const editorDate = date ?? selectedDate;
    const anchor = actionAnchor(editorDate);
    let savedId = "";
    openCourseEditor({
      course,
      date: editorDate,
      totalWeeks: data.semester.totalWeeks,
      restoreFocus: anchor.resolve,
      onSave: async (draft) => { savedId = (await saveCourseDraft(draft)).id; },
      onSaved: () => showSaved(anchor, savedId, "course"),
      onDelete: course ? () => removeCourse(course.id) : undefined,
      onDeleted: () => toast("已删除整门课"),
    });
  }

  const ctx: CalendarViewContext = {
    data,
    get selectedDate() {
      return selectedDate;
    },
    get weekStart() {
      return weekStart;
    },
    onSelectDate(date) {
      const monthChanged = selectedDate.slice(0, 7) !== date.slice(0, 7);
      selectedDate = date;
      weekStart = toYmd(startOfWeek(parseYmd(date)));
      if (view === "month") {
        render();
        if (monthChanged) {
          for (const content of viewEl.querySelectorAll(".xm-month__grid, .xm-agenda__events, .xm-agenda__list")) {
            content.classList.add("xm-cal-content-in");
          }
        }
      }
    },
    onOpenWall(date) {
      selectedDate = date;
      weekStart = toYmd(startOfWeek(parseYmd(date)));
      view = "wall";
      render();
    },
    onOpenMonth(date) {
      selectedDate = date;
      weekStart = toYmd(startOfWeek(parseYmd(date)));
      view = "month";
      render();
    },
    onEditEvent(id) {
      openEvent(id);
    },
    onEditCourse(id) {
      openCourse(id);
    },
    onMoveEvent: moveEvent,
    onCopyEventToDesktop: requestDesktopCopy,
    pendingDesktopCopy: (id) => desktopCopyRequests.get(id),
  };

  function syncChrome(): void {
    let activeTab: HTMLButtonElement | undefined;
    for (const tab of tabs) {
      const active = tab.dataset.view === view;
      tab.dataset.active = active ? "1" : "0";
      tab.setAttribute("aria-selected", active ? "true" : "false");
      tab.tabIndex = active ? 0 : -1;
      if (active) activeTab = tab;
    }
    if (activeTab) viewEl?.setAttribute("aria-labelledby", activeTab.id);
    setSemesterChip();
  }

  /** 桌面端读不到数据时只给“重试”，不挂月历/便签墙，避免在演示数据上误存。 */
  function renderLoadError(): void {
    if (!viewEl) return;
    const box = document.createElement("section");
    box.className = "xm-cal__load-error";
    const card = document.createElement("div");
    card.className = "xm-cal__load-card";
    const mark = document.createElement("div");
    mark.className = "xm-cal__load-mark";
    mark.textContent = "!";
    const title = document.createElement("h2");
    title.textContent = "日历读取失败";
    const text = document.createElement("p");
    text.textContent = "刚才没能读到日历数据。";
    const detail = document.createElement("p");
    detail.className = "xm-cal__load-detail";
    detail.textContent = loadErrorText || "暂时不知道原因。";
    const hint = document.createElement("p");
    hint.className = "xm-cal__load-hint";
    hint.textContent = "已经记下的内容不会丢，重试一下就好。";
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "xm-btn xm-btn--primary";
    retry.textContent = "重试";
    retry.addEventListener("click", () => {
      retry.disabled = true;
      retry.textContent = "正在重试…";
      void retryLoad();
    });
    card.append(mark, title, text, detail, hint, retry);
    box.append(card);
    viewEl.append(box);
  }

  function render(): void {
    syncChrome();
    disposeWallMenu?.();
    disposeWallMenu = undefined;
    viewEl!.replaceChildren();
    if (loadFailed) {
      renderLoadError();
      return;
    }
    if (view === "month") {
      mountCalendarMonth(viewEl!, ctx);
    } else {
      disposeWallMenu = mountCalendarWall(viewEl!, ctx);
    }
  }

  function handleOpen(payload: CalendarOpenPayload): void {
    if (payload?.date) {
      selectedDate = payload.date;
      weekStart = toYmd(startOfWeek(parseYmd(payload.date)));
    }
    if (payload?.view === "week") view = "wall";
    else if (payload?.view === "month") view = "month";
    render();
  }

  function selectView(next: View, focusTab = false): void {
    if (next === view) {
      if (focusTab) tabs.find((tab) => tab.dataset.view === next)?.focus();
      return;
    }
    view = next;
    if (view === "wall") {
      weekStart = toYmd(startOfWeek(parseYmd(selectedDate)));
    }
    render();
    if (focusTab) tabs.find((tab) => tab.dataset.view === next)?.focus();
  }

  tabs.forEach((tab) => {
    tab.addEventListener("click", () => {
      const next = tab.dataset.view as View | undefined;
      if (next) selectView(next);
    });
  });

  tabsEl?.addEventListener("keydown", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const tab = target.closest<HTMLButtonElement>(".xm-cal__tab");
    if (!tab) return;
    const index = tabs.indexOf(tab);
    if (index < 0) return;
    let nextIndex = -1;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % tabs.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = tabs.length - 1;
    else return;
    event.preventDefault();
    const nextView = tabs[nextIndex]?.dataset.view as View | undefined;
    if (nextView) selectView(nextView, true);
  });

  // 月历 / 便签墙的新建都冒泡到这里，统一开弹层。
  viewEl.addEventListener("xm-calendar-add", (event) => {
    const detail = (event as CustomEvent<AddPayload>).detail;
    const date = detail?.date || selectedDate;
    if (detail?.kind === "course") openCourse(undefined, date);
    else openEvent(undefined, date);
  });

  /** 把落库结果直接合进当前快照并重绘；只靠 refresh 会因为 revision 已相等而提前返回。 */
  function upsertEvent(event: CalendarEvent): void {
    const index = data.events.findIndex((item) => item.id === event.id);
    if (index < 0) data.events.push(event);
    else data.events[index] = event;
    ctx.data = data;
    render();
  }

  /**
   * 别的窗口把便签拖到日历上：按落点找日期，再落库。
   * 日历便签只改日期；桌面便签收进日历后关掉桌面窗（移动）；面板便签复制成一条日历便签，面板里保留。
   */
  async function handleNoteDrop(payload: NoteDropPayload): Promise<void> {
    if (demo || loadFailed) return;
    const item = payload.item;
    const element = document.elementFromPoint(payload.clientX, payload.clientY);
    const day = element instanceof Element
      ? element.closest<HTMLElement>(".xm-wall__col[data-date], .xm-month__day[data-date]")
      : null;
    const date = day?.dataset.date || selectedDate;
    if (!date) {
      toast("没找到要放的日期。");
      return;
    }
    const parsed = parseYmd(date);
    const label = parsed.getMonth() + 1 + "月" + parsed.getDate() + "日";
    try {
      if (item.kind === "event") {
        const event = data.events.find((entry) => entry.id === item.id);
        if (!event || event.date === date) return;
        // 提醒跟着日期平移：保留原来的时刻，只换成新的日期
        let remindAt: number | null = null;
        if (event.remindAt) {
          const old = new Date(event.remindAt);
          const moved = new Date(parsed);
          moved.setHours(old.getHours(), old.getMinutes(), 0, 0);
          remindAt = moved.getTime();
        }
        const result = await saveCalendarEvent(
          {
            id: event.id,
            title: event.title,
            date,
            done: event.done,
            color: event.color,
            remindAt,
            note: event.note,
          },
          revision,
        );
        revision = result.revision;
        upsertEvent(result.event);
        toast("已移到 " + label);
        return;
      }
      const result = await saveCalendarEvent(
        {
          title: item.title || "未命名便签",
          date,
          done: false,
          color: normalizeNoteColor(item.color),
          remindAt: null,
          note: item.text,
        },
        revision,
      );
      revision = result.revision;
      upsertEvent(result.event);
      if (item.kind === "sticky") {
        // 桌面便签拖进日历 = 收进日历：窗口隐藏，面板里的原卡片保留。
        await api.closeNoteWindow(item.id);
        toast("已收进 " + label + " · 桌面便签已收起");
        return;
      }
      toast("已放到 " + label + " · 面板里保留");
    } catch (error) {
      toast((await normalizeError(error)).message);
    }
  }

  // 后端提交后会广播 calendar-changed；窗口重新聚焦时补读，覆盖跨午夜换天。
  void subscribe("calendar-changed", () => void refresh());
  void subscribeHere<NoteDropPayload>("xm-note-drop", (payload) => void handleNoteDrop(payload));
  void subscribe<CalendarOpenPayload>("calendar-open", (payload) => handleOpen(payload));
  window.addEventListener("focus", () => {
    void refresh();
  });

  render();
}
