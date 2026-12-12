//! Interned names for the runtime's `&'static str` keys.
//!
//! Manifest names are only known at run time. Each distinct name is leaked once per process;
//! a `cy` process reads a bounded set of manifests, so the leak is bounded too.

use std::collections::HashSet;
use std::sync::{Mutex, OnceLock};

static NAMES: OnceLock<Mutex<HashSet<&'static str>>> = OnceLock::new();

/// The `'static` copy of `name`.
pub fn intern(name: &str) -> &'static str {
    let mut names = NAMES
        .get_or_init(|| Mutex::new(HashSet::new()))
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(s) = names.get(name) {
        return s;
    }
    let s: &'static str = Box::leak(name.to_owned().into_boxed_str());
    names.insert(s);
    s
}
