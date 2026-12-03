//! 日历的磁盘模型与 IPC 数据契约。

use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Datelike, Days, Local, NaiveDate, Weekday};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::Value;

use crate::calendar::{course_occurs, fingerprint, SectionTime};

pub const VERSION: u32 = 1;
pub const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct CalendarDate(NaiveDate);

impl CalendarDate {
    pub fn new(date: NaiveDate) -> Option<Self> {
        (1..=9999).contains(&date.year()).then_some(Self(date))
    }

    pub fn today() -> Self {
        Self(Local::now().date_naive())
    }

    pub fn naive(self) -> NaiveDate {
        self.0
    }
}

impl Serialize for CalendarDate {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(&self.0.format("%Y-%m-%d"))
    }
}

impl<'de> Deserialize<'de> for CalendarDate {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = String::deserialize(deserializer)?;
        let bytes = value.as_bytes();
        let valid = bytes.len() == 10
            && bytes.iter().enumerate().all(|(index, byte)| {
                if index == 4 || index == 7 {
                    *byte == b'-'
                } else {
                    byte.is_ascii_digit()
                }
            });
        if valid {
            if let Some(date) = NaiveDate::parse_from_str(&value, "%Y-%m-%d")
                .ok()
                .and_then(Self::new)
            {
                return Ok(date);
            }
        }
        Err(serde::de::Error::custom(
            "日期必须是 0001–9999 年间有效的 YYYY-MM-DD",
        ))
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Semester {
    pub name: String,
    pub start_date: CalendarDate,
    #[serde(default = "default_total_weeks")]
    pub total_weeks: u8,
}

fn default_total_weeks() -> u8 {
    20
}

impl Semester {
    pub fn validate(&mut self) -> Result<(), CalendarError> {
        trim_required(&mut self.name, "name", "学期名称不能为空。")?;
        if self.start_date.naive().weekday() != Weekday::Mon {
            return Err(CalendarError::invalid(
                "start_date",
                "开学日期必须是第 1 周的周一。",
            ));
        }
        if !(1..=60).contains(&self.total_weeks) {
            return Err(CalendarError::invalid(
                "total_weeks",
                "学期总周数必须在 1 到 60 之间。",
            ));
        }
        if self
            .start_date
            .naive()
            .checked_add_days(Days::new(u64::from(self.total_weeks) * 7 - 1))
            .and_then(CalendarDate::new)
            .is_none()
        {
            return Err(CalendarError::invalid(
                "total_weeks",
                "学期结束日期超出可表示范围。",
            ));
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CourseColor {
    Blue,
    Pink,
    Green,
    Orange,
    Purple,
    Teal,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Course {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub teacher: String,
    #[serde(default)]
    pub location: String,
    pub day: u8,
    pub start_section: u8,
    pub end_section: u8,
    pub weeks: Vec<u8>,
    pub color: CourseColor,
    #[serde(default)]
    pub note: String,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct CourseInput {
    pub id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub teacher: String,
    #[serde(default)]
    pub location: String,
    pub day: u8,
    pub start_section: u8,
    pub end_section: u8,
    pub weeks: Vec<u8>,
    pub color: Option<CourseColor>,
    #[serde(default)]
    pub note: String,
}

impl CourseInput {
    pub fn into_course(self, id: String, color: CourseColor) -> Course {
        Course {
            id,
            name: self.name,
            teacher: self.teacher,
            location: self.location,
            day: self.day,
            start_section: self.start_section,
            end_section: self.end_section,
            weeks: self.weeks,
            color,
            note: self.note,
        }
    }
}

impl Course {
    pub fn validate(&mut self, total_weeks: u8) -> Result<(), CalendarError> {
        validate_id(&self.id, "id")?;
        self.validate_rules(total_weeks)
    }

    pub fn validate_rules(&mut self, total_weeks: u8) -> Result<(), CalendarError> {
        trim_required(&mut self.name, "name", "课程名称不能为空。")?;
        if !(1..=7).contains(&self.day) {
            return Err(CalendarError::invalid("day", "星期必须在 1 到 7 之间。"));
        }
        if !(1..=5).contains(&self.start_section) {
            return Err(CalendarError::invalid(
                "start_section",
                "开始节次必须在 1 到 5 之间。",
            ));
        }
        if !(self.start_section..=5).contains(&self.end_section) {
            return Err(CalendarError::invalid(
                "end_section",
                "结束节次须在 1 到 5 之间且不早于开始节次。",
            ));
        }
        if self.weeks.is_empty()
            || self
                .weeks
                .iter()
                .any(|week| !(1..=total_weeks).contains(week))
        {
            return Err(CalendarError::invalid(
                "weeks",
                format!("请填写有效周次，范围为 1 到 {total_weeks}。"),
            ));
        }
        self.weeks.sort_unstable();
        self.weeks.dedup();
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EventColor {
    #[default]
    Yellow,
    Pink,
    Mint,
    Sky,
    Lavender,
    Rose,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CalendarEvent {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub date: Option<CalendarDate>,
    #[serde(default)]
    pub done: bool,
    #[serde(default)]
    pub color: EventColor,
    #[serde(default)]
    pub remind_at: Option<i64>,
    #[serde(default)]
    pub note: String,
}

impl CalendarEvent {
    pub fn validate(&mut self) -> Result<(), CalendarError> {
        validate_id(&self.id, "id")?;
        trim_required(&mut self.title, "title", "日历便签标题不能为空。")?;
        validate_timestamp(self.remind_at, "remind_at")?;
        if self.done {
            self.remind_at = None;
        }
        Ok(())
    }
}

#[derive(Debug, Deserialize)]
pub struct CalendarEventInput {
    pub id: Option<String>,
    pub title: String,
    #[serde(deserialize_with = "required_option")]
    pub date: Option<CalendarDate>,
    pub done: bool,
    pub color: EventColor,
    #[serde(deserialize_with = "required_option")]
    pub remind_at: Option<i64>,
    pub note: String,
}

fn required_option<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<T>, D::Error> {
    Option::deserialize(deserializer)
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct CourseCancellation {
    pub course_id: String,
    pub date: CalendarDate,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct CourseReminderState {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub last_notified_start_at: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ScheduleFile {
    pub version: u32,
    #[serde(default)]
    pub semester: Option<Semester>,
    #[serde(default)]
    pub courses: Vec<Course>,
    #[serde(default)]
    pub events: Vec<CalendarEvent>,
    #[serde(default)]
    pub cancellations: Vec<CourseCancellation>,
    #[serde(default)]
    pub course_reminders: CourseReminderState,
}

impl Default for ScheduleFile {
    fn default() -> Self {
        Self {
            version: VERSION,
            semester: None,
            courses: Vec::new(),
            events: Vec::new(),
            cancellations: Vec::new(),
            course_reminders: CourseReminderState::default(),
        }
    }
}

impl ScheduleFile {
    pub fn decode(bytes: &[u8]) -> Result<Self, CalendarError> {
        let value: Value = serde_json::from_slice(bytes).map_err(corrupt)?;
        check_version(&value, ErrorCode::CorruptData)?;
        let mut file: Self = serde_json::from_value(value).map_err(corrupt)?;
        file.validate().map_err(|error| corrupt(error.message))?;
        Ok(file)
    }

    pub fn validate(&mut self) -> Result<(), CalendarError> {
        if let Some(semester) = &mut self.semester {
            semester.validate()?;
        } else if !self.courses.is_empty() {
            return Err(CalendarError::semester_required());
        }
        let mut fingerprints = HashSet::new();
        let mut courses = HashMap::new();
        let total_weeks = self
            .semester
            .as_ref()
            .map_or(0, |semester| semester.total_weeks);
        for course in &mut self.courses {
            course.validate(total_weeks)?;
            if courses.insert(course.id.as_str(), &*course).is_some() {
                return Err(CalendarError::invalid("id", "课程 ID 重复。"));
            }
            if !fingerprints.insert(fingerprint(course)) {
                return Err(CalendarError::invalid(
                    "courses",
                    "存在上课规则相同的重复课程。",
                ));
            }
        }
        let mut events = HashSet::new();
        for event in &mut self.events {
            event.validate()?;
            if !events.insert(event.id.as_str()) {
                return Err(CalendarError::invalid("id", "日历便签 ID 重复。"));
            }
        }
        let mut cancellations = HashSet::new();
        for entry in &self.cancellations {
            let valid_course = courses
                .get(entry.course_id.as_str())
                .zip(self.semester.as_ref())
                .is_some_and(|(course, semester)| course_occurs(semester, course, entry.date));
            if !valid_course || !cancellations.insert(entry) {
                return Err(CalendarError::invalid(
                    "cancellations",
                    "停课日期不存在对应课程，或记录重复。",
                ));
            }
        }
        // 游标来自实际本地开课时间，可以早于 Unix 纪元。
        if self
            .course_reminders
            .last_notified_start_at
            .is_some_and(|at| !valid_timestamp(at))
        {
            return Err(CalendarError::invalid(
                "last_notified_start_at",
                "课程提醒时间超出可表示范围。",
            ));
        }
        Ok(())
    }
}

fn corrupt(detail: impl ToString) -> CalendarError {
    CalendarError::new(ErrorCode::CorruptData, "日历数据已损坏，无法读取。").with_detail(detail)
}

pub fn check_version(value: &Value, invalid: ErrorCode) -> Result<(), CalendarError> {
    match value.get("version").and_then(Value::as_u64) {
        Some(version) if version == u64::from(VERSION) => Ok(()),
        Some(version) if version > u64::from(VERSION) => Err(CalendarError::new(
            ErrorCode::UnsupportedVersion,
            format!("日历文件版本 {version} 高于当前支持的版本 {VERSION}。"),
        )),
        _ => Err(CalendarError::new(invalid, "日历文件缺少有效的 version。").with_field("version")),
    }
}

pub fn validate_id(id: &str, field: &'static str) -> Result<(), CalendarError> {
    if id.trim().is_empty() || id.chars().any(char::is_control) {
        return Err(CalendarError::invalid(field, "ID 不能为空或包含控制字符。"));
    }
    Ok(())
}

fn trim_required(
    value: &mut String,
    field: &'static str,
    message: &str,
) -> Result<(), CalendarError> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(CalendarError::invalid(field, message));
    }
    if trimmed.len() != value.len() {
        *value = trimmed.to_owned();
    }
    Ok(())
}

fn valid_timestamp(at: i64) -> bool {
    at.unsigned_abs() <= MAX_SAFE_INTEGER && DateTime::from_timestamp_millis(at).is_some()
}

fn validate_timestamp(at: Option<i64>, field: &'static str) -> Result<(), CalendarError> {
    if at.is_some_and(|at| at <= 0 || !valid_timestamp(at)) {
        return Err(CalendarError::invalid(
            field,
            "提醒时间必须是可表示的正整数 Unix 毫秒。",
        ));
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    InvalidInput,
    SemesterRequired,
    SemesterMismatch,
    NotFound,
    DuplicateCourse,
    Conflict,
    InvalidFile,
    StorageUnavailable,
    CorruptData,
    UnsupportedVersion,
    BackupFailed,
    WriteFailed,
    Window,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct CalendarError {
    pub code: ErrorCode,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub field: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_revision: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub related_ids: Option<Vec<String>>,
    #[serde(skip)]
    pub detail: Option<String>,
}

impl CalendarError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            field: None,
            current_revision: None,
            related_ids: None,
            detail: None,
        }
    }

    pub fn with_field(mut self, field: &'static str) -> Self {
        self.field = Some(field);
        self
    }

    pub fn with_detail(mut self, detail: impl ToString) -> Self {
        self.detail = Some(detail.to_string());
        self
    }

    pub fn with_ids(mut self, ids: Vec<String>) -> Self {
        self.related_ids = Some(ids);
        self
    }

    pub fn invalid(field: &'static str, message: impl Into<String>) -> Self {
        Self::new(ErrorCode::InvalidInput, message).with_field(field)
    }

    pub fn semester_required() -> Self {
        Self::new(ErrorCode::SemesterRequired, "请先在设置中确认学期。")
    }

    pub fn conflict(revision: u64) -> Self {
        let mut error = Self::new(ErrorCode::Conflict, "日历数据已更新，请重新读取后再保存。");
        error.current_revision = Some(revision);
        error
    }
}

#[derive(Debug, Serialize)]
pub struct CalendarSnapshot {
    pub revision: u64,
    pub today: CalendarDate,
    pub semester: Option<Semester>,
    pub courses: Vec<Course>,
    pub events: Vec<CalendarEvent>,
    pub cancellations: Vec<CourseCancellation>,
    pub section_times: [SectionTime; 5],
    pub course_reminder_enabled: bool,
}

#[derive(Debug, Serialize)]
pub struct Mutation<T> {
    pub revision: u64,
    pub changed: bool,
    pub value: T,
}

#[derive(Deserialize)]
pub struct SaveCourseRequest {
    pub course: CourseInput,
    pub expected_revision: u64,
}

#[derive(Deserialize)]
pub struct DeleteCalendarItemRequest {
    pub id: String,
    pub expected_revision: u64,
}

#[derive(Deserialize)]
pub struct SaveCalendarEventRequest {
    pub event: CalendarEventInput,
    pub expected_revision: u64,
}

#[derive(Deserialize)]
pub struct SaveSemesterRequest {
    pub semester: Semester,
    pub expected_revision: u64,
}

#[derive(Deserialize)]
pub struct SetCourseCancellationRequest {
    pub course_id: String,
    pub date: CalendarDate,
    pub cancelled: bool,
    pub expected_revision: u64,
}

#[derive(Deserialize)]
pub struct SetCourseReminderRequest {
    pub enabled: bool,
    pub expected_revision: u64,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CalendarView {
    #[default]
    Month,
    Week,
}

#[derive(Default, Deserialize)]
pub struct CalendarTarget {
    pub view: CalendarView,
    pub date: Option<CalendarDate>,
}

#[derive(Clone, Debug, Serialize)]
pub struct CalendarOpen {
    pub label: &'static str,
    pub request_id: u64,
    pub view: CalendarView,
    pub date: CalendarDate,
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ChangeReason {
    CourseSaved,
    CourseDeleted,
    EventSaved,
    EventDeleted,
    Imported,
    SemesterSaved,
    CancellationSet,
    CourseReminderChanged,
    EventReminderClaimed,
}

#[derive(Clone, Debug, Serialize)]
pub struct CalendarChanged {
    pub revision: u64,
    pub reason: ChangeReason,
    pub ids: Vec<String>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn v1_defaults_round_trip_with_legacy_ids() {
        let source = json!({
            "version": 1,
            "semester": {"name": " 秋季 ", "start_date": "2026-08-31"},
            "courses": [{
                "id": "c_01", "name": " 高等数学 ", "day": 1, "start_section": 1,
                "end_section": 2, "weeks": [3, 1, 3], "color": "teal"
            }],
            "events": [{"id": "e_01", "title": "未排期"}]
        });
        let file = ScheduleFile::decode(&serde_json::to_vec(&source).unwrap()).unwrap();
        assert_eq!(file.courses[0].weeks, [1, 3]);
        let wire = serde_json::to_value(&file).unwrap();
        assert_eq!(wire["semester"]["total_weeks"], 20);
        assert_eq!(wire["courses"][0]["id"], "c_01");
        assert_eq!(wire["courses"][0]["teacher"], "");
        assert_eq!(wire["courses"][0]["color"], "teal");
        assert_eq!(wire["events"][0]["id"], "e_01");
        assert_eq!(wire["events"][0]["date"], Value::Null);
        assert_eq!(wire["events"][0]["remind_at"], Value::Null);
        assert_eq!(wire["events"][0]["color"], "yellow");
        assert_eq!(wire["cancellations"], json!([]));
        assert_eq!(
            wire["course_reminders"]["last_notified_start_at"],
            Value::Null
        );
        assert_eq!(
            ScheduleFile::decode(&serde_json::to_vec(&wire).unwrap()).unwrap(),
            file
        );
    }

    #[test]
    fn version_and_file_validation_distinguish_future_from_corrupt() {
        let decode = |value: Value| {
            ScheduleFile::decode(&serde_json::to_vec(&value).unwrap())
                .unwrap_err()
                .code
        };
        assert_eq!(
            decode(json!({"version": 2, "courses": "unknown shape"})),
            ErrorCode::UnsupportedVersion
        );
        for invalid in [json!({}), json!({"version": 0}), json!({"version": "1"})] {
            assert_eq!(decode(invalid), ErrorCode::CorruptData);
        }
        let course = json!({"id": "c_01", "name": "数学", "day": 1, "start_section": 1,
            "end_section": 2, "weeks": [1], "color": "teal"});
        let fixture = json!({"version":1, "semester":{"name":"秋季", "start_date":"2026-08-31", "total_weeks":4},
            "courses": [course.clone()]});
        let mut invalid = fixture.clone();
        invalid["courses"][0]["color"] = json!("yellow");
        assert_eq!(decode(invalid), ErrorCode::CorruptData);
        let mut invalid = fixture.clone();
        invalid["courses"][0]["weeks"] = json!([5]);
        assert_eq!(decode(invalid), ErrorCode::CorruptData);
        let mut invalid = fixture.clone();
        invalid["courses"] = json!([course.clone(), course.clone()]);
        assert_eq!(decode(invalid.clone()), ErrorCode::CorruptData);
        invalid["courses"][1]["id"] = json!("c_02");
        assert_eq!(decode(invalid), ErrorCode::CorruptData);
        let mut invalid = fixture;
        invalid["cancellations"] = json!([{"course_id":"c_01","date":"2026-09-01"}]);
        assert_eq!(decode(invalid), ErrorCode::CorruptData);
    }

    #[test]
    fn dates_are_strict_and_event_fields_require_explicit_null() {
        for date in [
            "0000-01-01",
            "2026-2-09",
            "2026-02-29",
            "2024-02-29 ",
            "10000-01-01",
        ] {
            assert!(serde_json::from_value::<CalendarDate>(json!(date)).is_err());
        }
        for date in ["0001-01-01", "2024-02-29", "9999-12-31"] {
            let parsed = serde_json::from_value::<CalendarDate>(json!(date)).unwrap();
            assert_eq!(serde_json::to_value(parsed).unwrap(), date);
        }
        let input = json!({"title":"便签", "date":null, "done":false, "color":"yellow", "remind_at":null, "note":""});
        assert!(serde_json::from_value::<CalendarEventInput>(input.clone()).is_ok());
        for field in ["date", "remind_at"] {
            let mut missing = input.clone();
            missing.as_object_mut().unwrap().remove(field);
            assert!(serde_json::from_value::<CalendarEventInput>(missing).is_err());
        }
        let mut semester: Semester =
            serde_json::from_value(json!({"name":"秋季", "start_date":"2026-09-01"})).unwrap();
        assert_eq!(semester.validate().unwrap_err().field, Some("start_date"));
        let mut semester: Semester =
            serde_json::from_value(json!({"name":"超界", "start_date":"9999-12-27"})).unwrap();
        assert_eq!(semester.validate().unwrap_err().field, Some("total_weeks"));
    }
}
