//! An OpenSSH master owned by one connection epoch. Only the fixed read-only
//! host probes and Terminal collector use it. The control tunnel and commands
//! which change state do not use this client.
use crate::{ssh_base, ssh_target, ConnectionProfile};
use std::io;
use std::os::unix::fs::DirBuilderExt;
use std::path::PathBuf;
use std::process::{Output, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::process::{Child, Command};
use tokio::sync::{watch, Mutex, Semaphore};
use tokio::time::{timeout, Instant};

pub struct ReadOnlySsh {
    pub profile: ConnectionProfile,
    pool: Option<Pool>,
    #[cfg(test)]
    executable: Option<PathBuf>,
}

struct Pool {
    state: Mutex<State>,
    // Limit simultaneous process starts on the Jetson. Source timeouts
    // include queueing, and the scheduler still coalesces per source.
    slots: Semaphore,
    closed: watch::Sender<bool>,
}

#[derive(Default)]
struct State {
    master: Option<Master>,
    failure: Option<(Instant, String)>,
}

struct Master {
    child: Child,
    socket: Socket,
}

struct Socket(PathBuf);

impl Socket {
    fn create() -> io::Result<Self> {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        // Keep the path shorter than macOS's sockaddr_un even with a long TMPDIR.
        // mkdir is exclusive: never follow or reuse a leftover directory.
        for _ in 0..32 {
            let id = NEXT.fetch_add(1, Ordering::Relaxed);
            let dir = PathBuf::from(format!("/tmp/robot-probe-{}-{id}", std::process::id()));
            match std::fs::DirBuilder::new().mode(0o700).create(&dir) {
                Ok(()) => return Ok(Self(dir.join("master"))),
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(e),
            }
        }
        Err(io::Error::other("无法创建只读 SSH 临时目录"))
    }
}

impl Drop for Socket {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
        if let Some(parent) = self.0.parent() {
            let _ = std::fs::remove_dir(parent);
        }
    }
}

impl ReadOnlySsh {
    pub fn direct(profile: ConnectionProfile) -> Self {
        Self {
            profile,
            pool: None,
            #[cfg(test)]
            executable: None,
        }
    }

    pub fn shared(profile: ConnectionProfile) -> Self {
        Self {
            pool: Some(Pool {
                state: Mutex::new(State::default()),
                slots: Semaphore::new(3),
                closed: watch::channel(false).0,
            }),
            ..Self::direct(profile)
        }
    }

    fn command(&self) -> Command {
        #[cfg(test)]
        if let Some(executable) = &self.executable {
            return Command::new(executable);
        }
        ssh_base(&self.profile)
    }

    async fn connect(&self) -> io::Result<Master> {
        let socket = Socket::create()?;
        // A piped stdin makes the master end on EOF even if the desktop exits
        // without dropping managed state. Wait for a remote acknowledgement,
        // not just creation of a socket before authentication has completed.
        let mut child = self
            .command()
            .args(["-M", "-T", "-S"])
            .arg(&socket.0)
            .args([
                "-o",
                "BatchMode=yes",
                "-o",
                "ControlPersist=no",
                "-o",
                "ClearAllForwardings=yes",
                "--",
            ])
            .arg(ssh_target(&self.profile))
            .arg("printf ROBOT_READY; exec cat >/dev/null")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()?;
        let mut ready = [0; 11];
        if child
            .stdout
            .as_mut()
            .unwrap()
            .read_exact(&mut ready)
            .await
            .is_err()
            || &ready != b"ROBOT_READY"
            || !socket.0.exists()
        {
            let _ = child.start_kill();
            let output = child.wait_with_output().await?;
            let detail = String::from_utf8_lossy(&output.stderr);
            return Err(io::Error::other(format!(
                "只读 SSH 登录失败：{}",
                detail.trim()
            )));
        }
        Ok(Master { child, socket })
    }

    pub fn close(&self) {
        if let Some(pool) = &self.pool {
            pool.closed.send_replace(true);
            if let Ok(mut state) = pool.state.try_lock() {
                state.master = None;
            }
        }
    }

    pub async fn output(&self, remote: String) -> io::Result<Output> {
        let Some(pool) = &self.pool else {
            return self.run(remote).await;
        };
        let mut closed = pool.closed.subscribe();
        tokio::select! { biased;
            _ = closed.wait_for(|stop| *stop) => Err(io::Error::other("只读 SSH 会话已关闭")),
            result = self.run(remote) => result,
        }
    }

    async fn run(&self, remote: String) -> io::Result<Output> {
        let mut command = self.command();
        command.kill_on_drop(true).args(["-o", "BatchMode=yes"]);
        let _slot;
        if let Some(pool) = &self.pool {
            _slot = pool
                .slots
                .acquire()
                .await
                .expect("probe semaphore never closed");
            let mut state = pool.state.lock().await;
            if let Some(master) = &mut state.master {
                if master.child.try_wait()?.is_some() || !master.socket.0.exists() {
                    state.master = None;
                }
            }
            if state.master.is_none() {
                if let Some((at, error)) = &state.failure {
                    if at.elapsed() < Duration::from_secs(1) {
                        return Err(io::Error::other(error.clone()));
                    }
                }
                match timeout(Duration::from_secs(8), self.connect())
                    .await
                    .unwrap_or_else(|_| {
                        Err(io::Error::new(io::ErrorKind::TimedOut, "只读 SSH 登录超时"))
                    }) {
                    Ok(master) => {
                        state.master = Some(master);
                        state.failure = None;
                    }
                    Err(error) => {
                        state.failure = Some((Instant::now(), error.to_string()));
                        return Err(error);
                    }
                }
            }
            // A disappearing socket must not trigger OpenSSH's implicit
            // direct-login fallback for every member of a concurrent burst.
            let master = state.master.as_ref().unwrap();
            command.arg("-S").arg(&master.socket.0).args([
                "-o",
                "ControlMaster=no",
                "-o",
                "ProxyCommand=false",
                "-o",
                "ClearAllForwardings=yes",
            ]);
        }
        command
            .arg("--")
            .arg(ssh_target(&self.profile))
            .arg(remote)
            .output()
            .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::future::join_all;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    // Private, isolated ssh stand-in. No PATH changes or shared config.
    struct Fixture {
        executable: Socket,
    }

    impl Fixture {
        fn new() -> Self {
            let executable = Socket::create().unwrap();
            fs::write(
                &executable.0,
                r#"#!/bin/sh
dir=$(dirname "$0")
case "$*" in
    *" -M "*|-M\ *)
        echo login >> "$dir/events"
        if [ -e "$dir/fail" ]; then echo "authentication failed" >&2; exit 255; fi
        : > "$4"
        printf ROBOT_READY
        exec cat >/dev/null
        ;;
    *"-S "*)
        case "$*" in *"ProxyCommand=false"*) ;; *) exit 98;; esac
        echo read >> "$dir/events"
        [ -e "$4" ] || exit 97
        case "$*" in *"error") echo "read failed" >&2; exit 19;; esac
        printf '%s' "$4"
        ;;
    *) printf direct;;
esac
"#,
            )
            .unwrap();
            fs::set_permissions(&executable.0, fs::Permissions::from_mode(0o700)).unwrap();
            Self { executable }
        }
        fn client(&self) -> ReadOnlySsh {
            let mut ssh = ReadOnlySsh::shared(crate::tests::profile(""));
            ssh.executable = Some(self.executable.0.clone());
            ssh
        }
        fn events(&self, what: &str) -> usize {
            fs::read_to_string(self.executable.0.with_file_name("events"))
                .unwrap()
                .lines()
                .filter(|line| *line == what)
                .count()
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            for file in ["events", "fail"] {
                let _ = fs::remove_file(self.executable.0.with_file_name(file));
            }
        }
    }

    async fn read(ssh: &ReadOnlySsh) -> PathBuf {
        let out = ssh.output("status".into()).await.unwrap();
        assert!(out.status.success(), "{out:?}");
        String::from_utf8(out.stdout).unwrap().into()
    }

    #[tokio::test]
    async fn concurrent_sources_share_authentication_not_results_or_epochs() {
        let fixture = Fixture::new();
        let ssh = fixture.client();
        let paths = join_all((0..7).map(|_| read(&ssh))).await;
        assert_eq!(fixture.events("login"), 1);
        assert_eq!(fixture.events("read"), 7);
        assert!(paths.iter().all(|p| p == &paths[0]));
        let dir = paths[0].parent().unwrap();
        assert_eq!(
            fs::metadata(dir).unwrap().permissions().mode() & 0o777,
            0o700
        );
        let next = fixture.client();
        let new_path = read(&next).await;
        assert_ne!(paths[0], new_path);
        ssh.close();
        assert!(ssh
            .output("status".into())
            .await
            .unwrap_err()
            .to_string()
            .contains("已关闭"));
        assert!(!dir.exists());
        assert_eq!(read(&next).await, new_path);
        assert_eq!(fixture.events("login"), 2);

        let mut direct = ReadOnlySsh::direct(crate::tests::profile(""));
        direct.executable = next.executable.clone();
        assert_eq!(read(&direct).await, PathBuf::from("direct"));
    }

    #[tokio::test]
    async fn closing_an_epoch_cancels_queued_reads_without_starting_them() {
        let fixture = Fixture::new();
        let ssh = fixture.client();
        let pool = ssh.pool.as_ref().unwrap();
        let _reserved = pool.slots.acquire_many(3).await.unwrap();
        let pending = ssh.output("status".into());
        tokio::pin!(pending);
        assert!(futures_util::poll!(&mut pending).is_pending());
        ssh.close();
        assert!(pending.await.unwrap_err().to_string().contains("已关闭"));
        assert!(!fixture.executable.0.with_file_name("events").exists());
    }

    #[tokio::test]
    async fn failed_login_is_shared_and_does_not_launch_reads() {
        let fixture = Fixture::new();
        fs::write(fixture.executable.0.with_file_name("fail"), "").unwrap();
        let ssh = fixture.client();
        let results = join_all((0..7).map(|_| ssh.output("status".into()))).await;
        assert!(results
            .into_iter()
            .all(|r| r.unwrap_err().to_string().contains("authentication failed")));
        assert_eq!(fixture.events("login"), 1);
        assert_eq!(fixture.events("read"), 0);
    }

    #[tokio::test]
    async fn lost_master_rebuilds_on_next_probe_and_errors_are_not_replayed() {
        let fixture = Fixture::new();
        let ssh = fixture.client();
        let before = read(&ssh).await;
        let out = ssh.output("error".into()).await.unwrap();
        assert_eq!(out.status.code(), Some(19));
        assert_eq!(out.stderr, b"read failed\n");
        assert_eq!(fixture.events("read"), 2);
        fs::remove_file(&before).unwrap();
        let after = read(&ssh).await;
        assert_ne!(after, before);
        assert_eq!(fixture.events("login"), 2);
        assert_eq!(fixture.events("read"), 3);
    }
}
