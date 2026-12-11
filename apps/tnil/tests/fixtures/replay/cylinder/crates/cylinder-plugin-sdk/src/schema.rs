//! The protocol's JSON Schema, generated from the Rust types (what `cy plugin schema` prints).

use serde_json::{Map, Value, json};

use crate::manifest::{Change, Manifest};
use crate::protocol::{
    CommandRunParams, CommandRunResult, CompensateParams, DispatchParams, EventParams,
    InitializeParams, InitializeResult, JournalCommitParams, JournalIntentParams, LogParams, Mode,
    NextInvokeParams, PROTOCOL_VERSION, ProviderIssueParams, ProviderIssueResult, RegisterParams,
    SUPPORTED, ServiceCallParams, WaterfallParams, code, method,
};
use crate::rpc::RpcError;

macro_rules! defs {
    ($($t:ty),* $(,)?) => {{
        let mut map = Map::new();
        $(
            map.insert(
                stringify!($t).to_owned(),
                serde_json::to_value(schemars::schema_for!($t)).unwrap_or(Value::Null),
            );
        )*
        map
    }};
}

/// The full schema: version, methods with their parameter and result types, error codes, and
/// every type's JSON Schema.
#[must_use]
pub fn schema() -> Value {
    let definitions = defs!(
        Manifest,
        Change,
        InitializeParams,
        InitializeResult,
        ServiceCallParams,
        EventParams,
        WaterfallParams,
        NextInvokeParams,
        DispatchParams,
        CommandRunParams,
        CommandRunResult,
        ProviderIssueParams,
        ProviderIssueResult,
        CompensateParams,
        RegisterParams,
        LogParams,
        JournalIntentParams,
        JournalCommitParams,
        RpcError,
        Mode,
    );
    let methods = json!({
        method::INITIALIZE: { "direction": "to_plugin", "params": "InitializeParams", "result": "InitializeResult" },
        method::SHUTDOWN: { "direction": "to_plugin", "params": null, "result": null },
        method::SERVICE_CALL: { "direction": "to_plugin", "params": "ServiceCallParams", "result": "any" },
        method::EVENT_EMIT: { "direction": "to_plugin", "notification": true, "params": "EventParams" },
        method::EVENT_PARALLEL: { "direction": "to_plugin", "params": "EventParams", "result": null },
        method::EVENT_SERIAL: { "direction": "to_plugin", "params": "EventParams", "result": "any or null" },
        method::EVENT_WATERFALL: { "direction": "to_plugin", "params": "WaterfallParams", "result": "any" },
        method::COMMAND_RUN: { "direction": "to_plugin", "params": "CommandRunParams", "result": "CommandRunResult" },
        method::PROVIDER_ISSUE: { "direction": "to_plugin", "params": "ProviderIssueParams", "result": "ProviderIssueResult" },
        method::COMPENSATE: { "direction": "to_plugin", "params": "CompensateParams", "result": null },
        method::HOST_CALL: { "direction": "to_host", "params": "ServiceCallParams", "result": "any" },
        method::NEXT_INVOKE: { "direction": "to_host", "params": "NextInvokeParams", "result": "any" },
        method::EVENT_DISPATCH: { "direction": "to_host", "params": "DispatchParams", "result": "any" },
        method::REGISTER: { "direction": "to_host", "params": "RegisterParams", "result": null },
        method::LOG: { "direction": "to_host", "notification": true, "params": "LogParams" },
    });
    let codes: Map<String, Value> = code::ALL
        .iter()
        .map(|(name, c)| ((*name).to_owned(), json!(c)))
        .collect();
    json!({
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "title": PROTOCOL_VERSION,
        "description": "The cylinder plugin protocol: JSON-RPC 2.0 over stdio, one JSON message per line.",
        "protocol_version": PROTOCOL_VERSION,
        "supported": SUPPORTED,
        "framing": "newline-delimited JSON; stdout carries protocol messages only, stderr carries logs",
        "methods": methods,
        "error_codes": codes,
        "definitions": definitions,
    })
}
