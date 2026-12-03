/**
 * 日历 C+E 的真实数据入口。
 * 桌面端调用 Rust 的 get_calendar；浏览器开发时退回 calendar-mock 的演示数据。
 * Rust 的 snake_case 只在这里出现一次，视图层始终用 shared/calendar.ts 的 camelCase。
 */
import { invoke } from "@tauri-apps/api/core";
import { isTauri } from "./env";
import { buildDemoCalendar } from "./calendar-mock";
import { startOfWeek, toYmd } from "./calendar";
import type { CalendarData, CalendarEvent, Course, Semester } from "./calendar";

interface RustSemester {
  name: string;
  start_date: string;
  total_weeks: number;
}

interface RustCourse {
  id: string;
  name: string;
  teacher?: string;
  location?: string;
  day: number;
  start_section: number;
  end_section: number;
  weeks: number[];
  color: string;
  note?: string;
}

interface RustEvent {
  id: string;
  title: string;
  date?: string | null;
  done?: boolean;
  color?: string;
  remind_at?: number | null;
  note?: string;
}

export type CalendarEventWire = Required<RustEvent>;

export function toCalendarEventWire(event: CalendarEvent): CalendarEventWire {
  return {
    id: event.id,
    title: event.title,
    date: event.date,
    done: event.done,
    color: event.color,
    remind_at: event.remindAt,
    note: event.note,
  };
}

export interface RustCalendarSnapshot {
  revision: number;
  today: string;
  semester: RustSemester | null;
  courses: RustCourse[];
  events: RustEvent[];
  cancellations?: { course_id: string; date: string }[];
  course_reminder_enabled?: boolean;
}

export interface CalendarLoad {
  data: CalendarData;
  revision: number;
  today: string;
  semester: Semester | null;
  courseReminderEnabled: boolean;
  /** 浏览器 mock 还是真实后端，调试与空状态文案用 */
  demo: boolean;
}

export function calendarErrorMessage(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string") {
    return error.message;
  }
  return String(error ?? "操作失败");
}

export function isCalendarRevisionConflict(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "conflict");
}

/** 后端还没有学期时给视图一个可渲染的占位学期；课程列表保持为空。 */
function fallbackSemester(today: string): Semester {
  const date = today ? new Date(today + "T12:00:00") : new Date();
  return {
    name: "未设置学期",
    startDate: toYmd(startOfWeek(Number.isNaN(date.getTime()) ? new Date() : date)),
    totalWeeks: 20,
  };
}

function mapSemester(value: RustSemester | null | undefined): Semester | null {
  if (!value || !value.name || !value.start_date) return null;
  return {
    name: value.name,
    startDate: value.start_date,
    totalWeeks: Number(value.total_weeks) || 20,
  };
}

function mapCourse(value: RustCourse): Course {
  return {
    id: value.id,
    name: value.name,
    teacher: value.teacher ?? "",
    location: value.location ?? "",
    day: Number(value.day),
    startSection: Number(value.start_section),
    endSection: Number(value.end_section),
    weeks: Array.isArray(value.weeks) ? value.weeks.map(Number) : [],
    color: (value.color || "blue") as Course["color"],
    note: value.note ?? "",
  };
}

export function mapEvent(value: RustEvent): CalendarEvent {
  return {
    id: value.id,
    title: value.title ?? "",
    date: value.date ?? null,
    done: Boolean(value.done),
    color: value.color || "yellow",
    remindAt: value.remind_at ?? null,
    note: value.note ?? "",
  };
}

function mapSnapshot(value: RustCalendarSnapshot): CalendarLoad {
  const semester = mapSemester(value.semester);
  const today = value.today || toYmd(new Date());
  const data: CalendarData = {
    semester: semester ?? fallbackSemester(today),
    courses: (value.courses ?? []).map(mapCourse),
    events: (value.events ?? []).map(mapEvent),
    cancellations: (value.cancellations ?? []).map((entry) => ({ courseId: entry.course_id, date: entry.date })),
  };
  return {
    data,
    revision: Number(value.revision) || 0,
    today,
    semester,
    courseReminderEnabled: Boolean(value.course_reminder_enabled),
    demo: false,
  };
}

/** 读日历快照。浏览器开发时直接用演示数据，不假装连接了后端。 */
export async function loadCalendar(): Promise<CalendarLoad> {
  if (!isTauri()) {
    const data = buildDemoCalendar();
    return {
      data,
      revision: 0,
      today: toYmd(new Date()),
      semester: data.semester,
      courseReminderEnabled: false,
      demo: true,
    };
  }
  const snapshot = await invoke<RustCalendarSnapshot>("get_calendar");
  return mapSnapshot(snapshot);
}

/** 保存/更新一条日历便签（C/E 的 + 新建、拖拽落库都用它）。 */
export async function saveCalendarEvent(
  event: Partial<CalendarEvent> & { title: string },
  expectedRevision: number,
): Promise<{ revision: number; event: CalendarEvent }> {
  const request = {
    event: {
      id: event.id ?? null,
      title: event.title,
      date: event.date ?? null,
      done: event.done ?? false,
      color: event.color ?? "yellow",
      remind_at: event.remindAt ?? null,
      note: event.note ?? "",
    },
    expected_revision: expectedRevision,
  };
  const result = await invoke<{ revision: number; changed: boolean; value: RustEvent }>(
    "save_calendar_event",
    { request },
  );
  return { revision: result.revision, event: mapEvent(result.value) };
}

/** 删除一条日历便签。 */
export async function deleteCalendarEvent(
  id: string, expectedRevision: number, expectedEvent?: CalendarEvent,
): Promise<number> {
  const result = await invoke<{ revision: number; changed: boolean; value: boolean }>(
    "delete_calendar_event",
    { request: { id, expected_revision: expectedRevision }, expectedEvent: expectedEvent && toCalendarEventWire(expectedEvent) },
  );
  return result.revision;
}

/** 打开/唤回日历窗口（面板、托盘、快捷键入口共用）。 */
export async function openCalendarWindow(
  target: { view: "month" | "week"; date: string | null } | null = null,
): Promise<void> {
  if (!isTauri()) return;
  await invoke("open_calendar_window", { target });
}

/** 窗口打开时后端记下的目标视图/日期；日历窗口第一次挂载时读一次。 */
export interface CalendarOpenTarget {
  view: "month" | "week";
  date: string | null;
}

function mapOpenTarget(value: { view?: string; date?: string | null } | null): CalendarOpenTarget | null {
  if (!value) return null;
  return {
    view: value.view === "week" ? "week" : "month",
    date: value.date ?? null,
  };
}

export async function getCalendarOpenTarget(): Promise<CalendarOpenTarget | null> {
  if (!isTauri()) return null;
  try {
    return mapOpenTarget(await invoke<{ view?: string; date?: string | null } | null>("get_calendar_open_target"));
  } catch {
    return null;
  }
}

export interface CalendarSaveResult {
  revision: number;
  course: Course;
}

/** 新建/修改一门课。id 为空表示新建。 */
export async function saveCourse(
  course: Partial<Course> & { name: string },
  expectedRevision: number,
): Promise<CalendarSaveResult> {
  const request = {
    course: {
      id: course.id ?? null,
      name: course.name,
      teacher: course.teacher ?? "",
      location: course.location ?? "",
      day: course.day ?? 1,
      start_section: course.startSection ?? 1,
      end_section: course.endSection ?? 1,
      weeks: course.weeks ?? [],
      color: course.color ?? null,
      note: course.note ?? "",
    },
    expected_revision: expectedRevision,
  };
  const result = await invoke<{ revision: number; changed: boolean; value: RustCourse }>(
    "save_course",
    { request },
  );
  return { revision: result.revision, course: mapCourse(result.value) };
}

export async function deleteCourse(id: string, expectedRevision: number): Promise<number> {
  const result = await invoke<{ revision: number; changed: boolean; value: boolean }>(
    "delete_course",
    { request: { id, expected_revision: expectedRevision } },
  );
  return result.revision;
}

export interface ScheduleImportResult {
  revision: number;
  added: number;
  updated: number;
  skipped: number;
  rejected: number;
  issues: string[];
}

function mapSemesterToRust(semester: Semester): RustSemester {
  return { name: semester.name, start_date: semester.startDate, total_weeks: semester.totalWeeks };
}

/** 弹系统文件选择框导入课表（csv/json）。用户取消返回 null。 */
export async function importScheduleFile(
  expectedRevision: number,
  semester: Semester | null = null,
): Promise<ScheduleImportResult | null> {
  if (!isTauri()) return null;
  const result = await invoke<{
    revision: number;
    added: number;
    updated: number;
    skipped: number;
    rejected: number;
    issues?: { message?: string }[];
  } | null>("import_schedule", {
    request: {
      source: { kind: "file" },
      semester: semester ? mapSemesterToRust(semester) : null,
      expected_revision: expectedRevision,
    },
  });
  if (!result) return null;
  return {
    revision: result.revision,
    added: result.added,
    updated: result.updated,
    skipped: result.skipped,
    rejected: result.rejected,
    issues: (result.issues ?? []).map((issue) => issue.message ?? "").filter(Boolean).slice(0, 5),
  };
}

export async function saveSemester(semester: Semester, expectedRevision: number): Promise<number> {
  const result = await invoke<{ revision: number; changed: boolean; value: RustSemester }>(
    "save_calendar_semester",
    { request: { semester: mapSemesterToRust(semester), expected_revision: expectedRevision } },
  );
  return result.revision;
}

export async function setCourseReminderEnabled(enabled: boolean, expectedRevision: number): Promise<number> {
  const result = await invoke<{ revision: number; changed: boolean; value: boolean }>(
    "set_course_reminder_enabled",
    { request: { enabled, expected_revision: expectedRevision } },
  );
  return result.revision;
}
