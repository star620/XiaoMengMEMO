//! 等编辑页确认保存，再执行会隐藏、销毁或替换便签的操作。

use std::collections::HashMap;
use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager, WebviewWindow};

type DraftAck = (u64, mpsc::SyncSender<Result<(), String>>);

#[derive(Default)]
pub struct Drafts {
    gate: Mutex<()>,
    waiting: Mutex<HashMap<String, DraftAck>>,
    next: std::sync::atomic::AtomicU64,
}

impl Drafts {
    pub fn acknowledge(&self, label: &str, token: u64, error: Option<String>) {
        if let Ok(mut waiting) = self.waiting.lock() {
            if waiting
                .get(label)
                .is_some_and(|(expected, _)| *expected == token)
            {
                if let Some((_, reply)) = waiting.remove(label) {
                    let _ = reply.send(error.map_or(Ok(()), Err));
                }
            }
        }
    }
}

struct FlushRequest<'a> {
    drafts: &'a Drafts,
    token: u64,
    windows: Vec<WebviewWindow>,
    release: bool,
}

impl FlushRequest<'_> {
    fn request(&self, window: &WebviewWindow) -> Result<(), String> {
        window
            .eval(format!(
                "window.dispatchEvent(new CustomEvent('xm-draft-flush', {{ detail: {} }}))",
                self.token
            ))
            .map_err(|err| format!("无法请求窗口保存：{err}"))
    }
}

impl Drop for FlushRequest<'_> {
    fn drop(&mut self) {
        if let Ok(mut waiting) = self.drafts.waiting.lock() {
            waiting.clear();
        }
        if self.release {
            for window in &self.windows {
                let _ = window.eval(format!(
                    "window.dispatchEvent(new CustomEvent('xm-draft-release', {{ detail: {} }}))",
                    self.token
                ));
            }
        }
    }
}

pub fn with_flushed<T>(
    app: &AppHandle,
    include: impl Fn(&str) -> bool,
    exiting: bool,
    action: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    let drafts = app.state::<Drafts>();
    let _gate = drafts
        .gate
        .try_lock()
        .map_err(|_| "正在保存窗口，请稍后再试。")?;
    let mut request = FlushRequest {
        drafts: &drafts,
        token: drafts
            .next
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed),
        windows: app
            .webview_windows()
            .into_values()
            .filter(|window| include(window.label()))
            .collect(),
        release: true,
    };
    let deadline = Instant::now() + Duration::from_secs(15);
    let mut acks = Vec::with_capacity(request.windows.len());
    for window in &request.windows {
        let (sender, receiver) = mpsc::sync_channel(1);
        drafts
            .waiting
            .lock()
            .map_err(|_| "无法协调窗口保存。")?
            .insert(window.label().to_string(), (request.token, sender));
        request.request(window)?;
        acks.push(receiver);
    }
    for (window, ack) in request.windows.iter().zip(acks) {
        wait_for_draft(ack, deadline, || request.request(window))?;
    }
    if app.webview_windows().into_keys().any(|label| {
        include(&label) && !request.windows.iter().any(|window| window.label() == label)
    }) {
        return Err("保存期间打开了新窗口，请再试一次。".into());
    }
    let result = action();
    if exiting && result.is_ok() {
        request.release = false;
    }
    result
}

fn wait_for_draft(
    ack: mpsc::Receiver<Result<(), String>>,
    deadline: Instant,
    retry: impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        match ack.recv_timeout(remaining.min(Duration::from_millis(250))) {
            Ok(result) => return result,
            Err(mpsc::RecvTimeoutError::Timeout) if Instant::now() < deadline => retry()?,
            Err(_) => return Err("有窗口未确认保存，操作已取消。".into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 只接受当前窗口与令牌的保存回执() {
        let drafts = Drafts::default();
        let (send, receive) = mpsc::sync_channel(1);
        drafts
            .waiting
            .lock()
            .unwrap()
            .insert("note-one".into(), (7, send));
        drafts.acknowledge("note-two", 7, None);
        drafts.acknowledge("note-one", 6, None);
        assert!(receive.try_recv().is_err());
        drafts.acknowledge("note-one", 7, Some("磁盘写入失败".into()));
        assert_eq!(
            wait_for_draft(receive, Instant::now(), || Ok(())),
            Err("磁盘写入失败".into())
        );
        let (_send, receive) = mpsc::sync_channel(1);
        assert!(wait_for_draft(receive, Instant::now(), || Ok(())).is_err());
        let (send, receive) = mpsc::sync_channel(1);
        send.send(Ok(())).unwrap();
        assert!(wait_for_draft(receive, Instant::now(), || Ok(())).is_ok());
    }
}
