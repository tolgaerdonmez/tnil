//! The cylinder plugin protocol, `cylinder-plugin/1`.
//!
//! - [`protocol`]: the version, method names, error codes and message types - the single source
//!   the JSON Schema ([`schema`]) and the TypeScript and Python SDK constants ([`codegen`]) come
//!   from.
//! - [`manifest`]: `cylinder-plugin.toml`, read without starting the plugin.
//! - [`rpc`]: JSON-RPC 2.0 envelopes, one JSON message per line.
//! - [`serve`]: the Rust SDK - implement handlers, call [`serve::Plugin::serve`].
//!
//! The crate has no runtime: a plugin binary built with it pulls no SQLite and no async runtime.

pub mod codegen;
pub mod manifest;
pub mod protocol;
pub mod rpc;
pub mod schema;
pub mod serve;

pub use manifest::{Fields, Kind, Manifest, ManifestError};
pub use protocol::{Mode, PROTOCOL_VERSION};
pub use rpc::{Message, RpcError};
