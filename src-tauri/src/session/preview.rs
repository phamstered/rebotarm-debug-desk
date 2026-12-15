//! One receive-only WebSocket per negotiated control session. Replacing this
//! reader never changes the owner's subscriptions, target or command lease.
use super::transport::{message_frame, EventSink};
use super::wire::{WireFrame, MAX_FRAME_BYTES};
use super::{lan_preview, quic_preview::Link};
use futures_util::StreamExt;
use serde_json::{json, Value};
use std::time::Duration;
use tokio::sync::watch;
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{client::IntoClientRequest, protocol::WebSocketConfig},
};

#[derive(Clone, Copy)]
pub(super) struct Options {
    lan: bool,
    quic: bool,
}

impl Options {
    pub(super) fn from_profile(profile: &Value) -> Self {
        Self {
            lan: profile["lanPreview"] != false,
            quic: profile["quicPreview"] == true,
        }
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Path {
    Tunnel,
    Lan,
    Quic,
}

fn notify(events: &EventSink, ready: bool, reason: &str, path: Path) {
    let transport = match path {
        Path::Tunnel => "websocket",
        Path::Lan => "lan",
        Path::Quic => "quic",
    };
    let data = json!({"op":"preview_link", "ready":ready, "message":reason,
        "transport": transport});
    if let Ok(frame) = WireFrame::parse(data.to_string().into_bytes().into(), false) {
        events(frame);
    }
}

pub(super) async fn receive(
    port: u16,
    key: String,
    events: EventSink,
    mut stop: watch::Receiver<bool>,
    mut options: Options,
) {
    let url = format!("ws://127.0.0.1:{port}/preview/{key}");
    let mut delay_ms = 250;
    let mut reported = false;
    loop {
        let mut path = Path::Tunnel;
        let connect = async {
            let config = WebSocketConfig::default()
                .max_message_size(Some(MAX_FRAME_BYTES))
                .max_frame_size(Some(MAX_FRAME_BYTES));
            let mut request = url
                .as_str()
                .into_client_request()
                .map_err(|_| "图像通道地址无效")?;
            if options.lan {
                request
                    .headers_mut()
                    .insert("X-Rebotarm-LAN", lan_preview::VERSION.parse().unwrap());
            }
            if options.quic {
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
                .map_err(|_| "图像通道握手失败")?;
            let ack = message_frame(ack)
                .map_err(|_| "图像通道握手失败")?
                .filter(|frame| {
                    !frame.binary
                        && frame.op() == "preview_attached"
                        && frame.metadata.get("request_id").is_none()
                })
                .ok_or_else(|| "图像通道握手响应无效".to_string())?;
            Ok::<_, String>((socket, ack.metadata))
        };
        let stream = async {
            let (mut socket, ack) = tokio::time::timeout(Duration::from_secs(5), connect)
                .await
                .map_err(|_| "图像通道握手超时")??;
            // Never accept credentials from the plaintext reader. The optional
            // QUIC offer stays bound to the original SSH handshake.
            let mut verifier = if let Some(offer) = ack.get("lan").filter(|_| options.lan) {
                path = Path::Lan;
                let (direct, verifier) = lan_preview::connect(offer).await?;
                socket = direct;
                Some(verifier)
            } else {
                None
            };
            let reliable = path;
            let mut link = if options.quic {
                if let Some(offer) = ack.get("quic") {
                    path = Path::Quic;
                    let link =
                        tokio::time::timeout(Duration::from_millis(1500), Link::connect(offer))
                            .await
                            .map_err(|_| "QUIC 握手超时，切换至 WebSocket")?
                            .map_err(|e| format!("{e}，切换至 WebSocket"))?;
                    notify(
                        &events,
                        true,
                        if reliable == Path::Lan {
                            "QUIC RGBD 预览已连接，目标核验使用内网直连 WebSocket"
                        } else {
                            "QUIC RGBD 预览已连接，目标核验保留 WebSocket"
                        },
                        path,
                    );
                    Some(link)
                } else {
                    notify(
                        &events,
                        true,
                        if reliable == Path::Lan {
                            "Bridge 未启用 QUIC，使用内网直连 WebSocket 预览"
                        } else {
                            "Bridge 未启用 QUIC，使用 WebSocket 预览"
                        },
                        path,
                    );
                    None
                }
            } else {
                if reliable == Path::Lan {
                    notify(&events, true, "内网直连 WebSocket 预览已连接", path);
                } else if reported {
                    notify(&events, true, "图像通道已重新连接，使用 SSH 隧道", path);
                }
                None
            };
            reported = false;
            delay_ms = 250;
            loop {
                let result = tokio::select! {
                    result = socket.next() => result,
                    datagram = async {link.as_mut().unwrap().next().await}, if link.is_some() => {
                        path = Path::Quic;
                        events(datagram.map_err(|e| format!("{e}，切换至 WebSocket"))?);
                        continue;
                    }
                };
                path = reliable;
                let message = result
                    .ok_or("图像通道已结束")?
                    .map_err(|_| "图像通道读取失败")?;
                let message = match &mut verifier {
                    Some(verifier) => verifier.verify(message)?,
                    None => message,
                };
                let Some(frame) = message_frame(message).map_err(|error| {
                    if reliable == Path::Lan {
                        "内网预览连接已关闭或帧无效".into()
                    } else {
                        error
                    }
                })?
                else {
                    continue;
                };
                let preview = matches!(frame.op(), "rgbd_frame" | "visual_target_frame")
                    || (frame.bytes.starts_with(b"RCI1") && frame.binary);
                if !preview
                    || frame.metadata.get("request_id").is_some()
                    || frame.metadata.get("motor_control").is_some()
                {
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
                notify(&events, false, &error, path);
                reported = true;
            }
        }
        // Reattach once without UDP. A failed LAN reader falls all the
        // way back to SSH, with a fresh session and no reused credentials.
        options.quic = false;
        if path == Path::Lan {
            options.lan = false;
        }
        tokio::select! {
            _ = stop.changed() => return,
            _ = tokio::time::sleep(Duration::from_millis(delay_ms)) => {}
        }
        delay_ms = (delay_ms * 2).min(5000);
    }
}

#[cfg(test)]
mod tests {
    use super::lan_preview::tests::{signed, MAC_KEY};
    use super::*;
    use futures_util::SinkExt;
    use std::sync::Arc;
    use tokio::net::TcpListener;
    use tokio::sync::mpsc;
    use tokio_tungstenite::{accept_hdr_async, tungstenite::Message};

    const KEY: &str = "a95a51a0-caa8-41a2-8e37-49b1a56199c4";
    const TOKEN: &str = "0099aabb-ccdd-479f-98ad-aabbccdd0011";

    async fn handshake(
        listener: &TcpListener,
        path: String,
        lan: bool,
        quic: bool,
        ack: Value,
    ) -> tokio_tungstenite::WebSocketStream<tokio::net::TcpStream> {
        use tokio_tungstenite::tungstenite::handshake::server::Request;
        let (tcp, _) = listener.accept().await.unwrap();
        let mut ws = accept_hdr_async(tcp, move |request: &Request, resp| {
            assert_eq!(request.uri().path(), path);
            assert_eq!(
                request
                    .headers()
                    .get("X-Rebotarm-LAN")
                    .map(|x| x.to_str().unwrap()),
                lan.then_some("ws2")
            );
            assert_eq!(
                request
                    .headers()
                    .get("X-Rebotarm-Preview")
                    .map(|x| x.to_str().unwrap()),
                quic.then_some("qd1")
            );
            Ok(resp)
        })
        .await
        .unwrap();
        ws.send(Message::text(ack.to_string())).await.unwrap();
        ws
    }

    #[tokio::test]
    async fn direct_reader_uses_distinct_token_and_rejects_non_preview_frames() {
        direct_then_fallback(signed(
            1,
            2,
            json!({"op":"trajectory_command","request_id":TOKEN})
                .to_string()
                .as_bytes(),
        ))
        .await;
    }

    #[tokio::test]
    async fn tampered_direct_frame_never_delivered_and_reader_reverts_to_tunnel() {
        let mut bytes = signed(1, 2, br#"{"op":"rgbd_frame","tf_ok":false}"#)
            .into_data()
            .to_vec();
        bytes[9] ^= 1;
        direct_then_fallback(Message::binary(bytes)).await;
    }

    async fn direct_then_fallback(invalid: Message) {
        let ssh = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let direct = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = ssh.local_addr().unwrap().port();
        let endpoint = direct.local_addr().unwrap().to_string();
        let ack = json!({"op":"preview_attached", "lan":{"endpoint":endpoint,"token":TOKEN,"mac_key":MAC_KEY}});
        let server = tokio::spawn(async move {
            let mut tunneled = handshake(&ssh, format!("/preview/{KEY}"), true, false, ack).await;
            let mut ws = handshake(
                &direct,
                format!("/lan/{TOKEN}"),
                false,
                false,
                json!({"op":"lan_preview_attached"}),
            )
            .await;
            assert!(tunneled
                .next()
                .await
                .is_none_or(|m| m.is_err() || m.unwrap().is_close()));
            let header = br#"{"op":"rgbd_frame","data_length":3}"#;
            let mut bytes = b"RCD1".to_vec();
            bytes.extend_from_slice(&(header.len() as u32).to_be_bytes());
            bytes.extend_from_slice(header);
            bytes.extend_from_slice(&[1, 2, 3]);
            ws.send(signed(2, 1, &bytes)).await.unwrap();
            ws.send(invalid).await.unwrap();
            let mut fallback = handshake(
                &ssh,
                format!("/preview/{KEY}"),
                false,
                false,
                json!({"op":"preview_attached"}),
            )
            .await;
            fallback
                .send(Message::text(r#"{"op":"rgbd_frame","tf_ok":false}"#))
                .await
                .unwrap();
            let _ = fallback.next().await;
        });
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (stop, listener) = watch::channel(false);
        let events: EventSink = Arc::new(move |frame| {
            let body = String::from_utf8_lossy(&frame.bytes);
            for private in [KEY, TOKEN, MAC_KEY, &endpoint] {
                assert!(!body.contains(private));
            }
            tx.send(frame).unwrap()
        });
        let reader = tokio::spawn(receive(
            port,
            KEY.into(),
            events,
            listener,
            Options::from_profile(&json!({})),
        ));
        tokio::time::timeout(Duration::from_secs(4), async {
            let first = rx.recv().await.unwrap();
            assert_eq!(first.metadata["transport"], "lan");
            assert_eq!(first.metadata["ready"], true);
            let binary = rx.recv().await.unwrap();
            assert!(
                binary.binary && binary.op() == "rgbd_frame" && binary.bytes.ends_with(&[1, 2, 3])
            );
            assert_eq!(rx.recv().await.unwrap().metadata["ready"], false);
            let fallback = rx.recv().await.unwrap();
            assert_eq!(fallback.metadata["transport"], "websocket");
            assert_eq!(fallback.metadata["ready"], true);
            assert_eq!(rx.recv().await.unwrap().metadata["tf_ok"], false);
            stop.send(true).unwrap();
            reader.await.unwrap();
            server.await.unwrap();
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn lan_rejects_credential_injection_and_falls_back_to_ssh_once() {
        let ssh = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let direct = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = ssh.local_addr().unwrap().port();
        let ack = json!({"op":"preview_attached", "lan":{"endpoint":direct.local_addr().unwrap().to_string(), "token":TOKEN,"mac_key":MAC_KEY}});
        let server = tokio::spawn(async move {
            let _tunneled = handshake(&ssh, format!("/preview/{KEY}"), true, false, ack).await;
            let _invalid = handshake(
                &direct,
                format!("/lan/{TOKEN}"),
                false,
                false,
                json!({"op":"lan_preview_attached","quic":{"secret":TOKEN}}),
            )
            .await;
            let mut fallback = handshake(
                &ssh,
                format!("/preview/{KEY}"),
                false,
                false,
                json!({"op":"preview_attached"}),
            )
            .await;
            let _ = fallback.next().await;
        });
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (stop, listener) = watch::channel(false);
        let reader = tokio::spawn(receive(
            port,
            KEY.into(),
            Arc::new(move |m| tx.send(m).unwrap()),
            listener,
            Options::from_profile(&json!({"lanPreview":true})),
        ));
        tokio::time::timeout(Duration::from_secs(4), async {
            let rejected = rx.recv().await.unwrap();
            assert_eq!(rejected.metadata["ready"], false);
            assert_eq!(rejected.metadata["transport"], "lan");
            assert!(!rejected.metadata.to_string().contains(TOKEN));
            let fallback = rx.recv().await.unwrap();
            assert_eq!(fallback.metadata["ready"], true);
            assert_eq!(fallback.metadata["transport"], "websocket");
            stop.send(true).unwrap();
            reader.await.unwrap();
            server.await.unwrap();
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn quic_failure_preserves_lan_and_retries_only_reliable_reader() {
        let ssh = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = ssh.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            for quic in [true, false] {
                let direct = TcpListener::bind("127.0.0.1:0").await.unwrap();
                let mut ack = json!({"op":"preview_attached","lan":{"endpoint":direct.local_addr().unwrap().to_string(), "token":TOKEN,"mac_key":MAC_KEY}});
                if quic {
                    ack["quic"] = json!({"endpoint":"203.0.113.9:8443","secret":"should-not-leak"});
                }
                let _ssh = handshake(&ssh, format!("/preview/{KEY}"), true, quic, ack).await;
                let mut ws = handshake(
                    &direct,
                    format!("/lan/{TOKEN}"),
                    false,
                    false,
                    json!({"op":"lan_preview_attached"}),
                )
                .await;
                let _ = ws.next().await;
            }
        });
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (stop, listener) = watch::channel(false);
        let reader = tokio::spawn(receive(
            port,
            KEY.into(),
            Arc::new(move |m| tx.send(m).unwrap()),
            listener,
            Options::from_profile(&json!({"quicPreview":true})),
        ));
        tokio::time::timeout(Duration::from_secs(4), async {
            let rejected = rx.recv().await.unwrap();
            assert_eq!(rejected.metadata["ready"], false);
            assert_eq!(rejected.metadata["transport"], "quic");
            assert!(!rejected.metadata.to_string().contains("should-not-leak"));
            let fallback = rx.recv().await.unwrap();
            assert_eq!(fallback.metadata["ready"], true);
            assert_eq!(fallback.metadata["transport"], "lan");
            stop.send(true).unwrap();
            reader.await.unwrap();
            server.await.unwrap();
        })
        .await
        .unwrap();
    }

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
                        assert!(!req.headers().contains_key("X-Rebotarm-LAN"));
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
            Options::from_profile(&json!({"quicPreview":true,"lanPreview":false})),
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
