//! Read-only WS vs QUIC RGBD probe. Only accepts a local forwarded port and
//! the isolated fixture or a read-only wrist camera mirror on a Runtime Gateway.
//! Never prints preview credentials or pixels.
#![allow(dead_code)]
#[path = "../src/session/lan_preview.rs"]
mod lan_preview;
#[path = "../src/session/quic_preview.rs"]
mod quic_preview;
#[path = "../src/session/wire.rs"]
mod wire;

use futures_util::{SinkExt, StreamExt};
use quic_preview::Link;
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use tokio::time::{sleep_until, timeout};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{client::IntoClientRequest, Message},
};
use wire::WireFrame;

fn percentiles(mut numbers: Vec<f64>) -> [f64; 3] {
    numbers.sort_by(f64::total_cmp);
    [0.5, 0.95, 0.99]
        .map(|p| numbers[((numbers.len() as f64 * p).ceil() as usize).saturating_sub(1)])
}

fn stamp(image: &Value) -> Option<u64> {
    let stamp = &image["header"]["stamp"];
    let ns = stamp["nanosec"].as_u64()?;
    if ns >= 1_000_000_000 {
        return None;
    }
    stamp["sec"]
        .as_u64()?
        .checked_mul(1_000_000_000)?
        .checked_add(ns)
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let wrist = args.len() == 4 && args[3] == "--wrist-mirror";
    if (args.len() != 3 && !wrist) || !matches!(&*args[1], "ws" | "quic" | "lan" | "lan-quic") {
        return Err(
            "preview_probe <loopback-port> ws|quic|lan|lan-quic <seconds 3..300> [--wrist-mirror]"
                .into(),
        );
    }
    let port: u16 = args[0].parse()?;
    let secs: u64 = args[2].parse()?;
    if port == 0 || !(3..=300).contains(&secs) {
        return Err("Invalid duration or port".into());
    }
    let quic = matches!(&*args[1], "quic" | "lan-quic");
    let lan = matches!(&*args[1], "lan" | "lan-quic");
    let url = format!("ws://127.0.0.1:{port}");
    let (mut ctrl, _) = timeout(Duration::from_secs(4), connect_async(&url)).await??;
    ctrl.send(Message::Text(
        json!({"op":"hello","split_preview":true})
            .to_string()
            .into(),
    ))
    .await?;
    let hello: Value = timeout(Duration::from_secs(4), async {
        loop {
            let msg: Value = serde_json::from_str(ctrl.next().await.ok_or("EOF")??.to_text()?)?;
            if msg["op"] == "hello" {
                return Ok::<_, Box<dyn std::error::Error>>(msg);
            }
        }
    })
    .await??;
    if wrist && hello["runtime_gateway"] != true {
        return Err("Wrist mirror requires an isolated Runtime Gateway".into());
    }
    let key = hello["preview_key"]
        .as_str()
        .filter(|s| s.len() == 36 && s.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-'))
        .ok_or("Missing native key")?;
    let mut req = format!("{url}/preview/{key}").into_client_request()?;
    if lan {
        req.headers_mut()
            .insert("X-Rebotarm-LAN", lan_preview::VERSION.parse()?);
    }
    if quic {
        req.headers_mut()
            .insert("X-Rebotarm-Preview", "qd1".parse()?);
    }
    let (mut ws, _) = timeout(Duration::from_secs(4), connect_async(req))
        .await?
        .map_err(|_| "Preview connection failed")?;
    let ack: Value = serde_json::from_str(
        timeout(Duration::from_secs(4), ws.next())
            .await?
            .ok_or("No ack")??
            .to_text()?,
    )?;
    if ack["op"] != "preview_attached"
        || (ack.get("quic").is_some() != quic)
        || (ack.get("lan").is_some() != lan)
    {
        return Err("Unexpected preview negotiation".into());
    }
    let mut verifier = if lan {
        let (direct, verifier) = lan_preview::connect(&ack["lan"]).await?;
        ws = direct;
        Some(verifier)
    } else {
        None
    };
    let mut link = if quic {
        Some(timeout(Duration::from_secs(3), Link::connect(&ack["quic"])).await??)
    } else {
        None
    };
    let topics = if wrist {
        [
            "/cameras/left_arm/wrist/color/image_raw",
            "/cameras/left_arm/wrist/aligned_depth_to_color/image_raw",
            "/cameras/left_arm/wrist/color/camera_info",
        ]
    } else {
        ["/clock_test/rgb", "/clock_test/depth", "/clock_test/info"]
    };
    ctrl.send(Message::Text(
        json!({"op":"subscribe_rgbd","request_id":"probe","subscription_id":"bench",
        "rgb_topic":topics[0],"depth_topic":topics[1],
        "camera_info_topic":topics[2],"target_frame":"base_link",
        "max_width":320,"max_height":240,"max_fps":30,"detect_objects":false})
        .to_string()
        .into(),
    ))
    .await?;
    let mut rows = Vec::new();
    let mut initial = None;
    let mut raw_bytes = 0u64;
    let mut fallback = 0;
    let mut errors = 0;
    let mut failures = std::collections::BTreeMap::<&str, usize>::new();
    let mut max_skew = 0;
    let mut previous = 0;
    let start = Instant::now() + Duration::from_secs(3);
    let end = start + Duration::from_secs(secs);
    loop {
        let (frame, udp) = tokio::select! {
            _ = sleep_until(end.into())=> break,
            msg=ctrl.next()=> {
                let m:Value=serde_json::from_str(msg.ok_or("Control EOF")??.to_text()?)?;
                if m["op"]=="error" {return Err("Control error".into());}
                continue;
            },
            msg=ws.next()=> {
                let msg=msg.ok_or("Preview EOF")?.map_err(|_|"Preview socket read failed")?;
                let msg=if let Some(verifier)=&mut verifier { verifier.verify(msg)? } else { msg };
                if !msg.is_binary() {
                    if Instant::now() >= start {
                        // Only report known categories. Never log a frame, credential
                        // or an arbitrary message from the remote machine.
                        let value: Value = serde_json::from_str(msg.to_text()?)?;
                        let reason = value["tf_error"].as_str().unwrap_or("");
                        let category = if value["op"] != "rgbd_frame" {
                            "unexpected_text"
                        } else if reason.contains("STM32") || reason.contains("同步") {
                            "clock"
                        } else if reason.contains("RGBD") || reason.contains("时间戳") {
                            "pair_or_expiry"
                        } else if value.get("error").is_some() {
                            "image"
                        } else {
                            "tf"
                        };
                        *failures.entry(category).or_default() += 1;
                        errors += 1;
                    }
                    continue;
                }
                (WireFrame::parse(msg.into_data().as_ref().into(),true)?,false)
            },
            result=async{link.as_mut().unwrap().next().await},if link.is_some()=> {
                if result.is_err() {
                    eprintln!("attempts, packets, watermark, invalid, last error, missing per sequence: {:?}",
                        link.as_ref().unwrap().diagnostics());
                }
                (result?,true)
            }
        };
        let now = Instant::now();
        if now < start {
            initial = link.as_ref().map(Link::counters);
            continue;
        }
        if now >= end {
            break;
        }
        if udp != quic {
            fallback += 1;
            continue;
        }
        let m = &frame.metadata;
        let rgb_stamp = stamp(&m["rgb"]).ok_or("Invalid RGB stamp")?;
        let skew = rgb_stamp.abs_diff(stamp(&m["depth"]).ok_or("Invalid depth stamp")?);
        max_skew = max_skew.max(skew);
        if rgb_stamp <= previous || skew > if wrist { 50_000_000 } else { 0 } {
            return Err("Out-of-order or unpaired capture".into());
        }
        previous = rgb_stamp;
        if m["op"] != "rgbd_frame"
            || m["tf_ok"] != true
            || m["subscription_id"] != "bench"
            || m["rgb"]["width"] != 320
            || m["rgb"]["height"] != 200
            || m["depth"]["width"] != 320
            || m["depth"]["height"] != 200
            || m["data_length"] != 320000
            || m["frame_age_ms"].as_f64().ok_or("No source age")? + frame.source_age_ms as f64
                >= 500.
        {
            return Err("Unexpected RGBD data".into());
        }
        raw_bytes += frame.bytes.len() as u64;
        rows.push([
            (now - start).as_secs_f64() * 1000.,
            m["frame_age_ms"].as_f64().unwrap(),
            frame.source_age_ms as f64,
        ]);
    }
    let (mut bytes, mut packets, mut recovered, mut attempts) =
        link.as_ref().map(Link::counters).unwrap_or((
            raw_bytes
                + if lan {
                    rows.len() as u64 * lan_preview::HEADER as u64
                } else {
                    0
                },
            0,
            0,
            0,
        ));
    if let Some(before) = initial {
        bytes -= before.0;
        packets -= before.1;
        recovered -= before.2;
        attempts -= before.3;
    }
    ctrl.send(Message::Text(
        json!({"op":"unsubscribe_rgbd","request_id":"probe-stop"})
            .to_string()
            .into(),
    ))
    .await?;
    ctrl.close(None).await?;
    if rows.len() < 2 {
        return Err("No usable frames".into());
    }
    let summary = json!({"build":hello["bridge_build_id"],"mode":args[1],"seconds":secs,"frames":rows.len(),
       "wrist_mirror":wrist,"max_skew_ns":max_skew,
       "fps":rows.len() as f64/secs as f64,"frame_gaps_ms":percentiles(rows.windows(2).map(|w|w[1][0]-w[0][0]).collect()),
       "source_age_ms":percentiles(rows.iter().map(|r|r[1]).collect()),
       "quic_age_bound_ms":percentiles(rows.iter().map(|r|r[2]).collect()),"errors":errors,"error_categories":failures,"fallback":fallback,
       "raw_bytes":raw_bytes,"protocol_payload_bytes":bytes,"mbps":bytes as f64*8./secs as f64/1e6,
       "datagrams":packets,"recovered_chunks":recovered,"attempts_sampled":attempts,
       "samples":rows});
    println!("{summary}");
    if fallback != 0 || errors != 0 {
        return Err("Preview errors or unexpected fallback".into());
    }
    Ok(())
}
