use super::*;
use quinn::crypto::rustls::QuicServerConfig;
use rustls::pki_types::PrivatePkcs8KeyDer;
use serde_json::json;
use tokio::time::timeout;

fn fixture(seq: u64, bytes: usize, age: u32) -> Vec<u8> {
    let meta = json!({"op":"rgbd_frame","tf_ok":true,"subscription_id":"test",
        "preview_sequence":seq,"data_length":bytes,"frame_age_ms":age})
    .to_string();
    let mut frame = b"RCD1".to_vec();
    frame.extend_from_slice(&(meta.len() as u32).to_be_bytes());
    frame.extend_from_slice(meta.as_bytes());
    frame.extend((0..bytes).map(|i| (i % 251) as u8));
    frame
}

fn packets(seq: u64, plain: &[u8], compressed: bool) -> Vec<Vec<u8>> {
    let bytes = if compressed {
        let mut delta = plain.to_vec();
        for i in 6..plain.len() {
            delta[i] = plain[i].wrapping_sub(plain[i - 6]);
        }
        zstd::bulk::compress(&delta, 1).unwrap()
    } else {
        plain.to_vec()
    };
    let mut header = b"RQD1".to_vec();
    header.extend_from_slice(&seq.to_be_bytes());
    header.extend_from_slice(&1000u64.to_be_bytes());
    header.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
    header.extend_from_slice(&(plain.len() as u32).to_be_bytes());
    header.extend_from_slice(&crc32fast::hash(plain).to_be_bytes());
    let mut out = vec![];
    for (idx, chunk) in bytes.chunks(CHUNK).enumerate() {
        let mut p = header.clone();
        p.extend_from_slice(&(idx as u16).to_be_bytes());
        p.extend_from_slice(&[compressed as u8, 0]);
        p.extend_from_slice(chunk);
        out.push(p);
    }
    let mut parity = out[0][..HEADER].to_vec();
    parity[35] = 1;
    parity.resize(HEADER + CHUNK, 0);
    for p in out.iter().take(GROUP) {
        for (a, b) in parity[HEADER..].iter_mut().zip(&p[HEADER..]) {
            *a ^= *b;
        }
    }
    out.push(parity);
    out
}

#[test]
fn recovers_one_loss_in_mixed_order_and_keeps_latest_only() {
    let frame = fixture(7, CHUNK * 13 + 15, 42);
    let mut parts = packets(7, &frame, false);
    parts.remove(2);
    parts.reverse();
    let mut d = Decoder::default();
    let at = Instant::now();
    assert!(d.receive(&parts[1], at).is_none());
    let frames: Vec<_> = parts.iter().filter_map(|p| d.receive(p, at)).collect();
    assert_eq!(frames.len(), 1);
    assert_eq!(&*frames[0].0.bytes, &frame);
    assert_eq!(d.recovered, 1);
    assert!(parts.iter().all(|p| d.receive(p, at).is_none()));
    let compressed = packets(8, &fixture(8, 4096, 0), true);
    let (frame, _) = d.receive(&compressed[0], at).unwrap();
    assert_eq!(&*frame.bytes, &fixture(8, 4096, 0));
    assert!(d.receive(&compressed[1], at).is_none());
    assert!(!d.advance(7));
}

#[test]
fn old_compression_is_not_accepted_as_a_predictor_frame() {
    let at = Instant::now();
    let mut decoder = Decoder::default();
    let source = fixture(8, 4096, 0);
    let old = zstd::bulk::compress(&source, 1).unwrap();
    assert!(old.len() < CHUNK);
    let mut packet = packets(8, &source, true).remove(0);
    packet.truncate(HEADER);
    packet[20..24].copy_from_slice(&(old.len() as u32).to_be_bytes());
    packet.extend(old);
    assert!(decoder.receive(&packet, at).is_none());
    assert_eq!(decoder.last_error, Some("CRC32"));
    assert_eq!(decoder.invalid, 1);
    let next = fixture(9, 4096, 0);
    let (frame, _) = decoder.receive(&packets(9, &next, true)[0], at).unwrap();
    assert_eq!(&*frame.bytes, &next);
    assert_eq!(decoder.last_error, None);
}

#[test]
fn bounded_reassembly_drops_partial_stale_malformed_or_mixed_data() {
    let at = Instant::now();
    let mut d = Decoder::default();
    let parts = packets(1, &fixture(1, 6000, 0), false);
    for p in &parts[2..] {
        assert!(d.receive(p, at).is_none());
    }
    assert!(d.receive(&parts[0], at + Duration::from_secs(1)).is_none());
    for i in 2..20 {
        let p = packets(i, &fixture(i, 4000, 0), false);
        assert!(d.receive(&p[0], at).is_none());
        assert!(d.active.len() <= 3);
    }
    assert!(d.advance(21));
    assert!(d.active.is_empty());
    let mut bad = packets(22, &fixture(22, 150, 5), false)[0].clone();
    for i in 0..bad.len() {
        assert!(d.receive(&bad[..i], at).is_none());
    }
    let mut missing_stamp = bad.clone();
    missing_stamp[12..20].fill(0);
    assert!(d.receive(&missing_stamp, at).is_none());
    for i in [0, 20, 24, 28, 32, 34, 35, HEADER] {
        bad[i] ^= 0xff;
        assert!(Decoder::default().receive(&bad, at).is_none(), "offset {i}");
        bad[i] ^= 0xff;
    }
    assert!(d
        .receive(&packets(23, &fixture(23, 40, 500), false)[0], at)
        .is_none());
    assert!(d
        .receive(&packets(24, &fixture(25, 40, 0), false)[0], at)
        .is_none());
    let mut control = fixture(26, 40, 0);
    control[..4].copy_from_slice(b"RCR1");
    assert!(d.receive(&packets(26, &control, false)[0], at).is_none());
    assert!(d
        .receive(&packets(27, &fixture(27, 40, 0), false)[0], at)
        .is_some());
}

fn server() -> (Endpoint, Value) {
    let key = rcgen::generate_simple_self_signed(vec![NAME.to_string()]).unwrap();
    let der = key.cert.der().clone();
    let pkey = PrivatePkcs8KeyDer::from(key.signing_key.serialize_der());
    let mut crypto = rustls::ServerConfig::builder_with_provider(Arc::new(
        rustls::crypto::aws_lc_rs::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .unwrap()
    .with_no_client_auth()
    .with_single_cert(vec![der.clone()], pkey.into())
    .unwrap();
    crypto.alpn_protocols = vec![PROTOCOL.to_vec()];
    let cfg =
        quinn::ServerConfig::with_crypto(Arc::new(QuicServerConfig::try_from(crypto).unwrap()));
    let endpoint = Endpoint::server(cfg, "127.0.0.1:0".parse().unwrap()).unwrap();
    let cert = der.iter().map(|b| format!("{b:02x}")).collect::<String>();
    let offer = json!({"endpoint":endpoint.local_addr().unwrap().to_string(),"cert":cert,"secret":"ab".repeat(32)});
    (endpoint, offer)
}

#[tokio::test]
async fn real_quic_loopback_enforces_pin_and_conservative_age() {
    timeout(Duration::from_secs(5), async {
        let (endpoint, offer) = server();
        let (_other, mut wrong) = server();
        wrong["endpoint"] = offer["endpoint"].clone();
        let task = tokio::spawn(async move {
            assert!(endpoint.accept().await.unwrap().await.is_err());
            let conn = endpoint.accept().await.unwrap().await.unwrap();
            let ping = conn.read_datagram().await.unwrap();
            assert_eq!(ping.len(), 40);
            assert_eq!(&ping[..32], &[0xab; 32]);
            let mut ack = b"RQA1".to_vec();
            ack.extend_from_slice(&ping[32..]);
            ack.extend_from_slice(&1000u64.to_be_bytes());
            ack.extend_from_slice(&0u64.to_be_bytes());
            conn.send_datagram(ack.into()).unwrap();
            tokio::time::sleep(Duration::from_millis(35)).await;
            for seq in [1, 2] {
                let f = fixture(seq, 100, if seq == 1 { 495 } else { 20 });
                conn.send_datagram(packets(seq, &f, false).remove(0).into())
                    .unwrap();
            }
            conn.closed().await;
        });
        assert!(Link::connect(&wrong).await.is_err());
        let mut link = Link::connect(&offer).await.unwrap();
        let f = link.next().await.unwrap();
        assert_eq!(f.metadata["preview_sequence"], 2);
        assert!(f.source_age_ms >= 30);
        assert!(!link.accept_ws(&f));
        assert!(link.counters().0 > 0);
        drop(link);
        task.await.unwrap();
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn rejects_untrusted_endpoints_before_any_handshake() {
    let (_ep, mut offer) = server();
    for address in [
        "0.0.0.0:123",
        "127.0.0.1:0",
        "198.51.100.1:80",
        "target:123",
    ] {
        offer["endpoint"] = json!(address);
        assert!(matches!(Link::connect(&offer).await, Err("QUIC 地址无效")));
    }
    offer["endpoint"] = json!("127.0.0.1:1");
    offer["secret"] = json!("fd");
    assert!(matches!(
        Link::connect(&offer).await,
        Err("QUIC 绑定数据无效")
    ));
}

#[tokio::test]
async fn live_ping_with_no_complete_frame_only_fails_if_frames_are_expected() {
    timeout(Duration::from_secs(7), async {
        let (endpoint, offer) = server();
        let task = tokio::spawn(async move {
            let conn = endpoint.accept().await.unwrap().await.unwrap();
            let mut attempt = 0_u64;
            let start = Instant::now();
            while let Ok(ping) = conn.read_datagram().await {
                let mut ack = b"RQA1".to_vec();
                ack.extend_from_slice(&ping[32..]);
                ack.extend_from_slice(&(1000 + start.elapsed().as_micros() as u64).to_be_bytes());
                if start.elapsed() > Duration::from_millis(1100) {
                    attempt += 1;
                }
                ack.extend_from_slice(&attempt.to_be_bytes());
                let _ = conn.send_datagram(ack.into());
            }
        });
        let mut link = Link::connect(&offer).await.unwrap();
        let start = Instant::now();
        assert_eq!(link.next().await.unwrap_err(), "QUIC 图像连续缺帧");
        assert!(start.elapsed() > Duration::from_secs(2));
        drop(link);
        task.await.unwrap();
    })
    .await
    .unwrap();
}
