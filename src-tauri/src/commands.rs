//! 给前端的命令（名字与参数必须和 src/shared/api.ts 完全一致）。
//! 会创建窗口的命令用 async：Tauri 会把它放到工作线程，避免和 WebView2 抢主线程。

use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_dialog::DialogExt;

use crate::hotkey;
use crate::log_line;
use crate::model::{Note, NoteKind, Point, Settings, Snapshot, TrashItem, WindowState};
use crate::reminder;
use crate::schedule_import::{
    parse_import, read_import, ImportReport, ImportRequest, ImportSource,
};
use crate::schedule_model::{
    CalendarError, CalendarEvent, CalendarOpen, CalendarSnapshot, CalendarTarget, Course,
    DeleteCalendarItemRequest, ErrorCode, Mutation, SaveCalendarEventRequest, SaveCourseRequest,
    SaveSemesterRequest, Semester, SetCourseCancellationRequest, SetCourseReminderRequest,
};
use crate::schedule_store::{emit_change, Commit, ScheduleStore};
use crate::store::{ImportResult, NoteSeed, Store, VersionDetail, VersionMeta};
use crate::tray;
use crate::windows;

// ---------- 日历 ----------

async fn calendar_task<T: Send + 'static>(
    code: ErrorCode,
    action: impl FnOnce() -> Result<T, CalendarError> + Send + 'static,
) -> Result<T, CalendarError> {
    let result = tauri::async_runtime::spawn_blocking(action)
        .await
        .map_err(|error| CalendarError::new(code, "无法完成日历操作，请重试。").with_detail(error))
        .and_then(|result| result);
    if let Err(error) = &result {
        if let Some(detail) = &error.detail {
            log_line(format!("{} {detail}", error.message));
        }
    }
    result
}

async fn calendar_mutation<T: Send + 'static>(
    app: AppHandle,
    edit: impl FnOnce(&ScheduleStore) -> Result<Commit<Mutation<T>>, CalendarError> + Send + 'static,
) -> Result<Mutation<T>, CalendarError> {
    calendar_task(ErrorCode::StorageUnavailable, move || {
        let commit = edit(&app.state::<ScheduleStore>())?;
        emit_change(&app, commit.change);
        Ok(commit.value)
    })
    .await
}

#[tauri::command]
pub async fn get_calendar(app: AppHandle) -> Result<CalendarSnapshot, CalendarError> {
    calendar_task(ErrorCode::StorageUnavailable, move || {
        app.state::<ScheduleStore>().snapshot()
    })
    .await
}

#[tauri::command]
pub async fn save_course(
    app: AppHandle,
    request: SaveCourseRequest,
) -> Result<Mutation<Course>, CalendarError> {
    calendar_mutation(app, move |store| store.save_course(request)).await
}

#[tauri::command]
pub async fn delete_course(
    app: AppHandle,
    request: DeleteCalendarItemRequest,
) -> Result<Mutation<bool>, CalendarError> {
    calendar_mutation(app, move |store| store.delete_course(request)).await
}

#[tauri::command]
pub async fn import_schedule(
    app: AppHandle,
    request: ImportRequest,
) -> Result<Option<ImportReport>, CalendarError> {
    calendar_task(ErrorCode::StorageUnavailable, move || {
        let parsed = match request.source {
            ImportSource::File => {
                let Some(file) = app
                    .dialog()
                    .file()
                    .set_title("导入课程表")
                    .add_filter("课程表", &["csv", "json"])
                    .blocking_pick_file()
                else {
                    return Ok(None);
                };
                let path = file.into_path().map_err(|error| {
                    CalendarError::new(ErrorCode::InvalidFile, "无法打开所选课表文件。")
                        .with_detail(error)
                })?;
                read_import(&path)?
            }
            ImportSource::Text { format, text } => parse_import(format, text.as_bytes())?,
        };
        let commit = app.state::<ScheduleStore>().import(
            request.expected_revision,
            parsed,
            request.semester,
        )?;
        emit_change(&app, commit.change);
        if let Err(error) = app.emit(crate::EVENT_SCHEDULE_IMPORTED, commit.value.summary) {
            log_line(format!("派发课表导入结果失败：{error}"));
        }
        Ok(Some(commit.value))
    })
    .await
}

#[tauri::command]
pub async fn save_calendar_event(
    app: AppHandle,
    request: SaveCalendarEventRequest,
) -> Result<Mutation<CalendarEvent>, CalendarError> {
    calendar_mutation(app, move |store| store.save_event(request)).await
}

#[tauri::command]
pub async fn delete_calendar_event(
    app: AppHandle,
    request: DeleteCalendarItemRequest,
    expected_event: Option<CalendarEvent>,
) -> Result<Mutation<bool>, CalendarError> {
    calendar_mutation(app, move |store| {
        store.delete_event(request, expected_event.as_ref())
    })
    .await
}

#[tauri::command]
pub async fn open_calendar_window(
    app: AppHandle,
    target: Option<CalendarTarget>,
) -> Result<CalendarOpen, CalendarError> {
    calendar_task(ErrorCode::Window, move || {
        windows::open_calendar(&app, target)
    })
    .await
}

#[tauri::command]
pub fn get_calendar_open_target(app: AppHandle) -> Result<Option<CalendarOpen>, CalendarError> {
    windows::calendar_open_target(&app)
}

#[tauri::command]
pub async fn save_calendar_semester(
    app: AppHandle,
    request: SaveSemesterRequest,
) -> Result<Mutation<Semester>, CalendarError> {
    calendar_mutation(app, move |store| store.save_semester(request)).await
}

#[tauri::command]
pub async fn set_course_cancellation(
    app: AppHandle,
    request: SetCourseCancellationRequest,
) -> Result<Mutation<bool>, CalendarError> {
    calendar_mutation(app, move |store| store.set_cancellation(request)).await
}

#[tauri::command]
pub async fn set_course_reminder_enabled(
    app: AppHandle,
    request: SetCourseReminderRequest,
) -> Result<Mutation<bool>, CalendarError> {
    calendar_mutation(app, move |store| store.set_course_reminder(request)).await
}

// ---------- 数据 ----------

#[tauri::command]
pub fn get_snapshot(app: AppHandle) -> Snapshot {
    app.state::<Store>().snapshot()
}

/// 存一张便签里的图片：data 是 base64（不带 data: 前缀），返回文件名 img_xxxx.png
#[tauri::command]
pub fn save_image(app: AppHandle, data: String) -> Result<String, String> {
    // 图片和数据文件放同一个数据目录下，跟着数据走
    let dir = app.state::<Store>().dir().join("images");
    crate::images::save_in(&dir, &data)
}

#[tauri::command]
pub fn save_note(app: AppHandle, note: Note, base: Option<Note>) -> Result<Note, String> {
    app.state::<Store>().save_note(&app, note, base)
}

#[tauri::command]
pub fn acknowledge_draft_flush(window: WebviewWindow, token: u64, error: Option<String>) {
    window
        .state::<crate::drafts::Drafts>()
        .acknowledge(window.label(), token, error);
}

#[tauri::command]
pub async fn delete_note(app: AppHandle, id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let label = windows::note_label(&id);
        crate::drafts::with_flushed(
            &app,
            |candidate| candidate == label,
            false,
            || {
                let store = app.state::<Store>();
                let showing = store.current_reminder().as_deref() == Some(&id);
                if store.delete_note(&app, &id)? {
                    if showing {
                        windows::hide_reminder(&app);
                    }
                    windows::destroy_note_window(&app, &id);
                }
                Ok(())
            },
        )
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn create_note(
    app: AppHandle,
    kind: NoteKind,
    at: Option<Point>,
    seed: Option<NoteSeed>,
    show: Option<bool>,
) -> Result<Note, String> {
    let store = app.state::<Store>();
    let point = at.map(|point| (point.x, point.y));
    let show = show.unwrap_or(true);
    let note = store.create_note_seeded(&app, kind, point, seed, show)?;
    if show {
        windows::open_note_window(&app, &note, true)?;
    }
    Ok(note)
}

// ---------- 回收站 ----------

#[tauri::command]
pub fn list_trash(app: AppHandle) -> Vec<TrashItem> {
    app.state::<Store>().list_trash()
}

#[tauri::command]
pub fn restore_note(app: AppHandle, id: String) -> Result<Note, String> {
    app.state::<Store>().restore_note(&app, &id)
}

#[tauri::command]
pub fn empty_trash(app: AppHandle) -> Result<usize, String> {
    // 日历和历史备份共用附件，回收站目前无法证明某张图片已经无人引用。
    app.state::<Store>().empty_trash()
}

// ---------- 窗口 ----------

#[tauri::command]
pub async fn open_note_window(app: AppHandle, id: String) -> Result<(), String> {
    let store = app.state::<Store>();
    if store.reopen_note_with(&id, |note| {
        windows::open_note_window(&app, note, true).map(|_| ())
    })? {
        store.emit_notes_changed(&app);
    }
    Ok(())
}

#[tauri::command]
pub async fn close_note_window(app: AppHandle, id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || close_saved_note(&app, &id))
        .await
        .map_err(|err| err.to_string())?
}

pub fn close_saved_note(app: &AppHandle, id: &str) -> Result<(), String> {
    let label = windows::note_label(id);
    crate::drafts::with_flushed(
        app,
        |candidate| candidate == label,
        false,
        || windows::hide_note_window(app, id),
    )
}

#[tauri::command]
pub fn finish_note_drag(
    app: AppHandle,
    window: WebviewWindow,
    item: crate::drag::DragItem,
    release: Option<crate::drag::ReleasePoint>,
) -> Result<crate::drag::DragResult, String> {
    crate::drag::finish_note_drag(&app, &window, item, release)
}

/// 把一张便签窗口放到屏幕上的指定位置（面板拖到桌面时用）。
#[tauri::command]
pub async fn place_note_window(app: AppHandle, id: String, x: f64, y: f64) -> Result<(), String> {
    let store = app.state::<Store>();
    if store.reopen_note_with(&id, |note| {
        let window = windows::open_note_window(&app, note, true)?;
        window
            .set_position(tauri::LogicalPosition::new(x, y))
            .map_err(|error| format!("移动便签窗口失败：{error}"))
    })? {
        store.emit_notes_changed(&app);
    }
    Ok(())
}

#[tauri::command]
pub fn save_window_state(app: AppHandle, id: String, state: WindowState) -> Result<(), String> {
    app.state::<Store>().save_window_state(&app, &id, state)
}

#[tauri::command]
pub fn set_pinned(app: AppHandle, id: String, pinned: bool) -> Result<(), String> {
    let store = app.state::<Store>();
    store.set_pinned(&app, &id, pinned)?;
    if let Some(window) = app.get_webview_window(&windows::note_label(&id)) {
        if let Err(err) = window.set_always_on_top(pinned) {
            log_line(format!("设置窗口置顶失败：{err}"));
        }
    }
    Ok(())
}

/// 折叠 / 展开便签：数据落库 + 立刻调整窗口高度
#[tauri::command]
pub async fn set_note_collapsed(
    app: AppHandle,
    id: String,
    collapsed: bool,
) -> Result<Note, String> {
    let store = app.state::<Store>();
    let window = app.get_webview_window(&windows::note_label(&id));
    let change = window
        .as_ref()
        .map(|window| windows::begin_size_change(window.label()));
    // 只有稳定窗口能提供展开高度；动画中连点时以 Store 中的目标尺寸为准。
    let expanded_height = window
        .as_ref()
        .filter(|_| change.as_ref().is_some_and(|change| !change.was_changing()))
        .and_then(|window| {
            let scale = window
                .scale_factor()
                .ok()
                .filter(|s| *s > 0.0)
                .unwrap_or(1.0);
            window
                .inner_size()
                .ok()
                .map(|size| size.height as f64 / scale)
        });
    let note = store.set_collapsed(&app, &id, collapsed, expanded_height)?;
    if let Some(window) = window {
        let width = note.width.unwrap_or(windows::DEFAULT_WIDTH);
        let height = note
            .height
            .unwrap_or(windows::DEFAULT_HEIGHT)
            .max(windows::MIN_HEIGHT);
        windows::apply_collapsed(&window, collapsed, width, height);
    }
    Ok(note)
}

/// 三档尺寸：数据落库 + 立刻调整窗口大小
#[tauri::command]
pub async fn set_note_size(
    app: AppHandle,
    id: String,
    width: f64,
    height: f64,
) -> Result<Note, String> {
    let store = app.state::<Store>();
    let window = app.get_webview_window(&windows::note_label(&id));
    let _change = window
        .as_ref()
        .map(|window| windows::begin_size_change(window.label()));
    let note = store.set_note_size(&app, &id, width, height)?;
    if let Some(window) = window {
        let visible_height = if note.collapsed {
            windows::COLLAPSED_HEIGHT
        } else {
            height
        };
        windows::apply_size(&window, width, visible_height);
    }
    Ok(note)
}

/// 锁定 / 解锁便签：数据落库（正文保护在 store::save_note 里做）
#[tauri::command]
pub async fn set_note_locked(app: AppHandle, id: String, locked: bool) -> Result<Note, String> {
    let store = app.state::<Store>();
    store.set_locked(&app, &id, locked)
}

/// 导出全部便签到桌面（.md + .json），返回 .md 文件路径
#[tauri::command]
pub async fn export_notes(app: AppHandle) -> Result<String, String> {
    app.state::<Store>().export_notes()
}

/// 用每日备份整体恢复便签列表，返回恢复条数
#[tauri::command]
pub async fn restore_from_backup(app: AppHandle) -> Result<usize, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::drafts::with_flushed(&app, windows::is_note_window, false, || {
            let store = app.state::<Store>();
            let restored = store.restore_from_backup(&app)?;
            if restored != 0 {
                windows::hide_reminder(&app);
                for (label, window) in app.webview_windows() {
                    if let Some(id) = windows::note_id_from_label(&label) {
                        if let Some(note) = store.note(id) {
                            if note.hidden {
                                let _ = window.hide();
                            }
                            let _ = window.set_always_on_top(note.pinned);
                            if let Err(error) = window.eval("location.reload()") {
                                log_line(format!("恢复后重载便签失败：{error}"));
                                windows::destroy_note_window(&app, id);
                            }
                        } else {
                            windows::destroy_note_window(&app, id);
                        }
                    }
                }
            }
            Ok(restored)
        })
    })
    .await
    .map_err(|err| err.to_string())?
}

// ---------- 修改记录（版本历史） ----------

/// 某张便签的历史版本摘要（最新在前）
#[tauri::command]
pub fn list_note_versions(app: AppHandle, id: String) -> Result<Vec<VersionMeta>, String> {
    app.state::<Store>().list_note_versions(&id)
}

/// 读某个历史版本的完整内容（前端点开某一版时用）
#[tauri::command]
pub fn get_note_version(app: AppHandle, id: String, ts: i64) -> Result<VersionDetail, String> {
    app.state::<Store>().get_note_version(&id, ts)
}

/// 把便签恢复到某个历史版本，返回恢复后的便签
#[tauri::command]
pub fn restore_note_version(app: AppHandle, id: String, ts: i64) -> Result<Note, String> {
    app.state::<Store>().restore_note_version(&app, &id, ts)
}

/// 导入备份文件：弹系统「打开文件」框挑一个 .json，合并导入（同 id 跳过）
/// 返回 None 表示用户取消了选择，前端静默处理即可
#[tauri::command]
pub async fn import_notes_file(app: AppHandle) -> Result<Option<ImportResult>, String> {
    use tauri_plugin_dialog::DialogExt;

    let picked = app
        .dialog()
        .file()
        .set_title("导入小梦备忘录备份")
        .add_filter("小梦备忘录备份", &["json"])
        .blocking_pick_file();
    let Some(file) = picked else {
        return Ok(None);
    };
    let path = file
        .into_path()
        .map_err(|err| format!("读不到这个文件：{err}"))?;
    let text = std::fs::read_to_string(&path).map_err(|err| format!("读不到这个文件：{err}"))?;
    let result = app.state::<Store>().import_notes(&app, &text)?;
    Ok(Some(result))
}

#[tauri::command]
pub async fn open_panel(app: AppHandle) -> Result<(), String> {
    windows::open_panel(&app).map(|_| ())
}

#[tauri::command]
pub async fn open_settings(app: AppHandle) -> Result<(), String> {
    windows::open_settings(&app).map(|_| ())
}

/// 打开 GitHub 的版本页面。
///
/// 只接受纯数字和点组成的版本号（例如 0.2.13），URL 由 Rust 自己拼，
/// 前端传不进来任意链接，也就没有命令注入的口子。版本为空时打开 latest。
#[tauri::command]
pub fn open_release_page(version: Option<String>) -> Result<(), String> {
    let tag = version
        .as_deref()
        .map(str::trim)
        .filter(|value| {
            !value.is_empty()
                && value.len() <= 24
                && value.chars().all(|ch| ch.is_ascii_digit() || ch == '.')
        })
        .map(|value| format!("v{value}"));
    let url = match tag {
        Some(tag) => format!("https://github.com/star620/XiaoMengMEMO/releases/tag/{tag}"),
        None => "https://github.com/star620/XiaoMengMEMO/releases/latest".to_string(),
    };

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        // rundll32 直接把 URL 交给默认浏览器，不经过 cmd，避免 & 之类字符被当成命令分隔符
        std::process::Command::new("rundll32.exe")
            .arg("url.dll,FileProtocolHandler")
            .arg(&url)
            .creation_flags(0x0800_0000) // CREATE_NO_WINDOW，不闪黑框
            .spawn()
            .map(|_| ())
            .map_err(|err| format!("打开浏览器失败：{err}"))
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = url;
        Err("暂时只支持 Windows。".to_string())
    }
}

#[tauri::command]
pub async fn open_quick(app: AppHandle) -> Result<(), String> {
    windows::open_quick(&app).map(|_| ())
}

#[tauri::command]
pub fn close_quick(app: AppHandle) -> Result<(), String> {
    windows::close_quick(&app);
    Ok(())
}

// ---------- 提醒 ----------

#[tauri::command]
pub fn set_reminder(app: AppHandle, id: String, at: Option<i64>) -> Result<(), String> {
    app.state::<Store>().set_reminder(&app, &id, at)?;
    reminder::clear_if_showing(&app, &id);
    Ok(())
}

#[tauri::command]
pub fn snooze_reminder(app: AppHandle, id: String, minutes: i64) -> Result<(), String> {
    app.state::<Store>().snooze_reminder(&app, &id, minutes)?;
    reminder::clear_if_showing(&app, &id);
    Ok(())
}

#[tauri::command]
pub fn dismiss_reminder(app: AppHandle, id: String) -> Result<(), String> {
    app.state::<Store>().dismiss_reminder(&app, &id)?;
    reminder::clear_if_showing(&app, &id);
    Ok(())
}

// ---------- 设置 / 开机自启 / 数据目录 / 退出 ----------

#[tauri::command]
pub async fn save_settings(app: AppHandle, settings: Settings) -> Result<Settings, String> {
    let store = app.state::<Store>();
    let previous = store.settings();
    // 先校验纸色，避免因为一个非法值把快捷键重新注册一遍
    let theme = settings.theme_mode.trim().to_ascii_lowercase();
    if !theme.is_empty() && !matches!(theme.as_str(), "auto" | "day" | "night") {
        return Err("纸色设置只能是 auto / day / night（跟随时间 / 浅色 / 深色）".to_string());
    }
    // 三个快捷键一起重新注册：任何注册失败就整单拒绝，别出现「一半改了、一半没改」
    if let Err(err) = hotkey::apply_all(&app, &settings) {
        if let Err(restore_err) = hotkey::apply_all(&app, &previous) {
            log_line(format!("恢复旧快捷键失败：{restore_err}"));
        }
        return Err(err);
    }
    let saved = match store.save_settings(&app, settings) {
        Ok(saved) => saved,
        Err(err) => {
            if let Err(restore_err) = hotkey::apply_all(&app, &previous) {
                log_line(format!("恢复旧快捷键失败：{restore_err}"));
            }
            return Err(err);
        }
    };
    // 自启状态以设置页为准，这里同步给系统
    if saved.launch_on_startup != previous.launch_on_startup {
        if let Err(err) = apply_autostart(&app, saved.launch_on_startup) {
            log_line(format!("同步开机自启失败：{err}"));
        }
    }
    tray::set_visible(&app, saved.show_tray);
    Ok(saved)
}

#[tauri::command]
pub fn get_autostart(app: AppHandle) -> bool {
    match app.autolaunch().is_enabled() {
        Ok(enabled) => enabled,
        Err(err) => {
            log_line(format!("读取开机自启状态失败：{err}"));
            false
        }
    }
}

#[tauri::command]
pub fn set_autostart(app: AppHandle, enabled: bool) -> Result<bool, String> {
    let enabled = apply_autostart(&app, enabled)?;
    // 顺手同步到设置里，避免设置页和系统状态不一致
    let store = app.state::<Store>();
    let mut settings = store.settings();
    if settings.launch_on_startup != enabled {
        settings.launch_on_startup = enabled;
        if let Err(err) = store.save_settings(&app, settings) {
            log_line(format!("保存开机自启设置失败：{err}"));
        }
    }
    Ok(enabled)
}

/// 真正去改系统里的开机自启，返回改完之后的实际状态
pub fn apply_autostart(app: &AppHandle, enabled: bool) -> Result<bool, String> {
    let manager = app.autolaunch();
    if enabled {
        manager
            .enable()
            .map_err(|err| format!("开启开机自启失败：{err}"))?;
    } else {
        manager
            .disable()
            .map_err(|err| format!("关闭开机自启失败：{err}"))?;
    }
    manager
        .is_enabled()
        .map_err(|err| format!("读取开机自启状态失败：{err}"))
}

#[tauri::command]
pub fn open_data_folder(app: AppHandle) -> Result<(), String> {
    let dir = app.state::<Store>().dir().to_path_buf();
    if let Err(err) = std::fs::create_dir_all(&dir) {
        log_line(format!("创建数据目录失败：{err}"));
    }
    std::process::Command::new("explorer.exe")
        .arg(&dir)
        .spawn()
        .map_err(|err| format!("打开数据目录失败：{err}"))?;
    Ok(())
}

#[tauri::command]
pub async fn quit_app(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || quit_now(&app))
        .await
        .map_err(|err| err.to_string())?
}

/// 退出应用：先把内存里的改动写盘，写不进去就**不退出**，把错误交给前端提示。
///
/// 以前这里写盘失败只打日志、照样 exit(0)，用户最后几分钟的改动会悄悄丢掉；
/// 现在失败会重试一次，还失败就返回 Err（前端弹个提示），数据比"关得爽快"重要。
pub fn quit_now(app: &AppHandle) -> Result<(), String> {
    crate::drafts::with_flushed(
        app,
        |label| {
            windows::is_note_window(label)
                || label == windows::QUICK_LABEL
                || label == windows::CALENDAR_LABEL
        },
        true,
        || {
            app.state::<Store>()
                .flush()
                .map_err(|err| format!("保存失败，已取消退出：{err}"))?;
            app.exit(0);
            Ok(())
        },
    )
}
