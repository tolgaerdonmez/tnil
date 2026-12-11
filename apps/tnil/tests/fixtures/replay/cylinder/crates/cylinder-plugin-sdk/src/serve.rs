//! The Rust SDK: register handlers, then [`Plugin::serve`].
//!
//! ```no_run
//! use cylinder_plugin_sdk::serve::Plugin;
//! use serde_json::json;
//!
//! Plugin::new()
//!     .service("greeter", "greet", |ctx, params| {
//!         Ok(json!(format!("hello, {}", params["name"].as_str().unwrap_or("?"))))
//!     })
//!     .serve();
//! ```
//!
//! Every incoming request runs on its own thread, so a handler may call back into the host
//! ([`Context::call`], [`Next::call`], [`Context::dispatch`]) while the host waits for it. One
//! lock serializes writes to standard output; logs go to standard error.

use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, OnceLock};

use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use crate::protocol::{
    CommandRunParams, CommandRunResult, CompensateParams, DispatchParams, EventParams,
    InitializeParams, InitializeResult, NextInvokeParams, PROTOCOL_VERSION, ProviderIssueParams,
    ProviderIssueResult, ServiceCallParams, WaterfallParams, code, method,
};
use crate::rpc::{Message, RpcError};

/// What handlers return.
pub type HandlerResult<T = Value> = Result<T, RpcError>;

type ServiceFn = Arc<dyn Fn(&Context, Value) -> HandlerResult + Send + Sync>;
type CommandFn =
    Arc<dyn Fn(&Context, Vec<String>) -> HandlerResult<CommandRunResult> + Send + Sync>;
type IssueFn =
    Arc<dyn Fn(&Context, ProviderIssueParams) -> HandlerResult<ProviderIssueResult> + Send + Sync>;
type CompensateFn = Arc<dyn Fn(&Context, CompensateParams) -> HandlerResult<()> + Send + Sync>;

type EmitFn = Arc<dyn Fn(&Context, Value) + Send + Sync>;
type ParallelFn = Arc<dyn Fn(&Context, Value) -> HandlerResult<()> + Send + Sync>;
type SerialFn = Arc<dyn Fn(&Context, Value) -> HandlerResult<Option<Value>> + Send + Sync>;
type WaterfallFn = Arc<dyn Fn(&Context, Value, Next) -> HandlerResult + Send + Sync>;

#[derive(Clone)]
enum Listener {
    Emit(EmitFn),
    Parallel(ParallelFn),
    Serial(SerialFn),
    Waterfall(WaterfallFn),
}

struct Conn {
    out: Mutex<std::io::Stdout>,
    next_id: AtomicU64,
    pending: Mutex<HashMap<u64, mpsc::Sender<HandlerResult>>>,
    init: OnceLock<(String, Value)>,
}

impl Conn {
    fn send(&self, message: &Message) {
        let mut out = self
            .out
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let _ = writeln!(out, "{}", message.to_line());
        let _ = out.flush();
    }

    fn request(&self, method: &str, params: Value) -> HandlerResult {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel();
        self.pending
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(id, tx);
        self.send(&Message::request(id, method, params));
        rx.recv()
            .unwrap_or_else(|_| Err(RpcError::new(code::INTERNAL_ERROR, "host went away")))
    }
}

/// A handler's view of the host.
#[derive(Clone)]
pub struct Context {
    conn: Arc<Conn>,
}

impl Context {
    /// The plugin's installed name.
    #[must_use]
    pub fn plugin(&self) -> String {
        self.conn
            .init
            .get()
            .map(|(p, _)| p.clone())
            .unwrap_or_default()
    }

    /// The validated config from `initialize`.
    #[must_use]
    pub fn config(&self) -> Value {
        self.conn.init.get().map_or(Value::Null, |(_, c)| c.clone())
    }

    /// Calls a host service the manifest injects.
    ///
    /// # Errors
    ///
    /// The host's error (for example [`code::UNDECLARED`]).
    #[allow(clippy::needless_pass_by_value)]
    pub fn call(&self, service: &str, method_name: &str, params: Value) -> HandlerResult {
        self.conn.request(
            method::HOST_CALL,
            json!({ "service": service, "method": method_name, "params": params }),
        )
    }

    /// Dispatches an event the manifest lists under `dispatch`.
    ///
    /// # Errors
    ///
    /// The host's error.
    pub fn dispatch(&self, event: &str, args: Value) -> HandlerResult {
        let params = DispatchParams {
            event: event.to_owned(),
            args,
            default: None,
        };
        self.conn.request(method::EVENT_DISPATCH, to_value(&params))
    }

    /// Sends a log line to the host.
    pub fn log(&self, level: &str, message: &str) {
        self.conn.send(&Message::notification(
            method::LOG,
            json!({ "level": level, "message": message }),
        ));
    }

    /// Asks the host to confirm a registration (`what` is `listen`, `service`, `command`,
    /// `provider` or `compensator`).
    ///
    /// # Errors
    ///
    /// [`code::UNDECLARED`] when the manifest does not declare it.
    pub fn register(&self, what: &str, name: &str, mode: Option<&str>) -> HandlerResult {
        let mut params = json!({ "what": what, "name": name });
        if let Some(mode) = mode {
            params["mode"] = json!(mode);
        }
        self.conn.request(method::REGISTER, params)
    }
}

/// The rest of a waterfall chain. Call it at most once; not calling it short-circuits.
pub struct Next {
    ctx: Context,
    token: String,
    used: AtomicBool,
}

impl Next {
    /// Delegates to the rest of the chain with `args`.
    ///
    /// # Errors
    ///
    /// The chain's error, or [`code::NEXT_TOKEN`] on a second call.
    pub fn call(&self, args: Value) -> HandlerResult {
        if self.used.swap(true, Ordering::SeqCst) {
            return Err(RpcError::new(code::NEXT_TOKEN, "next was already called"));
        }
        self.call_raw(args)
    }

    /// Invokes the token even if it was used, so tests can check the host refuses a spent token.
    ///
    /// # Errors
    ///
    /// The host's answer.
    pub fn call_raw(&self, args: Value) -> HandlerResult {
        let params = NextInvokeParams {
            token: self.token.clone(),
            args,
        };
        self.ctx
            .conn
            .request(method::NEXT_INVOKE, to_value(&params))
    }
}

fn to_value<T: Serialize>(v: &T) -> Value {
    serde_json::to_value(v).unwrap_or(Value::Null)
}

fn parse<T: DeserializeOwned>(params: Value) -> HandlerResult<T> {
    serde_json::from_value(params).map_err(|e| RpcError::new(code::INVALID_PARAMS, e.to_string()))
}

/// A plugin under construction.
#[derive(Default)]
pub struct Plugin {
    services: HashMap<(String, String), ServiceFn>,
    listeners: HashMap<String, Listener>,
    commands: HashMap<String, CommandFn>,
    providers: HashMap<String, IssueFn>,
    compensators: HashMap<String, CompensateFn>,
    protocol_version: Option<String>,
}

impl Plugin {
    /// An empty plugin.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Answers `initialize` with `version` instead of [`PROTOCOL_VERSION`] (for tests).
    #[must_use]
    pub fn protocol_version(mut self, version: &str) -> Self {
        self.protocol_version = Some(version.to_owned());
        self
    }

    /// Handles `<service>.<method>`.
    #[must_use]
    pub fn service(
        mut self,
        service: &str,
        method_name: &str,
        f: impl Fn(&Context, Value) -> HandlerResult + Send + Sync + 'static,
    ) -> Self {
        self.services
            .insert((service.to_owned(), method_name.to_owned()), Arc::new(f));
        self
    }

    /// Listens to an emit event.
    #[must_use]
    pub fn on_emit(
        mut self,
        event: &str,
        f: impl Fn(&Context, Value) + Send + Sync + 'static,
    ) -> Self {
        self.listeners
            .insert(event.to_owned(), Listener::Emit(Arc::new(f)));
        self
    }

    /// Listens to a parallel event.
    #[must_use]
    pub fn on_parallel(
        mut self,
        event: &str,
        f: impl Fn(&Context, Value) -> HandlerResult<()> + Send + Sync + 'static,
    ) -> Self {
        self.listeners
            .insert(event.to_owned(), Listener::Parallel(Arc::new(f)));
        self
    }

    /// Listens to a serial event; `Some` stops dispatch.
    #[must_use]
    pub fn on_serial(
        mut self,
        event: &str,
        f: impl Fn(&Context, Value) -> HandlerResult<Option<Value>> + Send + Sync + 'static,
    ) -> Self {
        self.listeners
            .insert(event.to_owned(), Listener::Serial(Arc::new(f)));
        self
    }

    /// Listens to a waterfall event as around-middleware.
    #[must_use]
    pub fn on_waterfall(
        mut self,
        event: &str,
        f: impl Fn(&Context, Value, Next) -> HandlerResult + Send + Sync + 'static,
    ) -> Self {
        self.listeners
            .insert(event.to_owned(), Listener::Waterfall(Arc::new(f)));
        self
    }

    /// Handles a command.
    #[must_use]
    pub fn command(
        mut self,
        name: &str,
        f: impl Fn(&Context, Vec<String>) -> HandlerResult<CommandRunResult> + Send + Sync + 'static,
    ) -> Self {
        self.commands.insert(name.to_owned(), Arc::new(f));
        self
    }

    /// Issues leases for a capability provider.
    #[must_use]
    pub fn provider(
        mut self,
        name: &str,
        f: impl Fn(&Context, ProviderIssueParams) -> HandlerResult<ProviderIssueResult>
        + Send
        + Sync
        + 'static,
    ) -> Self {
        self.providers.insert(name.to_owned(), Arc::new(f));
        self
    }

    /// Undoes effects of `kind`.
    #[must_use]
    pub fn compensator(
        mut self,
        kind: &str,
        f: impl Fn(&Context, CompensateParams) -> HandlerResult<()> + Send + Sync + 'static,
    ) -> Self {
        self.compensators.insert(kind.to_owned(), Arc::new(f));
        self
    }

    /// Serves the protocol on standard input and output until `shutdown` or end of input, then
    /// exits the process.
    pub fn serve(self) -> ! {
        let plugin = Arc::new(self);
        let conn = Arc::new(Conn {
            out: Mutex::new(std::io::stdout()),
            next_id: AtomicU64::new(1),
            pending: Mutex::new(HashMap::new()),
            init: OnceLock::new(),
        });
        let stdin = std::io::stdin();
        for line in stdin.lock().lines() {
            let Ok(line) = line else { break };
            if line.trim().is_empty() {
                continue;
            }
            match Message::parse(&line) {
                Ok(Message::Response { id, result }) => {
                    let sender = id.as_u64().and_then(|id| {
                        conn.pending
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner)
                            .remove(&id)
                    });
                    if let Some(sender) = sender {
                        let _ = sender.send(result);
                    }
                }
                Ok(Message::Request { id, method, params }) => {
                    if method == method::SHUTDOWN {
                        conn.send(&Message::Response {
                            id,
                            result: Ok(Value::Null),
                        });
                        std::process::exit(0);
                    }
                    let (plugin, conn) = (plugin.clone(), conn.clone());
                    std::thread::spawn(move || {
                        let ctx = Context { conn: conn.clone() };
                        let result = plugin.handle(&ctx, &method, params);
                        conn.send(&Message::Response { id, result });
                    });
                }
                Ok(Message::Notification { method, params }) => {
                    if method == method::EVENT_EMIT {
                        let (plugin, conn) = (plugin.clone(), conn.clone());
                        std::thread::spawn(move || {
                            let ctx = Context { conn };
                            if let Ok(p) = parse::<EventParams>(params)
                                && let Some(Listener::Emit(f)) = plugin.listeners.get(&p.event)
                            {
                                f(&ctx, p.args);
                            }
                        });
                    }
                }
                Err(e) => conn.send(&Message::Response {
                    id: Value::Null,
                    result: Err(e),
                }),
            }
        }
        std::process::exit(0);
    }

    fn handle(&self, ctx: &Context, method_name: &str, params: Value) -> HandlerResult {
        let missing =
            |what: &str| RpcError::new(code::METHOD_NOT_FOUND, format!("no handler for {what}"));
        match method_name {
            method::INITIALIZE => {
                let p: InitializeParams = parse(params)?;
                let version = self
                    .protocol_version
                    .clone()
                    .unwrap_or_else(|| PROTOCOL_VERSION.to_owned());
                if self.protocol_version.is_none() && !p.protocol_versions.contains(&version) {
                    return Err(RpcError::new(
                        code::INVALID_PARAMS,
                        format!("host does not offer {version}"),
                    ));
                }
                let _ = ctx.conn.init.set((p.plugin, p.config));
                Ok(to_value(&InitializeResult {
                    protocol_version: version,
                }))
            }
            method::SERVICE_CALL => {
                let p: ServiceCallParams = parse(params)?;
                let f = self
                    .services
                    .get(&(p.service.clone(), p.method.clone()))
                    .ok_or_else(|| missing(&format!("{}.{}", p.service, p.method)))?;
                f(ctx, p.params)
            }
            method::EVENT_PARALLEL | method::EVENT_SERIAL => {
                let p: EventParams = parse(params)?;
                match self.listeners.get(&p.event) {
                    Some(Listener::Parallel(f)) => f(ctx, p.args).map(|()| Value::Null),
                    Some(Listener::Serial(f)) => f(ctx, p.args).map(Option::unwrap_or_default),
                    _ => Err(missing(&p.event)),
                }
            }
            method::EVENT_WATERFALL => {
                let p: WaterfallParams = parse(params)?;
                let Some(Listener::Waterfall(f)) = self.listeners.get(&p.event) else {
                    return Err(missing(&p.event));
                };
                let next = Next {
                    ctx: ctx.clone(),
                    token: p.next,
                    used: AtomicBool::new(false),
                };
                f(ctx, p.args, next)
            }
            method::COMMAND_RUN => {
                let p: CommandRunParams = parse(params)?;
                let f = self
                    .commands
                    .get(&p.command)
                    .ok_or_else(|| missing(&p.command))?;
                f(ctx, p.args).map(|r| to_value(&r))
            }
            method::PROVIDER_ISSUE => {
                let p: ProviderIssueParams = parse(params)?;
                let f = self
                    .providers
                    .get(&p.provider)
                    .ok_or_else(|| missing(&p.provider))?;
                f(ctx, p).map(|r| to_value(&r))
            }
            method::COMPENSATE => {
                let p: CompensateParams = parse(params)?;
                let f = self
                    .compensators
                    .get(&p.kind)
                    .ok_or_else(|| missing(&p.kind))?;
                f(ctx, p).map(|()| Value::Null)
            }
            other => Err(missing(other)),
        }
    }
}
