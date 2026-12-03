import {
  addDays,
  coursesForDate,
  eventsForDate,
  formatDateCN,
  formatTimeRange,
  parseYmd,
  startOfWeek,
  toYmd,
  weekNumber,
  type CalendarData,
  type CalendarEvent,
  type Course,
} from "../../shared/calendar";
import { escapeHtml } from "../../shared/dom";
import type { CalendarViewContext } from "./types";
import "../../styles/calendar-month.css";

/** 月历固定 6 行，月份切换时高度不跳。 */
const WEEK_ROWS = 6;
const DAYS_IN_GRID = WEEK_ROWS * 7;
/** 每格最多展示的课程条数，超出显示 +N；窄窗叠排时格子变矮，降为 1 条避免裁切。 */
const MAX_CHIPS = 2;
const NARROW_MAX_CHIPS = 1;
const NARROW_QUERY = "(max-width: 860px)";
/** 断点切换时重算每格课程条数：只在视口宽度跨过断点时触发。 */
let activeLayout: (() => void) | null = null;
let lastNarrow = false;
if (typeof window !== "undefined") {
  window.addEventListener("resize", () => {
    if (window.matchMedia(NARROW_QUERY).matches === lastNarrow) return;
    lastNarrow = window.matchMedia(NARROW_QUERY).matches;
    activeLayout?.();
  });
}
/** 双击判定窗口：第一次点击会立即选中并让外壳重新挂载，第二次点击落在新节点上也能识别。 */
const DOUBLE_CLICK_MS = 450;

const WEEKDAY_LABELS = ["一", "二", "三", "四", "五", "六", "日"];
const MONTH_LABELS = [
  "一月",
  "二月",
  "三月",
  "四月",
  "五月",
  "六月",
  "七月",
  "八月",
  "九月",
  "十月",
  "十一月",
  "十二月",
];

type AddKind = "course" | "event";

/** 模块级状态：双击的第一次点击会触发外壳 remount，跨挂载也要记得上一次点的是哪天。 */
let lastClickDate = "";
let lastClickAt = 0;


function monthStart(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), 1, 12, 0, 0, 0);
}

function sameMonth(date: Date, month: Date): boolean {
  return date.getFullYear() === month.getFullYear() && date.getMonth() === month.getMonth();
}

function monthLabel(month: Date): string {
  return MONTH_LABELS[month.getMonth()] ?? month.getMonth() + 1 + "月";
}

function weekLabel(data: CalendarData, date: Date): string {
  const week = weekNumber(data.semester, date);
  if (week < 1) return "未开学";
  if (week > data.semester.totalWeeks) return "假期";
  return "第 " + week + " 周";
}

function countLabel(count: number): string {
  return count > 0 ? count + " 节课" : "没课";
}

function whereLabel(course: Course): string {
  const parts: string[] = [];
  const teacher = course.teacher.trim();
  const location = course.location.trim();
  if (teacher) parts.push(escapeHtml(teacher));
  if (location) parts.push(escapeHtml(location));
  return parts.join(" · ");
}

/** 课程名里的括号在窄条里很占地方：中文序号改成间隔点，字母/数字保留成空格。 */
function chipName(name: string): string {
  return name
    .replace(/[（(]\s*([^）)]*?)\s*[）)]/g, (_match: string, inner: string) =>
      /^[一二三四五六七八九十]+$/.test(inner) ? "·" + inner : " " + inner,
    )
    .replace(/\s+/g, " ")
    .trim();
}

function chipHtml(course: Course): string {
  const time = formatTimeRange(course);
  const title = escapeHtml(course.name + (time ? " · " + time : ""));
  return (
    '<span class="xm-course-chip" data-color="' +
    escapeHtml(course.color) +
    '" title="' +
    title +
    '">' +
    escapeHtml(chipName(course.name)) +
    "</span>"
  );
}

function agendaItemHtml(course: Course): string {
  const time = formatTimeRange(course);
  const where = whereLabel(course);
  return (
    '<article class="xm-agenda__item" data-color="' +
    escapeHtml(course.color) +
    '" data-course-id="' +
    escapeHtml(course.id) +
    '" role="button" tabindex="0" title="点击编辑这节课程">' +
    '<div class="xm-agenda__time">' +
    escapeHtml(time) +
    "</div>" +
    '<div class="xm-agenda__body">' +
    '<div class="xm-agenda__title">' +
    escapeHtml(course.name) +
    "</div>" +
    (where ? '<div class="xm-agenda__where">' + where + "</div>" : "") +
    "</div>" +
    "</article>"
  );
}

function eventHtml(event: CalendarEvent): string {
  return (
    '<button class="xm-agenda__event" type="button" data-color="' +
    escapeHtml(event.color) +
    '" data-done="' +
    (event.done ? "1" : "0") +
    '" data-event-id="' +
    escapeHtml(event.id) +
    '" title="点击编辑这条便签">' +
    '<span class="xm-agenda__event-dot" aria-hidden="true"></span>' +
    '<span class="xm-agenda__event-text">' +
    escapeHtml(event.title) +
    "</span>" +
    "</button>"
  );
}

export function mountCalendarMonth(root: HTMLElement, ctx: CalendarViewContext): void {
  let viewMonth = monthStart(parseYmd(ctx.selectedDate));
  const todayYmd = toYmd(new Date());
  let narrow = window.matchMedia(NARROW_QUERY).matches;
  lastNarrow = narrow;
  /** 视口宽度跨过断点时只重绘当前还活着的月历（切到便签墙后就不管了）。 */
  activeLayout = (): void => {
    if (!root.querySelector(".xm-month-view")) return;
    narrow = window.matchMedia(NARROW_QUERY).matches;
    render();
  };

  function emitAdd(kind: AddKind): void {
    const view = root.querySelector<HTMLElement>(".xm-month-view");
    if (!view) return;
    view.dispatchEvent(
      new CustomEvent<{ date: string; kind: AddKind }>("xm-calendar-add", {
        bubbles: true,
        detail: { date: ctx.selectedDate, kind: kind },
      }),
    );
  }

  function render(): void {
    const selectedDate = parseYmd(ctx.selectedDate);
    const selectedCourses = coursesForDate(ctx.data, selectedDate);
    const selectedEvents = eventsForDate(ctx.data, selectedDate);
    const countText = countLabel(selectedCourses.length);
    const selectedInMonth = sameMonth(selectedDate, viewMonth);
    const firstOfMonthYmd = toYmd(
      new Date(viewMonth.getFullYear(), viewMonth.getMonth(), 1, 12, 0, 0, 0),
    );

    let monthHasItems = false;
    const gridStart = startOfWeek(new Date(viewMonth.getFullYear(), viewMonth.getMonth(), 1, 12, 0, 0, 0));
    const cells: string[] = [];
    for (let i = 0; i < DAYS_IN_GRID; i += 1) {
      const date = addDays(gridStart, i);
      const ymd = toYmd(date);
      const outside = !sameMonth(date, viewMonth);
      const courses = outside ? [] : coursesForDate(ctx.data, date);
      const events = outside ? [] : eventsForDate(ctx.data, date);
      if (!outside && (courses.length > 0 || events.length > 0)) monthHasItems = true;

      const maxChips = narrow ? NARROW_MAX_CHIPS : MAX_CHIPS;
      const shown = courses.slice(0, maxChips);
      const extra = courses.length - shown.length;
      const weekday = ((date.getDay() + 6) % 7) + 1;
      const isTodayCell = !outside && ymd === todayYmd;
      const isSelected = ymd === ctx.selectedDate;
      // 月历整格只留一个 Tab 停靠点；方向键在格子里移动选中日。
      const isTabStop = isSelected || (!selectedInMonth && ymd === firstOfMonthYmd);
      const label =
        date.getMonth() +
        1 +
        "月" +
        date.getDate() +
        "日，周" +
        WEEKDAY_LABELS[weekday - 1] +
        (courses.length > 0 ? "，" + courses.length + " 节课" : "") +
        (events.length > 0 ? "，" + events.length + " 条便签" : "");

      cells.push(
        '<button class="xm-month__day" type="button" data-date="' +
          ymd +
          '" data-outside="' +
          (outside ? "1" : "0") +
          '" data-today="' +
          (isTodayCell ? "1" : "0") +
          '" data-selected="' +
          (isSelected ? "1" : "0") +
          '" data-weekend="' +
          (weekday >= 6 ? "1" : "0") +
          '" aria-label="' +
          escapeHtml(label) +
          '" aria-pressed="' +
          (isSelected ? "true" : "false") +
          '" tabindex="' +
          (isTabStop ? "0" : "-1") +
          '"' +
          (isTodayCell ? ' aria-current="date"' : "") +
          ">" +
          '<span class="xm-month__daynum">' +
          date.getDate() +
          "</span>" +
          '<span class="xm-month__items">' +
          shown.map(chipHtml).join("") +
          (extra > 0 ? '<span class="xm-month__more">+' + extra + "</span>" : "") +
          "</span>" +
          (events.length > 0 ? '<span class="xm-month__dot" data-has-event="1" aria-hidden="true"></span>' : "") +
          "</button>",
      );
    }

    const agendaItems = selectedCourses.map(agendaItemHtml).join("");
    const agendaEvents = selectedEvents.map(eventHtml).join("");

    root.innerHTML =
      '<div class="xm-month-view">' +
      '<section class="xm-month" aria-label="月历">' +
      '<header class="xm-month__head">' +
      '<div class="xm-month__title">' +
      monthLabel(viewMonth) +
      "<span>" +
      viewMonth.getFullYear() +
      "</span></div>" +
      '<div class="xm-month__actions">' +
      '<button class="xm-btn xm-btn--ghost" type="button" data-act="prev-month" title="上个月" aria-label="上个月">‹</button>' +
      '<button class="xm-btn xm-btn--ghost" type="button" data-act="today" title="回到今天">今</button>' +
      '<button class="xm-btn xm-btn--ghost" type="button" data-act="next-month" title="下个月" aria-label="下个月">›</button>' +
      '<button class="xm-btn" type="button" data-act="add-course">+ 添加课程</button>' +
      "</div>" +
      "</header>" +
      '<div class="xm-month__weekdays" aria-hidden="true">' +
      WEEKDAY_LABELS.map(
        (text, index) => "<span" + (index >= 5 ? ' data-weekend="1"' : "") + ">" + text + "</span>",
      ).join("") +
      "</div>" +
      '<div class="xm-month__grid" role="group" aria-label="' +
      escapeHtml(viewMonth.getFullYear() + " 年 " + (viewMonth.getMonth() + 1) + " 月") +
      '">' +
      cells.join("") +
      "</div>" +
      '<footer class="xm-month__foot">' +
      '<span class="xm-month__legend"><i class="xm-month__legend-chip"></i>课程<i class="xm-month__legend-dot"></i>便签</span>' +
      '<span class="xm-month__hint">' +
      (monthHasItems ? "双击日期进便签墙" : "本月无安排") +
      "</span>" +
      "</footer>" +
      "</section>" +
      '<aside class="xm-agenda" aria-label="当日日程">' +
      '<header class="xm-agenda__head">' +
      '<div class="xm-agenda__date">' +
      escapeHtml(formatDateCN(selectedDate)) +
      "</div>" +
      '<div class="xm-agenda__meta">' +
      escapeHtml(weekLabel(ctx.data, selectedDate) + " · " + countText) +
      "</div>" +
      "</header>" +
      '<section class="xm-agenda__events">' +
      '<div class="xm-agenda__events-head"><span>当天便签</span><span>' +
      selectedEvents.length +
      " 条</span></div>" +
      '<div class="xm-agenda__event-list">' +
      (agendaEvents || '<div class="xm-agenda__events-empty">还没有便签</div>') +
      "</div>" +
      "</section>" +
      '<div class="xm-agenda__list">' +
      (agendaItems ||
        '<div class="xm-agenda__empty"><b>这一天没有课</b></div>') +
      "</div>" +
      '<footer class="xm-agenda__foot">' +
      '<button class="xm-btn xm-btn--primary" type="button" data-act="add-event" title="新建便签到 ' +
      escapeHtml(formatDateCN(selectedDate)) +
      '">+ 新建便签 · ' +
      (selectedDate.getMonth() + 1) +
      "/" +
      selectedDate.getDate() +
      "</button>" +
      "</footer>" +
      "</aside>" +
      "</div>";

    bindEvents();
  }

  /** 重绘后把焦点送回刚操作的日期或翻页按钮，键盘用户不会掉回页面开头。 */
  function focusDate(date: string): void {
    requestAnimationFrame(() => {
      root
        .querySelector<HTMLButtonElement>('.xm-month__day[data-date="' + date + '"]')
        ?.focus();
    });
  }

  function focusAction(action: string): void {
    requestAnimationFrame(() => {
      root.querySelector<HTMLButtonElement>('[data-act="' + action + '"]')?.focus();
    });
  }

  /**
   * 翻月时把选中日一起带到目标月份的“同一天”（短月取月末）。
   * 右栏、新建按钮和弹层都读 ctx.selectedDate，这样画面和操作落点不会分叉。
   */
  function goMonth(delta: number, focusAct?: string): void {
    const current = parseYmd(ctx.selectedDate);
    const target = new Date(viewMonth.getFullYear(), viewMonth.getMonth() + delta, 1, 12, 0, 0, 0);
    const lastDay = new Date(target.getFullYear(), target.getMonth() + 1, 0, 12, 0, 0, 0).getDate();
    const day = Math.min(current.getDate(), lastDay);
    ctx.onSelectDate(
      toYmd(new Date(target.getFullYear(), target.getMonth(), day, 12, 0, 0, 0)),
    );
    if (focusAct) focusAction(focusAct);
  }

  function bindEvents(): void {
    const view = root.querySelector<HTMLElement>(".xm-month-view");
    if (!view) return;

    view.querySelector<HTMLElement>(".xm-month__grid")?.addEventListener("click", (event) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      const date = target.closest<HTMLButtonElement>(".xm-month__day")?.dataset.date;
      if (!date) return;

      // 第一次点击立即选中（外壳会重挂载）；同一日期在双击窗口内的第二次点击算双击。
      const now = Date.now();
      if (lastClickDate === date && now - lastClickAt <= DOUBLE_CLICK_MS) {
        lastClickDate = "";
        lastClickAt = 0;
        ctx.onOpenWall(date);
        return;
      }
      lastClickDate = date;
      lastClickAt = now;
      ctx.onSelectDate(date);
      focusDate(date);
    });

    // 月历是日期网格：一个 Tab 停靠点 + 方向键移动，Enter/Space 由按钮自身触发选择。
    view.querySelector<HTMLElement>(".xm-month__grid")?.addEventListener("keydown", (event) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      const button = target.closest<HTMLButtonElement>(".xm-month__day");
      const current = button?.dataset.date;
      if (!current) return;
      const weekday = (parseYmd(current).getDay() + 6) % 7;
      let delta = 0;
      if (event.key === "ArrowLeft") delta = -1;
      else if (event.key === "ArrowRight") delta = 1;
      else if (event.key === "ArrowUp") delta = -7;
      else if (event.key === "ArrowDown") delta = 7;
      else if (event.key === "Home") delta = -weekday;
      else if (event.key === "End") delta = 6 - weekday;
      else if (event.key === "PageUp") {
        event.preventDefault();
        goMonth(-1, "prev-month");
        return;
      } else if (event.key === "PageDown") {
        event.preventDefault();
        goMonth(1, "next-month");
        return;
      } else return;
      event.preventDefault();
      const next = toYmd(addDays(parseYmd(current), delta));
      ctx.onSelectDate(next);
      focusDate(next);
    });

    view.querySelector<HTMLElement>(".xm-month__head")?.addEventListener("click", (event) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      const act = target.closest<HTMLButtonElement>("[data-act]")?.dataset.act;
      if (act === "prev-month") {
        goMonth(-1, "prev-month");
      } else if (act === "next-month") {
        goMonth(1, "next-month");
      } else if (act === "today") {
        ctx.onSelectDate(todayYmd);
        focusAction("today");
      } else if (act === "add-course") {
        emitAdd("course");
      }
    });

    view.querySelector<HTMLElement>(".xm-agenda__foot")?.addEventListener("click", (event) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      if (target.closest('[data-act="add-event"]')) emitAdd("event");
    });

    const agenda = view.querySelector<HTMLElement>(".xm-agenda");
    agenda?.addEventListener("click", (event) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      const eventItem = target.closest<HTMLElement>("[data-event-id]");
      if (eventItem?.dataset.eventId) {
        ctx.onEditEvent(eventItem.dataset.eventId);
        return;
      }
      const courseItem = target.closest<HTMLElement>("[data-course-id]");
      if (courseItem?.dataset.courseId) ctx.onEditCourse(courseItem.dataset.courseId);
    });
    agenda?.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      const eventItem = target.closest<HTMLElement>("[data-event-id]");
      if (eventItem?.dataset.eventId) {
        event.preventDefault();
        ctx.onEditEvent(eventItem.dataset.eventId);
        return;
      }
      const courseItem = target.closest<HTMLElement>("[data-course-id]");
      if (courseItem?.dataset.courseId) {
        event.preventDefault();
        ctx.onEditCourse(courseItem.dataset.courseId);
      }
    });
  }

  render();
}