//! Only a single-use preview attachment from the local SSH handshake can
//! select a LAN WebSocket. No commands, SSH key or QUIC credentials go here.
use super::wire::MAX_FRAME_BYTES;
use aws_lc_rs::{constant_time, hmac};
use futures_util::StreamExt;
use serde_json::{json, Value};
use socket2::{SockRef, TcpKeepalive};
use std::net::{Ipv4Addr, SocketAddrV4};
use std::time::Duration;
use tokio::net::TcpStream;
use tokio_tungstenite::{
    client_async_with_config,
    tungstenite::{protocol::WebSocketConfig, Message},
    MaybeTlsStream, WebSocketStream,
};

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;
pub(super) const HEADER: usize = 1 + 8 + 32;
pub(super) const VERSION: &str = "ws2";

/// The SSH handshake delivers a different key per attachment. Only the
/// single-use URL token, never this key, travels on the cleartext socket.
pub(super) struct Verifier {
    key: hmac::Key,
    counter: u64,
}

impl Verifier {
    fn new(offer: &Value) -> Option<Self> {
        let hex = offer["mac_key"].as_str()?;
        if hex.len() != 64 || !hex.bytes().all(|x| x.is_ascii_hexdigit()) {
            return None;
        }
        let mut bytes = [0u8; 32];
        for (i, byte) in bytes.iter_mut().enumerate() {
            *byte = u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).ok()?;
        }
        Some(Self {
            key: hmac::Key::new(hmac::HMAC_SHA256, &bytes),
            counter: 0,
        })
    }

    pub(super) fn verify(&mut self, msg: Message) -> Result<Message, &'static str> {
        const INVALID: &str = "内网预览帧验证失败";
        let Message::Binary(bytes) = msg else {
            return Err(INVALID);
        };
        if bytes.len() <= HEADER || bytes.len() > HEADER + MAX_FRAME_BYTES {
            return Err(INVALID);
        }
        let expected = self.counter.checked_add(1).ok_or(INVALID)?;
        if bytes[1..9] != expected.to_be_bytes() {
            return Err("内网预览帧序号不连续");
        }
        let mut mac = hmac::Context::with_key(&self.key);
        mac.update(&bytes[..9]);
        mac.update(&bytes[HEADER..]);
        constant_time::verify_slices_are_equal(mac.sign().as_ref(), &bytes[9..HEADER])
            .map_err(|_| INVALID)?;
        let payload = bytes.slice(HEADER..);
        let verified = match bytes[0] {
            1 => Message::Text(payload.try_into().map_err(|_| INVALID)?),
            2 => Message::Binary(payload),
            _ => return Err(INVALID),
        };
        self.counter = expected;
        Ok(verified)
    }
}

fn destination(offer: &Value) -> Option<(SocketAddrV4, &str)> {
    let addr = offer["endpoint"].as_str()?.parse::<SocketAddrV4>().ok()?;
    if addr.port() == 0
        || !(addr.ip().is_private()
            || addr.ip().is_link_local()
            || *addr.ip() == Ipv4Addr::LOCALHOST)
    {
        return None;
    }
    let token = offer["token"].as_str()?;
    (token.len() == 36
        && token.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_hexdigit(),
        }))
    .then_some((addr, token))
}

pub(super) async fn connect(offer: &Value) -> Result<(Socket, Verifier), &'static str> {
    let (addr, token) = destination(offer).ok_or("内网预览地址或令牌无效")?;
    let verifier = Verifier::new(offer).ok_or("内网预览缺少有效的帧校验密钥")?;
    // One deadline covers TCP connect, upgrade and attachment. Suppress all
    // remote errors so the one-shot URL cannot end up in the Terminal.
    tokio::time::timeout(Duration::from_millis(1500), async {
        let tcp = TcpStream::connect(addr)
            .await
            .map_err(|_| "内网预览连接失败")?;
        tcp.set_nodelay(true).map_err(|_| "内网预览套接字不可用")?;
        // Preview subscriptions can be idle indefinitely, so use TCP probes
        // rather than treating the absence of image frames as a disconnect.
        let keepalive = TcpKeepalive::new()
            .with_time(Duration::from_secs(3))
            .with_interval(Duration::from_secs(1))
            .with_retries(3);
        SockRef::from(&tcp)
            .set_tcp_keepalive(&keepalive)
            .map_err(|_| "内网预览连接保活不可用")?;
        let config = WebSocketConfig::default()
            .max_message_size(Some(MAX_FRAME_BYTES + HEADER))
            .max_frame_size(Some(MAX_FRAME_BYTES + HEADER));
        let (mut socket, _) = client_async_with_config(
            format!("ws://{addr}/lan/{token}"),
            MaybeTlsStream::Plain(tcp),
            Some(config),
        )
        .await
        .map_err(|_| "内网预览握手失败")?;
        let ack = socket
            .next()
            .await
            .ok_or("内网预览握手中断")?
            .map_err(|_| "内网预览握手失败")?;
        if !ack.is_text()
            || ack.len() > 256
            || serde_json::from_slice::<Value>(&ack.into_data()).ok()
                != Some(json!({"op":"lan_preview_attached"}))
        {
            return Err("内网预览握手响应无效");
        }
        Ok((socket, verifier))
    })
    .await
    .map_err(|_| "内网预览握手超时")?
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    const TOKEN: &str = "11223344-5566-7788-99aa-bbccddeeff00";
    pub(crate) const MAC_KEY: &str =
        "1212121212121212121212121212121212121212121212121212121212121212";

    pub(crate) fn signed(op: u8, counter: u64, payload: &[u8]) -> Message {
        let key = hmac::Key::new(hmac::HMAC_SHA256, &[0x12; 32]);
        let mut buf = vec![op];
        buf.extend_from_slice(&counter.to_be_bytes());
        buf.extend_from_slice(payload);
        let tag = hmac::sign(&key, &buf);
        buf.splice(9..9, tag.as_ref().iter().copied());
        Message::binary(buf)
    }

    #[test]
    fn rejects_missing_invalid_and_wrong_bindings() {
        assert!(Verifier::new(&json!({})).is_none());
        for key in [
            String::new(),
            "a".repeat(63),
            "ø".repeat(32),
            "0".repeat(65),
            "+1".repeat(32),
        ] {
            assert!(Verifier::new(&json!({"mac_key":key})).is_none());
        }
        let mut wrong = Verifier::new(&json!({"mac_key":"34".repeat(32)})).unwrap();
        assert!(wrong.verify(signed(2, 1, b"bytes")).is_err());
    }

    #[test]
    fn authenticates_order_opcode_and_payload_before_decoding() {
        let mut decoder = Verifier::new(&json!({"mac_key": MAC_KEY})).unwrap();
        let body = r#"{"op":"rgbd_frame","tf_ok":false}"#;
        let text = signed(1, 1, body.as_bytes());
        // Independent HMAC-SHA256 vector for 01 || u64be(1) || UTF-8 body.
        assert_eq!(
            text.clone().into_data()[9..HEADER]
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect::<String>(),
            "13c875276895c442a2b4cb972229d0c789348a634a073729e9ba9bafc472fda9"
        );
        for offset in [0, 8, 9, HEADER, text.len() - 1] {
            let mut bytes = text.clone().into_data().to_vec();
            bytes[offset] ^= 1;
            assert!(decoder.verify(Message::binary(bytes)).is_err());
        }
        for invalid in [
            Message::Text(body.into()),
            Message::Ping(Default::default()),
            Message::binary(vec![0; HEADER]),
            signed(9, 1, b"payload"),
            signed(1, 1, &[0xff]),
            signed(2, 0, b"payload"),
            signed(2, 2, b"payload"),
        ] {
            assert!(decoder.verify(invalid).is_err());
        }
        assert_eq!(
            decoder.verify(text.clone()).unwrap().to_text().unwrap(),
            body
        );
        assert!(decoder.verify(text).is_err());
        let binary = signed(2, 2, &[1, 2, 3]);
        let original = binary.clone().into_data();
        let result = decoder.verify(binary).unwrap().into_data();
        assert_eq!(result.as_ref(), &[1, 2, 3]);
        assert_eq!(result.as_ptr(), original[HEADER..].as_ptr());
        decoder.counter = u64::MAX;
        assert!(decoder.verify(signed(2, 0, b"wrapped")).is_err());
    }

    #[test]
    fn only_literal_lan_ipv4_and_one_uuid_path_component() {
        for endpoint in [
            "127.0.0.1:1",
            "10.1.2.3:99",
            "172.31.0.1:9999",
            "192.168.9.5:42",
            "169.254.23.56:65535",
        ] {
            assert!(destination(&json!({"endpoint":endpoint, "token":TOKEN})).is_some());
        }
        for endpoint in [
            "127.0.0.2:8778",
            "localhost:80",
            "127.0.0.1:0",
            "0.0.0.0:42",
            "203.0.113.9:99",
            "[::1]:8300",
            "127.0.0.1:81/foo",
            "10.1.2.3@localhost:99",
        ] {
            assert!(destination(&json!({"endpoint":endpoint, "token":TOKEN})).is_none());
        }
        for token in ["", "11223344-5566-7788-99aa-bbccddeeff0/", &"a".repeat(36)] {
            assert!(destination(&json!({"endpoint":"127.0.0.1:9999", "token":token})).is_none());
        }
    }

    #[tokio::test]
    async fn no_wait_for_unresponsive_direct_handshake_after_deadline() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let offer = json!({"endpoint":listener.local_addr().unwrap().to_string(), "token":TOKEN, "mac_key":MAC_KEY});
        let err = tokio::time::timeout(Duration::from_secs(3), connect(&offer))
            .await
            .unwrap()
            .err()
            .unwrap();
        assert_eq!(err, "内网预览握手超时");
    }
}
