//! The host: installed plugins as runtime fibers, wired from their manifests.
//!
//! Loading a plugin registers, as effects of its fiber, everything its manifest declares -
//! service proxies, forwarding listeners, journal compensators, commands and whatever the
//! application's [`Extension`]s add - without starting anything. The plugin's process (or, for a
//! script plugin, its first script) starts on the first call into it, after its tree is checked
//! against its pin. [`Host::prepare`] starts the listeners of events a command is about to fire,
//! so security listeners are up (or the command fails) before it acts.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::Duration;

use cylinder_core::journal::DynCompensation;
use cylinder_core::shared_state::{Op, StateError};
use cylinder_core::{
    BoxError, Cause, Ctx, Disposer, DynamicKind, FiberHandle, FiberRecord, Intent, Journal,
    PluginSpec, SharedState,
};
use cylinder_plugin_sdk::manifest::{Kind, Manifest};
use cylinder_plugin_sdk::protocol::{
    CommandRunParams, CommandRunResult, CompensateParams, DispatchParams, EventParams, FiberInfo,
    InitializeParams, InitializeResult, JournalCommitParams, JournalIntentParams, LogParams,
    NextInvokeParams, ProviderIssueParams, RegisterKind, RegisterParams, SUPPORTED,
    ServiceCallParams, code, method,
};
use cylinder_plugin_sdk::rpc::RpcError;
use futures::future::BoxFuture;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use tokio::process::Command;
use tokio::task::JoinHandle;

use crate::bridge::{Bridge, Caller, Forward, JsonService, NextFn};
use crate::conn::{Conn, Incoming, LogFn};
use crate::error::HostError;
use crate::intern::intern;
use crate::interpreter::{self, Interpreter};
use crate::script;
use crate::tree;

/// The most log lines kept in memory.
const MAX_LOGS: usize = 2000;

/// A plugin ready to load: its manifest, its (stored) directory and its config.
#[derive(Debug, Clone)]
pub struct Installed {
    /// The manifest.
    pub manifest: Manifest,
    /// The plugin directory; commands and scripts run here.
    pub dir: PathBuf,
    /// The plugin's config (`[plugins.<name>.config]`), validated against the manifest at load.
    pub config: Value,
    /// The pinned tree hash; when set, the tree must match before any of its code runs.
    pub pin: Option<String>,
    /// The pinned program of a process plugin's command; when set, the host runs this path and
    /// checks its version before starting the plugin.
    pub interpreter: Option<Interpreter>,
}

impl Installed {
    /// A plugin read from `dir` with an empty config and no pin.
    ///
    /// # Errors
    ///
    /// An unreadable or invalid manifest.
    pub fn from_dir(dir: &Path) -> Result<Self, cylinder_plugin_sdk::ManifestError> {
        Ok(Self {
            manifest: Manifest::read(dir)?,
            dir: dir.to_path_buf(),
            config: Value::Null,
            pin: None,
            interpreter: None,
        })
    }

    /// Sets the config.
    #[must_use]
    pub fn with_config(mut self, config: Value) -> Self {
        self.config = config;
        self
    }

    /// Sets the pinned tree hash.
    #[must_use]
    pub fn with_pin(mut self, pin: impl Into<String>) -> Self {
        self.pin = Some(pin.into());
        self
    }

    /// Sets the pinned interpreter.
    #[must_use]
    pub fn with_interpreter(mut self, interpreter: Interpreter) -> Self {
        self.interpreter = Some(interpreter);
        self
    }
}

/// Timeouts and limits.
#[derive(Debug, Clone, Copy)]
pub struct HostOptions {
    /// How long a plugin may take to answer `initialize`.
    pub start_timeout: Duration,
    /// How long any other call may take.
    pub call_timeout: Duration,
    /// How long a plugin may take to exit after `shutdown`.
    pub shutdown_grace: Duration,
    /// How many times a plugin may be started in one run (crash recovery included).
    pub max_starts: u32,
}

impl Default for HostOptions {
    fn default() -> Self {
        Self {
            start_timeout: Duration::from_secs(10),
            call_timeout: Duration::from_secs(30),
            shutdown_grace: Duration::from_secs(2),
            max_starts: 3,
        }
    }
}

/// Application-specific registrations for every loaded plugin (for cylinder: capability
/// providers). Runs inside the plugin's fiber, so what it registers is undone at unload.
pub trait Extension: Send + Sync + 'static {
    /// Registers stubs for `plugin` in `ctx`.
    ///
    /// # Errors
    ///
    /// Why the plugin cannot load.
    fn apply(&self, plugin: &PluginRef, ctx: &Ctx) -> Result<(), String>;
}

struct Live {
    ctx: Ctx,
    installed: Arc<Installed>,
    conn: Option<Arc<Conn>>,
    starts: u32,
    verified: bool,
    gate: Arc<tokio::sync::Mutex<()>>,
}

struct Inner {
    bridge: Bridge,
    options: HostOptions,
    journal: Option<Arc<Journal>>,
    extensions: Vec<Arc<dyn Extension>>,
    log: Option<LogFn>,
    plugins: Mutex<BTreeMap<String, Arc<Installed>>>,
    live: Mutex<HashMap<String, Live>>,
    spawned: Mutex<Vec<String>>,
    logs: Mutex<VecDeque<(String, String)>>,
    tokens: Mutex<HashMap<String, (String, NextFn)>>,
    seq: AtomicU64,
    intents: Mutex<HashMap<i64, (String, String, Intent)>>,
    commands: Mutex<BTreeMap<String, (String, String)>>,
    background: Mutex<Vec<JoinHandle<()>>>,
}

fn guard<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// The plugin host. Cloning gives another handle to the same host.
#[derive(Clone)]
pub struct Host {
    inner: Arc<Inner>,
}

impl std::fmt::Debug for Host {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Host")
            .field(
                "plugins",
                &guard(&self.inner.plugins).keys().collect::<Vec<_>>(),
            )
            .finish_non_exhaustive()
    }
}

/// Builds a [`Host`].
pub struct HostBuilder {
    bridge: Bridge,
    options: HostOptions,
    journal: Option<Arc<Journal>>,
    extensions: Vec<Arc<dyn Extension>>,
    log: Option<LogFn>,
}

impl HostBuilder {
    /// Overrides timeouts and limits.
    #[must_use]
    pub fn options(mut self, options: HostOptions) -> Self {
        self.options = options;
        self
    }

    /// Registers plugin compensators with `journal` and serves the `journal` host service.
    #[must_use]
    pub fn journal(mut self, journal: Arc<Journal>) -> Self {
        self.journal = Some(journal);
        self
    }

    /// Adds an extension.
    #[must_use]
    pub fn extension(mut self, extension: Arc<dyn Extension>) -> Self {
        self.extensions.push(extension);
        self
    }

    /// Forwards plugin logs (stderr lines and `log` notifications) to `log`.
    #[must_use]
    pub fn log(mut self, log: LogFn) -> Self {
        self.log = Some(log);
        self
    }

    /// The host.
    #[must_use]
    pub fn build(self) -> Host {
        Host {
            inner: Arc::new(Inner {
                bridge: self.bridge,
                options: self.options,
                journal: self.journal,
                extensions: self.extensions,
                log: self.log,
                plugins: Mutex::new(BTreeMap::new()),
                live: Mutex::new(HashMap::new()),
                spawned: Mutex::new(Vec::new()),
                logs: Mutex::new(VecDeque::new()),
                tokens: Mutex::new(HashMap::new()),
                seq: AtomicU64::new(1),
                intents: Mutex::new(HashMap::new()),
                commands: Mutex::new(BTreeMap::new()),
                background: Mutex::new(Vec::new()),
            }),
        }
    }
}

fn to_value<T: Serialize>(v: &T) -> Value {
    serde_json::to_value(v).unwrap_or(Value::Null)
}

fn parse<T: DeserializeOwned>(params: Value) -> Result<T, RpcError> {
    serde_json::from_value(params).map_err(|e| RpcError::new(code::INVALID_PARAMS, e.to_string()))
}

fn undeclared(what: &str) -> RpcError {
    RpcError::new(
        code::UNDECLARED,
        format!("{what} is not declared in the plugin's manifest"),
    )
}

impl Host {
    /// A builder bridging `bridge`.
    #[must_use]
    pub fn builder(bridge: Bridge) -> HostBuilder {
        HostBuilder {
            bridge,
            options: HostOptions::default(),
            journal: None,
            extensions: Vec::new(),
            log: None,
        }
    }

    /// Adds a plugin to load.
    pub fn install(&self, installed: Installed) {
        guard(&self.inner.plugins).insert(installed.manifest.name.clone(), Arc::new(installed));
    }

    /// The bridge.
    #[must_use]
    pub fn bridge(&self) -> &Bridge {
        &self.inner.bridge
    }

    /// The options.
    #[must_use]
    pub fn options(&self) -> HostOptions {
        self.inner.options
    }

    /// The installed plugin named `name`.
    #[must_use]
    pub fn installed(&self, name: &str) -> Option<Arc<Installed>> {
        guard(&self.inner.plugins).get(name).cloned()
    }

    /// Records every installed plugin's provided services with the runtime, for "who could
    /// provide this" diagnostics, then loads each one as a fiber of `ctx`, in name order.
    pub async fn load(&self, ctx: &Ctx) -> Vec<FiberHandle> {
        let plugins: Vec<Arc<Installed>> = guard(&self.inner.plugins).values().cloned().collect();
        let mut handles = Vec::new();
        for installed in plugins {
            let m = &installed.manifest;
            let name = m.name.clone();
            let host = self.clone();
            let mut spec = PluginSpec::new(name.clone(), move |ctx: Ctx| {
                let host = host.clone();
                let name = name.clone();
                async move { host.wire(&name, &ctx).map_err(BoxError::from) }
            });
            for service in &m.inject {
                spec = spec.requires(intern(service));
            }
            for service in &m.provides {
                spec = spec.provides(service.clone());
            }
            handles.push(ctx.load(spec).await);
        }
        handles
    }

    /// A handle to call into the loaded plugin `name`.
    #[must_use]
    pub fn plugin(&self, name: &str) -> PluginRef {
        PluginRef {
            host: Arc::downgrade(&self.inner),
            name: name.to_owned(),
        }
    }

    /// The names of the plugins whose processes (or scripts) were started in this run, in start
    /// order, one entry per start.
    #[must_use]
    pub fn spawned(&self) -> Vec<String> {
        guard(&self.inner.spawned).clone()
    }

    /// The plugin log lines kept in memory, oldest first.
    #[must_use]
    pub fn logs(&self) -> Vec<(String, String)> {
        guard(&self.inner.logs).iter().cloned().collect()
    }

    /// Every registered command as `(name, plugin, description)`.
    #[must_use]
    pub fn commands(&self) -> Vec<(String, String, String)> {
        guard(&self.inner.commands)
            .iter()
            .map(|(c, (p, d))| (c.clone(), p.clone(), d.clone()))
            .collect()
    }

    /// Starts every loaded plugin that listens to one of `fires`, before a command fires them.
    ///
    /// # Errors
    ///
    /// The first plugin that cannot start; the command must not proceed.
    pub async fn prepare(&self, fires: &[&str]) -> Result<(), HostError> {
        let names: Vec<String> = {
            let live = guard(&self.inner.live);
            let mut names: Vec<String> = live
                .iter()
                .filter(|(_, l)| {
                    l.installed
                        .manifest
                        .listen
                        .iter()
                        .any(|e| fires.contains(&e.event.as_str()))
                })
                .map(|(n, _)| n.clone())
                .collect();
            names.sort();
            names
        };
        for name in names {
            self.plugin(&name).start().await?;
        }
        Ok(())
    }

    /// Runs the plugin command `name` with `args`.
    ///
    /// # Errors
    ///
    /// No such command, or the plugin's failure.
    pub async fn run_command(
        &self,
        name: &str,
        args: Vec<String>,
    ) -> Result<CommandRunResult, HostError> {
        let plugin = guard(&self.inner.commands)
            .get(name)
            .map(|(p, _)| p.clone())
            .ok_or_else(|| HostError::NotLoaded(format!("command {name}")))?;
        let out = self
            .plugin(&plugin)
            .request(
                method::COMMAND_RUN,
                to_value(&CommandRunParams {
                    command: name.to_owned(),
                    args,
                }),
            )
            .await?;
        serde_json::from_value(out).map_err(|e| HostError::Rpc {
            plugin,
            error: RpcError::new(code::INVALID_PARAMS, format!("command result: {e}")),
        })
    }

    /// Waits for background deliveries, then shuts every plugin process down.
    pub async fn shutdown(&self) {
        let tasks = std::mem::take(&mut *guard(&self.inner.background));
        for task in tasks {
            let _ = tokio::time::timeout(self.inner.options.call_timeout, task).await;
        }
        let conns: Vec<Arc<Conn>> = guard(&self.inner.live)
            .values_mut()
            .filter_map(|l| l.conn.take())
            .collect();
        for conn in conns {
            conn.shutdown(self.inner.options.shutdown_grace).await;
        }
    }

    fn record_log(&self, plugin: &str, line: &str) {
        log_line(&self.inner, plugin, line);
    }

    /// Registers the stubs of plugin `name` in `ctx` (its fiber's start).
    #[allow(clippy::too_many_lines)]
    fn wire(&self, name: &str, ctx: &Ctx) -> Result<(), String> {
        let installed = self
            .installed(name)
            .ok_or_else(|| format!("plugin `{name}` is not installed"))?;
        let m = &installed.manifest;
        m.config
            .validate(&installed.config)
            .map_err(|e| format!("config: {e}"))?;
        // Registered first, so it is undone last: remove the live entry and stop the process.
        guard(&self.inner.live).insert(
            name.to_owned(),
            Live {
                ctx: ctx.clone(),
                installed: installed.clone(),
                conn: None,
                starts: 0,
                verified: false,
                gate: Arc::new(tokio::sync::Mutex::new(())),
            },
        );
        let weak = Arc::downgrade(&self.inner);
        let owner = name.to_owned();
        ctx.add_disposer(
            "plugin process",
            Disposer::new(move || async move {
                let conn = weak
                    .upgrade()
                    .and_then(|inner| guard(&inner.live).remove(&owner).and_then(|l| l.conn));
                if let (Some(conn), Some(inner)) = (conn, weak.upgrade()) {
                    conn.shutdown(inner.options.shutdown_grace).await;
                }
                Ok(())
            }),
        );
        let plugin = self.plugin(name);
        for l in &m.listen {
            let Some(bridge) = self.inner.bridge.wire(&l.event) else {
                if let Some(mode) = self.inner.bridge.local_mode(&l.event) {
                    return Err(format!(
                        "event `{}` is a host-only `{mode}` event{}; protocol listeners are not \
                         allowed",
                        l.event,
                        if mode.bridgeable() {
                            ""
                        } else {
                            " (synchronous)"
                        }
                    ));
                }
                // Nothing in this host fires it (an event of another version or application):
                // leave the listener unwired rather than refuse the whole plugin.
                self.record_log(
                    name,
                    &format!(
                        "listener on `{}` not wired: this host has no such event",
                        l.event
                    ),
                );
                continue;
            };
            if bridge.mode != l.mode {
                return Err(format!(
                    "event `{}` is `{}`, the manifest listens to it as `{}`",
                    l.event, bridge.mode, l.mode
                ));
            }
            bridge.listen(
                ctx,
                Arc::new(PluginForward {
                    plugin: plugin.clone(),
                    event: l.event.clone(),
                }),
            );
        }
        for service in &m.provides {
            self.inner
                .bridge
                .adapter(service)
                .provide(
                    ctx,
                    Arc::new(RemoteService {
                        plugin: plugin.clone(),
                        service: service.clone(),
                    }),
                    name,
                )
                .map_err(|e| e.to_string())?;
        }
        if let Some(journal) = &self.inner.journal {
            for (kind, (version, fields)) in m.kinds() {
                let plugin = plugin.clone();
                journal.compensator_dynamic(
                    ctx,
                    DynamicKind {
                        kind,
                        version,
                        validate: Arc::new(move |v| fields.validate(v)),
                    },
                    move |c: DynCompensation| {
                        let plugin = plugin.clone();
                        async move {
                            plugin
                                .request(method::COMPENSATE, to_value(&compensate_params(c)))
                                .await
                                .map(|_| ())
                                .map_err(BoxError::from)
                        }
                    },
                );
            }
        }
        for (command, decl) in &m.commands {
            let mut commands = guard(&self.inner.commands);
            if let Some((other, _)) = commands.get(command) {
                return Err(format!(
                    "command `{command}` is already registered by `{other}`"
                ));
            }
            commands.insert(command.clone(), (name.to_owned(), decl.description.clone()));
            drop(commands);
            let weak = Arc::downgrade(&self.inner);
            let command = command.clone();
            let owner = name.to_owned();
            ctx.add_disposer(
                &format!("command {command}"),
                Disposer::sync(move || {
                    if let Some(inner) = weak.upgrade() {
                        let mut commands = guard(&inner.commands);
                        if commands.get(&command).is_some_and(|(p, _)| *p == owner) {
                            commands.remove(&command);
                        }
                    }
                    Ok(())
                }),
            );
        }
        for extension in &self.inner.extensions {
            extension.apply(&plugin, ctx)?;
        }
        Ok(())
    }
}

fn log_line(inner: &Inner, plugin: &str, line: &str) {
    {
        let mut logs = guard(&inner.logs);
        if logs.len() >= MAX_LOGS {
            logs.pop_front();
        }
        logs.push_back((plugin.to_owned(), line.to_owned()));
    }
    if let Some(log) = &inner.log {
        log(plugin, line);
    }
}

/// A script plugin's scalar config fields as `CY_CONFIG_<FIELD>` variables (the full config is
/// in `CY_CONFIG` as JSON).
fn config_env(config: &Value) -> Vec<(String, String)> {
    let mut env = vec![("CY_CONFIG".to_owned(), config.to_string())];
    if let Value::Object(map) = config {
        for (key, value) in map {
            let text = match value {
                Value::String(s) => s.clone(),
                Value::Number(n) => n.to_string(),
                Value::Bool(b) => b.to_string(),
                _ => continue,
            };
            let name = key
                .chars()
                .map(|c| {
                    if c.is_ascii_alphanumeric() {
                        c.to_ascii_uppercase()
                    } else {
                        '_'
                    }
                })
                .collect::<String>();
            env.push((format!("CY_CONFIG_{name}"), text));
        }
    }
    env
}

/// The fiber as a plugin sees it.
#[must_use]
pub fn fiber_info(fiber: &FiberRecord) -> FiberInfo {
    FiberInfo {
        id: fiber.id.clone(),
        kind: fiber.kind.clone(),
        record: fiber.record.clone(),
    }
}

fn compensate_params(c: DynCompensation) -> CompensateParams {
    CompensateParams {
        kind: c.kind,
        effect_id: c.effect_id,
        roots: c
            .roots
            .iter()
            .map(|(k, v)| (k.to_owned(), v.display().to_string()))
            .collect(),
        fiber: fiber_info(&c.fiber),
        version: c.version,
        payload: c.payload,
        handle: c.handle,
    }
}

/// A handle to one loaded plugin. Calls start it on first use.
#[derive(Clone)]
pub struct PluginRef {
    host: Weak<Inner>,
    name: String,
}

impl std::fmt::Debug for PluginRef {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PluginRef")
            .field("name", &self.name)
            .finish_non_exhaustive()
    }
}

impl PluginRef {
    /// The plugin's name.
    #[must_use]
    pub fn name(&self) -> &str {
        &self.name
    }

    fn inner(&self) -> Result<Arc<Inner>, HostError> {
        self.host
            .upgrade()
            .ok_or_else(|| HostError::NotLoaded(self.name.clone()))
    }

    /// The loaded plugin's manifest and directory.
    ///
    /// # Errors
    ///
    /// The plugin is not loaded.
    pub fn installed(&self) -> Result<Arc<Installed>, HostError> {
        let inner = self.inner()?;
        let live = guard(&inner.live);
        live.get(&self.name)
            .map(|l| l.installed.clone())
            .ok_or_else(|| HostError::NotLoaded(self.name.clone()))
    }

    /// The plugin's context (its fiber).
    ///
    /// # Errors
    ///
    /// The plugin is not loaded.
    pub fn ctx(&self) -> Result<Ctx, HostError> {
        let inner = self.inner()?;
        let live = guard(&inner.live);
        live.get(&self.name)
            .map(|l| l.ctx.clone())
            .ok_or_else(|| HostError::NotLoaded(self.name.clone()))
    }

    /// The host's call timeout.
    ///
    /// # Errors
    ///
    /// The host is gone.
    pub fn call_timeout(&self) -> Result<Duration, HostError> {
        Ok(self.inner()?.options.call_timeout)
    }

    fn verify(&self, inner: &Inner, installed: &Installed) -> Result<(), HostError> {
        let Some(pin) = &installed.pin else {
            return Ok(());
        };
        let found = tree::tree_hash(&installed.dir).unwrap_or_else(|e| format!("unreadable: {e}"));
        if found != *pin {
            return Err(HostError::Tampered {
                plugin: self.name.clone(),
                expected: pin.clone(),
                found,
            });
        }
        if let Some(l) = guard(&inner.live).get_mut(&self.name) {
            l.verified = true;
        }
        Ok(())
    }

    /// The pinned program, if it is still there and still reports the pinned version.
    async fn check_interpreter(&self, pinned: &Interpreter) -> Result<PathBuf, HostError> {
        let changed = |found: String| HostError::InterpreterChanged {
            plugin: self.name.clone(),
            program: pinned.command.clone(),
            expected: format!(
                "{}{}",
                pinned.path.display(),
                pinned
                    .version
                    .as_deref()
                    .map(|v| format!(" ({v})"))
                    .unwrap_or_default()
            ),
            found,
        };
        if !pinned.path.is_file() {
            return Err(changed("nothing at that path".to_owned()));
        }
        if let Some(expected) = &pinned.version {
            let found = interpreter::version(&pinned.path)
                .await
                .unwrap_or_else(|e| format!("no version ({e})"));
            if found != *expected {
                return Err(changed(found));
            }
        }
        Ok(pinned.path.clone())
    }

    /// Starts the plugin if it is not running: checks its pin, starts the process and
    /// negotiates the protocol version. Script plugins are only checked.
    ///
    /// # Errors
    ///
    /// Not loaded, tampered, cannot start, wrong version, or restarted too often.
    pub async fn start(&self) -> Result<(), HostError> {
        let installed = self.installed()?;
        if installed.manifest.kind == Kind::Script {
            let inner = self.inner()?;
            let verified = guard(&inner.live)
                .get(&self.name)
                .is_some_and(|l| l.verified);
            if !verified {
                self.verify(&inner, &installed)?;
                guard(&inner.spawned).push(self.name.clone());
            }
            return Ok(());
        }
        self.conn().await.map(|_| ())
    }

    async fn conn(&self) -> Result<Arc<Conn>, HostError> {
        let inner = self.inner()?;
        let gate = {
            let live = guard(&inner.live);
            let l = live
                .get(&self.name)
                .ok_or_else(|| HostError::NotLoaded(self.name.clone()))?;
            if let Some(conn) = &l.conn
                && conn.is_alive()
            {
                return Ok(conn.clone());
            }
            l.gate.clone()
        };
        let _gate = gate.lock().await;
        let (installed, ctx, starts) = {
            let live = guard(&inner.live);
            let l = live
                .get(&self.name)
                .ok_or_else(|| HostError::NotLoaded(self.name.clone()))?;
            if let Some(conn) = &l.conn
                && conn.is_alive()
            {
                return Ok(conn.clone());
            }
            (l.installed.clone(), l.ctx.clone(), l.starts)
        };
        if starts >= inner.options.max_starts {
            return Err(HostError::Restarts(self.name.clone()));
        }
        self.verify(&inner, &installed)?;
        let m = &installed.manifest;
        let command = interpreter::harden(&m.command);
        let program = match &installed.interpreter {
            Some(pinned) => self.check_interpreter(pinned).await?,
            None if command[0].starts_with("./") => installed.dir.join(&command[0]),
            None => PathBuf::from(&command[0]),
        };
        let mut cmd = Command::new(&program);
        cmd.args(&command[1..])
            .current_dir(&installed.dir)
            .env("CY_PLUGIN", &self.name);
        let incoming = Arc::new(PluginIncoming {
            host: self.host.clone(),
            name: self.name.clone(),
            installed: installed.clone(),
            ctx,
        });
        let weak = self.host.clone();
        let log: LogFn = Arc::new(move |plugin, line| {
            if let Some(inner) = weak.upgrade() {
                log_line(&inner, plugin, line);
            }
        });
        if let Some(l) = guard(&inner.live).get_mut(&self.name) {
            l.starts += 1;
        }
        let conn = Conn::spawn(&self.name, cmd, incoming, log).map_err(|e| HostError::Spawn {
            plugin: self.name.clone(),
            command: m.command.join(" "),
            error: e.to_string(),
        })?;
        guard(&inner.spawned).push(self.name.clone());
        if let Err(e) = self.initialize(&inner, &conn, &installed).await {
            conn.shutdown(inner.options.shutdown_grace).await;
            return Err(e);
        }
        if let Some(l) = guard(&inner.live).get_mut(&self.name) {
            l.conn = Some(conn.clone());
        }
        Ok(conn)
    }

    async fn initialize(
        &self,
        inner: &Inner,
        conn: &Conn,
        installed: &Installed,
    ) -> Result<(), HostError> {
        let init = InitializeParams {
            protocol_versions: SUPPORTED.iter().map(|s| (*s).to_owned()).collect(),
            plugin: self.name.clone(),
            config: installed.config.clone(),
            wired: installed.manifest.wired(),
        };
        let answer = conn
            .request(
                method::INITIALIZE,
                to_value(&init),
                inner.options.start_timeout,
            )
            .await?;
        let version = serde_json::from_value::<InitializeResult>(answer)
            .map_err(|e| HostError::Rpc {
                plugin: self.name.clone(),
                error: RpcError::new(code::INVALID_PARAMS, format!("initialize result: {e}")),
            })?
            .protocol_version;
        if SUPPORTED.contains(&version.as_str()) {
            Ok(())
        } else {
            Err(HostError::Version {
                plugin: self.name.clone(),
                offered: SUPPORTED.join(", "),
                answered: version,
            })
        }
    }

    /// Sends `method` to the plugin and waits for its answer (starting it if needed).
    ///
    /// # Errors
    ///
    /// A start failure, a crash, a timeout or the plugin's error.
    pub async fn request(&self, method_name: &str, params: Value) -> Result<Value, HostError> {
        let installed = self.installed()?;
        if installed.manifest.kind == Kind::Script {
            self.start().await?;
            return self.script(&installed, method_name, params).await;
        }
        let conn = self.conn().await?;
        conn.request(method_name, params, self.inner()?.options.call_timeout)
            .await
    }

    /// Sends a notification, starting the plugin in the background if it is not running.
    pub fn notify(&self, method_name: &str, params: Value) {
        let Ok(inner) = self.inner() else { return };
        let running = guard(&inner.live)
            .get(&self.name)
            .and_then(|l| l.conn.clone())
            .filter(|c| c.is_alive());
        if let Some(conn) = running {
            conn.notify(method_name, params);
            return;
        }
        let this = self.clone();
        let method_name = method_name.to_owned();
        let task = tokio::spawn(async move {
            match this.installed() {
                Ok(installed) if installed.manifest.kind == Kind::Script => {
                    if let Err(e) = this.request(&method_name, params).await
                        && let Ok(inner) = this.inner()
                    {
                        log_line(&inner, &this.name, &format!("emit failed: {e}"));
                    }
                }
                _ => match this.conn().await {
                    Ok(conn) => conn.notify(&method_name, params),
                    Err(e) => {
                        if let Ok(inner) = this.inner() {
                            log_line(&inner, &this.name, &format!("emit not delivered: {e}"));
                        }
                    }
                },
            }
        });
        guard(&inner.background).push(task);
    }

    #[allow(clippy::too_many_lines)]
    async fn script(
        &self,
        installed: &Installed,
        method_name: &str,
        params: Value,
    ) -> Result<Value, HostError> {
        let inner = self.inner()?;
        let m = &installed.manifest;
        let timeout = inner.options.call_timeout;
        let config = config_env(&installed.config);
        let missing = |what: &str| HostError::Rpc {
            plugin: self.name.clone(),
            error: RpcError::new(code::METHOD_NOT_FOUND, format!("no script for {what}")),
        };
        let bad = |e: RpcError| HostError::Rpc {
            plugin: self.name.clone(),
            error: e,
        };
        match method_name {
            method::PROVIDER_ISSUE => {
                let p: ProviderIssueParams = parse(params.clone()).map_err(bad)?;
                let script = m
                    .providers
                    .get(&p.provider)
                    .and_then(|d| d.issue.clone())
                    .ok_or_else(|| missing(&p.provider))?;
                let mut env = vec![
                    ("CY_PROVIDER".to_owned(), p.provider.clone()),
                    ("CY_CAPABILITY".to_owned(), p.capability.clone()),
                    ("CY_FIBER".to_owned(), p.fiber.id.clone()),
                ];
                env.extend(config.iter().cloned());
                let out = script::run(
                    &self.name,
                    &installed.dir,
                    &script,
                    &params,
                    &env,
                    &[],
                    timeout,
                )
                .await?;
                if !out.success() {
                    return Err(out.failure(&self.name, &script));
                }
                self.forward_stderr(&inner, &out.stderr);
                serde_json::from_str(out.stdout.trim()).map_err(|e| HostError::Script {
                    plugin: self.name.clone(),
                    script,
                    status: out.status.clone(),
                    stderr: format!("stdout is not JSON: {e}"),
                })
            }
            method::COMPENSATE => {
                let p: CompensateParams = parse(params.clone()).map_err(bad)?;
                let script = m
                    .providers
                    .iter()
                    .find(|(provider, _)| m.provider_kind(provider) == p.kind)
                    .and_then(|(_, d)| d.revoke.clone())
                    .ok_or_else(|| missing(&p.kind))?;
                let mut env = vec![
                    ("CY_KIND".to_owned(), p.kind.clone()),
                    ("CY_FIBER".to_owned(), p.fiber.id.clone()),
                ];
                env.extend(config.iter().cloned());
                let out = script::run(
                    &self.name,
                    &installed.dir,
                    &script,
                    &params,
                    &env,
                    &[],
                    timeout,
                )
                .await?;
                if !out.success() {
                    return Err(out.failure(&self.name, &script));
                }
                self.forward_stderr(&inner, &out.stderr);
                Ok(Value::Null)
            }
            method::EVENT_EMIT | method::EVENT_PARALLEL => {
                let p: EventParams = parse(params).map_err(bad)?;
                let script = m
                    .listen
                    .iter()
                    .find(|l| l.event == p.event)
                    .and_then(|l| l.run.clone())
                    .ok_or_else(|| missing(&p.event))?;
                let mut env = vec![("CY_EVENT".to_owned(), p.event.clone())];
                env.extend(config.iter().cloned());
                let out = script::run(
                    &self.name,
                    &installed.dir,
                    &script,
                    &p.args,
                    &env,
                    &[],
                    timeout,
                )
                .await?;
                if !out.success() {
                    return Err(out.failure(&self.name, &script));
                }
                self.forward_stderr(&inner, &out.stderr);
                Ok(Value::Null)
            }
            method::COMMAND_RUN => {
                let p: CommandRunParams = parse(params).map_err(bad)?;
                let script = m
                    .commands
                    .get(&p.command)
                    .and_then(|c| c.run.clone())
                    .ok_or_else(|| missing(&p.command))?;
                let mut env = vec![("CY_COMMAND".to_owned(), p.command.clone())];
                env.extend(config.iter().cloned());
                let input = json!({ "args": p.args });
                let out = script::run(
                    &self.name,
                    &installed.dir,
                    &script,
                    &input,
                    &env,
                    &p.args,
                    timeout,
                )
                .await?;
                self.forward_stderr(&inner, &out.stderr);
                Ok(to_value(&CommandRunResult {
                    exit: out.code.unwrap_or(1),
                    output: out.stdout,
                }))
            }
            other => Err(missing(other)),
        }
    }

    fn forward_stderr(&self, inner: &Inner, stderr: &str) {
        for line in stderr.lines() {
            log_line(inner, &self.name, line);
        }
    }

    fn new_token(&self, next: NextFn) -> Result<String, HostError> {
        let inner = self.inner()?;
        let n = inner.seq.fetch_add(1, Ordering::Relaxed);
        let token = format!(
            "nx_{n}_{}",
            &tree::bytes_hash(
                format!("{n}:{:?}:{}", std::time::SystemTime::now(), self.name).as_bytes()
            )[7..23]
        );
        guard(&inner.tokens).insert(token.clone(), (self.name.clone(), next));
        Ok(token)
    }

    fn drop_token(&self, token: &str) {
        if let Ok(inner) = self.inner() {
            guard(&inner.tokens).remove(token);
        }
    }
}

struct PluginForward {
    plugin: PluginRef,
    event: String,
}

impl Forward for PluginForward {
    fn emit(&self, args: Value) {
        self.plugin.notify(
            method::EVENT_EMIT,
            json!({ "event": self.event, "args": args }),
        );
    }

    fn call(
        &self,
        method_name: &'static str,
        args: Value,
    ) -> BoxFuture<'static, Result<Value, BoxError>> {
        let plugin = self.plugin.clone();
        let params = json!({ "event": self.event, "args": args });
        Box::pin(async move { Ok(plugin.request(method_name, params).await?) })
    }

    fn waterfall(&self, args: Value, next: NextFn) -> BoxFuture<'static, Result<Value, BoxError>> {
        let plugin = self.plugin.clone();
        let event = self.event.clone();
        Box::pin(async move {
            let token = plugin.new_token(next)?;
            let result = plugin
                .request(
                    method::EVENT_WATERFALL,
                    json!({ "event": event, "args": args, "next": token }),
                )
                .await;
            plugin.drop_token(&token);
            Ok(result?)
        })
    }
}

struct RemoteService {
    plugin: PluginRef,
    service: String,
}

impl JsonService for RemoteService {
    fn call(
        &self,
        caller: &Caller,
        method_name: &str,
        params: Value,
    ) -> BoxFuture<'static, Result<Value, RpcError>> {
        let plugin = self.plugin.clone();
        let params = to_value(&ServiceCallParams {
            service: self.service.clone(),
            method: method_name.to_owned(),
            params,
            caller: Some(caller.plugin.clone()),
        });
        Box::pin(async move {
            plugin
                .request(method::SERVICE_CALL, params)
                .await
                .map_err(|e| e.to_rpc())
        })
    }
}

struct PluginIncoming {
    host: Weak<Inner>,
    name: String,
    installed: Arc<Installed>,
    ctx: Ctx,
}

impl Incoming for PluginIncoming {
    fn request(
        &self,
        method_name: String,
        params: Value,
    ) -> BoxFuture<'static, Result<Value, RpcError>> {
        let this = Self {
            host: self.host.clone(),
            name: self.name.clone(),
            installed: self.installed.clone(),
            ctx: self.ctx.clone(),
        };
        Box::pin(async move { this.handle(&method_name, params).await })
    }

    fn notification(&self, method_name: &str, params: Value) {
        if method_name == method::LOG
            && let Some(inner) = self.host.upgrade()
            && let Ok(p) = serde_json::from_value::<LogParams>(params)
        {
            log_line(&inner, &self.name, &format!("[{}] {}", p.level, p.message));
        }
    }
}

fn state_error(e: &StateError) -> RpcError {
    match e {
        StateError::Store(e) => RpcError::new(code::INTERNAL_ERROR, e.to_string()),
        StateError::Conflict {
            key,
            expected,
            found,
        } => RpcError::new(code::REFUSED, e.to_string())
            .with_data(json!({ "conflict": { "key": key, "expected": expected, "found": found } })),
        other => RpcError::new(code::REFUSED, other.to_string()),
    }
}

#[derive(serde::Deserialize)]
struct KeyParams {
    key: String,
    #[serde(default)]
    value: Value,
    #[serde(default)]
    expect: Option<u64>,
}

impl PluginIncoming {
    fn inner(&self) -> Result<Arc<Inner>, RpcError> {
        self.host
            .upgrade()
            .ok_or_else(|| RpcError::new(code::INTERNAL_ERROR, "host is gone"))
    }

    async fn handle(&self, method_name: &str, params: Value) -> Result<Value, RpcError> {
        let m = &self.installed.manifest;
        match method_name {
            method::HOST_CALL => {
                let p: ServiceCallParams = parse(params)?;
                if !m.inject.contains(&p.service) && !m.optional_inject.contains(&p.service) {
                    return Err(undeclared(&format!("service `{}`", p.service)));
                }
                match p.service.as_str() {
                    "state" => self.state(&p.method, p.params),
                    "journal" => self.journal(&p.method, p.params),
                    _ => {
                        let inner = self.inner()?;
                        let service = inner
                            .bridge
                            .adapter(&p.service)
                            .export(&self.ctx)
                            .ok_or_else(|| {
                                RpcError::new(
                                    code::UNAVAILABLE,
                                    format!("service `{}` is not available", p.service),
                                )
                            })?;
                        let caller = Caller {
                            plugin: self.name.clone(),
                            ctx: Some(self.ctx.clone()),
                        };
                        service.call(&caller, &p.method, p.params).await
                    }
                }
            }
            method::NEXT_INVOKE => {
                let p: NextInvokeParams = parse(params)?;
                let inner = self.inner()?;
                let next = {
                    let mut tokens = guard(&inner.tokens);
                    match tokens.remove(&p.token) {
                        Some((owner, f)) if owner == self.name => Some(f),
                        Some(entry) => {
                            tokens.insert(p.token.clone(), entry);
                            None
                        }
                        None => None,
                    }
                };
                let next = next.ok_or_else(|| {
                    RpcError::new(code::NEXT_TOKEN, "unknown or already used `next` token")
                })?;
                next(p.args)
                    .await
                    .map_err(|e| RpcError::new(code::HANDLER_FAILED, e.to_string()))
            }
            method::EVENT_DISPATCH => {
                let p: DispatchParams = parse(params)?;
                if !m.dispatch.contains(&p.event) {
                    return Err(undeclared(&format!("dispatching `{}`", p.event)));
                }
                let inner = self.inner()?;
                let bridge = inner.bridge.wire(&p.event).cloned().ok_or_else(|| {
                    RpcError::new(
                        code::UNDECLARED,
                        format!("`{}` is not an event plugins may dispatch", p.event),
                    )
                })?;
                bridge.dispatch(self.ctx.clone(), p.args, p.default).await
            }
            method::REGISTER => {
                let p: RegisterParams = parse(params)?;
                let declared = match p.what {
                    RegisterKind::Listen => m
                        .listen
                        .iter()
                        .any(|l| l.event == p.name && p.mode.is_none_or(|mode| mode == l.mode)),
                    RegisterKind::Service => m.provides.contains(&p.name),
                    RegisterKind::Command => m.commands.contains_key(&p.name),
                    RegisterKind::Provider => m.providers.contains_key(&p.name),
                    RegisterKind::Compensator => m.kinds().contains_key(&p.name),
                };
                if declared {
                    Ok(Value::Null)
                } else {
                    Err(undeclared(
                        &format!("{:?} `{}`", p.what, p.name).to_lowercase(),
                    ))
                }
            }
            other => Err(RpcError::new(
                code::METHOD_NOT_FOUND,
                format!("the host has no method `{other}`"),
            )),
        }
    }

    fn state(&self, method_name: &str, params: Value) -> Result<Value, RpcError> {
        let state = self
            .ctx
            .service::<SharedState>()
            .ok_or_else(|| RpcError::new(code::UNAVAILABLE, "service `state` is not available"))?;
        let handle = state.scoped(&self.ctx);
        let e = |e: StateError| state_error(&e);
        match method_name {
            "get" => {
                let p: KeyParams = parse(params)?;
                Ok(to_value(&handle.get(&p.key).map_err(e)?))
            }
            "put" => {
                let p: KeyParams = parse(params)?;
                let version = handle.put(&p.key, p.value, p.expect).map_err(e)?;
                Ok(json!({ "version": version }))
            }
            "delete" => {
                let p: KeyParams = parse(params)?;
                Ok(json!({ "deleted": handle.delete(&p.key, p.expect).map_err(e)? }))
            }
            "list" => {
                #[derive(serde::Deserialize)]
                struct ListParams {
                    prefix: String,
                }
                let p: ListParams = parse(params)?;
                Ok(to_value(&handle.list(&p.prefix).map_err(e)?))
            }
            "transaction" => {
                #[derive(serde::Deserialize)]
                struct TxParams {
                    ops: Vec<Op>,
                }
                let p: TxParams = parse(params)?;
                Ok(json!({ "versions": handle.transaction(&p.ops).map_err(e)? }))
            }
            other => Err(RpcError::new(
                code::METHOD_NOT_FOUND,
                format!("`state` has no method `{other}`"),
            )),
        }
    }

    fn journal(&self, method_name: &str, params: Value) -> Result<Value, RpcError> {
        let inner = self.inner()?;
        let journal = inner.journal.clone().ok_or_else(|| {
            RpcError::new(code::UNAVAILABLE, "service `journal` is not available")
        })?;
        let cause = Cause::new(self.name.clone());
        let refused = |e: cylinder_core::Error| RpcError::new(code::REFUSED, e.to_string());
        let m = &self.installed.manifest;
        match method_name {
            "intent" => {
                let p: JournalIntentParams = parse(params)?;
                let Some(decl) = m.compensators.get(&p.kind) else {
                    return Err(undeclared(&format!("compensator kind `{}`", p.kind)));
                };
                let fields = decl.payload.clone();
                let kind = DynamicKind {
                    kind: p.kind.clone(),
                    version: decl.version,
                    validate: Arc::new(move |v| fields.validate(v)),
                };
                let intent = journal
                    .intent_dynamic(&cause, &p.fiber, &kind, &p.label, &p.payload)
                    .map_err(refused)?;
                let id = intent.id;
                guard(&inner.intents).insert(id, (self.name.clone(), p.kind, intent));
                Ok(json!({ "intent": id }))
            }
            "commit" | "abandon" => {
                let p: JournalCommitParams = parse(params)?;
                let held = {
                    let mut intents = guard(&inner.intents);
                    match intents.remove(&p.intent) {
                        Some((owner, kind, intent)) if owner == self.name => Some((kind, intent)),
                        Some(entry) => {
                            intents.insert(p.intent, entry);
                            None
                        }
                        None => None,
                    }
                };
                let (kind, intent) = held.ok_or_else(|| {
                    RpcError::new(code::REFUSED, format!("intent {} is not held", p.intent))
                })?;
                if method_name == "commit" {
                    journal
                        .commit_dynamic(&cause, intent, &kind, &p.handle)
                        .map_err(refused)?;
                } else {
                    journal.abandon(&cause, intent).map_err(refused)?;
                }
                Ok(Value::Null)
            }
            other => Err(RpcError::new(
                code::METHOD_NOT_FOUND,
                format!("`journal` has no method `{other}`"),
            )),
        }
    }
}

impl Host {
    /// Logs `line` for `plugin` as the host would.
    pub fn log(&self, plugin: &str, line: &str) {
        self.record_log(plugin, line);
    }
}
