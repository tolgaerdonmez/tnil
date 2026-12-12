use cylinder_core::{Event, mode};
use cylinder_plugin_host::Bridge;

struct Sync;

impl Event for Sync {
    const NAME: &'static str = "sync";
    type Args = u32;
    type Out = u32;
    type Mode = mode::Bail;
}

fn main() {
    let _ = Bridge::new().event::<Sync>();
}
