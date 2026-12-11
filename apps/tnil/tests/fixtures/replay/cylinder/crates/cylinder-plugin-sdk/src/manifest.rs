//! `cylinder-plugin.toml`: what a plugin provides, injects, listens to and registers.
//!
//! The host builds every registration from the manifest without starting the plugin. Values are
//! plain TOML; nothing is evaluated.
//!
//! ```toml
//! name = "greeter"
//! version = "1.0.0"
//! command = ["python3", "-I", "-u", "plugin.py"]   # relative to the plugin directory
//! provides = ["greeter"]
//! inject = ["state"]
//! dispatch = ["sample/ping"]
//! intents = ["writes shared/greetings in state"]
//!
//! [[listen]]
//! event = "policy/decide"
//! mode = "waterfall"
//!
//! [commands.hello]
//! description = "Say hello"
//!
//! [providers.sample]                 # capability `sample:<resource>#<access>`
//!
//! [compensators."greeter.cleanup"]   # kinds are prefixed with the plugin name
//! version = 1
//! payload = { item = "string", count = "integer?" }
//!
//! [config]                           # fields of [plugins.greeter.config]
//! greeting = "string?"
//! ```
//!
//! A script plugin (`kind = "script"`) maps operations to scripts instead of running a protocol
//! process: `[providers.<name>] issue/revoke`, `[[listen]] run` (emit and parallel only) and
//! `[commands.<name>] run`.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::protocol::{Listen, Mode, PROTOCOL_VERSION, SUPPORTED, Wired};

/// The manifest file name inside a plugin directory.
pub const MANIFEST_FILE: &str = "cylinder-plugin.toml";

/// The optional SSH signature over the plugin's tree hash.
pub const SIGNATURE_FILE: &str = "cylinder-plugin.sig";

/// The version of a provider's implicit revoke kind.
pub const PROVIDER_KIND_VERSION: u32 = 1;

/// A manifest problem, located by file, key path and line where known.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManifestError {
    /// The manifest file (or label).
    pub file: Option<String>,
    /// The 1-based line, for syntax errors.
    pub line: Option<usize>,
    /// The dotted key path, such as `listen.0.mode`.
    pub path: String,
    /// What is wrong.
    pub message: String,
}

impl fmt::Display for ManifestError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match (&self.file, self.line) {
            (Some(file), Some(line)) => write!(f, "{file}:{line}: ")?,
            (Some(file), None) => write!(f, "{file}: ")?,
            _ => {}
        }
        if !self.path.is_empty() {
            write!(f, "`{}`: ", self.path)?;
        }
        f.write_str(&self.message)
    }
}

impl std::error::Error for ManifestError {}

/// How the host runs the plugin.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    /// An executable speaking the protocol.
    #[default]
    Process,
    /// Scripts the host runs on the plugin's behalf.
    Script,
}

/// A field type in [`Fields`]: one of `string`, `integer`, `number`, `boolean`, `array`,
/// `object` or `any`; a trailing `?` makes the field optional.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FieldType {
    /// A JSON string.
    String,
    /// A JSON integer.
    Integer,
    /// Any JSON number.
    Number,
    /// `true` or `false`.
    Boolean,
    /// A JSON array.
    Array,
    /// A JSON object.
    Object,
    /// Any value.
    Any,
}

impl FieldType {
    fn parse(s: &str) -> Option<(Self, bool)> {
        let (name, optional) = match s.strip_suffix('?') {
            Some(name) => (name, true),
            None => (s, false),
        };
        let t = match name {
            "string" => Self::String,
            "integer" => Self::Integer,
            "number" => Self::Number,
            "boolean" => Self::Boolean,
            "array" => Self::Array,
            "object" => Self::Object,
            "any" => Self::Any,
            _ => return None,
        };
        Some((t, optional))
    }

    fn matches(self, v: &Value) -> bool {
        match self {
            Self::String => v.is_string(),
            Self::Integer => v.is_i64() || v.is_u64(),
            Self::Number => v.is_number(),
            Self::Boolean => v.is_boolean(),
            Self::Array => v.is_array(),
            Self::Object => v.is_object(),
            Self::Any => true,
        }
    }
}

/// A flat record shape: field name → type. Unknown fields are refused.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(transparent)]
pub struct Fields(pub BTreeMap<String, String>);

impl Fields {
    /// Checks every type name.
    ///
    /// # Errors
    ///
    /// `(field, message)` for the first unknown type.
    pub fn check(&self) -> Result<(), (String, String)> {
        for (name, t) in &self.0 {
            if FieldType::parse(t).is_none() {
                return Err((
                    name.clone(),
                    format!(
                        "unknown type `{t}` (expected string, integer, number, boolean, array, \
                         object or any, optionally followed by `?`)"
                    ),
                ));
            }
        }
        Ok(())
    }

    /// Validates `value` (an object; `null` reads as `{}`) against the fields.
    ///
    /// # Errors
    ///
    /// The first unknown, missing or mistyped field.
    pub fn validate(&self, value: &Value) -> Result<(), String> {
        let empty = serde_json::Map::new();
        let map = match value {
            Value::Null => &empty,
            Value::Object(map) => map,
            other => return Err(format!("expected an object, found {}", type_name(other))),
        };
        for key in map.keys() {
            if !self.0.contains_key(key) {
                return Err(format!("unknown field `{key}`"));
            }
        }
        for (name, t) in &self.0 {
            let (t, optional) = FieldType::parse(t).unwrap_or((FieldType::Any, true));
            match map.get(name) {
                None | Some(Value::Null) if optional => {}
                None => return Err(format!("missing field `{name}`")),
                Some(v) if !t.matches(v) => {
                    return Err(format!(
                        "field `{name}` must be {}, found {}",
                        self.0[name].trim_end_matches('?'),
                        type_name(v)
                    ));
                }
                Some(_) => {}
            }
        }
        Ok(())
    }
}

fn type_name(v: &Value) -> &'static str {
    match v {
        Value::Null => "null",
        Value::Bool(_) => "a boolean",
        Value::Number(n) if n.is_i64() || n.is_u64() => "an integer",
        Value::Number(_) => "a number",
        Value::String(_) => "a string",
        Value::Array(_) => "an array",
        Value::Object(_) => "an object",
    }
}

/// One `[[listen]]` entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ListenDecl {
    /// The event name.
    pub event: String,
    /// The event's mode; must match the host's.
    pub mode: Mode,
    /// Script plugins: the script to run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run: Option<String>,
}

/// One `[commands.<name>]` entry.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct CommandDecl {
    /// One line for help output.
    #[serde(default)]
    pub description: String,
    /// Script plugins: the script to run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run: Option<String>,
}

/// One `[providers.<name>]` entry: a capability provider for `<name>:<resource>#<access>`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ProviderDecl {
    /// One line for diagnostics.
    #[serde(default)]
    pub description: String,
    /// Script plugins: the issue script.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issue: Option<String>,
    /// Script plugins: the revoke script (the provider's compensator).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoke: Option<String>,
}

/// One `[compensators."<kind>"]` entry: a durable-effect kind the plugin journals and undoes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct CompensatorDecl {
    /// The payload version.
    #[serde(default = "one")]
    pub version: u32,
    /// The payload's fields.
    #[serde(default)]
    pub payload: Fields,
}

fn one() -> u32 {
    1
}

fn protocol_default() -> String {
    PROTOCOL_VERSION.to_owned()
}

/// A plugin manifest.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Manifest {
    /// The plugin name: `[a-z0-9-]+`, at most 64 characters.
    pub name: String,
    /// The plugin's version.
    pub version: String,
    /// `process` (default) or `script`.
    #[serde(default)]
    pub kind: Kind,
    /// The protocol version the plugin speaks.
    #[serde(default = "protocol_default")]
    pub protocol: String,
    /// One line about the plugin.
    #[serde(default)]
    pub description: String,
    /// Who wrote it.
    #[serde(default)]
    pub author: String,
    /// Process plugins: the command line; a first element starting with `./` is relative to the
    /// plugin directory, otherwise it is looked up on `PATH`.
    #[serde(default)]
    pub command: Vec<String>,
    /// Services the plugin provides.
    #[serde(default)]
    pub provides: Vec<String>,
    /// Services the plugin needs before it can start.
    #[serde(default)]
    pub inject: Vec<String>,
    /// Services the plugin may call when present.
    #[serde(default)]
    pub optional_inject: Vec<String>,
    /// Events the plugin may dispatch.
    #[serde(default)]
    pub dispatch: Vec<String>,
    /// Events the plugin listens to.
    #[serde(default)]
    pub listen: Vec<ListenDecl>,
    /// Commands the plugin adds to `cy`.
    #[serde(default)]
    pub commands: BTreeMap<String, CommandDecl>,
    /// Capability providers.
    #[serde(default)]
    pub providers: BTreeMap<String, ProviderDecl>,
    /// Durable-effect kinds the plugin journals itself.
    #[serde(default)]
    pub compensators: BTreeMap<String, CompensatorDecl>,
    /// The fields of the plugin's config.
    #[serde(default)]
    pub config: Fields,
    /// What the plugin says it does (informative, shown and diffed, never enforced).
    #[serde(default)]
    pub intents: Vec<String>,
}

fn is_word(s: &str, extra: &[u8]) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.bytes().enumerate().all(|(i, b)| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || (i > 0 && extra.contains(&b))
        })
}

/// Whether `s` is a valid service or event name: `[a-z0-9][a-z0-9._/-]*`.
#[must_use]
pub fn is_name(s: &str) -> bool {
    is_word(s, b"._/-")
}

/// Whether `s` is a valid plugin or provider name: `[a-z0-9][a-z0-9-]*`, at most 64 characters.
#[must_use]
pub fn is_plugin_name(s: &str) -> bool {
    s.len() <= 64 && is_word(s, b"-")
}

impl Manifest {
    /// Parses and validates a manifest.
    ///
    /// # Errors
    ///
    /// A syntax error with its line, or the first invalid key.
    pub fn parse(text: &str, file: &str) -> Result<Self, ManifestError> {
        let manifest: Self = toml::from_str(text).map_err(|e| ManifestError {
            file: Some(file.to_owned()),
            line: e
                .span()
                .map(|s| text[..s.start.min(text.len())].matches('\n').count() + 1),
            path: String::new(),
            message: e.message().to_owned(),
        })?;
        manifest
            .validate()
            .map_err(|(path, message)| ManifestError {
                file: Some(file.to_owned()),
                line: None,
                path,
                message,
            })?;
        Ok(manifest)
    }

    /// Reads `<dir>/cylinder-plugin.toml`.
    ///
    /// # Errors
    ///
    /// An unreadable file or an invalid manifest.
    pub fn read(dir: &std::path::Path) -> Result<Self, ManifestError> {
        let path = dir.join(MANIFEST_FILE);
        let file = path.display().to_string();
        let text = std::fs::read_to_string(&path).map_err(|e| ManifestError {
            file: Some(file.clone()),
            line: None,
            path: String::new(),
            message: e.to_string(),
        })?;
        Self::parse(&text, &file)
    }

    /// Validates names, kinds and the rules of script plugins.
    ///
    /// # Errors
    ///
    /// `(key path, message)` for the first problem.
    #[allow(clippy::too_many_lines)]
    pub fn validate(&self) -> Result<(), (String, String)> {
        let err = |path: &str, message: String| Err((path.to_owned(), message));
        if !is_plugin_name(&self.name) {
            return err("name", format!("`{}` must be [a-z0-9-]+", self.name));
        }
        if self.version.trim().is_empty() {
            return err("version", "must not be empty".to_owned());
        }
        if !SUPPORTED.contains(&self.protocol.as_str()) {
            return err(
                "protocol",
                format!(
                    "`{}` is not supported (supported: {})",
                    self.protocol,
                    SUPPORTED.join(", ")
                ),
            );
        }
        for (key, list) in [
            ("provides", &self.provides),
            ("inject", &self.inject),
            ("optional_inject", &self.optional_inject),
            ("dispatch", &self.dispatch),
        ] {
            let mut seen = BTreeSet::new();
            for (i, name) in list.iter().enumerate() {
                if !is_name(name) {
                    return err(
                        &format!("{key}.{i}"),
                        format!("`{name}` must be [a-z0-9][a-z0-9._/-]*"),
                    );
                }
                if !seen.insert(name) {
                    return err(&format!("{key}.{i}"), format!("`{name}` is listed twice"));
                }
            }
        }
        let script = self.kind == Kind::Script;
        let mut listened = BTreeSet::new();
        for (i, l) in self.listen.iter().enumerate() {
            let path = format!("listen.{i}");
            if !is_name(&l.event) {
                return err(
                    &format!("{path}.event"),
                    format!("`{}` must be [a-z0-9][a-z0-9._/-]*", l.event),
                );
            }
            if !listened.insert(&l.event) {
                return err(
                    &format!("{path}.event"),
                    format!("`{}` is listened to twice", l.event),
                );
            }
            if !l.mode.bridgeable() {
                return err(
                    &format!("{path}.mode"),
                    format!(
                        "`{}` is a synchronous `bail` event; bail listeners cannot run in a \
                         plugin process",
                        l.event
                    ),
                );
            }
            match (script, &l.run) {
                (true, None) => {
                    return err(
                        &format!("{path}.run"),
                        "script listeners need `run`".to_owned(),
                    );
                }
                (true, Some(_)) if !matches!(l.mode, Mode::Emit | Mode::Parallel) => {
                    return err(
                        &format!("{path}.mode"),
                        format!(
                            "script listeners support only emit and parallel; a `{}` listener \
                             needs the full protocol (an SDK)",
                            l.mode
                        ),
                    );
                }
                (false, Some(_)) => {
                    return err(
                        &format!("{path}.run"),
                        "`run` is only for script plugins".to_owned(),
                    );
                }
                _ => {}
            }
        }
        for (name, c) in &self.commands {
            let path = format!("commands.{name}");
            if !is_plugin_name(name) || name.starts_with(|c: char| c.is_ascii_digit()) {
                return err(&path, format!("`{name}` must be [a-z][a-z0-9-]*"));
            }
            match (script, &c.run) {
                (true, None) => return err(&format!("{path}.run"), "needs `run`".to_owned()),
                (false, Some(_)) => {
                    return err(
                        &format!("{path}.run"),
                        "`run` is only for script plugins".to_owned(),
                    );
                }
                _ => {}
            }
        }
        for (name, p) in &self.providers {
            let path = format!("providers.{name}");
            if !is_plugin_name(name) {
                return err(&path, format!("`{name}` must be [a-z0-9-]+"));
            }
            match (script, &p.issue, &p.revoke) {
                (true, Some(_), Some(_)) | (false, None, None) => {}
                (true, _, _) => {
                    return err(
                        &path,
                        "script providers need both `issue` and `revoke`".to_owned(),
                    );
                }
                (false, _, _) => {
                    return err(
                        &path,
                        "`issue` and `revoke` are only for script plugins".to_owned(),
                    );
                }
            }
        }
        for (kind, c) in &self.compensators {
            let path = format!("compensators.{kind}");
            if !is_word(kind, b"._-") || !kind.starts_with(&format!("{}.", self.name)) {
                return err(
                    &path,
                    format!(
                        "`{kind}` must be [a-z0-9._-]+ and start with `{}.`",
                        self.name
                    ),
                );
            }
            if self
                .providers
                .keys()
                .any(|p| self.provider_kind(p) == *kind)
            {
                return err(&path, format!("`{kind}` is reserved for a provider"));
            }
            if c.version == 0 {
                return err(&format!("{path}.version"), "must be at least 1".to_owned());
            }
            c.payload
                .check()
                .map_err(|(f, m)| (format!("{path}.payload.{f}"), m))?;
        }
        self.config
            .check()
            .map_err(|(f, m)| (format!("config.{f}"), m))?;
        if script {
            for (key, empty) in [
                ("command", self.command.is_empty()),
                ("provides", self.provides.is_empty()),
                ("inject", self.inject.is_empty()),
                ("optional_inject", self.optional_inject.is_empty()),
                ("dispatch", self.dispatch.is_empty()),
                ("compensators", self.compensators.is_empty()),
            ] {
                if !empty {
                    return err(
                        key,
                        format!("script plugins cannot declare `{key}`; use the full protocol"),
                    );
                }
            }
        } else if self.command.is_empty() || self.command[0].is_empty() {
            return err("command", "process plugins need a command line".to_owned());
        }
        Ok(())
    }

    /// The compensator kind of a provider's issued leases.
    #[must_use]
    pub fn provider_kind(&self, provider: &str) -> String {
        format!("{}.{provider}.revoke", self.name)
    }

    /// Every compensator kind with its version and payload fields, explicit and implicit.
    #[must_use]
    pub fn kinds(&self) -> BTreeMap<String, (u32, Fields)> {
        let mut out: BTreeMap<String, (u32, Fields)> = self
            .compensators
            .iter()
            .map(|(k, c)| (k.clone(), (c.version, c.payload.clone())))
            .collect();
        for provider in self.providers.keys() {
            out.insert(
                self.provider_kind(provider),
                (PROVIDER_KIND_VERSION, provider_payload()),
            );
        }
        out
    }

    /// What the host wires for this manifest.
    #[must_use]
    pub fn wired(&self) -> Wired {
        Wired {
            services: self.provides.clone(),
            listen: self
                .listen
                .iter()
                .map(|l| Listen {
                    event: l.event.clone(),
                    mode: l.mode,
                })
                .collect(),
            commands: self.commands.keys().cloned().collect(),
            providers: self.providers.keys().cloned().collect(),
            compensators: self.kinds().into_keys().collect(),
        }
    }

    /// The manifest as display lines (`key: value`), for install prompts.
    #[must_use]
    pub fn summary(&self) -> Vec<(String, String)> {
        let list = |v: &[String]| {
            if v.is_empty() {
                "none".to_owned()
            } else {
                v.join(", ")
            }
        };
        vec![
            ("name".to_owned(), self.name.clone()),
            ("version".to_owned(), self.version.clone()),
            (
                "kind".to_owned(),
                match self.kind {
                    Kind::Process => "process".to_owned(),
                    Kind::Script => "script".to_owned(),
                },
            ),
            ("command".to_owned(), self.command.join(" ")),
            ("provides".to_owned(), list(&self.provides)),
            ("inject".to_owned(), list(&self.inject)),
            ("listen".to_owned(), list(&listen_lines(self))),
            ("dispatch".to_owned(), list(&self.dispatch)),
            (
                "commands".to_owned(),
                list(&self.commands.keys().cloned().collect::<Vec<_>>()),
            ),
            (
                "providers".to_owned(),
                list(&self.providers.keys().cloned().collect::<Vec<_>>()),
            ),
            (
                "compensators".to_owned(),
                list(&self.kinds().into_keys().collect::<Vec<_>>()),
            ),
            ("intents".to_owned(), list(&self.intents)),
        ]
    }
}

/// The payload of a provider's implicit revoke kind.
#[must_use]
pub fn provider_payload() -> Fields {
    Fields(BTreeMap::from([(
        "capability".to_owned(),
        "string".to_owned(),
    )]))
}

fn listen_lines(m: &Manifest) -> Vec<String> {
    m.listen
        .iter()
        .map(|l| format!("{} ({})", l.event, l.mode))
        .collect()
}

/// One difference between two manifests.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct Change {
    /// The manifest key, such as `listen`.
    pub field: String,
    /// `added`, `removed` or `changed`.
    pub change: String,
    /// The item (or `old -> new` for a change).
    pub value: String,
}

/// What changed from `old` to `new`, in key order, for upgrade prompts.
#[must_use]
pub fn diff(old: &Manifest, new: &Manifest) -> Vec<Change> {
    let mut out = Vec::new();
    let mut scalar = |field: &str, a: String, b: String| {
        if a != b {
            out.push(Change {
                field: field.to_owned(),
                change: "changed".to_owned(),
                value: format!("{a} -> {b}"),
            });
        }
    };
    scalar("version", old.version.clone(), new.version.clone());
    scalar("kind", format!("{:?}", old.kind), format!("{:?}", new.kind));
    scalar("command", old.command.join(" "), new.command.join(" "));
    let kinds = |m: &Manifest| {
        m.kinds()
            .into_iter()
            .map(|(k, (v, _))| format!("{k} (v{v})"))
            .collect::<Vec<_>>()
    };
    let sets: [(&str, Vec<String>, Vec<String>); 10] = [
        ("provides", old.provides.clone(), new.provides.clone()),
        ("inject", old.inject.clone(), new.inject.clone()),
        (
            "optional_inject",
            old.optional_inject.clone(),
            new.optional_inject.clone(),
        ),
        ("dispatch", old.dispatch.clone(), new.dispatch.clone()),
        ("listen", listen_lines(old), listen_lines(new)),
        (
            "commands",
            old.commands.keys().cloned().collect(),
            new.commands.keys().cloned().collect(),
        ),
        (
            "providers",
            old.providers.keys().cloned().collect(),
            new.providers.keys().cloned().collect(),
        ),
        ("compensators", kinds(old), kinds(new)),
        (
            "config",
            old.config
                .0
                .iter()
                .map(|(k, v)| format!("{k}: {v}"))
                .collect(),
            new.config
                .0
                .iter()
                .map(|(k, v)| format!("{k}: {v}"))
                .collect(),
        ),
        ("intents", old.intents.clone(), new.intents.clone()),
    ];
    for (field, a, b) in sets {
        let a: BTreeSet<String> = a.into_iter().collect();
        let b: BTreeSet<String> = b.into_iter().collect();
        for removed in a.difference(&b) {
            out.push(Change {
                field: field.to_owned(),
                change: "removed".to_owned(),
                value: removed.clone(),
            });
        }
        for added in b.difference(&a) {
            out.push(Change {
                field: field.to_owned(),
                change: "added".to_owned(),
                value: added.clone(),
            });
        }
    }
    out
}
