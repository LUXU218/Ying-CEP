use std::{collections::HashSet, sync::{Arc, Mutex}};

use aelocalizer_popup_session::{
    BackendRecord, BaselineStore, KnownScan, Mapping, Phase, PopupBackend, PopupSession,
    Result, ScanMeta, SessionError, Target,
};
use aelocalizer_popup_write::RecordIdentity;
use tempfile::TempDir;

fn menu(address: u64, text: &[u8]) -> BackendRecord {
    let mut bytes = text.to_vec();
    bytes.push(0);
    BackendRecord {
        identity: RecordIdentity {
            effect_match_name: "Sharp".into(), match_name: "Sharp-1".into(),
            guid: "abc".into(), parent: address + 10, pointer: address + 20,
            offset: 0x70, capacity: bytes.len() as u64, popup_vt: 123, address,
        },
        original: text.to_vec(), original_capacity: bytes,
    }
}

#[derive(Default)]
struct Project {
    menus: Vec<BackendRecord>,
    aliases: HashSet<u64>,
    read_failure: bool,
    indexed: Option<Vec<BackendRecord>>,
    owner_scans: usize,
}

#[derive(Clone, Default)]
struct Host(Arc<Mutex<Project>>);

impl PopupBackend for Host {
    fn scan(&mut self, _: &Target) -> Result<Vec<BackendRecord>> {
        Ok(self.0.lock().unwrap().menus.clone())
    }
    fn scan_meta(&self) -> ScanMeta {
        ScanMeta { identity: "ae".into(), diagnostics: serde_json::json!({"encoding":"utf8"}) }
    }
    fn has_complete_index(&self) -> bool { self.0.lock().unwrap().indexed.is_some() }
    fn invalidate_scan_cache(&mut self) { self.0.lock().unwrap().indexed = None; }
    fn scan_known(
        &mut self, _: &Target, _: &aelocalizer_popup_scan::DiscoveryState, _: &[u64],
    ) -> Result<Option<KnownScan>> {
        let p = self.0.lock().unwrap();
        Ok(p.indexed.clone().map(|records| KnownScan { records, conflicting_pointers: p.aliases.clone() }))
    }
    fn rescan_owners(&mut self, _: &Target) -> Result<Option<KnownScan>> {
        let mut p = self.0.lock().unwrap();
        p.owner_scans += 1;
        Ok(Some(KnownScan { records: p.menus.clone(), conflicting_pointers: p.aliases.clone() }))
    }
    fn read(&mut self, id: &RecordIdentity) -> Result<Vec<u8>> {
        let p = self.0.lock().unwrap();
        if p.read_failure { return Err(SessionError::Message("read interrupted".into())) }
        p.menus.iter().find(|r| r.identity.address == id.address && r.identity.pointer == id.pointer)
            .map(|r| r.original_capacity.clone())
            .ok_or_else(|| SessionError::OwnerChanged("owner gone".into()))
    }
    fn write(&mut self, id: &RecordIdentity, expected: &[u8], target: &[u8]) -> Result<()> {
        let mut p = self.0.lock().unwrap();
        let r = p.menus.iter_mut().find(|r| r.identity.address == id.address).unwrap();
        assert_eq!(r.original, expected);
        assert_eq!(id.capacity, r.identity.capacity);
        assert_eq!(id.capacity as usize, target.len()+1);
        r.original = target.to_vec();
        r.original_capacity[..target.len()].copy_from_slice(target);
        Ok(())
    }
    fn restore(&mut self, id: &RecordIdentity, expected: Option<&[u8]>, original: &[u8], bytes: &[u8]) -> Result<()> {
        self.write(id, expected.unwrap(), original)?;
        assert_eq!(self.read(id)?, bytes);
        Ok(())
    }
}

fn connect(host: &Host, dir: &TempDir) -> PopupSession {
    PopupSession::with_backend_and_store(
        Target { pid: 12, creation_time: 111, image: "AE".into() },
        Box::new(host.clone()), Some(dir.path().to_owned()),
    )
}

fn mapping(dir: &TempDir, word: &str) -> Mapping {
    std::fs::write(dir.path().join("extra_overrides.json"),
        serde_json::json!({"Union":word, "Merge":word}).to_string()).unwrap();
    Mapping::load(dir.path()).unwrap()
}

#[test]
fn a_stop_without_menu_writes_does_not_hide_new_effects_on_the_next_start() {
    let dir = tempfile::tempdir().unwrap();
    let host = Host::default();
    host.0.lock().unwrap().menus.push(menu(100, b"Other|Only"));
    let mut session = connect(&host, &dir);
    let mapping = mapping(&dir, "Equal");
    let first = session.apply_on(&mapping).unwrap();
    assert_eq!((first.scanned, first.written), (1, 0));
    {
        let mut p = host.0.lock().unwrap();
        p.indexed = Some(p.menus.clone());
        p.menus.push(menu(200, b"Union|Only"));
    }
    session.prepare_restore(false);
    session.restore().unwrap();
    assert_eq!(host.0.lock().unwrap().owner_scans, 0);
    let next = session.apply_on(&mapping).unwrap();
    assert_eq!((next.scanned, next.written), (2, 1));
    assert_eq!(host.0.lock().unwrap().menus[1].original, b"Equal|Only");
    session.restore().unwrap();
    assert_eq!(host.0.lock().unwrap().menus[1].original_capacity, b"Union|Only\0");
    assert!(BaselineStore::load(dir.path()).is_empty());
}

#[test]
fn only_matching_live_owners_can_reuse_an_index_for_one_stop() {
    for case in ["same", "missing", "remapped", "copy", "cancelled", "changed"] {
        let dir = tempfile::tempdir().unwrap();
        let host = Host::default();
        host.0.lock().unwrap().menus.push(menu(100, b"Union|Only"));
        let mut session = connect(&host, &dir);
        session.apply_on(&mapping(&dir, "Equal")).unwrap();
        {
            let mut p = host.0.lock().unwrap();
            let mut indexed = p.menus.clone();
            match case {
                "missing" => indexed.clear(),
                "remapped" => indexed[0].identity.guid = "different".into(),
                "copy" => {
                    p.menus.push(menu(200, b"Equal|Only"));
                    indexed = p.menus.clone();
                }
                "changed" => p.menus.push(menu(200, b"Equal|Only")),
                _ => {}
            }
            p.indexed = Some(indexed);
        }
        session.prepare_restore(case != "changed");
        if case == "cancelled" { session.discard_prepared_restore(); }
        session.restore().unwrap();
        let p = host.0.lock().unwrap();
        assert_eq!(p.owner_scans, usize::from(case != "same"), "{case}");
        assert!(p.menus.iter().all(|r| r.original_capacity == b"Union|Only\0"), "{case}");
        assert!(BaselineStore::load(dir.path()).is_empty());
    }
}

#[test]
fn duplicate_before_dictionary_change_and_immediate_off_restore_every_owner() {
    let dir = tempfile::tempdir().unwrap();
    let host = Host::default();
    host.0.lock().unwrap().menus.push(menu(100, b"Union|Only"));
    let mut s = connect(&host, &dir);
    s.apply_on(&mapping(&dir, "合")).unwrap();
    let first = "合  |Only".as_bytes();
    assert_eq!(host.0.lock().unwrap().menus[0].original, first);
    host.0.lock().unwrap().menus.push(menu(200, first));
    s.apply_on(&mapping(&dir, "Add")).unwrap();
    assert!(host.0.lock().unwrap().menus.iter().all(|r| r.original == b"Add  |Only"));
    host.0.lock().unwrap().menus.push(menu(300, b"Add  |Only"));
    assert_eq!(s.restore().unwrap().restored, 3);
    assert!(host.0.lock().unwrap().menus.iter().all(|r| r.original_capacity == b"Union|Only\0"));
    assert!(BaselineStore::load(dir.path()).is_empty());
}

#[test]
fn restarted_session_requires_a_matching_live_source_and_distinct_buffer() {
    let dir = tempfile::tempdir().unwrap();
    let host = Host::default();
    host.0.lock().unwrap().menus.push(menu(100, b"Union|Only"));
    connect(&host, &dir).apply_on(&mapping(&dir, "Equal")).unwrap();
    let mut unrelated = menu(300, b"Equal|Only");
    unrelated.identity.effect_match_name = "Other".into();
    host.0.lock().unwrap().menus.extend([menu(200, b"Equal|Only"), unrelated, menu(400, b"Eq|Only")]);
    let mut s = connect(&host, &dir);
    assert_eq!(s.restore().unwrap().restored, 2);
    let p = host.0.lock().unwrap();
    assert_eq!(p.menus[1].original, b"Union|Only");
    assert_eq!(p.menus[2].original, b"Equal|Only");
    assert_eq!(p.menus[3].original, b"Eq|Only");
}

#[test]
fn project_change_rebinds_with_no_new_dictionary() {
    let dir = tempfile::tempdir().unwrap();
    let host = Host::default();
    host.0.lock().unwrap().menus.push(menu(100, b"Union|Only"));
    let mut s = connect(&host, &dir);
    let map = mapping(&dir, "Equal");
    s.apply_on(&map).unwrap();
    host.0.lock().unwrap().menus = vec![menu(200, b"Merge|Only")];
    s.apply_on(&map).unwrap();
    assert_eq!(s.diagnostics()["retired_owners"], 1);
    assert_eq!(host.0.lock().unwrap().menus[0].original, b"Equal|Only");
    s.restore().unwrap();
    assert_eq!(host.0.lock().unwrap().menus[0].original, b"Merge|Only");
    assert!(BaselineStore::load(dir.path()).is_empty());
}

#[test]
fn ambiguous_original_never_writes_a_guessed_value() {
    let dir = tempfile::tempdir().unwrap();
    let host = Host::default();
    host.0.lock().unwrap().menus.extend([menu(100, b"Union|Only"), menu(200, b"Merge|Only")]);
    let mut s = connect(&host, &dir);
    s.apply_on(&mapping(&dir, "Equal")).unwrap();
    host.0.lock().unwrap().menus.push(menu(300, b"Equal|Only"));
    assert!(s.restore().is_err());
    assert_eq!(s.phase(), Phase::FailedRestoreRequired);
    assert_eq!(host.0.lock().unwrap().menus[2].original, b"Equal|Only");
    assert_eq!(BaselineStore::load(dir.path()).len(), 2);
}

#[test]
fn reused_buffer_and_reused_object_only_take_text_from_a_live_source() {
    let dir = tempfile::tempdir().unwrap();
    let host = Host::default();
    host.0.lock().unwrap().menus.extend([
        menu(100, b"Union|Only"), menu(200, b"Merge|Only"), menu(300, b"Merge|Only"),
    ]);
    let mut s = connect(&host, &dir);
    s.apply_on(&mapping(&dir, "Equal")).unwrap();
    let mut reused_buffer = menu(400, b"Equal|Only");
    reused_buffer.identity.pointer = 220;
    let mut reused_object = menu(300, b"Equal|Only");
    reused_object.identity.pointer = 520;
    {
        let mut p = host.0.lock().unwrap();
        p.menus.truncate(1);
        p.menus.extend([reused_buffer, reused_object]);
    }
    assert_eq!(s.restore().unwrap().restored, 3);
    assert_eq!(s.diagnostics()["retired_owners"], 2);
    assert!(host.0.lock().unwrap().menus.iter().all(|r| r.original_capacity == b"Union|Only\0"));
    assert!(BaselineStore::load(dir.path()).is_empty());
}

#[test]
fn reused_buffer_without_a_live_source_keeps_the_journal() {
    let dir = tempfile::tempdir().unwrap();
    let host = Host::default();
    host.0.lock().unwrap().menus.push(menu(100, b"Union|Only"));
    let mut s = connect(&host, &dir);
    s.apply_on(&mapping(&dir, "Equal")).unwrap();
    let mut replacement = menu(200, b"Equal|Only");
    replacement.identity.pointer = 120;
    host.0.lock().unwrap().menus = vec![replacement];
    assert!(s.restore().is_err());
    assert_eq!(s.phase(), Phase::FailedRestoreRequired);
    assert_eq!(host.0.lock().unwrap().menus[0].original, b"Equal|Only");
    assert_eq!(BaselineStore::load(dir.path()).len(), 1);
}

#[test]
fn replacement_project_checks_the_absent_batch_and_restores_survivors() {
    let dir = tempfile::tempdir().unwrap();
    let host = Host::default();
    host.0.lock().unwrap().menus = (1..=131).map(|n| menu(n * 100, b"Union|Only")).collect();
    let mut session = connect(&host, &dir);
    session.apply_on(&mapping(&dir, "Equal")).unwrap();
    host.0.lock().unwrap().menus.truncate(1);
    session.restore().unwrap();
    assert_eq!(session.diagnostics()["retired_owners"], 130);
    assert_eq!(host.0.lock().unwrap().menus[0].original, b"Union|Only");
    assert!(BaselineStore::load(dir.path()).is_empty());
}

#[test]
fn failed_batch_keeps_the_whole_recovery_journal() {
    let dir = tempfile::tempdir().unwrap();
    let host = Host::default();
    host.0.lock().unwrap().menus = vec![menu(100, b"Union|Only"), menu(200, b"Union|Only")];
    let mut session = connect(&host, &dir);
    session.apply_on(&mapping(&dir, "Equal")).unwrap();
    {
        let mut project = host.0.lock().unwrap();
        project.menus.clear();
        project.read_failure = true;
    }
    assert!(session.restore().is_err());
    assert_eq!(session.diagnostics()["retired_owners"], 0);
    assert_eq!(BaselineStore::load(dir.path()).len(), 2);
    host.0.lock().unwrap().read_failure = false;
    session.restore().unwrap();
    assert_eq!(session.diagnostics()["retired_owners"], 2);
    assert!(BaselineStore::load(dir.path()).is_empty());
}

#[test]
fn transient_read_error_or_alias_never_retires_an_owner() {
    let dir = tempfile::tempdir().unwrap();
    let host = Host::default();
    host.0.lock().unwrap().menus.push(menu(100, b"Union|Only"));
    let mut s = connect(&host, &dir);
    s.apply_on(&mapping(&dir, "Equal")).unwrap();
    host.0.lock().unwrap().read_failure = true;
    assert!(s.restore().is_err());
    {
        let mut p = host.0.lock().unwrap();
        p.read_failure = false;
        p.menus.clear();
        p.aliases.insert(120);
    }
    assert!(s.restore().is_err());
    assert_eq!(s.phase(), Phase::FailedRestoreRequired);
    assert_eq!(s.diagnostics()["retired_owners"], 0);
    assert_eq!(BaselineStore::load(dir.path()).len(), 1);
}
