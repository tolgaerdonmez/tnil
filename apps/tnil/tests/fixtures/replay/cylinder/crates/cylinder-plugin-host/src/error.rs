//! Structured host errors with stable codes.

use cylinder_plugin_sdk::protocol::code;
use cylinder_plugin_sdk::rpc::RpcError;
use serde_json::json;

/// Why a call into a plugin failed.
#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum HostError {
    /// No plugin of that name is loaded (disabled, pending or failed).
    #[error("plugin `{0}` is not loaded")]
    NotLoaded(String),
    /// The stored plugin does not match its pinned hash.
    #[error(
        "plugin `{plugin}` does not match its pin (expected {expected}, found {found}); its code \
         was not run - re-approve it with `cy plugin upgrade`"
    )]
    Tampered {
        /// The plugin.
        plugin: String,
        /// The pinned hash.
        expected: String,
        /// The hash found.
        found: String,
    },
    /// The program the plugin's command runs under is gone or reports another version than
    /// the one approved.
    #[error(
        "plugin `{plugin}`: its interpreter `{program}` changed (approved {expected}, found \
         {found}); its code was not run - re-approve it with `cy plugin sync` or `cy plugin \
         upgrade`"
    )]
    InterpreterChanged {
        /// The plugin.
        plugin: String,
        /// The command's program name.
        program: String,
        /// The approved path and version.
        expected: String,
        /// What was found.
        found: String,
    },
    /// The plugin's process could not be started.
    #[error("plugin `{plugin}` could not start `{command}`: {error}")]
    Spawn {
        /// The plugin.
        plugin: String,
        /// The command.
        command: String,
        /// The OS error.
        error: String,
    },
    /// The plugin answered `initialize` with a version the host did not offer.
    #[error("plugin `{plugin}` speaks `{answered}`; the host offers {offered}")]
    Version {
        /// The plugin.
        plugin: String,
        /// The versions offered.
        offered: String,
        /// The version answered.
        answered: String,
    },
    /// The plugin's process exited while calls were pending.
    #[error("plugin `{plugin}` crashed ({status})")]
    Crashed {
        /// The plugin.
        plugin: String,
        /// The exit status.
        status: String,
    },
    /// The plugin did not answer in time.
    #[error("plugin `{plugin}` did not answer `{method}` within {ms} ms")]
    Timeout {
        /// The plugin.
        plugin: String,
        /// The method.
        method: String,
        /// The timeout.
        ms: u128,
    },
    /// The plugin answered with an error.
    #[error("plugin `{plugin}`: {error}")]
    Rpc {
        /// The plugin.
        plugin: String,
        /// Its error.
        error: RpcError,
    },
    /// The plugin was started too often in this run.
    #[error("plugin `{0}` keeps failing; not starting it again in this run")]
    Restarts(String),
    /// A script of a script plugin failed.
    #[error("script `{script}` of plugin `{plugin}` failed ({status}): {stderr}")]
    Script {
        /// The plugin.
        plugin: String,
        /// The script.
        script: String,
        /// The exit status.
        status: String,
        /// Its standard error (truncated).
        stderr: String,
    },
    /// The plugin's manifest or config cannot be wired.
    #[error("plugin `{plugin}`: {message}")]
    Invalid {
        /// The plugin.
        plugin: String,
        /// What is wrong.
        message: String,
    },
}

impl HostError {
    /// A stable code for structured output.
    #[must_use]
    pub fn code(&self) -> &'static str {
        match self {
            Self::NotLoaded(_) => "plugin-not-loaded",
            Self::Tampered { .. } => "plugin-tampered",
            Self::InterpreterChanged { .. } => "plugin-interpreter-changed",
            Self::Spawn { .. } => "plugin-spawn-failed",
            Self::Version { .. } => "plugin-protocol-version",
            Self::Crashed { .. } => "plugin-crashed",
            Self::Timeout { .. } => "plugin-timeout",
            Self::Rpc { .. } => "plugin-error",
            Self::Restarts(_) => "plugin-restarts",
            Self::Script { .. } => "plugin-script-failed",
            Self::Invalid { .. } => "plugin-invalid",
        }
    }

    /// The error as a JSON-RPC error to relay to another plugin.
    #[must_use]
    pub fn to_rpc(&self) -> RpcError {
        match self {
            Self::Rpc { error, .. } => error.clone(),
            other => RpcError::new(code::HANDLER_FAILED, other.to_string())
                .with_data(json!({ "code": other.code() })),
        }
    }
}
