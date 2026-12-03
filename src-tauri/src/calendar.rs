//! C/E 共用的日期、节次和课程规则。

use std::collections::HashSet;

use chrono::{DateTime, Datelike, Days, NaiveTime, TimeZone};
use serde::Serialize;

use crate::schedule_model::{CalendarDate, Course, CourseColor, ScheduleFile, Semester};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct SectionTime {
    pub start: &'static str,
    pub end: &'static str,
}

pub const SECTION_TIMES: [SectionTime; 5] = [
    SectionTime {
        start: "08:10",
        end: "09:50",
    },
    SectionTime {
        start: "10:20",
        end: "12:00",
    },
    SectionTime {
        start: "14:30",
        end: "16:10",
    },
    SectionTime {
        start: "16:30",
        end: "18:10",
    },
    SectionTime {
        start: "19:20",
        end: "21:00",
    },
];

pub fn week_number(semester: &Semester, date: CalendarDate) -> Option<u8> {
    let day = (date.naive() - semester.start_date.naive()).num_days();
    (0..i64::from(semester.total_weeks) * 7)
        .contains(&day)
        .then(|| (day / 7 + 1) as u8)
}

/// 判定排课规则本身，供停课验证和提醒共用。
pub fn course_occurs(semester: &Semester, course: &Course, date: CalendarDate) -> bool {
    u32::from(course.day) == date.naive().weekday().number_from_monday()
        && week_number(semester, date).is_some_and(|week| course.weeks.contains(&week))
}

#[derive(PartialEq, Eq, Hash)]
pub struct CourseFingerprint {
    name: String,
    day: u8,
    start_section: u8,
    end_section: u8,
    weeks: Vec<u8>,
}

pub fn fingerprint(course: &Course) -> CourseFingerprint {
    let mut weeks = course.weeks.clone();
    weeks.sort_unstable();
    weeks.dedup();
    CourseFingerprint {
        name: course.name.trim().to_owned(),
        day: course.day,
        start_section: course.start_section,
        end_section: course.end_section,
        weeks,
    }
}

pub fn color_for_name(name: &str) -> CourseColor {
    const COLORS: [CourseColor; 6] = [
        CourseColor::Blue,
        CourseColor::Pink,
        CourseColor::Green,
        CourseColor::Orange,
        CourseColor::Purple,
        CourseColor::Teal,
    ];
    let hash = name
        .trim()
        .bytes()
        .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
            (hash ^ u64::from(byte)).wrapping_mul(0x100_0000_01b3)
        });
    COLORS[(hash % COLORS.len() as u64) as usize]
}

pub struct UpcomingCourses<'a> {
    pub start_at: i64,
    pub courses: Vec<&'a Course>,
}

pub fn next_courses<'a, Tz: TimeZone>(
    file: &'a ScheduleFile,
    now: &DateTime<Tz>,
    earliest_start: i64,
    mut on_unmapped_time: impl FnMut(CalendarDate, &'static str),
) -> Option<UpcomingCourses<'a>> {
    let semester = file.semester.as_ref()?;
    if file.courses.is_empty() {
        return None;
    }
    let today = CalendarDate::new(now.date_naive())?;
    let first_date = today.max(semester.start_date);
    week_number(semester, first_date)?;
    let zone = now.timezone();
    let cancelled: HashSet<_> = file
        .cancellations
        .iter()
        .map(|entry| (entry.course_id.as_str(), entry.date))
        .collect();
    let mut by_day: [Vec<_>; 7] = std::array::from_fn(|_| Vec::new());
    for course in &file.courses {
        by_day[usize::from(course.day - 1)].push(course);
    }

    let mut date = first_date;
    while week_number(semester, date).is_some() {
        let day_courses = &by_day[date.naive().weekday().num_days_from_monday() as usize];
        let mut by_start: [Vec<_>; 5] = std::array::from_fn(|_| Vec::new());
        for &course in day_courses {
            if course_occurs(semester, course, date)
                && !cancelled.contains(&(course.id.as_str(), date))
            {
                by_start[usize::from(course.start_section - 1)].push(course);
            }
        }
        let mut next: Option<UpcomingCourses<'_>> = None;
        for (section, mut courses) in SECTION_TIMES.iter().zip(by_start) {
            if courses.is_empty() {
                continue;
            }
            let time = NaiveTime::parse_from_str(section.start, "%H:%M").expect("固定节次时间");
            let Some(start) = zone
                .from_local_datetime(&date.naive().and_time(time))
                .earliest()
            else {
                on_unmapped_time(date, section.start);
                continue;
            };
            let start_at = start.timestamp_millis();
            if start_at < earliest_start
                || next.as_ref().is_some_and(|next| start_at > next.start_at)
            {
                continue;
            }
            if let Some(next) = next.as_mut().filter(|next| next.start_at == start_at) {
                next.courses.append(&mut courses);
            } else {
                next = Some(UpcomingCourses { start_at, courses });
            }
        }
        if let Some(mut next) = next {
            next.courses.sort_unstable_by(|a, b| {
                (a.start_section, a.end_section, &a.id).cmp(&(
                    b.start_section,
                    b.end_section,
                    &b.id,
                ))
            });
            return Some(next);
        }
        date = CalendarDate::new(date.naive().checked_add_days(Days::new(1))?)?;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::FixedOffset;
    use serde_json::json;

    fn date(value: &str) -> CalendarDate {
        serde_json::from_value(json!(value)).unwrap()
    }

    #[test]
    fn weeks_are_monday_based_and_bound_the_semester() {
        let semester = Semester {
            name: "秋季".into(),
            start_date: date("2026-08-31"),
            total_weeks: 20,
        };
        assert_eq!(week_number(&semester, date("2026-08-30")), None);
        assert_eq!(week_number(&semester, date("2026-08-31")), Some(1));
        assert_eq!(week_number(&semester, date("2026-11-30")), Some(14));
        assert_eq!(week_number(&semester, date("2026-12-06")), Some(14));
        assert_eq!(week_number(&semester, date("2026-12-07")), Some(15));
        assert_eq!(week_number(&semester, date("2027-01-17")), Some(20));
        assert_eq!(week_number(&semester, date("2027-01-18")), None);
        let spring = Semester {
            name: "春季".into(),
            start_date: date("2024-02-26"),
            total_weeks: 2,
        };
        assert_eq!(week_number(&spring, date("2024-02-29")), Some(1));
        assert_eq!(week_number(&spring, date("2024-03-04")), Some(2));
    }

    #[test]
    fn next_course_skips_cancelled_and_rolls_over_weekend() {
        let raw = json!({
            "version":1, "semester":{"name":"秋季","start_date":"2026-08-31","total_weeks":20},
            "courses":[
                {"id":"sunday","name":"周日课","day":7,"start_section":5,"end_section":5,"weeks":[14],"color":"blue"},
                {"id":"odd","name":"单周课","day":1,"start_section":1,"end_section":2,"weeks":[1,3,15],"color":"pink"},
                {"id":"even","name":"双周课","day":1,"start_section":1,"end_section":1,"weeks":[14,16],"color":"pink"}
            ],
            "cancellations":[{"course_id":"sunday","date":"2026-12-06"}]
        });
        let mut file = ScheduleFile::decode(&serde_json::to_vec(&raw).unwrap()).unwrap();
        let zone = FixedOffset::east_opt(8 * 3600).unwrap();
        let now = zone
            .with_ymd_and_hms(2026, 12, 6, 19, 5, 0)
            .single()
            .unwrap();
        let next = next_courses(&file, &now, now.timestamp_millis() + 1, |_, _| {
            panic!("固定时区的时间应可映射")
        })
        .unwrap();
        assert_eq!(
            next.start_at,
            zone.with_ymd_and_hms(2026, 12, 7, 8, 10, 0)
                .unwrap()
                .timestamp_millis()
        );
        let odd = next.courses[0];
        assert_eq!(odd.id, "odd");
        assert_eq!(
            SECTION_TIMES[usize::from(odd.start_section - 1)].start,
            "08:10"
        );
        assert_eq!(SECTION_TIMES[usize::from(odd.end_section - 1)].end, "12:00");
        assert!(!course_occurs(
            file.semester.as_ref().unwrap(),
            odd,
            date("2026-11-30")
        ));
        file.cancellations.clear();
        let restored = next_courses(&file, &now, now.timestamp_millis() + 1, |_, _| {}).unwrap();
        assert_eq!(restored.courses[0].id, "sunday");
        assert_eq!(restored.start_at - now.timestamp_millis(), 15 * 60 * 1000);
    }

    #[test]
    fn color_assignment_has_stable_fnv_order() {
        assert_eq!(color_for_name(" hello "), CourseColor::Orange);
        assert_eq!(color_for_name("hello"), color_for_name(" hello"));
    }
}
