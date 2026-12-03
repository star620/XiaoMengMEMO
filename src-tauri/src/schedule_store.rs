//! 独立的日历仓库。一个事务锁保护修订号、候选数据和文件提交。

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use chrono::{DateTime, TimeZone};

use crate::calendar::{color_for_name, course_occurs, fingerprint, next_courses, SECTION_TIMES};
use crate::model::{new_id, now_ms};
use crate::schedule_import::{merge_import, ImportReport, ParsedImport};
use crate::schedule_model::*;
use crate::store::write_atomic;
use crate::{log_line, EVENT_CALENDAR_CHANGED};
use tauri::{AppHandle, Emitter};

const PRIMARY: &str = "schedule.json";
const BACKUP: &str = "schedule.bak.json";
const IMPORT_BACKUP_PREFIX: &str = "schedule-import-";
const IMPORT_BACKUP_LIMIT: usize = 20;
const COURSE_LEAD_MS: i64 = 15 * 60 * 1000;
const COURSE_GRACE_MS: i64 = 30 * 60 * 1000;

pub struct ScheduleStore {
    dir: Option<PathBuf>,
    state: Mutex<Option<ScheduleState>>,
}

struct ScheduleState {
    file: ScheduleFile,
    revision: u64,
    // 原样保留最近一次已提交的字节，供下一次写入备份。
    bytes: Option<Vec<u8>>,
}

#[derive(Debug)]
pub struct Commit<T> {
    pub value: T,
    pub change: Option<CalendarChanged>,
}

pub fn emit_change(app: &AppHandle, change: Option<CalendarChanged>) {
    if let Some(change) = change {
        if let Err(error) = app.emit(EVENT_CALENDAR_CHANGED, change) {
            log_line(format!("派发日历数据更新失败：{error}"));
        }
    }
}

#[derive(Debug, Default)]
pub struct ReminderBatch {
    pub event: Option<EventReminder>,
    pub courses: Option<CourseReminders>,
}

impl ReminderBatch {
    pub fn is_empty(&self) -> bool {
        self.event.is_none() && self.courses.is_none()
    }
}

#[derive(Debug)]
pub struct EventReminder {
    pub id: String,
    pub remind_at: i64,
    pub title: String,
}

#[derive(Debug)]
pub struct CourseReminders {
    pub start_at: i64,
    pub titles: Vec<String>,
}

impl ScheduleStore {
    pub fn from_appdata() -> Self {
        let dir = std::env::var_os("APPDATA")
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .map(|path| path.join("XiaoMengMemo"));
        Self {
            dir,
            state: Mutex::new(None),
        }
    }

    fn directory(&self) -> Result<&Path, CalendarError> {
        self.dir.as_deref().ok_or_else(|| {
            CalendarError::new(
                ErrorCode::StorageUnavailable,
                "找不到可用的 APPDATA 路径，无法打开日历数据。",
            )
        })
    }

    fn with_state<T>(
        &self,
        action: impl FnOnce(&mut ScheduleState) -> Result<T, CalendarError>,
    ) -> Result<T, CalendarError> {
        let mut slot = self.state.lock().map_err(|_| {
            CalendarError::new(
                ErrorCode::StorageUnavailable,
                "日历仓库暂不可用，请重新启动应用。",
            )
        })?;
        if slot.is_none() {
            *slot = Some(load(self.directory()?)?);
        }
        action(slot.as_mut().expect("日历仓库已初始化"))
    }

    pub fn snapshot(&self) -> Result<CalendarSnapshot, CalendarError> {
        self.with_state(|state| {
            let mut courses = state.file.courses.clone();
            courses.sort_unstable_by(|a, b| {
                (a.start_section, a.end_section, &a.id).cmp(&(
                    b.start_section,
                    b.end_section,
                    &b.id,
                ))
            });
            let mut events = state.file.events.clone();
            events.sort_unstable_by(|a, b| (a.done, &a.id).cmp(&(b.done, &b.id)));
            Ok(CalendarSnapshot {
                revision: state.revision,
                today: CalendarDate::today(),
                semester: state.file.semester.clone(),
                courses,
                events,
                cancellations: state.file.cancellations.clone(),
                section_times: SECTION_TIMES,
                course_reminder_enabled: state.file.course_reminders.enabled,
            })
        })
    }

    fn edit<T>(
        &self,
        expected_revision: u64,
        reason: ChangeReason,
        apply: impl FnOnce(&mut ScheduleFile) -> Result<(T, Vec<String>), CalendarError>,
    ) -> Result<Commit<Mutation<T>>, CalendarError> {
        self.with_state(|state| {
            if expected_revision != state.revision {
                return Err(CalendarError::conflict(state.revision));
            }
            let mut candidate = state.file.clone();
            let (value, ids) = apply(&mut candidate)?;
            let change = self.persist(state, candidate, reason, ids)?;
            Ok(Commit {
                value: Mutation {
                    revision: state.revision,
                    changed: change.is_some(),
                    value,
                },
                change,
            })
        })
    }

    fn persist(
        &self,
        state: &mut ScheduleState,
        mut candidate: ScheduleFile,
        reason: ChangeReason,
        ids: Vec<String>,
    ) -> Result<Option<CalendarChanged>, CalendarError> {
        if candidate == state.file {
            return Ok(None);
        }
        candidate.validate()?;
        let dir = self.directory()?;
        let is_import = matches!(reason, ChangeReason::Imported);
        let visible = !matches!(reason, ChangeReason::EventReminderClaimed) || !ids.is_empty();
        let revision = if visible {
            state
                .revision
                .checked_add(1)
                .filter(|value| *value <= MAX_SAFE_INTEGER)
                .ok_or_else(|| {
                    CalendarError::new(ErrorCode::WriteFailed, "日历修订号已用尽，请重新启动应用。")
                })?
        } else {
            state.revision
        };
        let bytes = encode(&candidate)?;
        if let Some(previous) = &state.bytes {
            backup(&dir.join(BACKUP), previous)?;
        }
        if is_import {
            let archive = dir
                .join("backups")
                .join(timestamped_name(IMPORT_BACKUP_PREFIX));
            if let Some(previous) = &state.bytes {
                backup(&archive, previous)?;
            } else {
                backup(&archive, &encode(&state.file)?)?;
            }
        }
        save_primary(dir, &bytes)?;
        state.file = candidate;
        state.bytes = Some(bytes);
        state.revision = revision;
        if is_import {
            prune_import_backups(dir);
        }
        Ok(visible.then_some(CalendarChanged {
            revision,
            reason,
            ids,
        }))
    }

    pub fn save_course(
        &self,
        request: SaveCourseRequest,
    ) -> Result<Commit<Mutation<Course>>, CalendarError> {
        self.edit(
            request.expected_revision,
            ChangeReason::CourseSaved,
            |file| {
                let mut input = request.course;
                let semester = file
                    .semester
                    .as_ref()
                    .ok_or_else(CalendarError::semester_required)?;
                let index = input
                    .id
                    .take()
                    .map(|id| {
                        validate_id(&id, "id")?;
                        file.courses
                            .iter()
                            .position(|course| course.id == id)
                            .ok_or_else(|| not_found("id", "课程"))
                    })
                    .transpose()?;
                let old = index.map(|index| &file.courses[index]);
                let id = old.map(|course| course.id.clone()).unwrap_or_else(|| {
                    unique_id("c", |id| file.courses.iter().any(|course| course.id == id))
                });
                let color = input
                    .color
                    .or_else(|| old.map(|course| course.color))
                    .unwrap_or_else(|| color_for_name(&input.name));
                let mut course = input.into_course(id, color);
                course.validate(semester.total_weeks)?;
                let key = fingerprint(&course);
                if let Some(other) = file
                    .courses
                    .iter()
                    .find(|other| other.id != course.id && fingerprint(other) == key)
                {
                    return Err(CalendarError::new(
                        ErrorCode::DuplicateCourse,
                        "已存在上课规则相同的课程。",
                    )
                    .with_field("name")
                    .with_ids(vec![other.id.clone()]));
                }
                if let Some(index) = index {
                    file.courses[index] = course.clone();
                } else {
                    file.courses.push(course.clone());
                }
                prune_cancellations(file);
                let ids = vec![course.id.clone()];
                Ok((course, ids))
            },
        )
    }

    pub fn delete_course(
        &self,
        request: DeleteCalendarItemRequest,
    ) -> Result<Commit<Mutation<bool>>, CalendarError> {
        self.edit(
            request.expected_revision,
            ChangeReason::CourseDeleted,
            |file| {
                validate_id(&request.id, "id")?;
                let before = file.courses.len();
                file.courses.retain(|course| course.id != request.id);
                file.cancellations
                    .retain(|entry| entry.course_id != request.id);
                Ok((file.courses.len() != before, vec![request.id]))
            },
        )
    }

    pub fn import(
        &self,
        expected_revision: u64,
        parsed: ParsedImport,
        semester: Option<Semester>,
    ) -> Result<Commit<ImportReport>, CalendarError> {
        let commit = self.edit(expected_revision, ChangeReason::Imported, |file| {
            Ok((merge_import(file, parsed, semester)?, Vec::new()))
        })?;
        let mut report = commit.value.value;
        report.summary.revision = commit.value.revision;
        report.summary.changed = commit.value.changed;
        Ok(Commit {
            value: report,
            change: commit.change,
        })
    }

    pub fn save_event(
        &self,
        request: SaveCalendarEventRequest,
    ) -> Result<Commit<Mutation<CalendarEvent>>, CalendarError> {
        self.edit(
            request.expected_revision,
            ChangeReason::EventSaved,
            |file| {
                let input = request.event;
                let index = input
                    .id
                    .as_ref()
                    .map(|id| {
                        validate_id(id, "id")?;
                        file.events
                            .iter()
                            .position(|event| &event.id == id)
                            .ok_or_else(|| not_found("id", "日历便签"))
                    })
                    .transpose()?;
                let mut event = CalendarEvent {
                    id: input.id.unwrap_or_else(|| {
                        unique_id("e", |id| file.events.iter().any(|event| event.id == id))
                    }),
                    title: input.title,
                    date: input.date,
                    done: input.done,
                    color: input.color,
                    remind_at: input.remind_at,
                    note: input.note,
                };
                event.validate()?;
                if let Some(index) = index {
                    file.events[index] = event.clone();
                } else {
                    file.events.push(event.clone());
                }
                let ids = vec![event.id.clone()];
                Ok((event, ids))
            },
        )
    }

    pub fn delete_event(
        &self,
        request: DeleteCalendarItemRequest,
        expected_event: Option<&CalendarEvent>,
    ) -> Result<Commit<Mutation<bool>>, CalendarError> {
        self.edit(
            request.expected_revision,
            ChangeReason::EventDeleted,
            |file| {
                validate_id(&request.id, "id")?;
                if let Some(expected) = expected_event {
                    let current = file.events.iter().find(|event| event.id == request.id);
                    if current != Some(expected) {
                        return Err(CalendarError::new(
                            ErrorCode::Conflict,
                            "源日历便签已修改，原件已保留。",
                        ));
                    }
                    // 移动会把日历字段转换为普通便签，单独保留完整日历原件。
                    let archive = self
                        .directory()?
                        .join("backups")
                        .join(timestamped_name("schedule-before-move-"));
                    backup(&archive, &encode(file)?)?;
                }
                let before = file.events.len();
                file.events.retain(|event| event.id != request.id);
                Ok((file.events.len() != before, vec![request.id]))
            },
        )
    }

    pub fn save_semester(
        &self,
        request: SaveSemesterRequest,
    ) -> Result<Commit<Mutation<Semester>>, CalendarError> {
        self.edit(
            request.expected_revision,
            ChangeReason::SemesterSaved,
            |file| {
                let mut semester = request.semester;
                semester.validate()?;
                let outside: Vec<_> = file
                    .courses
                    .iter()
                    .filter(|course| course.weeks.iter().any(|week| *week > semester.total_weeks))
                    .map(|course| course.id.clone())
                    .collect();
                if !outside.is_empty() {
                    return Err(CalendarError::invalid(
                        "total_weeks",
                        "有课程超出新的学期周数，请先调整这些课程。",
                    )
                    .with_ids(outside));
                }
                file.semester = Some(semester.clone());
                prune_cancellations(file);
                Ok((semester, Vec::new()))
            },
        )
    }

    pub fn set_cancellation(
        &self,
        request: SetCourseCancellationRequest,
    ) -> Result<Commit<Mutation<bool>>, CalendarError> {
        self.edit(
            request.expected_revision,
            ChangeReason::CancellationSet,
            |file| {
                validate_id(&request.course_id, "course_id")?;
                let course = file
                    .courses
                    .iter()
                    .find(|course| course.id == request.course_id)
                    .ok_or_else(|| not_found("course_id", "课程"))?;
                if !file
                    .semester
                    .as_ref()
                    .is_some_and(|semester| course_occurs(semester, course, request.date))
                {
                    return Err(CalendarError::invalid("date", "该日期原本没有这堂课。"));
                }
                let entry = CourseCancellation {
                    course_id: request.course_id,
                    date: request.date,
                };
                let ids = vec![entry.course_id.clone()];
                if request.cancelled {
                    if !file.cancellations.contains(&entry) {
                        file.cancellations.push(entry);
                    }
                } else {
                    file.cancellations.retain(|existing| *existing != entry);
                }
                Ok((request.cancelled, ids))
            },
        )
    }

    pub fn set_course_reminder(
        &self,
        request: SetCourseReminderRequest,
    ) -> Result<Commit<Mutation<bool>>, CalendarError> {
        self.edit(
            request.expected_revision,
            ChangeReason::CourseReminderChanged,
            |file| {
                file.course_reminders.enabled = request.enabled;
                Ok((request.enabled, Vec::new()))
            },
        )
    }

    /// 领取仅返回通知身份，由唯一的扫描线程发送后确认。
    pub fn claim_reminders<Tz: TimeZone>(
        &self,
        now: impl FnOnce() -> DateTime<Tz>,
        on_unmapped_time: impl FnMut(CalendarDate, &'static str),
    ) -> Result<ReminderBatch, CalendarError> {
        self.with_state(|state| {
            let now = now();
            let now_ms = now.timestamp_millis();
            // 每轮只派发最早的一条日历便签，避免唤醒时集中喷出积压通知。
            let event = state
                .file
                .events
                .iter()
                .filter(|event| !event.done)
                .filter_map(|event| Some((event.remind_at?, event)))
                .filter(|(at, _)| *at <= now_ms)
                .min_by_key(|(at, event)| (*at, event.id.as_str()))
                .map(|(remind_at, event)| EventReminder {
                    id: event.id.clone(),
                    remind_at,
                    title: event.title.clone(),
                });
            let courses = if state.file.course_reminders.enabled {
                let cutoff = now_ms - COURSE_GRACE_MS;
                let earliest = state
                    .file
                    .course_reminders
                    .last_notified_start_at
                    .map_or(cutoff, |at| cutoff.max(at.saturating_add(1)));
                next_courses(&state.file, &now, earliest, on_unmapped_time)
                    .filter(|next| next.start_at - now_ms <= COURSE_LEAD_MS)
                    .map(|next| CourseReminders {
                        start_at: next.start_at,
                        titles: next
                            .courses
                            .iter()
                            .map(|course| {
                                if course.location.trim().is_empty() {
                                    course.name.clone()
                                } else {
                                    format!("{} · {}", course.name, course.location)
                                }
                            })
                            .collect(),
                    })
            } else {
                None
            };
            Ok(ReminderBatch { event, courses })
        })
    }

    pub fn acknowledge_reminders(
        &self,
        delivered: &ReminderBatch,
    ) -> Result<Option<CalendarChanged>, CalendarError> {
        self.with_state(|state| {
            let mut candidate = state.file.clone();
            let mut ids = Vec::new();
            if let Some(sent) = &delivered.event {
                if let Some(event) = candidate.events.iter_mut().find(|event| {
                    event.id == sent.id && !event.done && event.remind_at == Some(sent.remind_at)
                }) {
                    event.remind_at = None;
                    ids.push(event.id.clone());
                }
            }
            if let Some(sent) = &delivered.courses {
                let last = &mut candidate.course_reminders.last_notified_start_at;
                *last = Some(last.map_or(sent.start_at, |at| at.max(sent.start_at)));
            }
            self.persist(state, candidate, ChangeReason::EventReminderClaimed, ids)
        })
    }
}

fn not_found(field: &'static str, name: &str) -> CalendarError {
    CalendarError::new(ErrorCode::NotFound, format!("{name}不存在，可能已被删除。"))
        .with_field(field)
}

fn unique_id(prefix: &str, exists: impl Fn(&str) -> bool) -> String {
    loop {
        let id = new_id(prefix);
        if !exists(&id) {
            return id;
        }
    }
}

fn prune_cancellations(file: &mut ScheduleFile) {
    use std::collections::HashMap;

    let courses: HashMap<_, _> = file
        .courses
        .iter()
        .map(|course| (course.id.as_str(), course))
        .collect();
    file.cancellations.retain(|entry| {
        file.semester
            .as_ref()
            .zip(courses.get(entry.course_id.as_str()))
            .is_some_and(|(semester, course)| course_occurs(semester, course, entry.date))
    });
}

fn load(dir: &Path) -> Result<ScheduleState, CalendarError> {
    fs::create_dir_all(dir).map_err(|error| storage_error(dir, error))?;
    let path = dir.join(PRIMARY);
    let (damaged, problem) =
        match read_optional(&path).map_err(|error| storage_error(&path, error))? {
            Some(bytes) => match ScheduleFile::decode(&bytes) {
                Ok(file) => return Ok(loaded(file, Some(bytes))),
                Err(error) if error.code == ErrorCode::UnsupportedVersion => return Err(error),
                Err(error) => (Some(bytes), Some(error)),
            },
            None => (None, None),
        };

    let mut invalid_backup = None;
    let mut restore = |backup: &Path| -> Result<Option<ScheduleState>, CalendarError> {
        let bytes = match read_optional(backup) {
            Ok(Some(bytes)) => bytes,
            Ok(None) => return Ok(None),
            Err(error) => {
                invalid_backup.get_or_insert_with(|| storage_error(backup, error));
                return Ok(None);
            }
        };
        let file = match ScheduleFile::decode(&bytes) {
            Ok(file) => file,
            Err(error) => {
                invalid_backup.get_or_insert_with(|| {
                    error.with_detail(format!("备份无法通过校验：{}", backup.display()))
                });
                return Ok(None);
            }
        };
        if let Some(damaged) = &damaged {
            self::backup(&dir.join(timestamped_name("schedule.corrupt-")), damaged)?;
        }
        save_primary(dir, &bytes)?;
        if let Some(error) = &problem {
            log_line(format!(
                "已从 {} 恢复日历数据，原文件已保留。{}",
                backup.display(),
                error.detail.as_deref().unwrap_or("")
            ));
        } else {
            log_line(format!("已从 {} 恢复缺失的日历文件。", backup.display()));
        }
        Ok(Some(loaded(file, Some(bytes))))
    };
    if let Some(state) = restore(&dir.join(BACKUP))? {
        return Ok(state);
    }
    for path in import_backups(dir).map_err(|error| storage_error(&dir.join("backups"), error))? {
        if let Some(state) = restore(&path)? {
            return Ok(state);
        }
    }
    if let Some(error) = problem.or(invalid_backup) {
        return Err(error);
    }
    Ok(loaded(ScheduleFile::default(), None))
}

fn loaded(file: ScheduleFile, bytes: Option<Vec<u8>>) -> ScheduleState {
    ScheduleState {
        file,
        revision: 0,
        bytes,
    }
}

fn read_optional(path: &Path) -> io::Result<Option<Vec<u8>>> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn timestamped_name(prefix: &str) -> String {
    format!("{prefix}{}-{}.json", now_ms(), new_id("schedule"))
}

fn import_backups(dir: &Path) -> io::Result<Vec<PathBuf>> {
    let entries = match fs::read_dir(dir.join("backups")) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    let mut backups = Vec::new();
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name();
        let timestamp = name
            .to_str()
            .and_then(|name| name.strip_prefix(IMPORT_BACKUP_PREFIX))
            .and_then(|name| name.strip_suffix(".json"))
            .and_then(|name| name.split_once('-'))
            .and_then(|(timestamp, suffix)| {
                (!suffix.is_empty())
                    .then(|| timestamp.parse::<i64>().ok())
                    .flatten()
            });
        if let Some(timestamp) = timestamp {
            if entry.file_type()?.is_file() {
                backups.push((timestamp, name, entry.path()));
            }
        }
    }
    backups.sort_unstable_by(|a, b| (&b.0, &b.1).cmp(&(&a.0, &a.1)));
    Ok(backups.into_iter().map(|(_, _, path)| path).collect())
}

fn prune_import_backups(dir: &Path) {
    match import_backups(dir) {
        Ok(backups) => {
            for backup in backups.into_iter().skip(IMPORT_BACKUP_LIMIT) {
                if let Err(error) = fs::remove_file(&backup) {
                    log_line(format!(
                        "清理课表导入备份 {} 失败：{error}",
                        backup.display()
                    ));
                }
            }
        }
        Err(error) => log_line(format!("枚举课表导入备份失败：{error}")),
    }
}

fn encode(file: &ScheduleFile) -> Result<Vec<u8>, CalendarError> {
    serde_json::to_vec_pretty(file).map_err(|error| {
        CalendarError::new(ErrorCode::WriteFailed, "无法保存日历数据。").with_detail(error)
    })
}

fn save_primary(dir: &Path, bytes: &[u8]) -> Result<(), CalendarError> {
    let path = dir.join(PRIMARY);
    write_atomic(&path, bytes).map_err(|error| {
        CalendarError::new(ErrorCode::WriteFailed, "无法写入日历数据，原数据已保留。")
            .with_detail(format!("{}：{error}", path.display()))
    })
}

fn backup(path: &Path, bytes: &[u8]) -> Result<(), CalendarError> {
    write_atomic(path, bytes).map_err(|error| {
        CalendarError::new(
            ErrorCode::BackupFailed,
            "无法备份日历数据，本次保存已中止。",
        )
        .with_detail(format!("{}：{error}", path.display()))
    })
}

fn storage_error(path: &Path, error: io::Error) -> CalendarError {
    CalendarError::new(
        ErrorCode::StorageUnavailable,
        "无法打开日历数据目录或文件。",
    )
    .with_detail(format!("{}：{error}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schedule_import::{parse_import, ImportFormat};
    use chrono::Utc;
    use serde_json::json;

    struct TempSchedule(PathBuf);

    impl TempSchedule {
        fn new() -> Self {
            let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("target")
                .join("test-tmp")
                .join(new_id("calendar"));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn store(&self) -> ScheduleStore {
            ScheduleStore {
                dir: Some(self.0.clone()),
                state: Mutex::new(None),
            }
        }

        fn path(&self, name: &str) -> PathBuf {
            self.0.join(name)
        }
    }

    impl Drop for TempSchedule {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn local_semester() -> Semester {
        serde_json::from_value(
            json!({"name":"秋季学期", "start_date":"2026-08-31", "total_weeks":20}),
        )
        .unwrap()
    }

    fn course(name: &str) -> CourseInput {
        serde_json::from_value(
            json!({"name":name, "day":1, "start_section":1, "end_section":2, "weeks":[1,14]}),
        )
        .unwrap()
    }

    fn date(value: &str) -> CalendarDate {
        serde_json::from_value(json!(value)).unwrap()
    }

    fn event(title: &str, remind_at: Option<i64>) -> CalendarEventInput {
        CalendarEventInput {
            id: None,
            title: title.into(),
            date: None,
            done: false,
            color: EventColor::Rose,
            remind_at,
            note: "".into(),
        }
    }

    fn save_event(
        store: &ScheduleStore,
        expected_revision: u64,
        event: CalendarEventInput,
    ) -> Commit<Mutation<CalendarEvent>> {
        store
            .save_event(SaveCalendarEventRequest {
                expected_revision,
                event,
            })
            .unwrap()
    }

    #[test]
    fn first_open_and_event_edits_are_isolated_and_restart_readable() {
        let temp = TempSchedule::new();
        let store = temp.store();
        fs::write(temp.path("notes.json"), b"existing notes").unwrap();
        let first = store.snapshot().unwrap();
        assert_eq!(first.revision, 0);
        assert!(first.semester.is_none());
        assert!(!temp.path(PRIMARY).exists());
        assert_eq!(
            store
                .save_course(SaveCourseRequest {
                    expected_revision: 0,
                    course: course("课")
                })
                .unwrap_err()
                .code,
            ErrorCode::SemesterRequired
        );

        let mut input = event("  未排期  ", Some(1_800_000_000_000));
        let created = save_event(&store, 0, input);
        let id = created.value.value.id;
        assert_eq!(created.value.revision, 1);
        assert_eq!(created.change.unwrap().ids, vec![id.clone()]);
        let original = fs::read(temp.path(PRIMARY)).unwrap();
        assert!(!temp.path(BACKUP).exists());
        input = event("未排期", created.value.value.remind_at);
        input.id = Some(id.clone());
        input.date = Some(date("2026-12-02"));
        assert_eq!(
            save_event(&store, 1, input).value.value.remind_at,
            Some(1_800_000_000_000)
        );
        assert_eq!(fs::read(temp.path(BACKUP)).unwrap(), original);

        input = event("未排期", Some(1_800_000_000_000));
        input.id = Some(id.clone());
        let back_to_tray = save_event(&store, 2, input);
        assert_eq!(back_to_tray.value.value.id, id);
        assert_eq!(back_to_tray.value.value.date, None);
        assert_eq!(back_to_tray.value.value.remind_at, Some(1_800_000_000_000));
        input = event("未排期", Some(1_800_000_000_000));
        input.id = Some(id.clone());
        input.done = true;
        assert_eq!(save_event(&store, 3, input).value.value.remind_at, None);
        let restarted = temp.store().snapshot().unwrap();
        assert_eq!(restarted.revision, 0);
        assert_eq!(restarted.events[0].id, id);
        assert!(restarted.events[0].done);
        assert_eq!(
            fs::read(temp.path("notes.json")).unwrap(),
            b"existing notes"
        );
    }

    #[test]
    fn deleted_event_can_be_restored_with_all_fields_through_save() {
        let temp = TempSchedule::new();
        let store = temp.store();
        let mut input = event("撤销测试", Some(1_800_000_000_000));
        input.date = Some(date("2026-12-02"));
        input.note = "保留备注".into();
        let original = save_event(&store, 0, input).value.value;
        let deleted = store
            .delete_event(
                DeleteCalendarItemRequest {
                    expected_revision: 1,
                    id: original.id.clone(),
                },
                None,
            )
            .unwrap();
        assert!(deleted.value.value);
        assert!(temp.store().snapshot().unwrap().events.is_empty());

        let restored = save_event(
            &store,
            deleted.value.revision,
            CalendarEventInput {
                id: None,
                title: original.title.clone(),
                date: original.date,
                done: original.done,
                color: original.color,
                remind_at: original.remind_at,
                note: original.note.clone(),
            },
        )
        .value
        .value;
        assert_ne!(restored.id, original.id);
        assert_eq!(
            restored,
            CalendarEvent {
                id: restored.id.clone(),
                ..original
            }
        );
        assert_eq!(temp.store().snapshot().unwrap().events, [restored]);
    }

    #[test]
    fn 移动删除不会用最新修订号删除已经改过的便签() {
        let dir = TempSchedule::new();
        let store = dir.store();
        let original = save_event(&store, 0, event("拖动开始", None)).value.value;
        let mut edited = event("另处已编辑", None);
        edited.id = Some(original.id.clone());
        let result = save_event(&store, 1, edited).value;
        let error = store
            .delete_event(
                DeleteCalendarItemRequest {
                    id: original.id.clone(),
                    expected_revision: result.revision,
                },
                Some(&original),
            )
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::Conflict);
        assert_eq!(store.snapshot().unwrap().events[0].title, "另处已编辑");
        let removed = store
            .delete_event(
                DeleteCalendarItemRequest {
                    id: original.id,
                    expected_revision: result.revision,
                },
                Some(&result.value),
            )
            .unwrap();
        assert!(removed.value.value);
    }

    #[test]
    fn stale_revision_and_noop_do_not_write_or_produce_data_changes() {
        let temp = TempSchedule::new();
        let store = temp.store();
        let created = save_event(&store, 0, event("实际写入", None));
        let before = fs::read(temp.path(PRIMARY)).unwrap();
        let stale = store
            .delete_event(
                DeleteCalendarItemRequest {
                    expected_revision: 0,
                    id: created.value.value.id,
                },
                None,
            )
            .unwrap_err();
        assert_eq!(
            (stale.code, stale.current_revision),
            (ErrorCode::Conflict, Some(1))
        );
        let missing = store
            .delete_event(
                DeleteCalendarItemRequest {
                    expected_revision: 1,
                    id: "missing".into(),
                },
                None,
            )
            .unwrap();
        assert!(!missing.value.value);
        assert!(!missing.value.changed);
        assert!(missing.change.is_none());
        assert_eq!(fs::read(temp.path(PRIMARY)).unwrap(), before);
        assert!(!temp.path(BACKUP).exists());
        let invalid_timestamp = store
            .save_event(SaveCalendarEventRequest {
                expected_revision: 1,
                event: event("时间溢出", Some(i64::MAX)),
            })
            .unwrap_err();
        assert_eq!(invalid_timestamp.field, Some("remind_at"));
    }

    #[test]
    fn course_edit_duplicate_shrink_and_cancellation_cleanup() {
        let temp = TempSchedule::new();
        let store = temp.store();
        store
            .save_semester(SaveSemesterRequest {
                expected_revision: 0,
                semester: local_semester(),
            })
            .unwrap();
        let course = store
            .save_course(SaveCourseRequest {
                expected_revision: 1,
                course: course("数学"),
            })
            .unwrap()
            .value
            .value;
        assert!(course.teacher.is_empty() && course.location.is_empty() && course.note.is_empty());
        let mut duplicate = course.clone();
        duplicate.name = " 数学 ".into();
        let mut input: CourseInput =
            serde_json::from_value(serde_json::to_value(duplicate).unwrap()).unwrap();
        input.id = None;
        let error = store
            .save_course(SaveCourseRequest {
                expected_revision: 2,
                course: input,
            })
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::DuplicateCourse);
        assert_eq!(error.related_ids, Some(vec![course.id.clone()]));

        let mut shorter = local_semester();
        shorter.total_weeks = 13;
        let error = store
            .save_semester(SaveSemesterRequest {
                expected_revision: 2,
                semester: shorter,
            })
            .unwrap_err();
        assert_eq!(error.related_ids, Some(vec![course.id.clone()]));

        let cancel = |expected_revision, date, cancelled| {
            store.set_cancellation(SetCourseCancellationRequest {
                expected_revision,
                course_id: course.id.clone(),
                date,
                cancelled,
            })
        };
        assert_eq!(
            cancel(2, date("2026-12-01"), true).unwrap_err().field,
            Some("date")
        );
        assert!(cancel(2, date("2026-11-30"), true).unwrap().value.changed);
        assert!(!cancel(3, date("2026-11-30"), true).unwrap().value.changed);
        assert!(cancel(3, date("2026-11-30"), false).unwrap().value.changed);
        assert!(cancel(4, date("2026-11-30"), true).unwrap().value.changed);
        assert!(
            store
                .delete_course(DeleteCalendarItemRequest {
                    expected_revision: 5,
                    id: course.id
                })
                .unwrap()
                .value
                .value
        );
        assert!(store.snapshot().unwrap().cancellations.is_empty());
    }

    #[test]
    fn import_archives_previous_bytes_respects_revision_and_prunes_backups() {
        let temp = TempSchedule::new();
        let store = temp.store();
        let first_import = br#"{"version":1,"courses":[{"name":"Math","day":1,"start_section":1,"end_section":2,"weeks":[1]}]}"#;
        let parsed = || parse_import(ImportFormat::Json, first_import).unwrap();
        // 模拟文件解析完成后，另一个窗口先提交。
        let waiting = parsed();
        save_event(&store, 0, event("另一窗口写入", None));
        assert_eq!(
            store
                .import(0, waiting, Some(local_semester()))
                .unwrap_err()
                .code,
            ErrorCode::Conflict
        );
        let before = fs::read(temp.path(PRIMARY)).unwrap();
        fs::create_dir(temp.path("backups")).unwrap();
        for number in 1..=21 {
            fs::write(
                temp.path(&format!("backups/schedule-import-{number}-test.json")),
                &before,
            )
            .unwrap();
        }
        fs::write(temp.path("backups/unrelated.json"), b"keep").unwrap();
        let report = store.import(1, parsed(), Some(local_semester())).unwrap();
        assert_eq!(
            (report.value.summary.revision, report.value.summary.added),
            (2, 1)
        );
        assert!(report.change.is_some());
        let archives = import_backups(&temp.0).unwrap();
        assert_eq!(archives.len(), 20);
        assert_eq!(fs::read(&archives[0]).unwrap(), before);
        assert_eq!(fs::read(temp.path(BACKUP)).unwrap(), before);
        assert!(temp.path("backups/unrelated.json").exists());
        let report = store.import(2, parsed(), None).unwrap();
        assert!(!report.value.summary.changed);
        assert_eq!(report.value.summary.skipped, 1);
        assert!(report.change.is_none());
        assert_eq!(import_backups(&temp.0).unwrap(), archives);
    }

    #[test]
    fn recovery_preserves_corrupt_bytes_and_uses_newest_valid_fallback() {
        let temp = TempSchedule::new();
        fs::create_dir(temp.path("backups")).unwrap();
        fs::write(temp.path(BACKUP), b"bad backup").unwrap();
        fs::write(
            temp.path("backups/schedule-import-10-older.json"),
            br#"{"version":1}"#,
        )
        .unwrap();
        fs::write(
            temp.path("backups/schedule-import-99-bad.json"),
            b"not json",
        )
        .unwrap();
        let valid = br#"{"version":1,"events":[{"id":"newest","title":"legacy"}]}"#;
        fs::write(temp.path("backups/schedule-import-20-newer.json"), valid).unwrap();
        fs::write(temp.path(PRIMARY), b"original broken").unwrap();
        assert_eq!(temp.store().snapshot().unwrap().events[0].id, "newest");
        assert_eq!(fs::read(temp.path(PRIMARY)).unwrap(), valid);
        let copies: Vec<_> = fs::read_dir(&temp.0)
            .unwrap()
            .flatten()
            .filter(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with("schedule.corrupt-")
            })
            .collect();
        assert_eq!(copies.len(), 1);
        assert_eq!(fs::read(copies[0].path()).unwrap(), b"original broken");
        fs::remove_file(temp.path(PRIMARY)).unwrap();
        fs::write(temp.path(BACKUP), br#"{"version":1}"#).unwrap();
        assert!(temp.store().snapshot().unwrap().events.is_empty());
        assert_eq!(fs::read(temp.path(PRIMARY)).unwrap(), br#"{"version":1}"#);
    }

    #[test]
    fn invalid_files_are_preserved_and_loading_can_retry() {
        let temp = TempSchedule::new();
        let store = temp.store();
        let future = br#"{"version":999,"courses":false}"#;
        fs::write(temp.path(PRIMARY), future).unwrap();
        fs::write(temp.path(BACKUP), br#"{"version":1}"#).unwrap();
        assert_eq!(
            store.snapshot().unwrap_err().code,
            ErrorCode::UnsupportedVersion
        );
        assert_eq!(fs::read(temp.path(PRIMARY)).unwrap(), future);
        fs::write(temp.path(PRIMARY), b"broken").unwrap();
        fs::write(temp.path(BACKUP), b"also broken").unwrap();
        assert_eq!(store.snapshot().unwrap_err().code, ErrorCode::CorruptData);
        assert_eq!(fs::read(temp.path(PRIMARY)).unwrap(), b"broken");
        fs::write(temp.path(PRIMARY), br#"{"version":1}"#).unwrap();
        assert_eq!(store.snapshot().unwrap().revision, 0);
    }

    #[test]
    fn backup_and_primary_write_failures_preserve_committed_state() {
        let temp = TempSchedule::new();
        let store = temp.store();
        save_event(&store, 0, event("原便签", None));
        let before = fs::read(temp.path(PRIMARY)).unwrap();
        for (temp_name, code) in [
            ("schedule.bak.json.tmp", ErrorCode::BackupFailed),
            ("schedule.json.tmp", ErrorCode::WriteFailed),
        ] {
            fs::create_dir(temp.path(temp_name)).unwrap();
            let result = store.save_event(SaveCalendarEventRequest {
                expected_revision: 1,
                event: event("写入失败", None),
            });
            assert_eq!(result.unwrap_err().code, code);
            let snapshot = store.snapshot().unwrap();
            assert_eq!((snapshot.revision, snapshot.events.len()), (1, 1));
            assert_eq!(fs::read(temp.path(PRIMARY)).unwrap(), before);
            fs::remove_dir(temp.path(temp_name)).unwrap();
        }
        assert_eq!(
            save_event(&store, 1, event("重试成功", None))
                .value
                .revision,
            2
        );
    }

    #[test]
    fn course_reminder_defaults_off_and_round_trips_without_cancelled_courses() {
        let temp = TempSchedule::new();
        let store = temp.store();
        let raw = json!({
            "version":1, "semester":local_semester(),
            "courses":[
                {"id":"a","name":"数学","day":1,"start_section":1,"end_section":1,"weeks":[14],"color":"blue"},
                {"id":"b","name":"物理","day":1,"start_section":1,"end_section":2,"weeks":[14],"color":"green"},
                {"id":"c","name":"已停课","day":1,"start_section":1,"end_section":3,"weeks":[14],"color":"pink"}
            ],
            "cancellations":[{"course_id":"c","date":"2026-11-30"}]
        });
        fs::write(temp.path(PRIMARY), serde_json::to_vec(&raw).unwrap()).unwrap();
        let at = Utc.with_ymd_and_hms(2026, 11, 30, 7, 55, 0).unwrap();
        let course_on = |expected_revision, enabled| SetCourseReminderRequest {
            expected_revision,
            enabled,
        };
        assert!(!store.snapshot().unwrap().course_reminder_enabled);
        assert!(store.claim_reminders(|| at, |_, _| {}).unwrap().is_empty());
        store.set_course_reminder(course_on(0, true)).unwrap();
        assert!(store.snapshot().unwrap().course_reminder_enabled);
        assert!(store
            .claim_reminders(|| at - chrono::TimeDelta::milliseconds(1), |_, _| {})
            .unwrap()
            .is_empty());
        let claimed = store.claim_reminders(|| at, |_, _| {}).unwrap();
        assert_eq!(claimed.courses.unwrap().titles, ["数学", "物理"]);
        let restarted = temp.store();
        assert!(restarted.snapshot().unwrap().course_reminder_enabled);
        restarted.set_course_reminder(course_on(0, false)).unwrap();
        assert!(!temp.store().snapshot().unwrap().course_reminder_enabled);
    }

    #[test]
    fn late_course_delivery_retries_and_deduplicates_but_never_catches_up_on_another_day() {
        use crate::calendar_reminder::send_batch;
        let temp = TempSchedule::new();
        let raw = json!({
            "version":1, "semester":local_semester(),
            "courses":[{"id":"a","name":"数学","day":1,"start_section":1,"end_section":1,"weeks":[14],"color":"blue"}],
            "course_reminders":{"enabled":true}
        });
        fs::write(temp.path(PRIMARY), serde_json::to_vec(&raw).unwrap()).unwrap();
        let store = temp.store();
        let late = Utc.with_ymd_and_hms(2026, 11, 30, 8, 28, 0).unwrap();
        let next_day = Utc.with_ymd_and_hms(2026, 12, 1, 0, 0, 0).unwrap();
        assert!(store
            .claim_reminders(|| next_day, |_, _| {})
            .unwrap()
            .is_empty());
        assert!(store
            .claim_reminders(|| late + chrono::TimeDelta::minutes(13), |_, _| {})
            .unwrap()
            .is_empty());
        let first = store.claim_reminders(|| late, |_, _| {}).unwrap();
        assert_eq!(first.courses.as_ref().unwrap().titles, ["数学"]);
        assert!(send_batch(first, |_, _| false).is_empty());
        let retry = store.claim_reminders(|| late, |_, _| {}).unwrap();
        let delivered = send_batch(retry, |_, _| true);
        assert!(store.acknowledge_reminders(&delivered).unwrap().is_none());
        let restarted = temp.store();
        assert!(restarted
            .claim_reminders(|| late, |_, _| {})
            .unwrap()
            .is_empty());
    }

    #[test]
    fn event_delivery_failure_retries_same_identity_and_backlog_is_throttled() {
        use crate::calendar_reminder::send_batch;
        let temp = TempSchedule::new();
        let store = temp.store();
        let now = Utc.with_ymd_and_hms(2026, 11, 30, 8, 28, 0).unwrap();
        let at = now.timestamp_millis() - 60_000;
        let first = save_event(&store, 0, event("第一条", Some(at))).value.value;
        let second = save_event(&store, 1, event("第二条", Some(at + 1)))
            .value
            .value;
        let claimed = store.claim_reminders(|| now, |_, _| {}).unwrap();
        assert_eq!(claimed.event.as_ref().unwrap().id, first.id);
        assert!(send_batch(claimed, |_, _| false).is_empty());
        let retry = store.claim_reminders(|| now, |_, _| {}).unwrap();
        assert_eq!(retry.event.as_ref().unwrap().id, first.id);
        let delivered = send_batch(retry, |_, _| true);
        fs::create_dir(temp.path("schedule.bak.json.tmp")).unwrap();
        assert_eq!(
            store.acknowledge_reminders(&delivered).unwrap_err().code,
            ErrorCode::BackupFailed
        );
        assert_eq!(store.snapshot().unwrap().revision, 2);
        fs::remove_dir(temp.path("schedule.bak.json.tmp")).unwrap();
        let change = store.acknowledge_reminders(&delivered).unwrap().unwrap();
        assert_eq!((change.revision, change.ids), (3, vec![first.id]));
        assert!(store.acknowledge_reminders(&delivered).unwrap().is_none());
        assert_eq!(
            temp.store()
                .claim_reminders(|| now, |_, _| {})
                .unwrap()
                .event
                .unwrap()
                .id,
            second.id
        );
    }
}
