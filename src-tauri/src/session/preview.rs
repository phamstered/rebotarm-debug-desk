//! One receive-only WebSocket per negotiated control session. Replacing this
//! reader never changes the owner's subscriptions, target or command lease.
use super::transport::{message_frame, EventSink};
use super::wire::{WireFrame, MAX_FRAME_BYTES};
use futures_util::StreamExt;
use serde_json::json;
use std::time::Duration;
use tokio::sync::watch;
use tokio_tungstenite::{connect_async_with_config, tungstenite::protocol::WebSocketConfig};

fn notify(events: &EventSink, ready: bool, reason: &str) {
    let data = json!({"op":"preview_link", "ready":ready, "message":reason});
    if let Ok(frame) = WireFrame::parse(data.to_string().into_bytes().into(), false) {
        events(frame);
    }
}

pub(super) async fn receive(
    port: u16,
    key: String,
    events: EventSink,
    mut stop: watch::Receiver<bool>,
) {
    let url = format!("ws://127.0.0.1:{port}/preview/{key}");
    let mut delay_ms = 250;
    let mut reported = false;
    loop {
        let connect = async {
            let config = WebSocketConfig::default()
                .max_message_size(Some(MAX_FRAME_BYTES))
                .max_frame_size(Some(MAX_FRAME_BYTES));
            let (mut socket, _) = connect_async_with_config(&url, Some(config), true)
                .await
                .map_err(|e| format!("图像通道连接失败：{e}"))?;
            let ack = socket
                .next()
                .await
                .ok_or("图像通道握手中断")?
                .map_err(|e| e.to_string())?;
            if !message_frame(ack)?.is_some_and(|frame| frame.op() == "preview_attached") {
                return Err("图像通道握手响应无效".to_string());
            }
            Ok(socket)
        };
        let stream = async {
            let mut socket = tokio::time::timeout(Duration::from_secs(5), connect)
                .await
                .map_err(|_| "图像通道握手超时")??;
            if reported {
                notify(&events, true, "图像通道已重新连接");
                reported = false;
            }
            delay_ms = 250;
            while let Some(result) = socket.next().await {
                let message = result.map_err(|e| format!("图像通道读取失败：{e}"))?;
                let Some(frame) = message_frame(message)? else {
                    continue;
                };
                let preview = matches!(frame.op(), "rgbd_frame" | "visual_target_frame")
                    || (frame.bytes.starts_with(b"RCI1") && frame.binary);
                if !preview || frame.request_id().is_some() {
                    return Err("图像通道收到非预览消息".to_string());
                }
                events(frame);
            }
            Err::<(), String>("图像通道已结束".into())
        };
        let result = tokio::select! {
            biased;
            _ = stop.changed() => return,
            result = stream => result,
        };
        if let Err(error) = result {
            if !reported {
                notify(&events, false, &error);
                reported = true;
            }
        }
        tokio::select! {
            _ = stop.changed() => return,
            _ = tokio::time::sleep(Duration::from_millis(delay_ms)) => {}
        }
        delay_ms = (delay_ms * 2).min(5000);
    }
}
