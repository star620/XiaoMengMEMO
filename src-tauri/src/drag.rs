//! 只有带已确认放落坐标的请求才解析目标。

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

use crate::schedule_model::CalendarEvent;
use windows::Win32::Foundation::{HWND, POINT};
use windows::Win32::UI::WindowsAndMessaging::{
    GetAncestor, GetClassNameW, GetCursorPos, GetShellWindow, GetWindowThreadProcessId,
    WindowFromPoint, GA_ROOT,
};

/// 被拖动的对象。前三个字段足以让目标窗口决定「复制成什么」。
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DragItem {
    /// note = 面板里的便签，event = 日历便签，sticky = 桌面便签窗口
    pub kind: String,
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub color: String,
    #[serde(default)]
    pub date: Option<String>,
    #[serde(default)]
    pub done: bool,
    /// 发起拖拽的窗口 label，用来避免「拖回原窗口」被当成落点
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub event: Option<CalendarEvent>,
}

/// 发给目标窗口的落点事件负载；clientX/clientY 是目标窗口里的 CSS 像素。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteDropPayload {
    pub item: DragItem,
    pub client_x: f64,
    pub client_y: f64,
}

/// 回给源窗口的结果：target 为 None 表示落在桌面/其他应用上。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DragResult {
    pub target: Option<String>,
    pub destination: Destination,
    pub source_hit: bool,
    pub screen_x: f64,
    pub screen_y: f64,
    pub client_x: f64,
    pub client_y: f64,
}

fn target_window(app: &AppHandle, root: HWND) -> Option<tauri::WebviewWindow> {
    if root.0.is_null() {
        return None;
    }
    for (_, window) in app.webview_windows() {
        let Ok(hwnd) = window.hwnd() else {
            continue;
        };
        if hwnd.0 == root.0 {
            return Some(window);
        }
    }
    None
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Destination {
    Invalid,
    Desktop,
    Window,
}

#[derive(Deserialize)]
pub struct ReleasePoint {
    x: f64,
    y: f64,
}

fn destination(source: &str, kind: &str, target: Option<&str>, desktop: bool) -> Destination {
    match target {
        Some(label)
            if label != source
                && (label == crate::windows::PANEL_LABEL && matches!(kind, "sticky" | "event")
                    || label == crate::windows::CALENDAR_LABEL
                        && matches!(kind, "note" | "sticky")) =>
        {
            Destination::Window
        }
        None if desktop => Destination::Desktop,
        _ => Destination::Invalid,
    }
}

fn is_shell_desktop(root: HWND) -> bool {
    unsafe {
        let shell = GetShellWindow();
        if root.0.is_null() || shell.0.is_null() {
            return false;
        }
        if root == shell {
            return true;
        }
        let mut name = [0u16; 64];
        let len = GetClassNameW(root, &mut name);
        if len <= 0
            || !matches!(
                String::from_utf16_lossy(&name[..len as usize]).as_str(),
                "Progman" | "WorkerW"
            )
        {
            return false;
        }
        let mut shell_process = 0;
        let mut target_process = 0;
        GetWindowThreadProcessId(shell, Some(&mut shell_process));
        GetWindowThreadProcessId(root, Some(&mut target_process));
        shell_process != 0 && target_process == shell_process
    }
}

pub fn finish_note_drag(
    app: &AppHandle,
    window: &WebviewWindow,
    mut item: DragItem,
    release: Option<ReleasePoint>,
) -> Result<DragResult, String> {
    let mut result = DragResult {
        target: None,
        destination: Destination::Invalid,
        source_hit: false,
        screen_x: 0.0,
        screen_y: 0.0,
        client_x: 0.0,
        client_y: 0.0,
    };
    if !matches!(
        (window.label(), item.kind.as_str()),
        (crate::windows::PANEL_LABEL, "note") | (crate::windows::CALENDAR_LABEL, "event")
    ) && !(crate::windows::note_id_from_label(window.label()) == Some(item.id.as_str())
        && item.kind == "sticky")
    {
        return Ok(result);
    }
    if item.kind == "event" && !item.event.as_ref().is_some_and(|event| event.id == item.id) {
        return Ok(result);
    }
    item.source = window.label().to_owned();
    let origin = window
        .inner_position()
        .map_err(|err| format!("读拖拽窗口坐标失败：{err}"))?;
    let origin_scale = window
        .scale_factor()
        .map_err(|err| format!("读窗口缩放失败：{err}"))?;
    // 原生 HTML5 拖拽在窗口外松手时拿不到 PointerEvent，用系统光标兜底。
    let (physical_x, physical_y) = match release {
        Some(release) if release.x.is_finite() && release.y.is_finite() => (
            f64::from(origin.x) + release.x * origin_scale,
            f64::from(origin.y) + release.y * origin_scale,
        ),
        _ => {
            let mut cursor = POINT::default();
            if unsafe { GetCursorPos(&mut cursor) }.is_err() {
                return Ok(result);
            }
            (f64::from(cursor.x), f64::from(cursor.y))
        }
    };
    let point = POINT {
        x: physical_x.round() as i32,
        y: physical_y.round() as i32,
    };

    let scale = app
        .monitor_from_point(physical_x, physical_y)
        .ok()
        .flatten()
        .map(|monitor| monitor.scale_factor())
        .unwrap_or(1.0);
    let scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    result.screen_x = physical_x / scale;
    result.screen_y = physical_y / scale;
    let hwnd = unsafe { WindowFromPoint(point) };
    let root = unsafe { GetAncestor(hwnd, GA_ROOT) };
    let found = target_window(app, root);
    result.source_hit = found
        .as_ref()
        .is_some_and(|target| target.label() == window.label());
    result.destination = destination(
        &item.source,
        &item.kind,
        found.as_ref().map(|window| window.label()),
        is_shell_desktop(root),
    );
    if result.destination != Destination::Window {
        return Ok(result);
    }
    let Some(target) = found else {
        return Ok(result);
    };
    let label = target.label().to_owned();
    let position = target
        .inner_position()
        .map_err(|err| format!("读落点窗口坐标失败：{err}"))?;
    let target_scale = target
        .scale_factor()
        .map_err(|err| format!("读落点窗口缩放失败：{err}"))?;
    let client_x = (physical_x - f64::from(position.x)) / target_scale;
    let client_y = (physical_y - f64::from(position.y)) / target_scale;

    app.emit_to(
        label.as_str(),
        "xm-note-drop",
        NoteDropPayload {
            item: item.clone(),
            client_x,
            client_y,
        },
    )
    .map_err(|error| format!("把便签交给目标窗口失败：{error}"))?;

    result.target = Some(label);
    result.client_x = client_x;
    result.client_y = client_y;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 自身和其他应用不是桌面落点() {
        assert_eq!(
            destination("calendar", "event", Some("calendar"), false),
            Destination::Invalid
        );
        assert_eq!(
            destination("calendar", "event", Some("settings"), false),
            Destination::Invalid
        );
        assert_eq!(
            destination("calendar", "event", None, false),
            Destination::Invalid
        );
        assert_eq!(
            destination("calendar", "event", None, true),
            Destination::Desktop
        );
        assert_eq!(
            destination("calendar", "event", Some("panel"), false),
            Destination::Window
        );
    }
}
