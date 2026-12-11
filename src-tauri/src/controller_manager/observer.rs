//! One app-owned read-only SSH/ROS worker. Each call obtains a fresh snapshot;
//! no snapshot cache or mutation retry. Cancellation drops the worker so a late
//! reply cannot satisfy a new request or cross a connection/profile change.
use serde_json::{json, Value};
use std::{
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout, Command},
    sync::{watch, Mutex as AsyncMutex},
};

const MAX_REPLY: u64 = 1_048_576;
/// Owned by one native connection runtime; invalidation cancels even queued reads.
#[derive(Default)]
pub struct Observer {
    pool: AsyncMutex<Option<Worker>>,
    generation: watch::Sender<u64>,
}
impl Observer {
    pub fn ticket(&self) -> watch::Receiver<u64> {
        self.generation.subscribe()
    }
    pub fn reset(&self) {
        self.generation
            .send_modify(|value| *value = value.wrapping_add(1));
        if let Ok(mut slot) = self.pool.try_lock() {
            slot.take();
        }
    }
    pub async fn snapshot(
        &self,
        mut ticket: watch::Receiver<u64>,
        key: String,
        command: Command,
    ) -> Result<Value, String> {
        if ticket.has_changed().unwrap_or(true) {
            return Err("Manager 查询连接已变更".into());
        }
        let generation = *ticket.borrow();
        let key = format!("{generation}:{key}");
        let result = tokio::select! {
            biased;
            _ = ticket.changed() => Err("Manager 查询连接已变更".into()),
            result = tokio::time::timeout(Duration::from_secs(25), query(&self.pool, key.clone(), command)) => {
                result.map_err(|_| "Manager 只读查询超时；状态待核验，未重发控制操作".to_string())?
            }
        };
        if *ticket.borrow() != generation {
            // A reset racing with a completed read must also discard its idle worker.
            if let Ok(mut slot) = self.pool.try_lock() {
                if slot.as_ref().is_some_and(|worker| worker.key == key) {
                    slot.take();
                }
            }
            return Err("Manager 查询连接已变更".into());
        }
        result
    }
}

struct Worker {
    key: String,
    child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    errors: Arc<Mutex<Vec<u8>>>,
    sequence: u64,
}
impl Worker {
    fn start(key: String, mut command: Command) -> Result<Self, String> {
        let mut child = command
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| e.to_string())?;
        let input = child.stdin.take().ok_or("Manager 查询输入不可用")?;
        let output = BufReader::new(child.stdout.take().ok_or("Manager 查询输出不可用")?);
        let mut stderr = child.stderr.take().ok_or("Manager 查询错误输出不可用")?;
        let errors = Arc::new(Mutex::new(Vec::new()));
        let captured = errors.clone();
        tokio::spawn(async move {
            let mut buffer = [0u8; 1024];
            while let Ok(n) = stderr.read(&mut buffer).await {
                if n == 0 {
                    break;
                }
                let mut log = captured.lock().unwrap();
                log.extend_from_slice(&buffer[..n]);
                let excess = log.len().saturating_sub(8192);
                log.drain(..excess);
            }
        });
        Ok(Self {
            key,
            child,
            input,
            output,
            errors,
            sequence: 0,
        })
    }
    fn usable(&mut self, key: &str) -> bool {
        self.key == key && matches!(self.child.try_wait(), Ok(None))
    }
    async fn read(&mut self) -> Result<Result<Value, String>, String> {
        self.sequence += 1;
        let line = format!("{}\n", json!({"id":self.sequence}));
        self.input
            .write_all(line.as_bytes())
            .await
            .map_err(|e| e.to_string())?;
        self.input.flush().await.map_err(|e| e.to_string())?;
        let mut response = Vec::new();
        (&mut self.output)
            .take(MAX_REPLY + 1)
            .read_until(b'\n', &mut response)
            .await
            .map_err(|e| e.to_string())?;
        if response.len() as u64 > MAX_REPLY || response.last() != Some(&b'\n') {
            let detail = String::from_utf8_lossy(&self.errors.lock().unwrap()).into_owned();
            return Err(format!(
                "Manager 只读通道关闭或响应过大；状态待核验。{detail}"
            ));
        }
        let value: Value =
            serde_json::from_slice(&response).map_err(|e| format!("Manager 只读响应无效：{e}"))?;
        if value["id"].as_u64() != Some(self.sequence) {
            return Err("Manager 只读响应编号不匹配".into());
        }
        if let Some(error) = value["error"].as_str() {
            return Ok(Err(error.into()));
        }
        if !value["snapshot"].is_object() {
            return Err("Manager 快照缺失".into());
        }
        Ok(Ok(value["snapshot"].clone()))
    }
}

async fn query(
    pool: &AsyncMutex<Option<Worker>>,
    key: String,
    command: Command,
) -> Result<Value, String> {
    let mut slot = pool.lock().await;
    // Move out while awaiting: timeout/cancellation kills, never reuses, an in-flight worker.
    let mut worker = match slot.take() {
        Some(mut worker) => {
            if worker.usable(&key) {
                worker
            } else {
                drop(worker);
                Worker::start(key, command)?
            }
        }
        None => Worker::start(key, command)?,
    };
    let result = worker.read().await?;
    *slot = Some(worker); // A bounded read failure preserves healthy DDS endpoints.
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fake(body: &str) -> Command {
        let mut c = Command::new("python3");
        c.args([
            "-u",
            "-c",
            &format!(
                "import json,sys,os,time\nfor line in sys.stdin:\n r=json.loads(line)\n {body}\n"
            ),
        ]);
        c
    }
    const PID_REPLY: &str = "print(json.dumps({'id':r['id'],'snapshot':{'pid':os.getpid(),'sequence':r['id']}}),flush=True)";

    #[tokio::test]
    async fn idle_for_31_seconds_keeps_pid_and_disconnect_replaces_it() {
        let observer = Observer::default();
        let a = observer
            .snapshot(observer.ticket(), "robot".into(), fake(PID_REPLY))
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_secs(31)).await;
        let b = observer
            .snapshot(observer.ticket(), "robot".into(), fake(PID_REPLY))
            .await
            .unwrap();
        assert_eq!(a["pid"], b["pid"]);
        assert_eq!(b["sequence"], 2);
        let old_ticket = observer.ticket();
        observer.reset();
        assert!(observer.pool.lock().await.is_none());
        assert!(observer
            .snapshot(old_ticket, "robot".into(), fake(PID_REPLY))
            .await
            .is_err());
        let c = observer
            .snapshot(observer.ticket(), "robot".into(), fake(PID_REPLY))
            .await
            .unwrap();
        assert_ne!(a["pid"], c["pid"]);
        assert_eq!(c["sequence"], 1);
    }

    #[tokio::test]
    async fn disconnect_cancels_inflight_and_queued_reads_before_new_session() {
        let observer = Arc::new(Observer::default());
        let running = {
            let observer = observer.clone();
            let ticket = observer.ticket();
            tokio::spawn(async move {
                observer
                    .snapshot(ticket, "robot".into(), fake("time.sleep(10)"))
                    .await
            })
        };
        tokio::time::timeout(Duration::from_secs(2), async {
            while observer.pool.try_lock().is_ok() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let queued = {
            let observer = observer.clone();
            let ticket = observer.ticket();
            tokio::spawn(async move {
                observer
                    .snapshot(ticket, "robot".into(), fake(PID_REPLY))
                    .await
            })
        };
        observer.reset();
        tokio::time::timeout(Duration::from_secs(2), async {
            assert!(running.await.unwrap().unwrap_err().contains("连接已变更"));
            assert!(queued.await.unwrap().unwrap_err().contains("连接已变更"));
        })
        .await
        .unwrap();
        assert!(observer.pool.lock().await.is_none());
        assert_eq!(
            observer
                .snapshot(observer.ticket(), "robot".into(), fake(PID_REPLY))
                .await
                .unwrap()["sequence"],
            1
        );
    }
    #[tokio::test]
    async fn reuses_process_but_reads_new_values_and_replaces_other_profiles() {
        let pool = AsyncMutex::new(None);
        let body = "print(json.dumps({'id':r['id'],'snapshot':{'pid':os.getpid(),'sequence':r['id']}}),flush=True)";
        let a = query(&pool, "one".into(), fake(body)).await.unwrap();
        let b = query(&pool, "one".into(), fake(body)).await.unwrap();
        assert_eq!(a["pid"], b["pid"]);
        assert_eq!(b["sequence"], 2);
        let c = query(&pool, "two".into(), fake(body)).await.unwrap();
        assert_ne!(a["pid"], c["pid"]);
        assert_eq!(c["sequence"], 1);
    }
    #[tokio::test]
    async fn read_error_preserves_endpoints_but_protocol_error_discards_worker() {
        let pool = AsyncMutex::new(None);
        let body = "print(json.dumps({'id':r['id'],'error':'read timed out'} if r['id']==1 else {'id':r['id'],'snapshot':{'sequence':r['id']}}),flush=True)";
        assert_eq!(
            query(&pool, "one".into(), fake(body)).await.unwrap_err(),
            "read timed out"
        );
        assert_eq!(
            query(&pool, "one".into(), fake(body)).await.unwrap()["sequence"],
            2
        );
        assert!(query(
            &pool,
            "bad".into(),
            fake("print(json.dumps({'id':999,'snapshot':{}}),flush=True)")
        )
        .await
        .is_err());
        assert!(pool.lock().await.is_none());
    }
    #[tokio::test]
    async fn cancellation_discards_in_flight_worker_and_rejects_oversized_reply() {
        let pool = AsyncMutex::new(None);
        assert!(tokio::time::timeout(
            Duration::from_millis(100),
            query(&pool, "slow".into(), fake("time.sleep(5)"))
        )
        .await
        .is_err());
        assert!(pool.lock().await.is_none());
        assert!(
            query(&pool, "large".into(), fake("print('x'*1048577,flush=True)"))
                .await
                .is_err()
        );
        assert!(pool.lock().await.is_none());
    }
}
