use std::{env, fs, path::PathBuf};

use aelocalizer_guard_profile::{ProfileError, draw_candidate};

fn main() {
    let mut args = env::args().skip(1);
    let path = PathBuf::from(args.next().expect("usage: profile-dump <dll> [sha]"));
    let sha = args.next();
    match draw_candidate(&path, sha.as_deref(), true) {
        Ok(profile) => {
            let target = env::var("AELOC_PROFILE_OUT").unwrap_or_default();
            let text = serde_json::to_string_pretty(&profile).expect("serialize");
            if target.is_empty() {
                println!("{text}");
            } else {
                fs::write(target, text).expect("write profile");
            }
        }
        Err(error) => {
            let message = match &error {
                ProfileError::Mismatch(message) => message.clone(),
                other => other.to_string(),
            };
            eprintln!("{message}");
            std::process::exit(2);
        }
    }
}
