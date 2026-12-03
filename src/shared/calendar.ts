/**
 * 日历 C+E 的共享类型与日期工具。
 * 视图层只使用这里的 camelCase 形状；Rust 的 snake_case 由 calendar-api.ts 做映射。
 */

export type CourseColor = "blue" | "pink" | "green" | "orange" | "purple" | "teal";

export const CALENDAR_EVENT_NOTE_LIMIT = 4000;

export interface Course {
  id: string;
  name: string;
  teacher: string;
  location: string;
  /** 1=周一 … 7=周日 */
  day: number;
  /** 1–5，含结束 */
  startSection: number;
  endSection: number;
  weeks: number[];
  color: CourseColor;
  note: string;
}

export interface CalendarEvent {
  id: string;
  title: string;
  /** YYYY-MM-DD；null 表示放在 E 底部托盘里的未排期便签 */
  date: string | null;
  done: boolean;
  color: string;
  remindAt: number | null;
  note: string;
}

export type CalendarEventFields = Omit<CalendarEvent, "id">;

/** Rebase only fields changed in the editor onto the latest saved event. */
export function mergeCalendarEventDraft(
  current: CalendarEvent,
  initial: CalendarEventFields,
  draft: CalendarEventFields,
): CalendarEvent {
  return {
    id: current.id,
    title: draft.title === initial.title ? current.title : draft.title,
    date: draft.date === initial.date ? current.date : draft.date,
    done: draft.done === initial.done ? current.done : draft.done,
    color: draft.color === initial.color ? current.color : draft.color,
    remindAt: draft.remindAt === initial.remindAt ? current.remindAt : draft.remindAt,
    note: draft.note === initial.note ? current.note : draft.note,
  };
}

export function applyCalendarEventReceipt(
  events: CalendarEvent[], currentRevision: number, receipt: { revision: number; event: CalendarEvent },
): boolean {
  if (receipt.revision < currentRevision) return false;
  const index = events.findIndex((event) => event.id === receipt.event.id);
  if (index < 0) events.push(receipt.event);
  else events[index] = receipt.event;
  return true;
}

export interface Semester {
  name: string;
  /** 第 1 周的周一，YYYY-MM-DD */
  startDate: string;
  totalWeeks: number;
}

export interface CalendarData {
  semester: Semester;
  courses: Course[];
  events: CalendarEvent[];
  cancellations?: { courseId: string; date: string }[];
}

/** 广东理工学院高要校区五个大节。换校区只改这张表。 */
export const SECTION_TIMES: ReadonlyArray<{ start: string; end: string }> = [
  { start: "08:10", end: "09:50" },
  { start: "10:20", end: "12:00" },
  { start: "14:30", end: "16:10" },
  { start: "16:30", end: "18:10" },
  { start: "19:20", end: "21:00" },
];

export const COURSE_COLORS: ReadonlyArray<CourseColor> = [
  "blue",
  "pink",
  "green",
  "orange",
  "purple",
  "teal",
];

const WEEKDAYS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];

export function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

export function toYmd(date: Date): string {
  return date.getFullYear() + "-" + pad2(date.getMonth() + 1) + "-" + pad2(date.getDate());
}

/** 统一用本地中午，避开夏令时/跨时区把日期减一天。 */
export function parseYmd(value: string): Date {
  const [year, month, day] = value.split("-").map(Number);
  return new Date(year, (month || 1) - 1, day || 1, 12, 0, 0, 0);
}

export function addDays(date: Date, days: number): Date {
  const copy = new Date(date);
  copy.setDate(copy.getDate() + days);
  return copy;
}

/** 周一为一周的开始。 */
export function startOfWeek(date: Date): Date {
  const copy = new Date(date);
  copy.setHours(12, 0, 0, 0);
  const offset = (copy.getDay() + 6) % 7;
  return addDays(copy, -offset);
}

export function endOfWeek(date: Date): Date {
  return addDays(startOfWeek(date), 6);
}

/** 第几周；早于开学返回 0 或负数，视图自行 clamp。 */
export function weekNumber(semester: Semester, date: Date): number {
  const start = parseYmd(semester.startDate);
  const day = new Date(date);
  day.setHours(12, 0, 0, 0);
  const diff = Math.round((day.getTime() - start.getTime()) / 86_400_000);
  return Math.floor(diff / 7) + 1;
}

export function isCourseInWeek(course: Course, week: number): boolean {
  return week >= 1 && course.weeks.includes(week);
}

export function coursesForDate(data: CalendarData, date: Date): Course[] {
  const day = ((date.getDay() + 6) % 7) + 1;
  const week = weekNumber(data.semester, date);
  if (week < 1 || week > data.semester.totalWeeks) return [];
  const ymd = toYmd(date);
  const cancelled = new Set(data.cancellations?.filter((entry) => entry.date === ymd).map((entry) => entry.courseId));
  return data.courses
    .filter((course) => course.day === day && isCourseInWeek(course, week) && !cancelled.has(course.id))
    .sort((a, b) => a.startSection - b.startSection || a.endSection - b.endSection);
}

export function eventsForDate(data: CalendarData, date: Date): CalendarEvent[] {
  const ymd = toYmd(date);
  return data.events.filter((event) => event.date === ymd);
}

export function formatWeekRange(start: Date): string {
  const end = addDays(start, 6);
  const startMonth = start.getMonth() + 1;
  const endMonth = end.getMonth() + 1;
  return startMonth + "月" + start.getDate() + "日 — " + endMonth + "月" + end.getDate() + "日";
}

export function formatDateCN(date: Date): string {
  return date.getMonth() + 1 + "月" + date.getDate() + "日 · " + WEEKDAYS[(date.getDay() + 6) % 7];
}

export function formatMonthCN(date: Date): string {
  return date.getMonth() + 1 + "月";
}

export function formatTimeRange(course: Course): string {
  const start = SECTION_TIMES[course.startSection - 1];
  const end = SECTION_TIMES[course.endSection - 1] ?? start;
  if (!start) return "";
  return start.start + "–" + (end ? end.end : start.end);
}

/** 月历里课程 chip 的短名字：太长的课程名截断。 */
export function shortCourseName(name: string, max = 8): string {
  const text = name.trim();
  return text.length > max ? text.slice(0, max) + "…" : text;
}

export function courseColor(color: CourseColor): string {
  return "var(--xm-course-" + color + ")";
}

export function weekdayCN(day: number): string {
  return WEEKDAYS[Math.min(6, Math.max(0, day - 1))];
}
