//! The SDK constants are generated from the protocol types, and every sample plugin vendors the
//! current SDK files. `CYLINDER_REGENERATE=1` rewrites them instead of failing.

use std::path::{Path, PathBuf};

use cylinder_plugin_sdk::codegen;

fn root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn regenerate() -> bool {
    std::env::var_os("CYLINDER_REGENERATE").is_some_and(|v| v == "1")
}

fn check(path: &Path, expected: &str) {
    if regenerate() {
        std::fs::write(path, expected).unwrap();
        return;
    }
    let found = std::fs::read_to_string(path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
    assert!(
        found == expected,
        "{} is out of date; run `CYLINDER_REGENERATE=1 cargo test -p cylinder-plugin-sdk --test \
         generated`",
        path.display()
    );
}

#[test]
fn generated_constants_are_current() {
    let root = root();
    check(&root.join("sdk/ts/protocol.gen.ts"), &codegen::typescript());
    check(
        &root.join("sdk/python/cylinder_plugin_protocol.py"),
        &codegen::python(),
    );
}

#[test]
fn samples_vendor_the_current_sdk() {
    let root = root();
    let ts = ["cylinder-plugin.ts", "protocol.gen.ts"];
    let py = ["cylinder_plugin.py", "cylinder_plugin_protocol.py"];
    let samples = root.join("plugins/samples");
    let mut checked = 0;
    for entry in std::fs::read_dir(&samples).unwrap() {
        let dir = entry.unwrap().path();
        for (sdk, files) in [("sdk/ts", &ts[..]), ("sdk/python", &py[..])] {
            for file in files {
                let vendored = dir.join(file);
                if vendored.exists()
                    || (dir.join("plugin.ts").exists() && sdk == "sdk/ts")
                    || (dir.join("plugin.py").exists() && sdk == "sdk/python")
                {
                    let expected = std::fs::read_to_string(root.join(sdk).join(file)).unwrap();
                    check(&vendored, &expected);
                    checked += 1;
                }
            }
        }
    }
    assert!(checked >= 4, "expected the TypeScript and Python samples");
}

#[test]
fn schema_lists_every_method_and_the_manifest() {
    let schema = cylinder_plugin_sdk::schema::schema();
    for m in cylinder_plugin_sdk::protocol::method::TO_PLUGIN
        .iter()
        .chain(cylinder_plugin_sdk::protocol::method::TO_HOST)
    {
        assert!(schema["methods"].get(*m).is_some(), "{m} missing");
    }
    assert!(schema["definitions"]["Manifest"].is_object());
    assert_eq!(schema["protocol_version"], "cylinder-plugin/1");
}
