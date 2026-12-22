#![cfg_attr(windows, windows_subsystem = "windows")]

use std::process::ExitCode;
#[cfg(any(windows, test))]
use std::{ffi::OsString, io, path::Path};

// Share the editor check without linking the rest of the platform services into standby.
#[cfg(windows)]
#[path = "../hosts/windows_editor.rs"]
mod windows_editor;

#[cfg(any(windows, test))]
fn standby_scope(args: impl IntoIterator<Item = OsString>) -> Option<String> {
    let mut args = args.into_iter();
    if args.next()? != "--wait-for-ae" {
        return None;
    }
    let scope = args.next()?.into_string().ok()?;
    if args.next().is_some()
        || scope.len() != 32
        || !scope
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    {
        return None;
    }
    Some(scope)
}

#[cfg(any(windows, test))]
fn run_standby(
    own_exe: &Path,
    mut wait_for_cancel: impl FnMut(u32) -> io::Result<bool>,
    mut editor_visible: impl FnMut() -> bool,
    ui_is_present: impl FnOnce() -> io::Result<bool>,
    launch: impl FnOnce(&Path, &str) -> io::Result<()>,
) -> io::Result<()> {
    const POLL_MS: u32 = 1_000;
    loop {
        if wait_for_cancel(0)? {
            return Ok(());
        }
        if editor_visible() {
            if wait_for_cancel(0)? || ui_is_present()? || wait_for_cancel(0)? {
                return Ok(());
            }
            return launch(
                &own_exe.with_file_name("AeLocalizer.exe"),
                "--from-ae-startup",
            );
        }
        if wait_for_cancel(POLL_MS)? {
            return Ok(());
        }
    }
}

#[cfg(windows)]
mod windows {
    use std::{
        os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
        process::Command,
        ptr,
    };

    use windows_sys::Win32::{
        Foundation::{
            ERROR_ALREADY_EXISTS, ERROR_FILE_NOT_FOUND, GetLastError, SetLastError, WAIT_OBJECT_0,
            WAIT_TIMEOUT,
        },
        System::Threading::{
            CreateEventW, OpenMutexW, SYNCHRONIZATION_SYNCHRONIZE, WaitForSingleObject,
        },
    };

    use super::{io, run_standby, windows_editor};

    fn ui_is_present(scope: &str) -> io::Result<bool> {
        let name: Vec<_> = format!(r"Local\AeLocalizer.UI.{scope}")
            .encode_utf16()
            .chain(Some(0))
            .collect();
        // Opening an existing mutex checks whether the UI lease is held.
        let mutex = unsafe { OpenMutexW(SYNCHRONIZATION_SYNCHRONIZE, 0, name.as_ptr()) };
        if !mutex.is_null() {
            drop(unsafe { OwnedHandle::from_raw_handle(mutex) });
            return Ok(true);
        }
        let error = io::Error::last_os_error();
        if error.raw_os_error() == Some(ERROR_FILE_NOT_FOUND as i32) {
            Ok(false)
        } else {
            Err(error)
        }
    }

    fn acquire_cancel_event(scope: &str) -> io::Result<Option<OwnedHandle>> {
        let name: Vec<_> = format!(r"Local\AeLocalizer.Standby.{scope}")
            .encode_utf16()
            .chain(Some(0))
            .collect();
        // The manual-reset event both keeps startup unique and allows immediate cancellation.
        let (cancel, creation) = unsafe {
            SetLastError(0);
            let handle = CreateEventW(ptr::null(), 1, 0, name.as_ptr());
            (handle, GetLastError())
        };
        if cancel.is_null() {
            return Err(io::Error::from_raw_os_error(creation as i32));
        }
        let cancel = unsafe { OwnedHandle::from_raw_handle(cancel) };
        Ok((creation != ERROR_ALREADY_EXISTS).then_some(cancel))
    }

    pub(super) fn standby(scope: &str) -> io::Result<()> {
        let Some(cancel) = acquire_cancel_event(scope)? else {
            return Ok(());
        };

        run_standby(
            &std::env::current_exe()?,
            |timeout| match unsafe { WaitForSingleObject(cancel.as_raw_handle(), timeout) } {
                WAIT_OBJECT_0 => Ok(true),
                WAIT_TIMEOUT => Ok(false),
                _ => Err(io::Error::last_os_error()),
            },
            windows_editor::has_visible_editor,
            || ui_is_present(scope),
            |exe, argument| Command::new(exe).arg(argument).spawn().map(drop),
        )
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use aelocalizer_platform::startup;

        #[test]
        fn recognizes_the_existing_workbench_lease() {
            let data_root = tempfile::tempdir().unwrap();
            let scope = startup::scope_id(data_root.path());
            assert!(!ui_is_present(&scope).unwrap());
            let lease = startup::acquire_ui(data_root.path(), true).unwrap();
            assert!(ui_is_present(&scope).unwrap());
            drop(lease);
            assert!(!ui_is_present(&scope).unwrap());
        }

        #[test]
        fn standby_is_unique_and_the_existing_cancel_api_signals_it() {
            let data_root = tempfile::tempdir().unwrap();
            let scope = startup::scope_id(data_root.path());
            let cancel = acquire_cancel_event(&scope).unwrap().unwrap();
            assert!(acquire_cancel_event(&scope).unwrap().is_none());
            assert_eq!(
                unsafe { WaitForSingleObject(cancel.as_raw_handle(), 0) },
                WAIT_TIMEOUT
            );
            startup::cancel_standby(data_root.path());
            assert_eq!(
                unsafe { WaitForSingleObject(cancel.as_raw_handle(), 0) },
                WAIT_OBJECT_0
            );
        }
    }
}

#[cfg(windows)]
fn main() -> ExitCode {
    let Some(scope) = standby_scope(std::env::args_os().skip(1)) else {
        return ExitCode::from(2);
    };
    match windows::standby(&scope) {
        Ok(()) => ExitCode::SUCCESS,
        Err(_) => ExitCode::FAILURE,
    }
}

#[cfg(not(windows))]
fn main() -> ExitCode {
    ExitCode::FAILURE
}

#[cfg(test)]
mod tests {
    use std::{cell::Cell, ffi::OsString, io, path::Path};

    use super::*;

    #[test]
    fn only_accepts_the_existing_login_command() {
        let scope = "0123456789abcdef0123456789abcdef";
        let args = ["--wait-for-ae", scope].map(OsString::from);
        assert_eq!(standby_scope(args).as_deref(), Some(scope));

        for invalid in [
            vec!["--wait-for-ae"],
            vec!["--from-ae-startup", scope],
            vec!["--wait-for-ae", "1234"],
            vec!["--wait-for-ae", "0123456789ABCDEF0123456789ABCDEF"],
            vec!["--wait-for-ae", scope, "extra"],
        ] {
            assert!(standby_scope(invalid.into_iter().map(OsString::from)).is_none());
        }
    }

    #[test]
    fn starts_an_adjacent_workbench_once_after_the_editor_appears() {
        let own_exe = Path::new("package folder").join("AeLocalizerStartup.exe");
        let child = own_exe.with_file_name("AeLocalizer.exe");
        let polls = Cell::new(0);
        run_standby(
            &own_exe,
            |timeout| {
                if timeout != 0 {
                    polls.set(polls.get() + 1);
                }
                Ok(false)
            },
            || polls.get() == 2,
            || Ok(false),
            |exe, arg| {
                assert_eq!(polls.get(), 2);
                assert_eq!(exe, child);
                assert_eq!(arg, "--from-ae-startup");
                Ok(())
            },
        )
        .unwrap();
    }

    #[test]
    fn cancellation_while_checking_readiness_takes_precedence() {
        let cancelled = Cell::new(false);
        run_standby(
            Path::new("AeLocalizerStartup.exe"),
            |_| Ok(cancelled.get()),
            || {
                cancelled.set(true);
                true
            },
            || panic!("must stop at cancellation"),
            |_, _| panic!("must stop at cancellation"),
        )
        .unwrap();
    }

    #[test]
    fn exits_quietly_if_a_workbench_already_holds_the_lease() {
        run_standby(
            Path::new("AeLocalizerStartup.exe"),
            |_| Ok(false),
            || true,
            || Ok(true),
            |_, _| panic!("must respect the existing UI lease"),
        )
        .unwrap();
    }

    #[test]
    fn propagates_spawn_failure() {
        let error = run_standby(
            Path::new("AeLocalizerStartup.exe"),
            |_| Ok(false),
            || true,
            || Ok(false),
            |_, _| Err(io::Error::from(io::ErrorKind::NotFound)),
        )
        .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::NotFound);
    }
}
