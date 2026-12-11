//! The cylinder plugin host: protocol and script plugins on a `cylinder-core` runtime.
//!
//! - [`bridge`]: which typed events and services cross the process boundary, and how.
//! - [`host`]: installed plugins as fibers wired from their manifests, started lazily.
//! - [`tree`]: content hashes of plugin trees, checked before plugin code runs.
//! - [`interpreter`]: the program a process plugin runs under, pinned and hardened.
//!
//! Like `cylinder-core`, the host knows nothing about the application built on it: the
//! application supplies its events and services through a [`Bridge`] and its own registrations
//! (for cylinder, capability providers) through an [`Extension`].

pub mod bridge;
mod conn;
pub mod error;
pub mod host;
pub mod intern;
pub mod interpreter;
mod script;
pub mod tree;

pub use bridge::{Bridge, Caller, JsonService, json_key};
pub use conn::LogFn;
pub use error::HostError;
pub use host::{Extension, Host, HostBuilder, HostOptions, Installed, PluginRef, fiber_info};
pub use interpreter::Interpreter;
