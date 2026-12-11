//! A bail event cannot be bridged to plugin processes: `Bridge::event` does not compile for it.

#[test]
fn bail_events_cannot_be_bridged() {
    let t = trybuild::TestCases::new();
    t.compile_fail("tests/ui/*.rs");
}
