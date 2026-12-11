//! JSON-RPC 2.0 envelopes, one JSON message per line.

use std::fmt;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::protocol::code;

/// A JSON-RPC error object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct RpcError {
    /// One of [`code`].
    pub code: i64,
    /// A human-readable message.
    pub message: String,
    /// Structured detail.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

impl RpcError {
    /// An error with `code` and `message`.
    pub fn new(code: i64, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            data: None,
        }
    }

    /// Adds structured detail.
    #[must_use]
    pub fn with_data(mut self, data: Value) -> Self {
        self.data = Some(data);
        self
    }
}

impl fmt::Display for RpcError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} (code {})", self.message, self.code)
    }
}

impl std::error::Error for RpcError {}

/// One protocol message.
#[derive(Debug, Clone, PartialEq)]
pub enum Message {
    /// A call that expects a response with the same id.
    Request {
        /// The id (a number or a string).
        id: Value,
        /// The method.
        method: String,
        /// The parameters (`null` when absent).
        params: Value,
    },
    /// A call without a response.
    Notification {
        /// The method.
        method: String,
        /// The parameters (`null` when absent).
        params: Value,
    },
    /// The answer to a request.
    Response {
        /// The request's id.
        id: Value,
        /// Its result or error.
        result: Result<Value, RpcError>,
    },
}

impl Message {
    /// A request.
    #[must_use]
    pub fn request(id: u64, method: &str, params: Value) -> Self {
        Self::Request {
            id: json!(id),
            method: method.to_owned(),
            params,
        }
    }

    /// A notification.
    #[must_use]
    pub fn notification(method: &str, params: Value) -> Self {
        Self::Notification {
            method: method.to_owned(),
            params,
        }
    }

    /// Parses one line.
    ///
    /// # Errors
    ///
    /// A parse or invalid-request error to send back (with a `null` id).
    pub fn parse(line: &str) -> Result<Self, RpcError> {
        let value: Value = serde_json::from_str(line)
            .map_err(|e| RpcError::new(code::PARSE_ERROR, format!("invalid JSON: {e}")))?;
        let Value::Object(mut map) = value else {
            return Err(RpcError::new(code::INVALID_REQUEST, "not a JSON object"));
        };
        if map.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
            return Err(RpcError::new(
                code::INVALID_REQUEST,
                "`jsonrpc` must be \"2.0\"",
            ));
        }
        let id = map.remove("id");
        if let Some(method) = map.remove("method") {
            let Value::String(method) = method else {
                return Err(RpcError::new(
                    code::INVALID_REQUEST,
                    "`method` must be a string",
                ));
            };
            let params = map.remove("params").unwrap_or(Value::Null);
            return Ok(match id {
                Some(id) if !id.is_null() => Self::Request { id, method, params },
                _ => Self::Notification { method, params },
            });
        }
        let id = id.ok_or_else(|| RpcError::new(code::INVALID_REQUEST, "response without id"))?;
        let result = match (map.remove("result"), map.remove("error")) {
            (_, Some(error)) => Err(serde_json::from_value::<RpcError>(error).map_err(|e| {
                RpcError::new(code::INVALID_REQUEST, format!("invalid error object: {e}"))
            })?),
            (Some(result), None) => Ok(result),
            (None, None) => {
                return Err(RpcError::new(
                    code::INVALID_REQUEST,
                    "response has neither `result` nor `error`",
                ));
            }
        };
        Ok(Self::Response { id, result })
    }

    /// The message as one line of JSON, without the newline.
    #[must_use]
    pub fn to_line(&self) -> String {
        let mut map = Map::new();
        map.insert("jsonrpc".to_owned(), json!("2.0"));
        match self {
            Self::Request { id, method, params } => {
                map.insert("id".to_owned(), id.clone());
                map.insert("method".to_owned(), json!(method));
                map.insert("params".to_owned(), params.clone());
            }
            Self::Notification { method, params } => {
                map.insert("method".to_owned(), json!(method));
                map.insert("params".to_owned(), params.clone());
            }
            Self::Response { id, result } => {
                map.insert("id".to_owned(), id.clone());
                match result {
                    Ok(v) => map.insert("result".to_owned(), v.clone()),
                    Err(e) => map.insert(
                        "error".to_owned(),
                        serde_json::to_value(e).unwrap_or(Value::Null),
                    ),
                };
            }
        }
        Value::Object(map).to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips() {
        for m in [
            Message::request(7, "service/call", json!({ "a": 1 })),
            Message::notification("log", json!({ "level": "info", "message": "hi\nthere" })),
            Message::Response {
                id: json!(7),
                result: Ok(json!("ok")),
            },
            Message::Response {
                id: json!("x"),
                result: Err(RpcError::new(code::UNDECLARED, "no")),
            },
        ] {
            let line = m.to_line();
            assert!(!line.contains('\n'));
            assert_eq!(Message::parse(&line).unwrap(), m);
        }
    }

    #[test]
    fn rejects_garbage() {
        assert_eq!(Message::parse("{").unwrap_err().code, code::PARSE_ERROR);
        assert_eq!(
            Message::parse(r#"{"id":1,"method":"x"}"#).unwrap_err().code,
            code::INVALID_REQUEST
        );
    }
}
