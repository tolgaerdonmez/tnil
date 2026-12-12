//! The TypeScript and Python SDK constants, generated from [`crate::protocol`].
//!
//! The checked-in files are `sdk/ts/protocol.gen.ts` and `sdk/python/cylinder_plugin_protocol.py`;
//! `tests/generated.rs` fails when they drift and rewrites them under `CYLINDER_REGENERATE=1`.

use std::fmt::Write as _;

use crate::protocol::{Mode, PROTOCOL_VERSION, SUPPORTED, code, method};

const NOTE: &str = "Generated from crates/cylinder-plugin-sdk (protocol.rs). Do not edit; run \
                    `CYLINDER_REGENERATE=1 cargo test -p cylinder-plugin-sdk --test generated`.";

fn method_name(m: &str) -> String {
    m.replace('/', "_").to_ascii_uppercase()
}

fn methods() -> Vec<&'static str> {
    method::TO_PLUGIN
        .iter()
        .chain(method::TO_HOST)
        .copied()
        .collect()
}

/// The TypeScript constants module.
#[must_use]
pub fn typescript() -> String {
    let mut s = format!("// {NOTE}\n\n");
    let _ = writeln!(s, "export const PROTOCOL_VERSION = \"{PROTOCOL_VERSION}\";");
    let _ = writeln!(
        s,
        "export const SUPPORTED: readonly string[] = [{}];",
        SUPPORTED
            .iter()
            .map(|v| format!("\"{v}\""))
            .collect::<Vec<_>>()
            .join(", ")
    );
    s.push_str("\nexport const METHOD = {\n");
    for m in methods() {
        let _ = writeln!(s, "  {}: \"{m}\",", method_name(m));
    }
    s.push_str("} as const;\n\nexport const CODE = {\n");
    for (name, c) in code::ALL {
        let _ = writeln!(s, "  {name}: {c},");
    }
    s.push_str("} as const;\n\n");
    let _ = writeln!(
        s,
        "export const MODES = [{}] as const;",
        Mode::ALL
            .iter()
            .map(|m| format!("\"{m}\""))
            .collect::<Vec<_>>()
            .join(", ")
    );
    s.push_str("export type Mode = (typeof MODES)[number];\n");
    s
}

/// The Python constants module.
#[must_use]
pub fn python() -> String {
    let mut s = format!("# {NOTE}\n\n");
    let _ = writeln!(s, "PROTOCOL_VERSION = \"{PROTOCOL_VERSION}\"");
    let _ = writeln!(
        s,
        "SUPPORTED = ({},)",
        SUPPORTED
            .iter()
            .map(|v| format!("\"{v}\""))
            .collect::<Vec<_>>()
            .join(", ")
    );
    s.push('\n');
    s.push_str("# Method names.\n");
    for m in methods() {
        let _ = writeln!(s, "{} = \"{m}\"", method_name(m));
    }
    s.push_str("\n# Error codes.\n");
    for (name, c) in code::ALL {
        let _ = writeln!(s, "{name} = {c}");
    }
    let _ = writeln!(
        s,
        "\nMODES = ({},)",
        Mode::ALL
            .iter()
            .map(|m| format!("\"{m}\""))
            .collect::<Vec<_>>()
            .join(", ")
    );
    s
}
