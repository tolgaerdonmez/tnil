//! Manifest parsing, validation, field checks and diffs.

use cylinder_plugin_sdk::manifest::{Fields, Manifest, diff};
use serde_json::json;

const BASE: &str = r#"
name = "greeter"
version = "1.0.0"
command = ["python3", "plugin.py"]
provides = ["greeter"]
[[listen]]
event = "policy/decide"
mode = "waterfall"
[providers.sample]
[compensators."greeter.cleanup"]
payload = { item = "string", count = "integer?" }
[config]
greeting = "string?"
"#;

fn parse(text: &str) -> Result<Manifest, cylinder_plugin_sdk::ManifestError> {
    Manifest::parse(text, "cylinder-plugin.toml")
}

#[test]
fn a_valid_manifest_parses_with_its_kinds() {
    let m = parse(BASE).unwrap();
    let kinds = m.kinds();
    assert_eq!(kinds.len(), 2);
    assert!(kinds.contains_key("greeter.cleanup"));
    assert!(kinds.contains_key("greeter.sample.revoke"));
    let wired = m.wired();
    assert_eq!(wired.services, vec!["greeter"]);
    assert_eq!(wired.listen[0].event, "policy/decide");
}

#[test]
fn errors_name_the_file_and_key() {
    let err = parse(&BASE.replace("mode = \"waterfall\"", "mode = \"sometimes\"")).unwrap_err();
    assert_eq!(err.file.as_deref(), Some("cylinder-plugin.toml"));
    assert!(err.line.is_some(), "{err}");
    assert!(err.to_string().contains("sometimes"), "{err}");

    let cases = [
        (
            BASE.replace("name = \"greeter\"", "name = \"Greeter\""),
            "name",
        ),
        (
            format!("protocol = \"cylinder-plugin/9\"\n{BASE}"),
            "protocol",
        ),
        (
            BASE.replace("command = [\"python3\", \"plugin.py\"]", ""),
            "command",
        ),
        (
            BASE.replace("greeter.cleanup", "other.cleanup"),
            "compensators.other.cleanup",
        ),
        (
            BASE.replace("\"string?\"\n", "\"text\"\n"),
            "config.greeting",
        ),
        (
            BASE.replace(
                "provides = [\"greeter\"]",
                "provides = [\"greeter\", \"greeter\"]",
            ),
            "provides.1",
        ),
        (
            BASE.replace(
                "[providers.sample]",
                "[providers.sample]\nissue = \"./i.sh\"",
            ),
            "providers.sample",
        ),
    ];
    for (text, path) in cases {
        let err = parse(&text).unwrap_err();
        assert_eq!(err.path, path, "{err}");
    }
}

#[test]
fn script_manifests_follow_their_rules() {
    let ok = r#"
name = "deploy"
version = "1"
kind = "script"
[providers.deploy-box]
issue = "./issue.sh"
revoke = "./revoke.sh"
[[listen]]
event = "grant/issued"
mode = "parallel"
run = "./notify.sh"
[commands.status]
run = "./status.sh"
"#;
    parse(ok).unwrap();
    let with_service = ok.replace("kind = \"script\"", "kind = \"script\"\nprovides = [\"x\"]");
    let err = parse(&with_service).unwrap_err();
    assert_eq!(err.path, "provides", "{err}");
    assert!(
        err.message.contains("script plugins cannot declare"),
        "{err}"
    );
    let missing_run = ok.replace("run = \"./status.sh\"\n", "");
    assert_eq!(parse(&missing_run).unwrap_err().path, "commands.status.run");
}

#[test]
fn fields_validate_records() {
    let fields = Fields(
        [
            ("item".to_owned(), "string".to_owned()),
            ("count".to_owned(), "integer?".to_owned()),
        ]
        .into_iter()
        .collect(),
    );
    fields.validate(&json!({ "item": "a" })).unwrap();
    fields
        .validate(&json!({ "item": "a", "count": 3 }))
        .unwrap();
    assert!(
        fields
            .validate(&json!({}))
            .unwrap_err()
            .contains("missing field `item`")
    );
    assert!(
        fields
            .validate(&json!({ "item": 1 }))
            .unwrap_err()
            .contains("must be string")
    );
    assert!(
        fields
            .validate(&json!({ "item": "a", "x": 1 }))
            .unwrap_err()
            .contains("unknown field `x`")
    );
    assert!(
        fields
            .validate(&json!({ "item": "a", "count": 1.5 }))
            .is_err()
    );
    assert!(fields.validate(&json!([1])).is_err());
    Fields::default()
        .validate(&serde_json::Value::Null)
        .unwrap();
}

#[test]
fn diff_names_what_changed() {
    let old = parse(BASE).unwrap();
    let new = parse(
        &BASE
            .replace(
                "version = \"1.0.0\"",
                "version = \"1.1.0\"\nintents = [\"talks to example.com\"]",
            )
            .replace(
                "[providers.sample]",
                "[[listen]]\nevent = \"render/output\"\nmode = \"waterfall\"\n[providers.sample]",
            ),
    )
    .unwrap();
    let changes = diff(&old, &new);
    let has = |field: &str, change: &str, value: &str| {
        changes
            .iter()
            .any(|c| c.field == field && c.change == change && c.value.contains(value))
    };
    assert!(has("version", "changed", "1.0.0 -> 1.1.0"), "{changes:?}");
    assert!(
        has("listen", "added", "render/output (waterfall)"),
        "{changes:?}"
    );
    assert!(has("intents", "added", "example.com"), "{changes:?}");
    assert_eq!(diff(&old, &old), Vec::new());
}
