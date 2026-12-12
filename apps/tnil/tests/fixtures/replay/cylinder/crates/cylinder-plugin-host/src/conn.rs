//! One plugin process: newline-delimited JSON-RPC over its stdin and stdout.
//!
//! A writer task owns stdin and is fed through a channel, so writes never interleave. A reader
//! task resolves responses and spawns a task per incoming request (never awaiting inside the
//! read loop, so a plugin can call back while the host waits for it). A third task drains stderr
//! into the log. When stdout closes, every pending call fails with the exit status.

use std::collections::HashMap;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cylinder_plugin_sdk::protocol::method;
use cylinder_plugin_sdk::rpc::{Message, RpcError};
use futures::future::BoxFuture;
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, oneshot};

use crate::error::HostError;

/// Handles what a plugin sends the host.
pub(crate) trait Incoming: Send + Sync + 'static {
    fn request(&self, method: String, params: Value)
    -> BoxFuture<'static, Result<Value, RpcError>>;
    fn notification(&self, method: &str, params: Value);
}

/// Receives `(plugin, line)` for every stderr line and log notification.
pub type LogFn = Arc<dyn Fn(&str, &str) + Send + Sync>;

type Reply = oneshot::Sender<Result<Value, HostError>>;

#[derive(Default)]
struct Pending {
    calls: HashMap<u64, Reply>,
    dead: Option<String>,
}

pub(crate) struct Conn {
    plugin: String,
    out: mpsc::UnboundedSender<String>,
    pending: Arc<Mutex<Pending>>,
    next: AtomicU64,
    child: Arc<tokio::sync::Mutex<Option<Child>>>,
}

fn lock(p: &Mutex<Pending>) -> std::sync::MutexGuard<'_, Pending> {
    p.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn status_text(status: std::process::ExitStatus) -> String {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(signal) = status.signal() {
            return format!("killed by signal {signal}");
        }
    }
    match status.code() {
        Some(code) => format!("exit status {code}"),
        None => "unknown exit status".to_owned(),
    }
}

impl Conn {
    pub(crate) fn spawn(
        plugin: &str,
        mut cmd: Command,
        incoming: Arc<dyn Incoming>,
        log: LogFn,
    ) -> std::io::Result<Arc<Self>> {
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let mut child = cmd.spawn()?;
        let (Some(mut stdin), Some(stdout), Some(stderr)) =
            (child.stdin.take(), child.stdout.take(), child.stderr.take())
        else {
            return Err(std::io::Error::other("plugin pipes unavailable"));
        };
        let (out, mut rx) = mpsc::unbounded_channel::<String>();
        let conn = Arc::new(Self {
            plugin: plugin.to_owned(),
            out: out.clone(),
            pending: Arc::new(Mutex::new(Pending::default())),
            next: AtomicU64::new(1),
            child: Arc::new(tokio::sync::Mutex::new(Some(child))),
        });

        tokio::spawn(async move {
            while let Some(mut line) = rx.recv().await {
                line.push('\n');
                if stdin.write_all(line.as_bytes()).await.is_err() || stdin.flush().await.is_err() {
                    break;
                }
            }
        });

        let name = plugin.to_owned();
        let err_log = log.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                err_log(&name, &line);
            }
        });

        let name = plugin.to_owned();
        let pending = conn.pending.clone();
        let child = conn.child.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if line.trim().is_empty() {
                    continue;
                }
                match Message::parse(&line) {
                    Ok(Message::Response { id, result }) => {
                        let reply = id.as_u64().and_then(|id| lock(&pending).calls.remove(&id));
                        if let Some(reply) = reply {
                            let _ = reply.send(result.map_err(|error| HostError::Rpc {
                                plugin: name.clone(),
                                error,
                            }));
                        }
                    }
                    Ok(Message::Request { id, method, params }) => {
                        let (incoming, out) = (incoming.clone(), out.clone());
                        tokio::spawn(async move {
                            let result = incoming.request(method, params).await;
                            let _ = out.send(Message::Response { id, result }.to_line());
                        });
                    }
                    Ok(Message::Notification { method, params }) => {
                        incoming.notification(&method, params);
                    }
                    Err(e) => log(&name, &format!("protocol error: {e}: {line}")),
                }
            }
            let status = {
                let mut child = child.lock().await;
                match child.as_mut() {
                    Some(c) => match tokio::time::timeout(Duration::from_secs(2), c.wait()).await {
                        Ok(Ok(status)) => status_text(status),
                        Ok(Err(e)) => e.to_string(),
                        Err(_) => "closed its output".to_owned(),
                    },
                    None => "stopped".to_owned(),
                }
            };
            let calls = {
                let mut p = lock(&pending);
                p.dead = Some(status.clone());
                std::mem::take(&mut p.calls)
            };
            for (_, reply) in calls {
                let _ = reply.send(Err(HostError::Crashed {
                    plugin: name.clone(),
                    status: status.clone(),
                }));
            }
        });
        Ok(conn)
    }

    pub(crate) fn is_alive(&self) -> bool {
        lock(&self.pending).dead.is_none()
    }

    pub(crate) async fn request(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, HostError> {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        {
            let mut p = lock(&self.pending);
            if let Some(status) = &p.dead {
                return Err(HostError::Crashed {
                    plugin: self.plugin.clone(),
                    status: status.clone(),
                });
            }
            p.calls.insert(id, tx);
        }
        let _ = self
            .out
            .send(Message::request(id, method, params).to_line());
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(HostError::Crashed {
                plugin: self.plugin.clone(),
                status: lock(&self.pending)
                    .dead
                    .clone()
                    .unwrap_or_else(|| "connection closed".to_owned()),
            }),
            Err(_) => {
                lock(&self.pending).calls.remove(&id);
                Err(HostError::Timeout {
                    plugin: self.plugin.clone(),
                    method: method.to_owned(),
                    ms: timeout.as_millis(),
                })
            }
        }
    }

    pub(crate) fn notify(&self, method: &str, params: Value) {
        if self.is_alive() {
            let _ = self
                .out
                .send(Message::notification(method, params).to_line());
        }
    }

    /// Asks the plugin to shut down, then waits up to `grace` for it to exit before killing it.
    pub(crate) async fn shutdown(&self, grace: Duration) {
        if self.is_alive() {
            let _ = self.request(method::SHUTDOWN, Value::Null, grace).await;
        }
        let mut child = self.child.lock().await;
        if let Some(c) = child.as_mut()
            && tokio::time::timeout(grace, c.wait()).await.is_err()
        {
            let _ = c.kill().await;
        }
        *child = None;
    }
}
