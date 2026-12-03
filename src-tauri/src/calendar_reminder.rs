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
            loop {
                let mut unmapped = Vec::new();
                let result =
                    store.claim_reminders(Local::now, |date, time| unmapped.push((date, time)));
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
                    Ok(commit) => {
                        last_error = None;
                        emit_change(&app, commit.change);
                        send_batch(commit.value, |title, body| {
                            if let Err(error) =
                                app.notification().builder().title(title).body(body).show()
                            {
                                log_line(format!("发送日历系统通知失败：{error}"));
                            }
                        });
                    }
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

fn send_batch(batch: ReminderBatch, mut notify: impl FnMut(&str, &str)) {
    for title in batch.events {
        notify("小梦备忘录 · 日历便签提醒", &title);
    }
    if !batch.courses.is_empty() {
        notify("小梦备忘录 · 15 分钟内开课", &batch.courses.join("\n"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sends_one_notice_for_courses_sharing_a_start_time() {
        let batch = ReminderBatch {
            events: vec!["便签一".into(), "便签二".into()],
            courses: vec!["数学".into(), "物理 · 机房".into()],
        };
        let mut notices = Vec::new();
        send_batch(batch, |title, body| {
            notices.push((title.to_owned(), body.to_owned()))
        });
        assert_eq!(notices.len(), 3);
        assert_eq!(notices[2].1, "数学\n物理 · 机房");
    }
}
