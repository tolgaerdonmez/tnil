//! Protocol version, method names, error codes and message types.
//!
//! Every message travels as a JSON-RPC 2.0 request, notification or response, one per line.
//! Keys are `snake_case`. The host offers [`SUPPORTED`] at `initialize`; the plugin answers with
//! the one it speaks.

use std::collections::BTreeMap;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// The protocol version this crate speaks.
pub const PROTOCOL_VERSION: &str = "cylinder-plugin/1";

/// Every version the host offers, newest first.
pub const SUPPORTED: &[&str] = &[PROTOCOL_VERSION];

/// Method names. Host-to-plugin first, then plugin-to-host.
pub mod method {
    /// Host → plugin request: version negotiation and the validated config.
    pub const INITIALIZE: &str = "initialize";
    /// Host → plugin request: finish and exit.
    pub const SHUTDOWN: &str = "shutdown";
    /// Host → plugin request: a call on a service the plugin provides.
    pub const SERVICE_CALL: &str = "service/call";
    /// Host → plugin notification: an `emit` event (fire-and-forget).
    pub const EVENT_EMIT: &str = "event/emit";
    /// Host → plugin request: a `parallel` event.
    pub const EVENT_PARALLEL: &str = "event/parallel";
    /// Host → plugin request: a `serial` event; a non-null result stops dispatch.
    pub const EVENT_SERIAL: &str = "event/serial";
    /// Host → plugin request: a `waterfall` event with a single-use `next` token.
    pub const EVENT_WATERFALL: &str = "event/waterfall";
    /// Host → plugin request: run a command the plugin registered.
    pub const COMMAND_RUN: &str = "command/run";
    /// Host → plugin request: issue a lease from a capability provider.
    pub const PROVIDER_ISSUE: &str = "provider/issue";
    /// Host → plugin request: undo a durable effect of a kind the plugin declares.
    pub const COMPENSATE: &str = "compensate";

    /// Plugin → host request: call a service the plugin injects.
    pub const HOST_CALL: &str = "host/call";
    /// Plugin → host request: delegate a waterfall to the rest of the chain.
    pub const NEXT_INVOKE: &str = "next/invoke";
    /// Plugin → host request: dispatch an event the plugin declares.
    pub const EVENT_DISPATCH: &str = "event/dispatch";
    /// Plugin → host request: confirm a registration (refused unless the manifest declares it).
    pub const REGISTER: &str = "register";
    /// Plugin → host notification: a log line for the host's diagnostics.
    pub const LOG: &str = "log";

    /// Every host → plugin method.
    pub const TO_PLUGIN: &[&str] = &[
        INITIALIZE,
        SHUTDOWN,
        SERVICE_CALL,
        EVENT_EMIT,
        EVENT_PARALLEL,
        EVENT_SERIAL,
        EVENT_WATERFALL,
        COMMAND_RUN,
        PROVIDER_ISSUE,
        COMPENSATE,
    ];

    /// Every plugin → host method.
    pub const TO_HOST: &[&str] = &[HOST_CALL, NEXT_INVOKE, EVENT_DISPATCH, REGISTER, LOG];
}

/// Error codes. The JSON-RPC 2.0 standard ones, then the protocol's own.
pub mod code {
    /// Invalid JSON.
    pub const PARSE_ERROR: i64 = -32700;
    /// Not a valid request object.
    pub const INVALID_REQUEST: i64 = -32600;
    /// No such method.
    pub const METHOD_NOT_FOUND: i64 = -32601;
    /// Invalid parameters.
    pub const INVALID_PARAMS: i64 = -32602;
    /// Internal error.
    pub const INTERNAL_ERROR: i64 = -32603;
    /// An unknown or already spent waterfall `next` token.
    pub const NEXT_TOKEN: i64 = -32001;
    /// A call, dispatch or registration the manifest does not declare.
    pub const UNDECLARED: i64 = -32002;
    /// The service is not available in the plugin's scope.
    pub const UNAVAILABLE: i64 = -32003;
    /// The handler on the other side failed.
    pub const HANDLER_FAILED: i64 = -32004;
    /// A host rule refused the request (namespace, payload, kernel).
    pub const REFUSED: i64 = -32005;

    /// Every code with its name, for generated constants.
    pub const ALL: &[(&str, i64)] = &[
        ("PARSE_ERROR", PARSE_ERROR),
        ("INVALID_REQUEST", INVALID_REQUEST),
        ("METHOD_NOT_FOUND", METHOD_NOT_FOUND),
        ("INVALID_PARAMS", INVALID_PARAMS),
        ("INTERNAL_ERROR", INTERNAL_ERROR),
        ("NEXT_TOKEN", NEXT_TOKEN),
        ("UNDECLARED", UNDECLARED),
        ("UNAVAILABLE", UNAVAILABLE),
        ("HANDLER_FAILED", HANDLER_FAILED),
        ("REFUSED", REFUSED),
    ];
}

/// An event's dispatch mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    /// Synchronous notification; across the boundary, fire-and-forget.
    Emit,
    /// Awaited concurrently, no result.
    Parallel,
    /// Awaited in order; the first non-null result stops dispatch.
    Serial,
    /// Synchronous, in order; never bridged to a process.
    Bail,
    /// Around-middleware with a `next` token.
    Waterfall,
}

impl Mode {
    /// Every mode.
    pub const ALL: [Mode; 5] = [
        Mode::Emit,
        Mode::Parallel,
        Mode::Serial,
        Mode::Bail,
        Mode::Waterfall,
    ];

    /// The lowercase name.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Mode::Emit => "emit",
            Mode::Parallel => "parallel",
            Mode::Serial => "serial",
            Mode::Bail => "bail",
            Mode::Waterfall => "waterfall",
        }
    }

    /// Whether listeners in this mode can live in another process.
    #[must_use]
    pub fn bridgeable(self) -> bool {
        self != Mode::Bail
    }

    /// The host → plugin method that delivers this mode.
    #[must_use]
    pub fn method(self) -> Option<&'static str> {
        match self {
            Mode::Emit => Some(method::EVENT_EMIT),
            Mode::Parallel => Some(method::EVENT_PARALLEL),
            Mode::Serial => Some(method::EVENT_SERIAL),
            Mode::Waterfall => Some(method::EVENT_WATERFALL),
            Mode::Bail => None,
        }
    }
}

impl std::fmt::Display for Mode {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// One listener as wired by the host.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct Listen {
    /// The event name.
    pub event: String,
    /// Its mode.
    pub mode: Mode,
}

/// What the host wired for the plugin from its manifest.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct Wired {
    /// Provided services.
    #[serde(default)]
    pub services: Vec<String>,
    /// Listened events.
    #[serde(default)]
    pub listen: Vec<Listen>,
    /// Commands.
    #[serde(default)]
    pub commands: Vec<String>,
    /// Capability providers.
    #[serde(default)]
    pub providers: Vec<String>,
    /// Compensator kinds.
    #[serde(default)]
    pub compensators: Vec<String>,
}

/// `initialize` parameters.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct InitializeParams {
    /// Versions the host offers, newest first.
    pub protocol_versions: Vec<String>,
    /// The plugin's installed name.
    pub plugin: String,
    /// The plugin's config, validated against its manifest.
    pub config: Value,
    /// What the host registered from the manifest.
    pub wired: Wired,
}

/// `initialize` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct InitializeResult {
    /// The version the plugin speaks; must be one the host offered.
    pub protocol_version: String,
}

/// `service/call` and `host/call` parameters.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ServiceCallParams {
    /// The service name.
    pub service: String,
    /// The method.
    pub method: String,
    /// Its parameters.
    #[serde(default)]
    pub params: Value,
    /// The calling plugin, when the call comes from one (host → plugin only).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caller: Option<String>,
}

/// `event/emit`, `event/parallel` and `event/serial` parameters.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct EventParams {
    /// The event name.
    pub event: String,
    /// The event arguments.
    pub args: Value,
}

/// `event/waterfall` parameters.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct WaterfallParams {
    /// The event name.
    pub event: String,
    /// The event arguments.
    pub args: Value,
    /// The single-use token for `next/invoke`.
    pub next: String,
}

/// `next/invoke` parameters.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct NextInvokeParams {
    /// The token from `event/waterfall`.
    pub token: String,
    /// The (possibly changed) arguments for the rest of the chain.
    pub args: Value,
}

/// `event/dispatch` parameters.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct DispatchParams {
    /// The event name; it must be in the manifest's `dispatch` list.
    pub event: String,
    /// The event arguments.
    pub args: Value,
    /// For a waterfall: the inner default's result.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default: Option<Value>,
}

/// `command/run` parameters.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct CommandRunParams {
    /// The command name.
    pub command: String,
    /// The remaining command-line arguments.
    pub args: Vec<String>,
}

/// `command/run` result.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct CommandRunResult {
    /// The exit status.
    #[serde(default)]
    pub exit: i32,
    /// Text for standard output; the host renders and redacts it.
    #[serde(default)]
    pub output: String,
}

/// A durable fiber as a plugin sees it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct FiberInfo {
    /// The fiber id.
    pub id: String,
    /// The fiber kind (for cylinder, `grant`).
    pub kind: String,
    /// The host's record of it.
    pub record: Value,
}

/// `provider/issue` parameters.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ProviderIssueParams {
    /// The provider name.
    pub provider: String,
    /// The canonical capability string.
    pub capability: String,
    /// The grant's durable fiber.
    pub fiber: FiberInfo,
}

/// `provider/issue` result.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ProviderIssueResult {
    /// What the grant result carries.
    pub lease: Value,
    /// What the compensator will need to undo it; never a path.
    #[serde(default)]
    pub handle: Value,
}

/// `compensate` parameters.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct CompensateParams {
    /// The effect kind.
    pub kind: String,
    /// The effect's row id.
    pub effect_id: i64,
    /// The durable fiber it belongs to.
    pub fiber: FiberInfo,
    /// The host's fixed roots by role.
    pub roots: BTreeMap<String, String>,
    /// The payload version.
    pub version: u32,
    /// The validated payload.
    pub payload: Value,
    /// The commit handle; absent when the writer crashed before committing.
    #[serde(default)]
    pub handle: Option<Value>,
}

/// What a `register` request names.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum RegisterKind {
    /// An event listener (`mode` required).
    Listen,
    /// A provided service.
    Service,
    /// A command.
    Command,
    /// A capability provider.
    Provider,
    /// A compensator kind.
    Compensator,
}

/// `register` parameters.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RegisterParams {
    /// What is registered.
    pub what: RegisterKind,
    /// Its name.
    pub name: String,
    /// The mode, for listeners.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<Mode>,
}

/// `log` parameters.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct LogParams {
    /// `debug`, `info`, `warn` or `error`.
    pub level: String,
    /// The message.
    pub message: String,
}

/// Parameters of the host's journal service methods (`journal.intent`, `journal.commit`,
/// `journal.abandon`), callable by plugins that inject `journal`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct JournalIntentParams {
    /// The durable fiber.
    pub fiber: String,
    /// A kind the plugin declares.
    pub kind: String,
    /// A label for diagnostics.
    pub label: String,
    /// The payload, checked against the declared fields.
    pub payload: Value,
}

/// `journal.commit` / `journal.abandon` parameters.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct JournalCommitParams {
    /// The intent id `journal.intent` returned.
    pub intent: i64,
    /// The handle (commit only).
    #[serde(default)]
    pub handle: Value,
}
