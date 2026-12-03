//! 跨窗口拖拽的落点解析。
//!
//! 浏览器原生的 HTML5 拖拽已经帮我们处理了跟随光标的拖影和鼠标捕获，
//! 但拖到别的 WebView2 窗口上方时，那个窗口不会自动接收 drop。这里在 dragend
//! 时直接问 Windows「光标下面是谁的窗口」，再把落点换算成目标窗口里的 CSS 坐标，
//! 用 Tauri 事件交给目标页面自己处理（日历按坐标找日期，面板按坐标显示提示）。
//!
//! 这样不需要自建置顶幽灵窗，也不会和便签墙已有的 HTML5 换日拖拽打架。

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
use windows::Win32::Foundation::{HWND, POINT};
use windows::Win32::UI::WindowsAndMessaging::{
    GetAncestor, GetCursorPos, WindowFromPoint, GA_ROOT,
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

/// 解析当前光标落在哪个自家窗口上，并把事件发过去。
pub fn finish_note_drag(app: &AppHandle, item: DragItem) -> Result<DragResult, String> {
    let mut point = POINT::default();
    unsafe {
        GetCursorPos(&mut point).map_err(|error| format!("读鼠标位置失败：{error}"))?;
    }
    let physical_x = point.x as f64;
    let physical_y = point.y as f64;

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
    let screen_x = physical_x / scale;
    let screen_y = physical_y / scale;

    let hwnd = unsafe { WindowFromPoint(point) };
    let root = unsafe { GetAncestor(hwnd, GA_ROOT) };
    let found = target_window(app, root);

    let Some(window) = found else {
        return Ok(DragResult {
            target: None,
            screen_x,
            screen_y,
            client_x: 0.0,
            client_y: 0.0,
        });
    };

    let label = window.label().to_string();
    // 只把面板、日历和便签窗口当成落点；设置/提醒/快捷记录没有处理拖放的能力。
    let useful = label == crate::windows::PANEL_LABEL
        || label == crate::windows::CALENDAR_LABEL
        || crate::windows::is_note_window(&label);
    if !useful || label == item.source {
        return Ok(DragResult {
            target: None,
            screen_x,
            screen_y,
            client_x: 0.0,
            client_y: 0.0,
        });
    }

    let position = window.outer_position().unwrap_or_default();
    let window_scale = window.scale_factor().unwrap_or(scale);
    let window_scale = if window_scale.is_finite() && window_scale > 0.0 {
        window_scale
    } else {
        scale
    };
    let client_x = (physical_x - position.x as f64) / window_scale;
    let client_y = (physical_y - position.y as f64) / window_scale;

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

    Ok(DragResult {
        target: Some(label),
        screen_x,
        screen_y,
        client_x,
        client_y,
    })
}
