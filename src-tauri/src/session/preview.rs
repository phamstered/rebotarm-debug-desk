//! One receive-only WebSocket per negotiated control session. Replacing this
//! reader never changes the owner's subscriptions, target or command lease.
use super::quic_preview::Link;
use super::transport::{message_frame, EventSink};
use super::wire::{WireFrame, MAX_FRAME_BYTES};
use futures_util::StreamExt;
use serde_json::json;
use std::time::Duration;
use tokio::sync::watch;
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{client::IntoClientRequest, protocol::WebSocketConfig},
};

fn notify(events: &EventSink, ready: bool, reason: &str, quic: bool) {
    let data = json!({"op":"preview_link", "ready":ready, "message":reason,
        "transport": if quic { "quic" } else { "websocket" }});
    if let Ok(frame) = WireFrame::parse(data.to_string().into_bytes().into(), false) {
        events(frame);
    }
}

pub(super) async fn receive(
    port: u16,
    key: String,
    events: EventSink,
    mut stop: watch::Receiver<bool>,
    mut quic: bool,
) {
    let url = format!("ws://127.0.0.1:{port}/preview/{key}");
    let mut delay_ms = 250;
    let mut reported = false;
    loop {
        let connect = async {
            let config = WebSocketConfig::default()
                .max_message_size(Some(MAX_FRAME_BYTES))
                .max_frame_size(Some(MAX_FRAME_BYTES));
            let mut request = url
                .as_str()
                .into_client_request()
                .map_err(|_| "图像通道地址无效")?;
            if quic {
                request
                    .headers_mut()
                    .insert("X-Rebotarm-Preview", "qd1".parse().unwrap());
            }
            let (mut socket, _) = connect_async_with_config(request, Some(config), true)
                .await
                .map_err(|_| "图像通道连接失败")?;
            let ack = socket
                .next()
                .await
                .ok_or("图像通道握手中断")?
                .map_err(|e| e.to_string())?;
            let ack = message_frame(ack)?
                .filter(|frame| !frame.binary && frame.op() == "preview_attached")
                .ok_or_else(|| "图像通道握手响应无效".to_string())?;
            Ok::<_, String>((socket, ack.metadata))
        };
        let stream = async {
            let (mut socket, ack) = tokio::time::timeout(Duration::from_secs(5), connect)
                .await
                .map_err(|_| "图像通道握手超时")??;
            let mut link = if quic {
                if let Some(offer) = ack.get("quic") {
                    let link =
                        tokio::time::timeout(Duration::from_millis(1500), Link::connect(offer))
                            .await
                            .map_err(|_| "QUIC 握手超时，切换至 WebSocket")?
                            .map_err(|e| format!("{e}，切换至 WebSocket"))?;
                    notify(
                        &events,
                        true,
                        "QUIC RGBD 预览已连接，目标核验保留 WebSocket",
                        true,
                    );
                    Some(link)
                } else {
                    notify(
                        &events,
                        true,
                        "Bridge 未启用 QUIC，使用 WebSocket 预览",
                        false,
                    );
                    None
                }
            } else {
                if reported {
                    notify(&events, true, "图像通道已重新连接", false);
                }
                None
            };
            reported = false;
            delay_ms = 250;
            loop {
                let result = tokio::select! {
                    result = socket.next() => result.ok_or("图像通道已结束")?,
                    datagram = async {link.as_mut().unwrap().next().await}, if link.is_some() => {
                        events(datagram.map_err(|e| format!("{e}，切换至 WebSocket"))?);
                        continue;
                    }
                };
                let message = result.map_err(|e| format!("图像通道读取失败：{e}"))?;
                let Some(frame) = message_frame(message)? else {
                    continue;
                };
                let preview = matches!(frame.op(), "rgbd_frame" | "visual_target_frame")
                    || (frame.bytes.starts_with(b"RCI1") && frame.binary);
                if !preview || frame.request_id().is_some() {
                    return Err("图像通道收到非预览消息".to_string());
                }
                if link.as_mut().is_none_or(|link| link.accept_ws(&frame)) {
                    events(frame);
                }
            }
        };
        let result: Result<(), String> = tokio::select! {
            biased;
            _ = stop.changed() => return,
            result = stream => result,
        };
        if let Err(error) = result {
            if !reported {
                notify(&events, false, &error, quic);
                reported = true;
            }
        }
        // Never renegotiate repeatedly on a broken UDP path. Reattaching a
        // fresh WS reader also invalidates the old per-attachment certificate.
        quic = false;
        tokio::select! {
            _ = stop.changed() => return,
            _ = tokio::time::sleep(Duration::from_millis(delay_ms)) => {}
        }
        delay_ms = (delay_ms * 2).min(5000);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::SinkExt;
    use std::sync::Arc;
    use tokio::net::TcpListener;
    use tokio::sync::mpsc;
    use tokio_tungstenite::{accept_hdr_async, tungstenite::Message};

    #[tokio::test]
    async fn quic_fails_closed_before_single_reliable_fallback() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let attach = tokio::spawn(async move {
            for first in [true, false] {
                let (tcp, _) = listener.accept().await.unwrap();
                let mut ws = accept_hdr_async(
                    tcp,
                    move |req: &tokio_tungstenite::tungstenite::handshake::server::Request,
                          resp| {
                        assert_eq!(req.headers().contains_key("X-Rebotarm-Preview"), first);
                        Ok(resp)
                    },
                )
                .await
                .unwrap();
                let mut ack = json!({"op":"preview_attached"});
                if first {
                    ack["quic"] = json!({"endpoint":"203.0.113.9:8443","secret":"should-not-leak"});
                }
                ws.send(Message::text(ack.to_string())).await.unwrap();
                if !first {
                    ws.send(Message::text(
                        json!({"op":"rgbd_frame","tf_ok":false}).to_string(),
                    ))
                    .await
                    .unwrap();
                }
                let _ = ws.next().await;
            }
        });
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (stop, listener) = watch::channel(false);
        let reader = tokio::spawn(receive(
            port,
            "a".repeat(36),
            Arc::new(move |m| tx.send(m).unwrap()),
            listener,
            true,
        ));
        tokio::time::timeout(Duration::from_secs(4), async {
            let rejected = rx.recv().await.unwrap();
            assert_eq!(rejected.metadata["ready"], false);
            assert!(!rejected.metadata.to_string().contains("should-not-leak"));
            let fallback = rx.recv().await.unwrap();
            assert_eq!(fallback.metadata["ready"], true);
            assert_eq!(fallback.metadata["transport"], "websocket");
            assert_eq!(rx.recv().await.unwrap().op(), "rgbd_frame");
            stop.send(true).unwrap();
            reader.await.unwrap();
            attach.await.unwrap();
        })
        .await
        .unwrap();
    }
}
