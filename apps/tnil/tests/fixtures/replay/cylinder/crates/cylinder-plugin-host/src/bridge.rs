//! What crosses the process boundary: wire events and service adapters.
//!
//! The host application decides which of its typed events and services plugins may reach.
//! An event is bridged with [`Bridge::event`], which only compiles for modes that implement
//! [`WireMode`] - `emit`, `parallel`, `serial` and `waterfall`. The synchronous `bail` mode has no
//! implementation, so `bridge.event::<SomeBailEvent>()` is a type error; [`Bridge::local`] records
//! such events so a manifest listening to one is refused with its mode named.
//!
//! A service is bridged with [`Bridge::service`]: `export` turns the native service into a
//! [`JsonService`] plugins can call, `import` turns a plugin's [`JsonService`] into the native
//! trait object, so native consumers keep their typed contract. A service without an adapter is a
//! JSON service, reachable by name from plugins and from host code through [`json_key`].

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use cylinder_core::{BoxError, Ctx, Event, On, ServiceKey, mode};
use cylinder_plugin_sdk::Mode;
use cylinder_plugin_sdk::protocol::{code, method};
use cylinder_plugin_sdk::rpc::RpcError;
use futures::future::BoxFuture;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;

use crate::intern::intern;

/// Who is calling a [`JsonService`].
#[derive(Debug, Clone)]
pub struct Caller {
    /// The calling plugin's name.
    pub plugin: String,
    /// Its context, when the caller is a plugin of this runtime (absent for a native consumer
    /// calling through an imported adapter).
    pub ctx: Option<Ctx>,
}

/// A service addressed by method name with JSON parameters and results.
pub trait JsonService: Send + Sync {
    /// Calls `method`.
    fn call(
        &self,
        caller: &Caller,
        method: &str,
        params: Value,
    ) -> BoxFuture<'static, Result<Value, RpcError>>;
}

/// The registry key of a JSON service named `name`.
#[must_use]
pub fn json_key(name: &str) -> ServiceKey<dyn JsonService> {
    ServiceKey::new(intern(name))
}

/// A value that can cross the boundary.
pub trait Wire: Serialize + DeserializeOwned + Send + Sync + 'static {}

impl<T: Serialize + DeserializeOwned + Send + Sync + 'static> Wire for T {}

/// The rest of a waterfall chain in JSON form.
pub type NextFn = Box<dyn FnOnce(Value) -> BoxFuture<'static, Result<Value, BoxError>> + Send>;

/// Where a bridged listener forwards to (a plugin).
pub trait Forward: Send + Sync {
    /// Delivers an emit event, fire-and-forget.
    fn emit(&self, args: Value);
    /// Delivers a parallel (`method` = `event/parallel`) or serial (`event/serial`) event.
    fn call(
        &self,
        method: &'static str,
        args: Value,
    ) -> BoxFuture<'static, Result<Value, BoxError>>;
    /// Delivers a waterfall event with the rest of the chain.
    fn waterfall(&self, args: Value, next: NextFn) -> BoxFuture<'static, Result<Value, BoxError>>;
}

type ListenFn = Arc<dyn Fn(&Ctx, Arc<dyn Forward>) + Send + Sync>;
type DispatchFn = Arc<
    dyn Fn(Ctx, Value, Option<Value>) -> BoxFuture<'static, Result<Value, RpcError>> + Send + Sync,
>;

/// A bridged event: registers forwarding listeners and dispatches from JSON.
#[derive(Clone)]
pub struct EventBridge {
    /// The event name.
    pub name: &'static str,
    /// Its mode.
    pub mode: Mode,
    listen: ListenFn,
    dispatch: DispatchFn,
}

impl EventBridge {
    /// Registers a listener on `ctx` that forwards to `forward`.
    pub fn listen(&self, ctx: &Ctx, forward: Arc<dyn Forward>) {
        (self.listen)(ctx, forward);
    }

    /// Dispatches the event with JSON `args`; a waterfall's inner default returns `default`.
    pub fn dispatch(
        &self,
        ctx: Ctx,
        args: Value,
        default: Option<Value>,
    ) -> BoxFuture<'static, Result<Value, RpcError>> {
        (self.dispatch)(ctx, args, default)
    }
}

/// The protocol name of a core mode type.
pub trait ModeOf: mode::Mode {
    /// The mode.
    const MODE: Mode;
}

impl ModeOf for mode::Emit {
    const MODE: Mode = Mode::Emit;
}
impl ModeOf for mode::Parallel {
    const MODE: Mode = Mode::Parallel;
}
impl ModeOf for mode::Serial {
    const MODE: Mode = Mode::Serial;
}
impl ModeOf for mode::Bail {
    const MODE: Mode = Mode::Bail;
}
impl ModeOf for mode::Waterfall {
    const MODE: Mode = Mode::Waterfall;
}

/// A mode whose listeners can live in another process. Not implemented for `bail`.
pub trait WireMode: ModeOf + Sized {
    /// The bridge of event `E`.
    fn bridge<E>() -> EventBridge
    where
        E: Event<Mode = Self>,
        E::Args: Wire,
        E::Out: Wire;
}

fn encode<T: Serialize>(v: &T) -> Result<Value, BoxError> {
    Ok(serde_json::to_value(v)?)
}

fn decode<T: DeserializeOwned>(v: Value) -> Result<T, BoxError> {
    Ok(serde_json::from_value(v)?)
}

fn bad_args(event: &str, e: &serde_json::Error) -> RpcError {
    RpcError::new(code::INVALID_PARAMS, format!("arguments of `{event}`: {e}"))
}

fn failed(e: &impl std::fmt::Display) -> RpcError {
    RpcError::new(code::HANDLER_FAILED, e.to_string())
}

impl WireMode for mode::Emit {
    fn bridge<E>() -> EventBridge
    where
        E: Event<Mode = Self>,
        E::Args: Wire,
        E::Out: Wire,
    {
        EventBridge {
            name: E::NAME,
            mode: Mode::Emit,
            listen: Arc::new(|ctx, forward| {
                ctx.on_emit::<E, _>(On::default(), move |args| {
                    forward.emit(encode(args)?);
                    Ok(())
                });
            }),
            dispatch: Arc::new(|ctx, args, _| {
                Box::pin(async move {
                    let args: E::Args =
                        serde_json::from_value(args).map_err(|e| bad_args(E::NAME, &e))?;
                    ctx.emit::<E>(&args);
                    Ok(Value::Null)
                })
            }),
        }
    }
}

impl WireMode for mode::Parallel {
    fn bridge<E>() -> EventBridge
    where
        E: Event<Mode = Self>,
        E::Args: Wire,
        E::Out: Wire,
    {
        EventBridge {
            name: E::NAME,
            mode: Mode::Parallel,
            listen: Arc::new(|ctx, forward| {
                ctx.on_parallel::<E, _, _>(On::default(), move |args| {
                    let forward = forward.clone();
                    let value = encode(&*args);
                    async move {
                        forward.call(method::EVENT_PARALLEL, value?).await?;
                        Ok(())
                    }
                });
            }),
            dispatch: Arc::new(|ctx, args, _| {
                Box::pin(async move {
                    let args: E::Args =
                        serde_json::from_value(args).map_err(|e| bad_args(E::NAME, &e))?;
                    ctx.parallel::<E>(args).await.map_err(|e| failed(&e))?;
                    Ok(Value::Null)
                })
            }),
        }
    }
}

impl WireMode for mode::Serial {
    fn bridge<E>() -> EventBridge
    where
        E: Event<Mode = Self>,
        E::Args: Wire,
        E::Out: Wire,
    {
        EventBridge {
            name: E::NAME,
            mode: Mode::Serial,
            listen: Arc::new(|ctx, forward| {
                ctx.on_serial::<E, _, _>(On::default(), move |args| {
                    let forward = forward.clone();
                    let value = encode(&*args);
                    async move {
                        let out = forward.call(method::EVENT_SERIAL, value?).await?;
                        if out.is_null() {
                            Ok(None)
                        } else {
                            Ok(Some(decode::<E::Out>(out)?))
                        }
                    }
                });
            }),
            dispatch: Arc::new(|ctx, args, _| {
                Box::pin(async move {
                    let args: E::Args =
                        serde_json::from_value(args).map_err(|e| bad_args(E::NAME, &e))?;
                    let out = ctx.serial::<E>(args).await.map_err(|e| failed(&e))?;
                    serde_json::to_value(out).map_err(|e| failed(&e))
                })
            }),
        }
    }
}

impl WireMode for mode::Waterfall {
    fn bridge<E>() -> EventBridge
    where
        E: Event<Mode = Self>,
        E::Args: Wire,
        E::Out: Wire,
    {
        EventBridge {
            name: E::NAME,
            mode: Mode::Waterfall,
            listen: Arc::new(|ctx, forward| {
                ctx.on_waterfall::<E, _, _>(On::default(), move |args, next| {
                    let forward = forward.clone();
                    async move {
                        let value = encode(&args)?;
                        let next: NextFn = Box::new(move |a| {
                            Box::pin(async move {
                                let a: E::Args = decode(a)?;
                                encode(&next(a).await?)
                            })
                        });
                        decode::<E::Out>(forward.waterfall(value, next).await?)
                    }
                });
            }),
            dispatch: Arc::new(|ctx, args, default| {
                Box::pin(async move {
                    let args: E::Args =
                        serde_json::from_value(args).map_err(|e| bad_args(E::NAME, &e))?;
                    let out = ctx
                        .waterfall::<E, _, _>(args, move |_| async move {
                            decode::<E::Out>(default.unwrap_or(Value::Null))
                        })
                        .await
                        .map_err(|e| failed(&e))?;
                    serde_json::to_value(out).map_err(|e| failed(&e))
                })
            }),
        }
    }
}

type ExportFn = Arc<dyn Fn(&Ctx) -> Option<Arc<dyn JsonService>> + Send + Sync>;
type ProvideFn =
    Arc<dyn Fn(&Ctx, Arc<dyn JsonService>, &str) -> cylinder_core::Result<()> + Send + Sync>;

/// How one service crosses the boundary.
#[derive(Clone)]
pub struct ServiceAdapter {
    export: ExportFn,
    provide: ProvideFn,
}

impl ServiceAdapter {
    fn json(name: &'static str) -> Self {
        Self {
            export: Arc::new(move |ctx| ctx.get(&json_key(name))),
            provide: Arc::new(move |ctx, service, _| ctx.provide(&json_key(name), service)),
        }
    }
}

/// The events and services a host lets plugins reach.
#[derive(Clone, Default)]
pub struct Bridge {
    events: HashMap<&'static str, EventBridge>,
    local: HashMap<&'static str, Mode>,
    services: HashMap<String, ServiceAdapter>,
    security: HashSet<String>,
}

impl Bridge {
    /// An empty bridge.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Bridges event `E`. Compiles only for `emit`, `parallel`, `serial` and `waterfall`.
    #[must_use]
    pub fn event<E>(mut self) -> Self
    where
        E: Event,
        E::Mode: WireMode,
        E::Args: Wire,
        E::Out: Wire,
    {
        self.events
            .insert(E::NAME, <E::Mode as WireMode>::bridge::<E>());
        self
    }

    /// Records event `E` as host-only, so a manifest listening to it is refused naming its mode.
    #[must_use]
    pub fn local<E>(mut self) -> Self
    where
        E: Event,
        E::Mode: ModeOf,
    {
        self.local.insert(E::NAME, <E::Mode as ModeOf>::MODE);
        self
    }

    /// Marks `event` as a security event: its listeners start eagerly and fail closed.
    #[must_use]
    pub fn security(mut self, event: &str) -> Self {
        self.security.insert(event.to_owned());
        self
    }

    /// Bridges the typed service `T` under `name`.
    #[must_use]
    pub fn service<T, X, I>(mut self, name: &str, export: X, import: I) -> Self
    where
        T: ?Sized + Send + Sync + 'static,
        X: Fn(Arc<T>) -> Arc<dyn JsonService> + Send + Sync + 'static,
        I: Fn(Arc<dyn JsonService>, &str) -> Arc<T> + Send + Sync + 'static,
    {
        let key: ServiceKey<T> = ServiceKey::new(intern(name));
        self.services.insert(
            name.to_owned(),
            ServiceAdapter {
                export: Arc::new(move |ctx| ctx.get(&key).map(&export)),
                provide: Arc::new(move |ctx, service, plugin| {
                    ctx.provide(&key, import(service, plugin))
                }),
            },
        );
        self
    }

    /// The bridge of a wire event.
    #[must_use]
    pub fn wire(&self, event: &str) -> Option<&EventBridge> {
        self.events.get(event)
    }

    /// The mode of a host-only event.
    #[must_use]
    pub fn local_mode(&self, event: &str) -> Option<Mode> {
        self.local.get(event).copied()
    }

    /// Whether `event` is a security event.
    #[must_use]
    pub fn is_security(&self, event: &str) -> bool {
        self.security.contains(event)
    }

    /// The adapter for `name` (a JSON adapter when none was registered).
    #[must_use]
    pub fn adapter(&self, name: &str) -> ServiceAdapter {
        self.services
            .get(name)
            .cloned()
            .unwrap_or_else(|| ServiceAdapter::json(intern(name)))
    }
}

impl ServiceAdapter {
    /// The native service under this name as a JSON service, if provided in `ctx`'s scope.
    #[must_use]
    pub fn export(&self, ctx: &Ctx) -> Option<Arc<dyn JsonService>> {
        (self.export)(ctx)
    }

    /// Provides a plugin's JSON service under this name in `ctx`'s scope.
    ///
    /// # Errors
    ///
    /// A provide guard's refusal or a name already provided.
    pub fn provide(
        &self,
        ctx: &Ctx,
        service: Arc<dyn JsonService>,
        plugin: &str,
    ) -> cylinder_core::Result<()> {
        (self.provide)(ctx, service, plugin)
    }
}
