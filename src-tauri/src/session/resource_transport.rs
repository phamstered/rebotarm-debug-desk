//! Serial, lazy resource connection. The control reader and its reserved
//! command slots never wait for mesh bytes. An in-flight response is consumed
//! only by its own request; cancellation discards that socket.
use super::transport::{message_frame, Outbound};
use super::wire::{WireFrame, MAX_FRAME_BYTES};
use futures_util::{SinkExt, StreamExt};
use serde_json::Value;
use std::time::Duration;
use tokio::sync::{mpsc, oneshot, watch};
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{protocol::WebSocketConfig, Message},
    MaybeTlsStream, WebSocketStream,
};

type Socket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;
type Response = Result<WireFrame, String>;
type Request = (Outbound, oneshot::Sender<Response>);
pub(super) struct Resources(mpsc::Sender<Request>);

impl Resources {
    pub(super) fn negotiate(
        port: u16,
        hello: &mut WireFrame,
        mut stop: watch::Receiver<bool>,
    ) -> Result<Option<Self>, String> {
        let Some(key) = hello
            .metadata
            .as_object_mut()
            .and_then(|m| m.remove("resource_key"))
        else {
            return Ok(None);
        };
        let key = key
            .as_str()
            .filter(|s| s.len() == 36 && s.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-'))
            .ok_or("Bridge 资源通道标识无效")?;
        let url = format!("ws://127.0.0.1:{port}/resources/{key}");
        hello.metadata["split_resources"] = Value::Bool(true);
        hello.bytes = hello.metadata.to_string().into_bytes().into();
        let (tx, mut rx) = mpsc::channel::<Request>(64);
        tokio::spawn(async move {
            let mut connection = None;
            loop {
                let Some((request, mut responder)) = (tokio::select! {
                    biased;
                    _ = stop.changed() => return,
                    request = rx.recv() => request,
                }) else {
                    return;
                };
                let result = tokio::select! {
                    biased;
                    _ = stop.changed() => return,
                    _ = responder.closed() => continue,
                    response = fetch(&url, &mut connection, request) => response,
                };
                let _ = responder.send(result);
            }
        });
        Ok(Some(Self(tx)))
    }

    pub(super) async fn request(&self, request: Outbound, timeout: Duration) -> Response {
        let (tx, rx) = oneshot::channel();
        self.0
            .try_send((request, tx))
            .map_err(|_| "Bridge 资源队列已满或已关闭")?;
        tokio::time::timeout(timeout, rx)
            .await
            .map_err(|_| "Bridge 资源读取超时")?
            .map_err(|_| "Bridge 资源会话已关闭")?
    }
}

async fn read(socket: &mut Socket) -> Response {
    loop {
        let message = socket
            .next()
            .await
            .ok_or("Bridge 资源通道已断开")?
            .map_err(|e| format!("Bridge 资源通道读取失败：{e}"))?;
        if let Some(frame) = message_frame(message)? {
            return Ok(frame);
        }
    }
}

async fn connect(url: &str) -> Result<Socket, String> {
    let config = WebSocketConfig::default()
        .max_message_size(Some(MAX_FRAME_BYTES))
        .max_frame_size(Some(MAX_FRAME_BYTES));
    let (mut socket, _) = connect_async_with_config(url, Some(config), true)
        .await
        .map_err(|_| "Bridge 资源通道连接失败")?;
    let ready = read(&mut socket).await?;
    if ready.op() != "resource_attached" || ready.request_id().is_some() {
        return Err("Bridge 资源通道握手无效".into());
    }
    Ok(socket)
}

async fn fetch(url: &str, connection: &mut Option<Socket>, request: Outbound) -> Response {
    let mut socket = match connection.take() {
        Some(socket) => socket,
        None => tokio::time::timeout(Duration::from_secs(5), connect(url))
            .await
            .map_err(|_| "Bridge 资源通道握手超时")??,
    };
    if request.permit.is_some_and(|permit| !permit()) {
        *connection = Some(socket);
        return Err("资源请求已失效".into());
    }
    socket
        .send(Message::Text(request.text.into()))
        .await
        .map_err(|e| format!("Bridge 资源请求发送失败：{e}"))?;
    let frame = read(&mut socket).await?;
    if frame.request_id() != Some(request.id.as_str())
        || !matches!(frame.op(), "resource" | "error")
    {
        return Err("Bridge 资源通道响应不匹配".into());
    }
    *connection = Some(socket);
    Ok(frame)
}

#[cfg(test)]
mod tests {
    use super::super::transport::Transport;
    use super::*;
    use serde_json::json;
    use std::sync::Arc;
    use tokio::net::{TcpListener, TcpStream};
    use tokio_tungstenite::{accept_async, accept_hdr_async, WebSocketStream};

    const KEY: &str = "aabbccdd-0011-2233-4455-66778899aabb";
    const WAIT: Duration = Duration::from_secs(5);

    async fn attach(listener: &TcpListener) -> WebSocketStream<TcpStream> {
        let mut socket = accept_hdr_async(
            listener.accept().await.unwrap().0,
            |request: &tokio_tungstenite::tungstenite::handshake::server::Request, response| {
                assert_eq!(request.uri().path(), format!("/resources/{KEY}"));
                Ok(response)
            },
        )
        .await
        .unwrap();
        socket
            .send(Message::Text(r#"{"op":"resource_attached"}"#.into()))
            .await
            .unwrap();
        socket
    }

    async fn next(socket: &mut WebSocketStream<TcpStream>) -> Value {
        let message = tokio::time::timeout(WAIT, socket.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        serde_json::from_str(&message.into_text().unwrap()).unwrap()
    }

    #[tokio::test]
    async fn stalled_read_isolated_correlates_only_own_replies_and_stops_with_owner() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (reading, started) = oneshot::channel();
        let (download, stalled) = oneshot::channel();
        let server = tokio::spawn(async move {
            let mut main = accept_async(listener.accept().await.unwrap().0)
                .await
                .unwrap();
            assert_eq!(next(&mut main).await["split_resources"], true);
            main.send(Message::Text(
                json!({"op":"hello", "resource_key":KEY}).to_string().into(),
            ))
            .await
            .unwrap();
            let mut first = attach(&listener).await;
            assert_eq!(next(&mut first).await["op"], "resource");
            reading.send(()).unwrap();
            // Client must be able to issue control queries before this file completes.
            let query = next(&mut main).await;
            assert_eq!(query["op"], "topics");
            main.send(Message::Text(query.to_string().into()))
                .await
                .unwrap();
            first
                .send(Message::Text(
                    r#"{"op":"resource","request_id":"wrong"}"#.into(),
                ))
                .await
                .unwrap();
            let mut second = attach(&listener).await;
            let mut header = next(&mut second).await;
            assert_eq!(header["uri"], "package://fixture/next.stl");
            header["data_length"] = json!(3);
            let meta = header.to_string();
            let mut raw = b"RCR1".to_vec();
            raw.extend((meta.len() as u32).to_be_bytes());
            raw.extend(meta.as_bytes());
            raw.extend(b"123");
            second.send(Message::Binary(raw.into())).await.unwrap();
            assert_eq!(next(&mut second).await["uri"], "package://fixture/last.stl");
            download.send(()).unwrap();
            assert!(tokio::time::timeout(WAIT, second.next())
                .await
                .unwrap()
                .is_none_or(|message| message.is_err() || message.unwrap().is_close()));
        });
        let transport = Arc::new(
            Transport::connect(
                port,
                11,
                Arc::new(|_| panic!("unsolicited")),
                Arc::new(|_| {}),
            )
            .await
            .unwrap(),
        );
        assert_eq!(transport.hello.metadata["split_resources"], true);
        assert!(transport.hello.metadata.get("resource_key").is_none());
        assert!(!std::str::from_utf8(&transport.hello.bytes)
            .unwrap()
            .contains(KEY));
        let request = |file: &'static str| {
            let transport = transport.clone();
            tokio::spawn(async move {
                transport
                    .request(
                        json!({"op":"resource", "encoding":"binary",
                    "uri":format!("package://fixture/{file}.stl")}),
                        WAIT,
                    )
                    .await
            })
        };
        let wrong = request("first");
        tokio::time::timeout(WAIT, started).await.unwrap().unwrap();
        assert_eq!(
            transport
                .request(json!({"op":"topics"}), WAIT)
                .await
                .unwrap()
                .op(),
            "topics"
        );
        assert!(wrong.await.unwrap().unwrap_err().contains("响应不匹配"));
        let frame = request("next").await.unwrap().unwrap();
        assert!(frame.binary && frame.bytes.ends_with(b"123"));
        let last = request("last");
        tokio::time::timeout(WAIT, stalled).await.unwrap().unwrap();
        transport.close();
        assert!(last.await.unwrap().unwrap_err().contains("资源会话已关闭"));
        server.await.unwrap();
    }

    #[tokio::test]
    async fn no_untrusted_endpoint_paths_from_hello() {
        let (_tx, rx) = watch::channel(false);
        let mut hello = WireFrame::parse(
            br#"{"op":"hello","resource_key":"../../evil"}"#.as_slice().into(),
            false,
        )
        .unwrap();
        assert!(Resources::negotiate(1234, &mut hello, rx).is_err());
    }
}
