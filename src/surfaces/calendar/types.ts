import type { CalendarData, CalendarEvent } from "../../shared/calendar";

export interface CalendarViewContext {
  data: CalendarData;
  /** 当前选中的日期，YYYY-MM-DD */
  selectedDate: string;
  /** 当前周周一，YYYY-MM-DD */
  weekStart: string;
  onSelectDate(date: string): void;
  /** C 双击某天 / 顶部切到便签墙 */
  onOpenWall(date: string): void;
  /** E 点日期表头 / 顶部切到月历 */
  onOpenMonth(date: string): void;
  /** 点当天日程里的便签：弹编辑层 */
  onEditEvent(id: string): void;
  /** 点当天日程里的课程：弹编辑层 */
  onEditCourse(id: string): void;
  /** E 把便签拖到另一天：落库并刷新 */
  onMoveEvent(id: string, date: string): Promise<void>;
  /** 把日历便签复制成桌面便签；at 是屏幕逻辑坐标（拖到桌面时用） */
  onCopyEventToDesktop(id: string, at?: { x: number; y: number }, moveSource?: CalendarEvent): Promise<boolean>;
  pendingDesktopCopy(id: string): Promise<boolean> | undefined;
}
