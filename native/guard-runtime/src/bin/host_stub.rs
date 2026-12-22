//! Test-only host that never writes control state. Used to exercise startup
//! timeout and duplicate-start prevention; it is not packaged as guard-host.

use std::{thread, time::Duration};

fn main() {
    thread::sleep(Duration::from_secs(60));
}
