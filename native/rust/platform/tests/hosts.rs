use aelocalizer_platform::hosts;

#[cfg(windows)]
#[test]
fn discovered_hosts_have_live_process_identities_in_pid_order() {
    let hosts = hosts::discover().unwrap();
    assert!(hosts.windows(2).all(|pair| pair[0].pid < pair[1].pid));

    for host in &hosts {
        assert!(host.pid > 0);
        assert!(host.creation_time > 0);
        assert!(host.image.is_absolute());
        assert!(
            host.image
                .file_name()
                .unwrap()
                .eq_ignore_ascii_case("AfterFX.exe")
        );
        if let Some(version) = &host.version {
            let components: Vec<_> = version.split('.').collect();
            assert_eq!(components.len(), 4);
            assert!(components.iter().all(|part| part.parse::<u16>().is_ok()));
        }
    }
}

#[cfg(not(windows))]
#[test]
fn non_windows_discovery_reports_no_hosts() {
    assert!(hosts::discover().unwrap().is_empty());
    assert!(hosts::foreground().is_none());
}
