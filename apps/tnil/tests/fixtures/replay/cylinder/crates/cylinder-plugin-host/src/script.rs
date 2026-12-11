//! Running the scripts of a script plugin.
//!
//! A script gets its request as JSON on stdin and `CY_*` variables in its environment, runs with
//! the plugin directory as its working directory, and answers on stdout.

use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde_json::Value;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

use crate::error::HostError;

/// What a script printed and how it ended.
#[derive(Debug, Clone)]
pub(crate) struct ScriptOutput {
    pub(crate) code: Option<i32>,
    pub(crate) status: String,
    pub(crate) stdout: String,
    pub(crate) stderr: String,
}

impl ScriptOutput {
    pub(crate) fn success(&self) -> bool {
        self.code == Some(0)
    }

    pub(crate) fn failure(&self, plugin: &str, script: &str) -> HostError {
        HostError::Script {
            plugin: plugin.to_owned(),
            script: script.to_owned(),
            status: self.status.clone(),
            stderr: self.stderr.trim().chars().take(2000).collect(),
        }
    }
}

/// `dir/script` when `script` is a relative path inside `dir`.
pub(crate) fn resolve(dir: &Path, script: &str) -> Option<PathBuf> {
    let rel = Path::new(script);
    if rel.is_absolute()
        || rel.components().any(|c| {
            matches!(
                c,
                Component::ParentDir | Component::RootDir | Component::Prefix(_)
            )
        })
    {
        return None;
    }
    Some(dir.join(rel))
}

pub(crate) async fn run(
    plugin: &str,
    dir: &Path,
    script: &str,
    input: &Value,
    env: &[(String, String)],
    args: &[String],
    timeout: Duration,
) -> Result<ScriptOutput, HostError> {
    let invalid = |message: String| HostError::Invalid {
        plugin: plugin.to_owned(),
        message,
    };
    let path = resolve(dir, script).ok_or_else(|| {
        invalid(format!(
            "script `{script}` must be a path inside the plugin"
        ))
    })?;
    let mut cmd = Command::new(&path);
    cmd.args(args)
        .current_dir(dir)
        .envs(env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
        .env("CY_PLUGIN", plugin)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = cmd.spawn().map_err(|e| HostError::Spawn {
        plugin: plugin.to_owned(),
        command: script.to_owned(),
        error: e.to_string(),
    })?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(input.to_string().as_bytes()).await;
        let _ = stdin.shutdown().await;
    }
    let output = tokio::time::timeout(timeout, child.wait_with_output())
        .await
        .map_err(|_| HostError::Timeout {
            plugin: plugin.to_owned(),
            method: script.to_owned(),
            ms: timeout.as_millis(),
        })?
        .map_err(|e| HostError::Spawn {
            plugin: plugin.to_owned(),
            command: script.to_owned(),
            error: e.to_string(),
        })?;
    let code = output.status.code();
    Ok(ScriptOutput {
        code,
        status: code.map_or_else(
            || "killed by a signal".to_owned(),
            |c| format!("exit status {c}"),
        ),
        stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
    })
}
