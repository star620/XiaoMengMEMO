/**
 * 便签墙（E）：一周七列，课程是低饱和色卡，便签是贴在某一天的小纸条。
 *
 * 只负责本视图的 DOM 与交互：
 *  - 顶部周标题 / 日期范围 / 上一周 / 今 / 下一周 / 新建便签；
 *  - 七列周一到周日，今天列浅黄底；
 *  - 点便签编辑，右键可编辑或复制到桌面；
 *  - 点日期表头 ctx.onOpenMonth(date)；
 *  - 新建便签派发 xm-calendar-add（detail: { date, kind: "event" }）；
 *  - 拖放先显示目标日期，由外壳负责落库，失败后回到原日期。
 */
import {
  addDays,
  coursesForDate,
  formatDateCN,
  formatTimeRange,
  formatWeekRange,
  pad2,
  parseYmd,
  startOfWeek,
  toYmd,
  weekNumber,
  weekdayCN,
  type CalendarEvent,
  type Course,
} from "../../shared/calendar";
import { normalizeNoteColor } from "../../shared/colors";
import { escapeHtml, placePop } from "../../shared/dom";
import { currentWindowLabel, finishNoteDrag, setDragData } from "../../shared/drag";
import type { DragItem } from "../../shared/drag";
import type { CalendarViewContext } from "./types";
import "../../styles/calendar-wall.css";

const EVENT_CARD = ".xm-note-sticker[data-id], .xm-wall__tray-item[data-id]";

/** 只在拖放写入期间覆盖日期，重绘时也显示预期落点。 */
const localMovedDate = new Map<string, string>();

/** 便签当前显示的日期：拖动过就用本地日期，否则用数据里的 date。 */
function eventDate(event: CalendarEvent): string {
  return localMovedDate.get(event.id) ?? event.date ?? "";
}

/**
 * 课程地点只留短名：55705-智能开发实验室 → 55705；马院-网络教室 296 → 马院-296。
 * 不像“楼-教室”结构的普通地点，太长就截到 12 个字。
 */
function shortPlace(location: string): string {
  const text = location.trim();
  if (!text) return "";
  const parts = text
    .split("-")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length < 2) return text.length > 12 ? text.slice(0, 12) + "…" : text;
  const head = parts[0];
  if (/^\d+$/.test(head)) return head;
  const number = parts.slice(1).join(" ").match(/\d+/);
  if (number) return head + "-" + number[0];
  return head.length > 8 ? head.slice(0, 8) + "…" : head;
}

/** 教师 · 地点，空字段不显示。 */
function courseMeta(course: Course): string {
  const teacher = course.teacher.trim();
  const place = shortPlace(course.location);
  return [teacher, place].filter(Boolean).join(" · ");
}

/** 便签底部的时间：今天 / 明天 / 昨天 / 12月3日，有提醒时间再加 HH:MM。 */
function noteWhen(dateYmd: string, event: CalendarEvent): string {
  if (!dateYmd) return event.done ? "待安排 · 已完成" : "待安排";
  const date = parseYmd(dateYmd);
  const today = parseYmd(toYmd(new Date()));
  const diff = Math.round((date.getTime() - today.getTime()) / 86_400_000);
  let dayLabel: string;
  if (diff === 0) dayLabel = "今天";
  else if (diff === 1) dayLabel = "明天";
  else if (diff === -1) dayLabel = "昨天";
  else dayLabel = date.getMonth() + 1 + "月" + date.getDate() + "日";
  const parts = [dayLabel];
  if (event.remindAt) {
    const at = new Date(event.remindAt);
    parts.push(pad2(at.getHours()) + ":" + pad2(at.getMinutes()));
  }
  if (event.done) parts.push("已完成");
  return parts.join(" · ");
}

/** 托盘里的短日期：12/3。 */
function shortDate(dateYmd: string): string {
  if (!dateYmd) return "待安排";
  const date = parseYmd(dateYmd);
  return date.getMonth() + 1 + "/" + date.getDate();
}

function courseCardHtml(course: Course): string {
  const time = formatTimeRange(course);
  const name = course.name.trim();
  const meta = courseMeta(course);
  const full = [time, name, course.teacher.trim(), course.location.trim()].filter(Boolean).join(" · ");
  return (
    '<article class="xm-course-card" data-color="' +
    escapeHtml(course.color) +
    '" title="' + escapeHtml(full) +
    '">' +
    (time ? '<div class="xm-course-card__time">' + escapeHtml(time) + "</div>" : "") +
    (name ? '<div class="xm-course-card__name">' + escapeHtml(name) + "</div>" : "") +
    (meta ? '<div class="xm-course-card__meta">' + escapeHtml(meta) + "</div>" : "") +
    "</article>"
  );
}

function noteStickerHtml(event: CalendarEvent, dateYmd: string): string {
  const title = event.title.trim();
  const note = event.note.trim();
  // 标题为空时用备注顶上，两行文字里总得有一行能看。
  const text = title || note || "空便签";
  const secondLine = title && note ? note : "";
  const when = noteWhen(dateYmd, event);
  const label = "打开便签：" + text + (secondLine ? "，" + secondLine : "") + "，" + when;
  return (
    '<article class="xm-note-sticker" data-color="' +
    normalizeNoteColor(event.color) +
    '" data-id="' +
    escapeHtml(event.id) +
    '"' +
    (secondLine ? ' data-has-note="1"' : "") +
    ' draggable="' + (localMovedDate.has(event.id) ? "false" : "true") + '" tabindex="0" role="button" ' +
    'aria-haspopup="menu" aria-keyshortcuts="Shift+F10 ContextMenu" title="' +
    escapeHtml(label) +
    '" aria-label="' +
    escapeHtml(label) +
    '">' +
    '<div class="xm-note-sticker__text">' +
    escapeHtml(text) +
    "</div>" +
    (secondLine ? '<div class="xm-note-sticker__note">' + escapeHtml(secondLine) + "</div>" : "") +
    '<div class="xm-note-sticker__meta">' +
    escapeHtml(when) +
    "</div>" +
    "</article>"
  );
}

export function mountCalendarWall(root: HTMLElement, ctx: CalendarViewContext): () => void {
  const wall = document.createElement("section");
  wall.className = "xm-wall";
  wall.setAttribute("aria-label", "一周便签墙");
  root.replaceChildren(wall);

  const menu = document.createElement("div");
  menu.className = "xm-pop xm-ctx xm-wall__card-menu";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", "日历便签操作");
  menu.hidden = true;
  menu.innerHTML =
    '<button class="xm-pop__item" type="button" role="menuitem" tabindex="-1">编辑</button>' +
    '<button class="xm-pop__item" type="button" role="menuitem" tabindex="-1" ' +
    'title="复制为独立的桌面便签，日历里的便签保留">贴到桌面</button>';
  const [editButton, copyButton] = menu.querySelectorAll<HTMLButtonElement>("button");
  let menuCard: HTMLElement | null = null;
  let menuListeners: AbortController | null = null;

  let viewWeekStart = startOfWeek(parseYmd(ctx.weekStart));
  let trayExpanded = false;
  /** 正在拖的便签 id；空串 = 没有拖拽。 */
  let dragId = "";
  /** 拖拽的完整内容，松手后交给落点解析 */
  let dragItem: DragItem | null = null;
  /** 这次 dragend 是便签墙自己接手的 drop，不用再问光标位置 */
  let internalDrop = false;
  /** 当前高亮的落点列。 */
  let dropCol: HTMLElement | null = null;
  /** 刚结束拖拽的时刻，用来吞掉拖放后紧跟的 click（否则松手会顺手打开便签）。 */
  let dragEndedAt = 0;

  function weekDays(): Date[] {
    return Array.from({ length: 7 }, (_, index) => addDays(viewWeekStart, index));
  }

  function todayYmd(): string {
    return toYmd(new Date());
  }

  /** 新建便签的落点：跟随外壳选中日，翻周后仍是同一个星期几。 */
  function newNoteDayLabel(): string {
    const date = parseYmd(ctx.selectedDate);
    return date.getMonth() + 1 + "/" + date.getDate();
  }

  function newNoteTitle(): string {
    return "新建便签到 " + formatDateCN(parseYmd(ctx.selectedDate));
  }

  function headHtml(): string {
    const week = weekNumber(ctx.data.semester, viewWeekStart);
    const total = ctx.data.semester.totalWeeks;
    const title = week < 1 ? "未开学" : week > total ? "假期" : "第 " + week + " 周";
    return (
      '<header class="xm-wall__head">' +
      '<div class="xm-wall__title">' +
      title +
      "</div>" +
      '<div class="xm-wall__range">' +
      escapeHtml(formatWeekRange(viewWeekStart)) +
      "</div>" +
      '<div class="xm-wall__actions">' +
      '<button class="xm-btn xm-btn--ghost xm-wall__nav" type="button" data-act="prev-week" title="上一周" aria-label="上一周">‹</button>' +
      '<button class="xm-btn xm-btn--ghost xm-wall__nav" type="button" data-act="today" title="回到今天">今</button>' +
      '<button class="xm-btn xm-btn--ghost xm-wall__nav" type="button" data-act="next-week" title="下一周" aria-label="下一周">›</button>' +
      '<button class="xm-btn xm-btn--primary xm-wall__head-new" type="button" data-act="new-note" title="' +
      escapeHtml(newNoteTitle()) +
      '">+ 新建便签 · ' +
      newNoteDayLabel() +
      "</button>" +
      "</div></header>"
    );
  }

  function columnHtml(date: Date): string {
    const ymd = toYmd(date);
    const weekday = ((date.getDay() + 6) % 7) + 1;
    const isToday = ymd === todayYmd();
    const isWeekend = weekday >= 6;
    const courses = coursesForDate(ctx.data, date);
    const notes = ctx.data.events.filter((event) => eventDate(event) === ymd);
    const head =
      '<header class="xm-wall__colhead" data-date="' +
      ymd +
      '" role="button" tabindex="0" aria-label="' +
      escapeHtml("在月历中打开 " + formatDateCN(date)) +
      '">' +
      '<span class="xm-wall__dow">' +
      weekdayCN(weekday) +
      "</span>" +
      (isToday ? '<span class="xm-wall__today-mark">今天</span>' : "") +
      "<b>" +
      date.getDate() +
      "</b>" +
      "</header>";
    const notesHtml = notes.length
      ? '<section class="xm-wall__notes" aria-label="便签">' +
        '<h3 class="xm-wall__notes-title">便签</h3>' +
        notes.map((event) => noteStickerHtml(event, ymd)).join("") + "</section>"
      : "";
    const coursesHtml = courses.length
      ? '<div class="xm-wall__courses">' + courses.map(courseCardHtml).join("") + "</div>"
      : "";
    const emptyHtml = !notes.length && !courses.length
      ? '<button class="xm-wall__empty" type="button" data-act="new-note" data-date="' + ymd +
        '" aria-label="' + escapeHtml("在 " + formatDateCN(date) + " 新建便签") + '">在这天新建</button>'
      : "";
    return (
      '<section class="xm-wall__col" data-day="' +
      weekday +
      '" data-date="' +
      ymd +
      '" data-today="' +
      (isToday ? 1 : 0) +
      '"' +
      (isWeekend ? ' data-weekend="1"' : "") +
      ">" +
      head + notesHtml + coursesHtml + emptyHtml +
      "</section>"
    );
  }

  function trayItemHtml(event: CalendarEvent): string {
    const dateYmd = eventDate(event);
    const title = event.title.trim() || event.note.trim() || "空便签";
    return (
      '<button class="xm-wall__tray-item" type="button" data-id="' +
      escapeHtml(event.id) +
      '" data-color="' +
      normalizeNoteColor(event.color) +
      '" data-date="' +
      escapeHtml(dateYmd) +
      '" draggable="' + (localMovedDate.has(event.id) ? "false" : "true") +
      '" aria-haspopup="menu" aria-keyshortcuts="Shift+F10 ContextMenu" title="' +
      escapeHtml(title + " · " + noteWhen(dateYmd, event)) +
      '">' +
      '<span class="xm-wall__tray-date">' +
      shortDate(dateYmd) +
      "</span>" +
      '<span class="xm-wall__tray-text">' +
      escapeHtml(title) +
      "</span>" +
      "</button>"
    );
  }

  function trayHtml(): string {
    const inWeek = new Set(weekDays().map((date) => toYmd(date)));
    const pending = ctx.data.events
      .filter((event) => !inWeek.has(eventDate(event)))
      .sort((a, b) => eventDate(a).localeCompare(eventDate(b)));
    if (pending.length === 0) return "";
    const limit = 8;
    const shown = trayExpanded ? pending : pending.slice(0, limit);
    const more = pending.length > limit
      ? '<button class="xm-btn xm-btn--ghost xm-wall__tray-more" type="button" data-act="tray-more" ' +
        'aria-controls="xm-wall-tray-items" aria-expanded="' + trayExpanded + '">' +
        (trayExpanded ? "收起" : "+" + (pending.length - limit)) + "</button>"
      : "";
    return (
      '<footer class="xm-wall__tray">' +
      '<div class="xm-wall__tray-label">便签托盘</div>' +
      '<div class="xm-wall__tray-list" id="xm-wall-tray-items" data-expanded="' + trayExpanded + '">' +
      shown.map(trayItemHtml).join("") + "</div>" + more +
      "</footer>"
    );
  }

  function render(navigating = false, dropped?: { id: string; date: string }): void {
    closeMenu();
    const scrollPositions = new Map(
      Array.from(wall.querySelectorAll<HTMLElement>(".xm-wall__col"), (col) => [col.dataset.date, col.scrollTop]),
    );
    const trayScroll = wall.querySelector<HTMLElement>(".xm-wall__tray-list")?.scrollLeft ?? 0;
    wall.innerHTML =
      headHtml() +
      '<div class="xm-wall__grid' + (navigating ? " xm-cal-content-in" : "") + '">' +
      weekDays().map(columnHtml).join("") +
      "</div>" +
      trayHtml();
    wall.append(menu);
    for (const col of wall.querySelectorAll<HTMLElement>(".xm-wall__col")) {
      col.scrollTop = scrollPositions.get(col.dataset.date) ?? 0;
    }
    const tray = wall.querySelector<HTMLElement>(".xm-wall__tray-list");
    if (tray && !navigating) tray.scrollLeft = trayScroll;
    if (dropped) {
      const col = wall.querySelector<HTMLElement>('.xm-wall__col[data-date="' + dropped.date + '"]');
      const note = col?.querySelector<HTMLElement>('[data-id="' + CSS.escape(dropped.id) + '"]');
      if (col && note && note.offsetTop + note.offsetHeight > col.scrollTop + col.clientHeight) {
        col.scrollTop = note.offsetTop + note.offsetHeight - col.clientHeight + 4;
      }
      note?.classList.add("is-placed");
    }
  }

  function shiftWeek(delta: number): void {
    const selected = parseYmd(ctx.selectedDate);
    viewWeekStart = addDays(viewWeekStart, delta * 7);
    // 翻周保留星期几：从周三翻到下一周仍是周三，新建便签的落点也跟着走。
    ctx.onSelectDate(toYmd(addDays(selected, delta * 7)));
    render(true);
  }

  function jumpToToday(): void {
    const now = new Date();
    viewWeekStart = startOfWeek(now);
    ctx.onSelectDate(toYmd(now));
    render(true);
  }

  function requestNewNote(date = ctx.selectedDate): void {
    wall.dispatchEvent(
      new CustomEvent<{ date: string; kind: "event" }>("xm-calendar-add", {
        bubbles: true,
        detail: { date, kind: "event" },
      }),
    );
  }

  function openNote(id: string): void {
    if (!id) return;
    ctx.onEditEvent(id);
  }

  function openMonth(date: string): void {
    if (date) ctx.onOpenMonth(date);
  }

  function closeMenu(restoreFocus = false): void {
    menu.hidden = true;
    menuListeners?.abort();
    menuListeners = null;
    if (restoreFocus) menuCard?.focus({ preventScroll: true });
    menuCard = null;
  }

  async function watchDesktopCopy(card: HTMLElement, request: Promise<boolean>): Promise<void> {
    copyButton.disabled = true;
    copyButton.textContent = "正在贴到桌面…";
    const success = await request;
    if (card !== menuCard) return;
    if (success) {
      closeMenu(true);
      return;
    }
    copyButton.disabled = false;
    copyButton.textContent = "贴到桌面";
    copyButton.focus({ preventScroll: true });
  }

  function openMenu(card: HTMLElement, x: number, y: number): void {
    const id = card.dataset.id;
    if (!id || dragId) return;
    closeMenu();
    menuCard = card;
    copyButton.disabled = false;
    copyButton.textContent = "贴到桌面";
    const pending = ctx.pendingDesktopCopy(id);
    if (pending) void watchDesktopCopy(card, pending);
    placePop(menu, x, y, 64);
    editButton.focus({ preventScroll: true });

    menuListeners = new AbortController();
    const { signal } = menuListeners;
    document.addEventListener("pointerdown", (event) => {
      if (event.target instanceof Node && !menu.contains(event.target)) closeMenu();
    }, { capture: true, signal });
    window.addEventListener("resize", () => closeMenu(true), { signal });
  }

  editButton.addEventListener("click", () => {
    const id = menuCard?.dataset.id ?? "";
    closeMenu(true);
    openNote(id);
  });
  copyButton.addEventListener("click", () => {
    const id = menuCard?.dataset.id;
    if (!menuCard || !id || copyButton.disabled) return;
    const card = menuCard;
    editButton.focus({ preventScroll: true });
    void watchDesktopCopy(card, ctx.onCopyEventToDesktop(id));
  });
  menu.addEventListener("keydown", (event) => {
    if (event.key === "Escape" || event.key === "Tab") {
      if (event.key === "Escape") event.preventDefault();
      closeMenu(true);
      return;
    }
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      const next = document.activeElement === editButton && !copyButton.disabled ? copyButton : editButton;
      next.focus({ preventScroll: true });
    }
  });

  function cleanupDrag(): void {
    dragEndedAt = Date.now();
    dragId = "";
    wall.classList.remove("is-dragging");
    for (const el of wall.querySelectorAll<HTMLElement>(".is-dragging")) {
      el.classList.remove("is-dragging");
    }
    if (dropCol) delete dropCol.dataset.drop;
    dropCol = null;
  }

  // ---------- 事件委托：只挂在视图容器上，重渲染不会重复绑定 ----------
  wall.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;

    const action = target.closest<HTMLElement>("[data-act]");
    const act = action?.dataset.act;
    if (act === "prev-week") {
      shiftWeek(-1);
      wall.querySelector<HTMLElement>('[data-act="prev-week"]')?.focus();
      return;
    }
    if (act === "next-week") {
      shiftWeek(1);
      wall.querySelector<HTMLElement>('[data-act="next-week"]')?.focus();
      return;
    }
    if (act === "today") {
      jumpToToday();
      wall.querySelector<HTMLElement>('[data-act="today"]')?.focus();
      return;
    }
    if (act === "new-note") {
      if (Date.now() - dragEndedAt >= 260) requestNewNote(action?.dataset.date);
      return;
    }
    if (act === "tray-more") {
      trayExpanded = !trayExpanded;
      render();
      wall.querySelector<HTMLElement>('[data-act="tray-more"]')?.focus();
      return;
    }

    // 拖拽松手后的那一下 click 不算数。
    if (Date.now() - dragEndedAt < 260) return;

    const note = target.closest<HTMLElement>(EVENT_CARD);
    if (note) {
      openNote(note.dataset.id ?? "");
      return;
    }
    const colhead = target.closest<HTMLElement>(".xm-wall__colhead");
    if (colhead) openMonth(colhead.dataset.date ?? "");
  });

  wall.addEventListener("contextmenu", (event) => {
    const card = event.target instanceof Element ? event.target.closest<HTMLElement>(EVENT_CARD) : null;
    if (!card) return;
    event.preventDefault();
    openMenu(card, event.clientX, event.clientY);
  });

  wall.addEventListener("keydown", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      const card = target.closest<HTMLElement>(EVENT_CARD);
      if (!card) return;
      event.preventDefault();
      const rect = card.getBoundingClientRect();
      openMenu(card, rect.left, rect.bottom);
      return;
    }
    if (event.key !== "Enter" && event.key !== " ") return;
    if (target.closest("button")) return; // 托盘按钮走原生 click，别重复触发

    const colhead = target.closest<HTMLElement>(".xm-wall__colhead");
    if (colhead) {
      event.preventDefault();
      openMonth(colhead.dataset.date ?? "");
      return;
    }
    const note = target.closest<HTMLElement>(".xm-note-sticker[data-id]");
    if (note) {
      event.preventDefault();
      openNote(note.dataset.id ?? "");
    }
  });

  wall.addEventListener("dragstart", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const source = target.closest<HTMLElement>(EVENT_CARD);
    if (!source) return;
    if (!menu.hidden || event.button !== 0) {
      event.preventDefault();
      return;
    }
    dragId = source.dataset.id ?? "";
    if (!dragId || localMovedDate.size > 0) {
      dragId = "";
      event.preventDefault();
      return;
    }
    source.classList.add("is-dragging");
    wall.classList.add("is-dragging");
    const note = ctx.data.events.find((item) => item.id === dragId);
    if (note) {
      dragItem = {
        kind: "event",
        id: note.id,
        title: note.title,
        text: note.note,
        color: note.color,
        date: eventDate(note),
        done: note.done,
        source: "",
      };
      const item = dragItem;
      void currentWindowLabel().then((label) => {
        if (item) item.source = label;
      });
      setDragData(event, dragItem);
    } else if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", dragId);
    }
  });

  wall.addEventListener("dragover", (event) => {
    if (!dragId) return;
    const target = event.target;
    const column = target instanceof Element ? target.closest<HTMLElement>(".xm-wall__col") : null;
    if (dropCol !== column) {
      if (dropCol) delete dropCol.dataset.drop;
      dropCol = column;
      if (dropCol) dropCol.dataset.drop = "1";
    }
    if (!column) return;
    // 必须 preventDefault，drop 事件才会触发。
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
  });

  wall.addEventListener("dragleave", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const column = target.closest<HTMLElement>(".xm-wall__col");
    if (!column || column !== dropCol) return;
    const next = event.relatedTarget;
    if (next instanceof Node && column.contains(next)) return;
    delete column.dataset.drop;
    dropCol = null;
  });

  wall.addEventListener("drop", (event) => {
    if (!dragId) return;
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const column = target.closest<HTMLElement>(".xm-wall__col");
    const id = dragId;
    const date = column?.dataset.date ?? "";
    event.preventDefault();
    // 便签墙自己吃掉了这次 drop：dragend 里不再去问光标落在哪个窗口。
    internalDrop = true;
    cleanupDrag();
    const note = ctx.data.events.find((item) => item.id === id);
    if (!column || !note || !date || eventDate(note) === date) return;
    // 先本地换一天，视觉秒响应；落库成功后以确认快照为准，失败才退回原位。
    localMovedDate.set(id, date);
    render(false, { id, date });
    ctx
      .onMoveEvent(id, date)
      .catch(() => { /* 外壳负责错误提示。 */ })
      .finally(() => {
        localMovedDate.delete(id);
        // 写入期间外壳可能已经重挂视图，通知当前便签墙清掉临时日期。
        root.querySelector(".xm-wall")?.dispatchEvent(new Event("xm-wall-drop-settled"));
      });
  });

  wall.addEventListener("dragend", () => {
    const item = dragItem;
    const handled = internalDrop;
    dragItem = null;
    internalDrop = false;
    if (dragId) cleanupDrag();
    if (!item || handled) return;
    // 松手在别的地方：落在桌面就复制成桌面便签，落在面板就交给面板。
    void (async () => {
      if (!item.source) item.source = await currentWindowLabel();
      try {
        const result = await finishNoteDrag(item);
        if (result.target) return;
        await ctx.onCopyEventToDesktop(
          item.id,
          {
            x: Math.max(0, result.screenX - 160),
            y: Math.max(0, result.screenY - 28),
          },
          true,
        );
      } catch (error) {
        console.warn("把日历便签拖到桌面失败", error);
      }
    })();
  });

  wall.addEventListener("xm-wall-drop-settled", () => render());

  render();
  return closeMenu;
}
