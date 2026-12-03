/**
 * 日历的浏览器演示数据。字段和 docs/schedule-format.md 一致；
 * 真实数据由后端 schedule.json 提供，这里只负责 npm run dev 时能看 UI。
 */
import { addDays, startOfWeek, toYmd, type CalendarData, type CalendarEvent, type Course } from "./calendar";

const WEEKS_1_16 = Array.from({ length: 16 }, (_, i) => i + 1);

function course(
  id: string,
  name: string,
  teacher: string,
  location: string,
  day: number,
  startSection: number,
  endSection: number,
  color: Course["color"],
): Course {
  return { id, name, teacher, location, day, startSection, endSection, weeks: WEEKS_1_16, color, note: "" };
}

function event(id: string, title: string, date: string, color: string, note = ""): CalendarEvent {
  return { id, title, date, done: false, color, remindAt: null, note };
}

export function buildDemoCalendar(now = new Date()): CalendarData {
  const thisMonday = startOfWeek(now);
  // 让当前周正好是第 14 周，和截图一致
  const semesterStart = addDays(thisMonday, -13 * 7);

  const courses: Course[] = [
    course("c_ai_1", "人工智能基础 (A)", "孟晓伟", "55705-智能开发实验室", 1, 1, 1, "blue"),
    course("c_math_1", "高等数学 A (一)", "王晶磊", "42807-多媒体教室", 1, 2, 2, "pink"),
    course("c_pe", "大学体育 (一)", "张阳丽", "7601-体育馆", 1, 3, 3, "orange"),
    course("c_ai_2", "人工智能基础 (A)", "孟晓伟", "55705-智能开发实验室", 1, 5, 5, "blue"),
    course("c_linear", "线性代数 A", "王苗毅", "52810-多媒体教室", 2, 1, 1, "pink"),
    course("c_english_1", "大学英语 (一)", "王可歆", "42804-多媒体教室", 2, 2, 2, "blue"),
    course("c_math_2", "高等数学 A (一)", "王晶磊", "52705-多媒体教室", 3, 2, 2, "pink"),
    course("c_career", "大学生学业发展与职业生涯规划", "王鑫", "42702-多媒体教室", 3, 3, 3, "purple"),
    course("c_politics_1", "思政课实践教学", "吴月", "马院-网络教室 296", 3, 4, 4, "green"),
    course("c_ai_3", "人工智能基础 (A)", "孟晓伟", "55705-智能开发实验室", 3, 5, 5, "blue"),
    course("c_english_2", "大学英语 (一)", "王可歆", "42704-多媒体教室", 4, 2, 2, "blue"),
    course("c_cpp_1", "C/C++ 程序设计", "赵瑞壮", "42504-机房", 4, 4, 4, "teal"),
    course("c_cpp_2", "C/C++ 程序设计", "赵瑞壮", "42504-机房", 5, 1, 1, "teal"),
    course("c_politics_2", "思政课实践教学", "吴月", "马院-网络教室 295", 5, 2, 2, "green"),
    course("c_ai_4", "人工智能基础 (A)", "孟晓伟", "55705-智能开发实验室", 5, 5, 5, "blue"),
  ];

  const today = toYmd(now);
  const tomorrow = toYmd(addDays(now, 1));
  const nextWeek = toYmd(addDays(now, 7));

  const events: CalendarEvent[] = [
    event("e_design", "周三前把设计稿发出去", today, "yellow", "先把首页和便签页定下来"),
    event("e_mom", "给妈妈打个电话", today, "pink", "问问她膝盖还疼不疼"),
    event("e_book", "去书店看那本设计书", tomorrow, "mint", "顺便逛一下咖啡馆"),
    event("e_parcel", "取快递 8848", tomorrow, "sky", "丰巢 7 号柜，20:00 前"),
    event("e_week", "把这一周的课表理一遍", nextWeek, "lavender", ""),
  ];

  return {
    semester: { name: "2026 秋季", startDate: toYmd(semesterStart), totalWeeks: 20 },
    courses,
    events,
  };
}
