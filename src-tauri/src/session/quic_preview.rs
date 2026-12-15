//! Optional receive-only RGBD datagrams. The pinned certificate, endpoint and
//! challenge come exclusively from the authenticated native preview socket.
use super::wire::WireFrame;
use quinn::{crypto::rustls::QuicClientConfig, rustls, Connection, Endpoint};
use serde_json::Value;
use std::collections::BTreeMap;
use std::net::{Ipv4Addr, SocketAddrV4};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::time::{interval, Interval, MissedTickBehavior};

const MAX_BYTES: usize = 8 * 1024 * 1024;
const CHUNK: usize = 1100;
const GROUP: usize = 12;
const HEADER: usize = 36;
const PROTOCOL: &[u8] = b"rebotarm-rgbd-v1";
const NAME: &str = "rebotarm.invalid";
const EXPIRED: Duration = Duration::from_millis(200);

fn word(bytes: &[u8]) -> u64 {
    u64::from_be_bytes(bytes.try_into().unwrap())
}

fn uint(bytes: &[u8]) -> usize {
    u32::from_be_bytes(bytes.try_into().unwrap()) as usize
}

fn unhex(value: &Value, max_bytes: usize) -> Option<Vec<u8>> {
    let s = value.as_str()?;
    if !s.is_ascii() || s.len() % 2 != 0 || s.len() > max_bytes * 2 {
        return None;
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).ok())
        .collect()
}

#[derive(Clone, Copy, PartialEq)]
struct Meta {
    seq: u64,
    stamp_us: u64,
    size: usize,
    raw: usize,
    crc: u32,
    compressed: bool,
}

impl Meta {
    fn parse(packet: &[u8]) -> Option<(Self, usize, bool)> {
        if packet.len() < HEADER || &packet[..4] != b"RQD1" {
            return None;
        }
        let m = Self {
            seq: word(&packet[4..12]),
            stamp_us: word(&packet[12..20]),
            size: uint(&packet[20..24]),
            raw: uint(&packet[24..28]),
            crc: uint(&packet[28..32]) as u32,
            compressed: packet[34] == 1,
        };
        let idx = u16::from_be_bytes([packet[32], packet[33]]) as usize;
        let parity = packet[35] == 1;
        if m.seq == 0
            || m.stamp_us == 0
            || m.size == 0
            || m.size > m.raw
            || m.raw > MAX_BYTES
            || packet[34] > 1
            || packet[35] > 1
            || m.compressed != (m.size < m.raw)
            || idx * CHUNK >= m.size
            || (parity && idx % GROUP != 0)
        {
            return None;
        }
        let n = if parity {
            CHUNK
        } else {
            CHUNK.min(m.size - idx * CHUNK)
        };
        (packet.len() == HEADER + n).then_some((m, idx, parity))
    }
}

struct Frame {
    meta: Meta,
    started: Instant,
    data: Vec<u8>,
    present: Vec<bool>,
    parity: Vec<Option<Vec<u8>>>,
    remaining: usize,
    recovered: usize,
}

impl Frame {
    fn new(meta: Meta, now: Instant) -> Self {
        let count = meta.size.div_ceil(CHUNK);
        Self {
            meta,
            started: now,
            data: vec![0; meta.size],
            present: vec![false; count],
            parity: vec![None; count.div_ceil(GROUP)],
            remaining: count,
            recovered: 0,
        }
    }

    fn accept(&mut self, idx: usize, parity: bool, body: &[u8]) {
        let group = idx / GROUP;
        if parity {
            if self.parity[group].is_some() {
                return;
            }
            self.parity[group] = Some(body.to_vec());
        } else {
            if self.present[idx] {
                return;
            }
            self.data[idx * CHUNK..idx * CHUNK + body.len()].copy_from_slice(body);
            self.present[idx] = true;
            self.remaining -= 1;
        }
        let Some(xor) = self.parity[group].as_mut() else {
            return;
        };
        let range = group * GROUP..((group + 1) * GROUP).min(self.present.len());
        let mut missing = range.clone().filter(|&i| !self.present[i]);
        let Some(index) = missing.next() else {
            return;
        };
        if missing.next().is_some() {
            return;
        }
        for i in range.filter(|&i| i != index) {
            let bytes = &self.data[i * CHUNK..((i + 1) * CHUNK).min(self.meta.size)];
            for (x, b) in xor.iter_mut().zip(bytes) {
                *x ^= *b;
            }
        }
        let n = CHUNK.min(self.meta.size - index * CHUNK);
        self.data[index * CHUNK..index * CHUNK + n].copy_from_slice(&xor[..n]);
        self.present[index] = true;
        self.remaining -= 1;
        self.recovered += 1;
    }

    fn decode(self) -> Result<WireFrame, &'static str> {
        let bytes = if self.meta.compressed {
            // Use the bounded, single-shot API. Never stream an unbounded
            // decompression into a growable destination.
            let mut raw = zstd::bulk::decompress(&self.data, self.meta.raw).map_err(|_| "zstd")?;
            // Inverse modulo-256 six-byte predictor for RGB8 + Z16.
            for i in 6..raw.len() {
                raw[i] = raw[i].wrapping_add(raw[i - 6]);
            }
            raw
        } else {
            self.data
        };
        if bytes.len() != self.meta.raw || !bytes.starts_with(b"RCD1") {
            return Err("RCD1");
        }
        if crc32fast::hash(&bytes) != self.meta.crc {
            return Err("CRC32");
        }
        let wire = WireFrame::parse(bytes.into(), true).map_err(|_| "envelope")?;
        let m = &wire.metadata;
        if m.get("request_id").is_some()
            || m.get("objects").is_some()
            || m["tf_ok"] != true
            || m["subscription_id"].as_str().unwrap_or_default().is_empty()
        {
            return Err("scope");
        }
        if m["preview_sequence"].as_u64() != Some(self.meta.seq) {
            return Err("sequence");
        }
        if !(0.0..500.0).contains(&m["frame_age_ms"].as_f64().ok_or("age")?) {
            return Err("stale");
        }
        Ok(wire)
    }
}

#[derive(Default)]
struct Decoder {
    active: BTreeMap<u64, Frame>,
    watermark: u64,
    recovered: u64,
    invalid: u64,
    last_error: Option<&'static str>,
}

impl Decoder {
    fn advance(&mut self, seq: u64) -> bool {
        if seq <= self.watermark {
            return false;
        }
        self.watermark = seq;
        self.active.retain(|&k, _| k > seq);
        true
    }

    fn receive(&mut self, packet: &[u8], now: Instant) -> Option<(WireFrame, u64)> {
        let (meta, index, parity) = Meta::parse(packet)?;
        if let Some(expired) = self
            .active
            .iter()
            .rev()
            .find(|(_, f)| now.duration_since(f.started) > EXPIRED)
            .map(|(&seq, _)| seq)
        {
            self.advance(expired);
        }
        if meta.seq <= self.watermark {
            return None;
        }
        if self.active.len() >= 3 && !self.active.contains_key(&meta.seq) {
            let oldest = *self.active.keys().next()?;
            if meta.seq < oldest {
                return None;
            }
            self.advance(oldest);
        }
        let frame = self
            .active
            .entry(meta.seq)
            .or_insert_with(|| Frame::new(meta, now));
        if frame.meta != meta {
            return None;
        }
        frame.accept(index, parity, &packet[HEADER..]);
        if frame.remaining > 0 {
            return None;
        }
        let done = self.active.remove(&meta.seq)?;
        self.advance(meta.seq);
        let recovered = done.recovered;
        let wire = done
            .decode()
            .inspect_err(|reason| {
                self.invalid += 1;
                self.last_error = Some(reason);
            })
            .ok()?;
        self.recovered += recovered as u64;
        self.last_error = None;
        Some((wire, meta.stamp_us))
    }
}

pub(super) struct Link {
    connection: Connection,
    _endpoint: Endpoint,
    secret: Vec<u8>,
    start: Instant,
    last_ack: Instant,
    ping: Interval,
    anchor: Option<(u64, u64)>,
    decoder: Decoder,
    // Counts attempted RGBD frames even if every data packet was lost.
    attempts: u64,
    waiting_since: Option<Instant>,
    bytes: u64,
    packets: u64,
}

impl Link {
    /// Read-only probe counters, without packet data or session credentials.
    #[allow(dead_code)]
    pub(super) fn diagnostics(
        &self,
    ) -> (u64, u64, u64, u64, Option<&'static str>, Vec<(u64, usize)>) {
        (
            self.attempts,
            self.packets,
            self.decoder.watermark,
            self.decoder.invalid,
            self.decoder.last_error,
            self.decoder
                .active
                .iter()
                .map(|(seq, f)| (*seq, f.remaining))
                .collect(),
        )
    }
    pub(super) async fn connect(offer: &Value) -> Result<Self, &'static str> {
        let addr = offer["endpoint"]
            .as_str()
            .and_then(|v| v.parse::<SocketAddrV4>().ok())
            .filter(|a| {
                a.port() != 0
                    && (a.ip().is_private()
                        || a.ip().is_link_local()
                        || *a.ip() == Ipv4Addr::LOCALHOST)
            })
            .ok_or("QUIC 地址无效")?;
        let secret = unhex(&offer["secret"], 32)
            .filter(|x| x.len() == 32)
            .ok_or("QUIC 绑定数据无效")?;
        let cert = unhex(&offer["cert"], 4096).ok_or("QUIC 证书无效")?;
        let mut roots = rustls::RootCertStore::empty();
        roots
            .add(cert.clone().into())
            .map_err(|_| "QUIC 证书无效")?;
        let mut crypto = rustls::ClientConfig::builder_with_provider(Arc::new(
            rustls::crypto::aws_lc_rs::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .map_err(|_| "QUIC TLS 初始化失败")?
        .with_root_certificates(roots)
        .with_no_client_auth();
        crypto.alpn_protocols = vec![PROTOCOL.to_vec()];
        let mut cfg = quinn::ClientConfig::new(Arc::new(
            QuicClientConfig::try_from(crypto).map_err(|_| "QUIC 协议初始化失败")?,
        ));
        let mut params = quinn::TransportConfig::default();
        params
            .max_concurrent_bidi_streams(0u32.into())
            .max_concurrent_uni_streams(0u32.into())
            .datagram_receive_buffer_size(Some(MAX_BYTES));
        cfg.transport_config(Arc::new(params));
        // Together with the 1248-byte IPv4 MTU on the sender, a 20-byte
        // destination CID lets MsQuic batch full RQD1 chunks without changing
        // the wire format or padding every application datagram.
        let mut endpoint_cfg = quinn::EndpointConfig::default();
        endpoint_cfg.cid_generator(|| Box::new(quinn_proto::RandomConnectionIdGenerator::new(20)));
        let socket = std::net::UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0))
            .map_err(|_| "QUIC 套接字不可用")?;
        let endpoint = Endpoint::new(endpoint_cfg, None, socket, Arc::new(quinn::TokioRuntime))
            .map_err(|_| "QUIC 套接字初始化失败")?;
        let connection = endpoint
            .connect_with(cfg, addr.into(), NAME)
            .map_err(|_| "QUIC 无法连接")?
            .await
            .map_err(|_| "QUIC 握手失败")?;
        let chain = connection
            .peer_identity()
            .and_then(|v| {
                v.downcast::<Vec<rustls::pki_types::CertificateDer<'static>>>()
                    .ok()
            })
            .ok_or("QUIC 身份无效")?;
        if chain.first().map(|c| c.as_ref()) != Some(cert.as_slice()) {
            return Err("QUIC 证书与 SSH 绑定不匹配");
        }
        let start = Instant::now();
        let mut ping = interval(Duration::from_millis(200));
        ping.set_missed_tick_behavior(MissedTickBehavior::Skip);
        let mut link = Self {
            connection,
            _endpoint: endpoint,
            secret,
            start,
            last_ack: start,
            ping,
            anchor: None,
            decoder: Decoder::default(),
            attempts: 0,
            waiting_since: None,
            bytes: 0,
            packets: 0,
        };
        while link.anchor.is_none() {
            link.poll().await?;
        }
        Ok(link)
    }

    pub(super) fn accept_ws(&mut self, frame: &WireFrame) -> bool {
        if frame.op() != "rgbd_frame" {
            return true;
        }
        match frame.metadata["preview_sequence"].as_u64() {
            Some(seq) => self.decoder.advance(seq),
            None => self.decoder.watermark == 0,
        }
    }

    async fn poll(&mut self) -> Result<Option<WireFrame>, &'static str> {
        tokio::select! {
            biased;
            _ = self.ping.tick() => {
                if self.last_ack.elapsed() > Duration::from_secs(1) {
                    return Err("QUIC 图像通道超时");
                }
                let mut ping = self.secret.clone();
                ping.extend_from_slice(&(self.start.elapsed().as_micros() as u64).to_be_bytes());
                self.connection.send_datagram(ping.into()).map_err(|_|"QUIC 心跳发送失败")?;
                Ok(None)
            }
            result = self.connection.read_datagram() => {
                let packet = result.map_err(|e|match e {
                    quinn::ConnectionError::ApplicationClosed(_) => "QUIC 绑定被拒绝",
                    quinn::ConnectionError::TimedOut => "QUIC 连接超时",
                    quinn::ConnectionError::TransportError(_) => "QUIC 传输失败",
                    quinn::ConnectionError::ConnectionClosed(_) => "QUIC 对端关闭传输",
                    _ => "QUIC 图像通道已断开"
                })?;
                let now = Instant::now();
                if packet.len()==28 && packet.starts_with(b"RQA1") {
                    let echoed = word(&packet[4..12]);
                    let server = word(&packet[12..20]);
                    let attempts = word(&packet[20..28]);
                    if echoed > self.start.elapsed().as_micros() as u64 ||
                        self.anchor.is_some_and(|(a,b)|echoed<=a || server<=b) {return Ok(None);}
                    self.anchor = Some((echoed,server));
                    self.last_ack = now;
                    // No source frames is normal when idle. Only declare
                    // loss when the sender has made multiple attempts.
                    if self.attempts < attempts && self.waiting_since.get_or_insert(now).elapsed() > Duration::from_secs(1) {
                        return Err(match self.decoder.last_error {
                            Some("CRC32") => "QUIC 图像 CRC32 校验持续失败，请检查两端编码版本",
                            Some(_) => "QUIC 图像未通过解码或帧校验",
                            None => "QUIC 图像连续缺帧",
                        });
                    }
                    self.attempts = self.attempts.max(attempts);
                    Ok(None)
                } else {
                    self.bytes += packet.len() as u64;
                    self.packets += 1;
                    let Some((mut frame,sent)) = self.decoder.receive(&packet, now) else { return Ok(None); };
                    let Some((echoed,server)) = self.anchor else {return Ok(None);};
                    // The client sent the ping *before* this server anchor.
                    // Charge a conservative age including delivery + assembly,
                    // without trusting synchronization of the wall clocks.
                    let elapsed = self.start.elapsed().as_micros() as i128;
                    let delay = elapsed - echoed as i128 + server as i128 - sent as i128;
                    if !(0..500000).contains(&delay) {return Ok(None);}
                    frame.source_age_ms = (delay as u64).div_ceil(1000);
                    if frame.metadata["frame_age_ms"].as_f64().unwrap_or(500.) + frame.source_age_ms as f64 >= 500. {
                        return Ok(None);
                    }
                    self.waiting_since = None;
                    Ok(Some(frame))
                }
            }
        }
    }

    pub(super) async fn next(&mut self) -> Result<WireFrame, &'static str> {
        loop {
            if let Some(frame) = self.poll().await? {
                return Ok(frame);
            }
        }
    }

    #[allow(dead_code)] // Used by the read-only preview_probe binary.
    pub(super) fn counters(&self) -> (u64, u64, u64, u64) {
        (
            self.bytes,
            self.packets,
            self.decoder.recovered,
            self.attempts,
        )
    }
}

impl Drop for Link {
    fn drop(&mut self) {
        self.connection.close(0u32.into(), b"");
    }
}

#[cfg(test)]
#[path = "quic_preview_tests.rs"]
mod tests;
