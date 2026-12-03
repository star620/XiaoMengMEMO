//! 课表导入的解码、逐条校验与合并。

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::Read;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::calendar::{color_for_name, fingerprint};
use crate::model::new_id;
use crate::schedule_model::{
    check_version, CalendarError, Course, CourseInput, ErrorCode, ScheduleFile, Semester,
};

const MAX_BYTES: usize = 2 * 1024 * 1024;
const MAX_RECORDS: usize = 10_000;
const MAX_ISSUES: usize = 100;
const CSV_HEADER: [&str; 9] = [
    "课程名称",
    "教师",
    "地点",
    "星期",
    "开始节次",
    "结束节次",
    "周次",
    "颜色",
    "备注",
];

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ImportFormat {
    Csv,
    Json,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ImportSource {
    File,
    Text { format: ImportFormat, text: String },
}

#[derive(Deserialize)]
pub struct ImportRequest {
    pub source: ImportSource,
    pub semester: Option<Semester>,
    pub expected_revision: u64,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "snake_case")]
pub enum IssueSeverity {
    Error,
    Warning,
}

#[derive(Serialize, Debug)]
pub struct ImportIssue {
    pub severity: IssueSeverity,
    pub code: ErrorCode,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub field: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub index: Option<usize>,
}

#[derive(Default, Debug, Serialize)]
pub struct ImportReport {
    #[serde(flatten)]
    pub summary: ImportSummary,
    pub issues: Vec<ImportIssue>,
    pub omitted_issues: usize,
}

#[derive(Default, Clone, Copy, Debug, Serialize)]
pub struct ImportSummary {
    pub revision: u64,
    pub changed: bool,
    pub added: usize,
    pub updated: usize,
    pub skipped: usize,
    pub rejected: usize,
    pub ignored_event_count: usize,
}

impl ImportReport {
    fn issue(&mut self, position: Position, severity: IssueSeverity, error: CalendarError) {
        let (line, index) = match position {
            Position::Line(line) => (Some(line), None),
            Position::Index(index) => (None, Some(index)),
        };
        if self.issues.len() < MAX_ISSUES {
            self.issues.push(ImportIssue {
                severity,
                code: error.code,
                message: error.message,
                field: error.field,
                line,
                index,
            });
        } else {
            self.omitted_issues += 1;
        }
    }
}

#[derive(Clone, Copy)]
enum Position {
    Line(usize),
    Index(usize),
}

struct ParsedCourse {
    input: CourseInput,
    // 即使单双周过滤掉区间端点，仍须校验原端点是否越界。
    max_week: u8,
}

struct ImportRow {
    position: Position,
    course: Result<ParsedCourse, CalendarError>,
}

pub struct ParsedImport {
    semester: Option<Semester>,
    rows: Vec<ImportRow>,
    ignored_event_count: usize,
}

fn invalid_file(message: impl Into<String>) -> CalendarError {
    CalendarError::new(ErrorCode::InvalidFile, message)
}

pub fn read_import(path: &Path) -> Result<ParsedImport, CalendarError> {
    let format = match path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("csv") => ImportFormat::Csv,
        Some("json") => ImportFormat::Json,
        _ => return Err(invalid_file("请选择 CSV 或 JSON 课表文件。")),
    };
    let read_error = |error| invalid_file("无法读取所选课表文件。").with_detail(error);
    let file = File::open(path).map_err(read_error)?;
    let mut bytes = Vec::new();
    file.take((MAX_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(read_error)?;
    parse_import(format, &bytes)
}

pub fn parse_import(format: ImportFormat, bytes: &[u8]) -> Result<ParsedImport, CalendarError> {
    if bytes.len() > MAX_BYTES {
        return Err(invalid_file("课表文件不能超过 2 MiB。"));
    }
    let text =
        std::str::from_utf8(bytes).map_err(|_| invalid_file("请使用 UTF-8 编码的课表文件。"))?;
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    match format {
        ImportFormat::Csv => parse_csv(text),
        ImportFormat::Json => parse_json(text),
    }
}

fn parse_csv(text: &str) -> Result<ParsedImport, CalendarError> {
    let lines = csv_record_lines(text)?;
    let mut reader = csv::ReaderBuilder::new()
        .has_headers(false)
        .flexible(true)
        .from_reader(text.as_bytes());
    let mut records = reader.records();
    let csv_error = |error| invalid_file("CSV 记录无法读取。").with_detail(error);
    let Some(header) = records.next().transpose().map_err(csv_error)? else {
        return Err(invalid_file("CSV 缺少课程表表头。"));
    };
    if !header.iter().eq(CSV_HEADER) {
        return Err(invalid_file("CSV 表头不符合课程表的九列模板。"));
    }
    let mut rows = Vec::new();
    for (index, record) in records.enumerate() {
        let record = record.map_err(csv_error)?;
        let line = *lines
            .get(index + 1)
            .ok_or_else(|| invalid_file("CSV 记录边界无效。"))?;
        rows.push(ImportRow {
            position: Position::Line(line),
            course: csv_course(&record),
        });
    }
    Ok(ParsedImport {
        semester: None,
        rows,
        ignored_event_count: 0,
    })
}

/// csv 对引号错误较宽容，先确认字段边界并记录真正的起始行。
fn csv_record_lines(text: &str) -> Result<Vec<usize>, CalendarError> {
    #[derive(PartialEq, Eq)]
    enum Field {
        Start,
        Bare,
        Quoted,
        Closed,
    }
    let mut field = Field::Start;
    let mut bytes = text.bytes().peekable();
    let mut lines = Vec::new();
    let mut line = 1;
    let mut record_started = false;
    while let Some(byte) = bytes.next() {
        if matches!(byte, b'\r' | b'\n') {
            if byte == b'\r' && bytes.peek() == Some(&b'\n') {
                bytes.next();
            }
            line += 1;
            if field != Field::Quoted {
                record_started = false;
                field = Field::Start;
            }
            continue;
        }
        if !record_started {
            if lines.len() == MAX_RECORDS + 1 {
                return Err(invalid_file("课表最多支持 10,000 条记录。"));
            }
            lines.push(line);
            record_started = true;
        }
        field = match (field, byte) {
            (Field::Start, b'"') => Field::Quoted,
            (Field::Quoted, b'"') if bytes.peek() == Some(&b'"') => {
                bytes.next();
                Field::Quoted
            }
            (Field::Quoted, b'"') => Field::Closed,
            (Field::Quoted, _) => Field::Quoted,
            (_, b',') => Field::Start,
            (Field::Closed, _) | (Field::Bare, b'"') => {
                return Err(invalid_file(format!("CSV 第 {line} 行的引号位置无效。")));
            }
            _ => Field::Bare,
        };
    }
    if field == Field::Quoted {
        let start = lines.last().copied().unwrap_or(line);
        return Err(invalid_file(format!(
            "CSV 第 {start} 行开始的记录含有未闭合的引号。"
        )));
    }
    Ok(lines)
}

fn csv_course(row: &csv::StringRecord) -> Result<ParsedCourse, CalendarError> {
    if row.len() != CSV_HEADER.len() {
        return Err(CalendarError::invalid(
            "courses",
            "CSV 记录必须恰好有九列。",
        ));
    }
    let day = match row[3].trim() {
        "1" | "周一" | "星期一" => 1,
        "2" | "周二" | "星期二" => 2,
        "3" | "周三" | "星期三" => 3,
        "4" | "周四" | "星期四" => 4,
        "5" | "周五" | "星期五" => 5,
        "6" | "周六" | "星期六" => 6,
        "7" | "周日" | "星期日" | "周天" | "星期天" => 7,
        _ => {
            return Err(CalendarError::invalid(
                "day",
                "星期必须为 1–7、周一至周日或星期一至星期日。",
            ))
        }
    };
    let section = |column: usize, field| {
        unsigned(row[column].trim())
            .filter(|value| (1..=5).contains(value))
            .ok_or_else(|| CalendarError::invalid(field, "节次必须是 1–5 的整数。"))
    };
    let (weeks, max_week) = parse_weeks(&row[6])?;
    let color = match row[7].trim().to_ascii_lowercase().as_str() {
        "" => None,
        name => Some(
            serde_json::from_value(Value::String(name.to_owned())).map_err(|_| {
                CalendarError::invalid(
                    "color",
                    "课程颜色必须为 blue、pink、green、orange、purple 或 teal。",
                )
            })?,
        ),
    };
    let input = CourseInput {
        id: None,
        name: row[0].to_owned(),
        teacher: row[1].to_owned(),
        location: row[2].to_owned(),
        day,
        start_section: section(4, "start_section")?,
        end_section: section(5, "end_section")?,
        weeks,
        color,
        note: row[8].to_owned(),
    };
    Ok(ParsedCourse { input, max_week })
}

fn unsigned(text: &str) -> Option<u8> {
    if text.bytes().all(|byte| byte.is_ascii_digit()) {
        text.parse().ok()
    } else {
        None
    }
}

fn parse_weeks(text: &str) -> Result<(Vec<u8>, u8), CalendarError> {
    let invalid = || {
        CalendarError::invalid(
            "weeks",
            "周次须为有效的单周或区间，例如 1、1-16周、1-16周(单)。",
        )
    };
    let mut weeks = Vec::new();
    let mut max_week = 0;
    for part in text.split([',', '，']) {
        let part = part.trim();
        let parity = [
            ("(单)", 1),
            ("（单）", 1),
            ("(双)", 0),
            ("（双）", 0),
            ("单", 1),
            ("双", 0),
        ];
        let (part, parity) = parity
            .iter()
            .find_map(|(suffix, parity)| {
                part.strip_suffix(suffix)
                    .map(|part| (part.trim_end(), Some(*parity)))
            })
            .unwrap_or((part, None));
        let part = part.strip_suffix('周').unwrap_or(part).trim_end();
        let (start, end) = match part.split_once('-') {
            Some((start, end)) => (unsigned(start.trim()), unsigned(end.trim())),
            None if parity.is_none() => (unsigned(part), unsigned(part)),
            None => return Err(invalid()),
        };
        let (Some(start), Some(end)) = (start, end) else {
            return Err(invalid());
        };
        if start == 0 || start > end || end > 60 {
            return Err(invalid());
        }
        let previous_len = weeks.len();
        weeks.extend((start..=end).filter(|week| parity.map_or(true, |parity| week % 2 == parity)));
        if weeks.len() == previous_len {
            return Err(invalid());
        }
        max_week = max_week.max(end);
    }
    weeks.sort_unstable();
    weeks.dedup();
    Ok((weeks, max_week))
}

fn parse_json(text: &str) -> Result<ParsedImport, CalendarError> {
    let value: Value = serde_json::from_str(text).map_err(|error| {
        invalid_file(format!(
            "JSON 格式无效（第 {} 行，第 {} 列）。",
            error.line(),
            error.column()
        ))
    })?;
    check_version(&value, ErrorCode::InvalidFile)?;
    let courses = value
        .get("courses")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid_file("JSON 的 courses 必须是数组。").with_field("courses"))?;
    if courses.len() > MAX_RECORDS {
        return Err(invalid_file("课表最多支持 10,000 条记录。"));
    }
    let ignored_event_count = match value.get("events") {
        Some(Value::Array(events)) => events.len(),
        Some(_) => return Err(invalid_file("JSON 的 events 必须是数组。").with_field("events")),
        None => 0,
    };
    let semester = match value.get("semester") {
        Some(value) if !value.is_null() => {
            let mut semester: Semester =
                serde_json::from_value(value.clone()).map_err(|error| {
                    invalid_file("JSON 的 semester 字段无效。")
                        .with_field("semester")
                        .with_detail(error)
                })?;
            semester.validate().map_err(|mut error| {
                error.code = ErrorCode::InvalidFile;
                error
            })?;
            Some(semester)
        }
        _ => None,
    };
    let rows = courses
        .iter()
        .enumerate()
        .map(|(index, course)| {
            let course = serde_json::from_value::<CourseInput>(course.clone())
                .map(|input| ParsedCourse {
                    max_week: input.weeks.iter().copied().max().unwrap_or(0),
                    input,
                })
                .map_err(|_| {
                    CalendarError::invalid("courses", "课程缺少必填字段，或字段类型、颜色无效。")
                });
            ImportRow {
                position: Position::Index(index),
                course,
            }
        })
        .collect();
    Ok(ParsedImport {
        semester,
        rows,
        ignored_event_count,
    })
}

fn select_semester(
    local: Option<&Semester>,
    request: Option<Semester>,
    file: Option<Semester>,
) -> Result<Semester, CalendarError> {
    let mut request = request;
    if let Some(semester) = &mut request {
        semester.validate()?;
    }
    let mut sources = local
        .into_iter()
        .chain(request.as_ref())
        .chain(file.as_ref());
    let semester = sources
        .next()
        .ok_or_else(CalendarError::semester_required)?;
    if sources.any(|other| {
        other.start_date != semester.start_date || other.total_weeks != semester.total_weeks
    }) {
        return Err(CalendarError::new(
            ErrorCode::SemesterMismatch,
            "导入学期的开学日期或总周数不一致，请先在设置中确认学期。",
        )
        .with_field("semester"));
    }
    Ok(semester.clone())
}

pub fn merge_import(
    candidate: &mut ScheduleFile,
    parsed: ParsedImport,
    request_semester: Option<Semester>,
) -> Result<ImportReport, CalendarError> {
    let semester = select_semester(
        candidate.semester.as_ref(),
        request_semester,
        parsed.semester,
    )?;
    let mut report = ImportReport::default();
    report.summary.ignored_event_count = parsed.ignored_event_count;
    let existing: HashMap<_, _> = candidate
        .courses
        .iter()
        .enumerate()
        .map(|(index, course)| (fingerprint(course), index))
        .collect();
    let mut ids: HashSet<_> = candidate
        .courses
        .iter()
        .map(|course| course.id.clone())
        .collect();
    let mut seen = HashMap::new();
    for row in parsed.rows {
        let course = row.course.and_then(|parsed| {
            let color = parsed.input.color;
            let default_color = color_for_name(&parsed.input.name);
            let mut course = parsed
                .input
                .into_course(String::new(), color.unwrap_or(default_color));
            if parsed.max_week > semester.total_weeks {
                return Err(CalendarError::invalid(
                    "weeks",
                    format!("周次必须落在学期的 1 到 {} 周内。", semester.total_weeks),
                ));
            }
            course.validate_rules(semester.total_weeks)?;
            Ok((course, color))
        });
        let (mut course, explicit_color) = match course {
            Ok(course) => course,
            Err(error) => {
                report.summary.rejected += 1;
                report.issue(row.position, IssueSeverity::Error, error);
                continue;
            }
        };
        let key = fingerprint(&course);
        if let Some(&index) = seen.get(&key) {
            let first: &Course = &candidate.courses[index];
            if first.teacher != course.teacher
                || first.location != course.location
                || first.note != course.note
                || explicit_color.is_some_and(|color| color != first.color)
            {
                report.issue(
                    row.position,
                    IssueSeverity::Warning,
                    CalendarError::new(
                        ErrorCode::DuplicateCourse,
                        "同一文件中的重复课程内容不同，已采用第一条有效记录。",
                    ),
                );
            }
            report.summary.skipped += 1;
            continue;
        }
        let index = if let Some(&index) = existing.get(&key) {
            let old = &mut candidate.courses[index];
            course.id.clone_from(&old.id);
            course.color = explicit_color.unwrap_or(old.color);
            if course == *old {
                report.summary.skipped += 1;
            } else {
                *old = course;
                report.summary.updated += 1;
            }
            index
        } else {
            course.id = loop {
                let id = new_id("c");
                if ids.insert(id.clone()) {
                    break id;
                }
            };
            let index = candidate.courses.len();
            candidate.courses.push(course);
            report.summary.added += 1;
            index
        };
        seen.insert(key, index);
    }
    if report.summary.added > 0 {
        candidate.semester.get_or_insert(semester);
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schedule_model::CourseColor;
    use serde_json::json;

    fn semester() -> Semester {
        serde_json::from_value(
            json!({"name":"本地学期", "start_date":"2026-08-31", "total_weeks":16}),
        )
        .unwrap()
    }

    fn csv_text(rows: &str) -> String {
        format!("\u{feff}\r\n{}\r\n{rows}", CSV_HEADER.join(","))
    }

    #[test]
    fn csv_bom_crlf_quoted_multiline_and_physical_error_positions() {
        let text = csv_text(concat!(
            "\r\n",
            "\"程序,设计\",,机房,星期一,1,2,\"1-8,10-16\",BLUE,\"第一行\r\n第二行\"\"说明\"\"\"\r\n",
            "\r\n",
            "列数错误,某教师\r\n",
            "物理,,,周天,3,3,1-16周(单),,\r\n",
        ));
        let parsed = parse_import(ImportFormat::Csv, text.as_bytes()).unwrap();
        let mut file = ScheduleFile::default();
        let report = merge_import(&mut file, parsed, Some(semester())).unwrap();
        assert_eq!((report.summary.added, report.summary.rejected), (2, 1));
        assert_eq!(report.issues[0].line, Some(7));
        assert_eq!(file.courses[0].name, "程序,设计");
        assert_eq!(file.courses[0].teacher, "");
        assert_eq!(file.courses[0].note, "第一行\r\n第二行\"说明\"");
        assert_eq!(file.courses[0].color, CourseColor::Blue);
        assert!(!file.courses[0].weeks.contains(&9));
        assert_eq!(file.courses[1].weeks, [1, 3, 5, 7, 9, 11, 13, 15]);
        assert_eq!(file.courses[1].day, 7);
    }

    #[test]
    fn csv_rejects_invalid_quotes_header_and_utf8_as_file_errors() {
        for malformed in [
            "裸\"引号,,,1,1,2,1,,",
            "\"闭合\" x,,,1,1,2,1,,",
            "课,,,1,1,2,1,,\"未闭合\n另一行,,,1,1,2,1,,",
        ] {
            assert_eq!(
                parse_import(ImportFormat::Csv, csv_text(malformed).as_bytes())
                    .err()
                    .unwrap()
                    .code,
                ErrorCode::InvalidFile
            );
        }
        for bytes in [b"wrong,header".as_slice(), &[0xff]] {
            assert_eq!(
                parse_import(ImportFormat::Csv, bytes).err().unwrap().code,
                ErrorCode::InvalidFile
            );
        }
        let too_many = csv_text(&"课程,,,1,1,1,1,,\n".repeat(10_001));
        assert!(parse_import(ImportFormat::Csv, too_many.as_bytes()).is_err());
        assert!(parse_import(ImportFormat::Json, &vec![b' '; MAX_BYTES + 1]).is_err());
    }

    #[test]
    fn weeks_handle_parity_unions_and_validate_filtered_endpoints() {
        assert_eq!(
            parse_weeks(" 1-16周（单）, 2-6双，4周, 16 ").unwrap(),
            (vec![1, 2, 3, 4, 5, 6, 7, 9, 11, 13, 15, 16], 16)
        );
        for invalid in ["", "0", "16-1", "1-61单", "1-1双", "1, ,2", "2-3-4", "1,"] {
            assert!(parse_weeks(invalid).is_err(), "{invalid:?}");
        }
        let text = csv_text("物理,,,1,1,1,2-17双,,\r\n");
        let mut file = ScheduleFile::default();
        let report = merge_import(
            &mut file,
            parse_csv(text.trim_start_matches('\u{feff}')).unwrap(),
            Some(semester()),
        )
        .unwrap();
        assert_eq!(report.summary.rejected, 1);
        assert_eq!(report.issues[0].field, Some("weeks"));
        assert!(file.semester.is_none());
    }

    #[test]
    fn json_import_keeps_local_ids_matches_semester_and_reports_bad_entries() {
        let raw = json!({
            "version": 1, "semester": {"name":"文件学期","start_date":"2026-08-31","total_weeks":16},
            "events":[{"id":"不导入"}],
            "courses": [
                {"id":"source-id", "name":" 数学 ", "teacher":"教师", "day":1, "start_section":1, "end_section":2, "weeks":[2,1,1], "color":"pink"},
                {"id":"different-id", "name":"数学", "teacher":"另一人", "day":1, "start_section":1, "end_section":2, "weeks":[1,2]},
                {"name":"数学", "day":1, "start_section":1, "end_section":2, "weeks":[3]},
                {"name":"坏条目", "day":"周一", "start_section":1, "end_section":2, "weeks":"1-16"}
            ]
        });
        let input = format!("\u{feff}{raw}");
        let parse = || parse_import(ImportFormat::Json, input.as_bytes()).unwrap();
        let mut file = ScheduleFile::default();
        let report = merge_import(&mut file, parse(), Some(semester())).unwrap();
        assert_eq!(
            (
                report.summary.added,
                report.summary.skipped,
                report.summary.rejected
            ),
            (2, 1, 1)
        );
        assert_eq!(report.summary.ignored_event_count, 1);
        assert_eq!(report.issues[0].index, Some(1));
        assert!(matches!(report.issues[0].severity, IssueSeverity::Warning));
        assert_eq!(report.issues[1].index, Some(3));
        assert_eq!(file.semester.as_ref().unwrap().name, "本地学期");
        assert!(file.events.is_empty());
        let id = file.courses[0].id.clone();
        assert_ne!(id, "source-id");

        let report = merge_import(&mut file, parse(), None).unwrap();
        assert_eq!(
            (
                report.summary.added,
                report.summary.updated,
                report.summary.skipped
            ),
            (0, 0, 3)
        );
        let mut update = raw.clone();
        update["courses"] = json!([{"name":"数学","teacher":"","day":1,"start_section":1,"end_section":2,"weeks":[1,2]}]);
        let report =
            merge_import(&mut file, parse_json(&update.to_string()).unwrap(), None).unwrap();
        assert_eq!(report.summary.updated, 1);
        assert_eq!(file.courses[0].id, id);
        assert_eq!(file.courses[0].color, CourseColor::Pink);
        assert!(file.courses[0].teacher.is_empty());

        let before = file.clone();
        let mut other_semester = semester();
        other_semester.total_weeks = 20;
        let error = merge_import(&mut file, parse(), Some(other_semester)).unwrap_err();
        assert_eq!(error.code, ErrorCode::SemesterMismatch);
        assert_eq!(file, before);
    }

    #[test]
    fn json_validates_top_level_and_caps_report_details() {
        assert_eq!(
            parse_json(r#"{"version":8,"courses":[]}"#)
                .err()
                .unwrap()
                .code,
            ErrorCode::UnsupportedVersion
        );
        for invalid in [
            r#"{"version":1}"#,
            r#"{"version":1,"courses":[],"events":null}"#,
            r#"{"version":1,"courses":[],"semester":{"name":"学期","start_date":"2026-09-01"}}"#,
        ] {
            assert_eq!(
                parse_json(invalid).err().unwrap().code,
                ErrorCode::InvalidFile
            );
        }
        let mut file = ScheduleFile::default();
        let raw = json!({"version": 1, "courses": vec![Value::Null; 103]}).to_string();
        let report = merge_import(&mut file, parse_json(&raw).unwrap(), Some(semester())).unwrap();
        assert_eq!(report.summary.rejected, 103);
        assert_eq!(report.issues.len(), 100);
        assert_eq!(report.omitted_issues, 3);
        assert!(file.semester.is_none());
    }
}
