//! 日历提醒使用独立的扫描线程及系统通知。

use std::collections::HashSet;
use std::time::{Duration, Instant};

use chrono::Local;
use tauri::{AppHandle, Manager};
use tauri_plugin_notification::NotificationExt;

use crate::log_line;
use crate::schedule_model::{CalendarDate, CalendarError};
use crate::schedule_store::{emit_change, ReminderBatch, ScheduleStore};

const POLL_INTERVAL: Duration = Duration::from_secs(25);
const ERROR_INTERVAL: Duration = Duration::from_secs(5 * 60);

pub fn spawn(app: &AppHandle) {
    let app = app.clone();
    let worker = std::thread::Builder::new()
        .name("calendar-reminders".into())
        .spawn(move || {
            let store = app.state::<ScheduleStore>();
            let mut last_error: Option<(CalendarError, Instant)> = None;
            let mut logged_times = HashSet::new();
            let mut delivered = ReminderBatch::default();
            loop {
                let mut unmapped = Vec::new();
                let result = (|| {
                    if delivered.is_empty() {
                        let batch = store.claim_reminders(Local::now, |date, time| {
                            unmapped.push((date, time))
                        })?;
                        delivered = send_batch(batch, |title, body| {
                            match app.notification().builder().title(title).body(body).show() {
                                Ok(()) => true,
                                Err(error) => {
                                    log_line(format!("发送日历系统通知失败：{error}"));
                                    false
                                }
                            }
                        });
                    }
                    if !delivered.is_empty() {
                        // 确认写入失败时保留送达结果，下一轮只重试写盘。
                        emit_change(&app, store.acknowledge_reminders(&delivered)?);
                        delivered = ReminderBatch::default();
                    }
                    Ok::<(), CalendarError>(())
                })();
                let today = CalendarDate::today();
                logged_times.retain(|(date, _)| *date >= today);
                for (date, time) in unmapped {
                    if logged_times.insert((date, time)) {
                        log_line(format!(
                            "课程提醒跳过本地不存在的时间：{} {time}",
                            date.naive()
                        ));
                    }
                }
                match result {
                    Ok(()) => last_error = None,
                    Err(error) => {
                        if last_error.as_ref().map_or(true, |(last, at)| {
                            last != &error || at.elapsed() >= ERROR_INTERVAL
                        }) {
                            log_line(format!(
                                "日历提醒扫描失败：{} {}",
                                error.message,
                                error.detail.as_deref().unwrap_or("")
                            ));
                            last_error = Some((error, Instant::now()));
                        }
                    }
                }
                std::thread::sleep(POLL_INTERVAL);
            }
        });
    if let Err(error) = worker {
        log_line(format!("启动日历提醒线程失败：{error}"));
    }
}

pub(crate) fn send_batch(
    batch: ReminderBatch,
    mut notify: impl FnMut(&str, &str) -> bool,
) -> ReminderBatch {
    ReminderBatch {
        event: batch
            .event
            .filter(|event| notify("小梦备忘录 · 日历便签提醒", &event.title)),
        courses: batch
            .courses
            .filter(|courses| notify("小梦备忘录 · 课程提醒", &courses.titles.join("\n"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schedule_store::{CourseReminders, EventReminder};

    #[test]
    fn sends_one_notice_for_courses_sharing_a_start_time() {
        let batch = ReminderBatch {
            event: Some(EventReminder {
                id: "a".into(),
                remind_at: 1,
                title: "便签一".into(),
            }),
            courses: Some(CourseReminders {
                start_at: 2,
                titles: vec!["数学".into(), "物理 · 机房".into()],
            }),
        };
        let mut notices = Vec::new();
        let delivered = send_batch(batch, |title, body| {
            notices.push((title.to_owned(), body.to_owned()));
            body != "便签一"
        });
        assert_eq!(notices.len(), 2);
        assert_eq!(notices[1].1, "数学\n物理 · 机房");
        assert!(delivered.event.is_none());
        assert_eq!(delivered.courses.unwrap().start_at, 2);
    }
}
