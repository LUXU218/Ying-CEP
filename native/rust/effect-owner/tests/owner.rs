use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, Mutex},
};

use aelocalizer_effect_owner::{
    EffectBroker, EffectOwner, EffectRecord, EffectScope, LedgerError, OwnedParameter,
    OwnershipRegistry, Phase, RestoreReport, Target, TitleBackend, TitleMap, TitleRecord,
    TitleStats, WriteLedger,
};

#[derive(Default)]
struct FakeState {
    starts: usize,
    enabled_calls: Vec<bool>,
    restore_calls: usize,
    restore_pending: bool,
    saved_calls: usize,
    saved_pending: bool,
    saved: Vec<TitleRecord>,
    closed: bool,
    last_titles: BTreeMap<String, String>,
}

struct FakeBackend {
    state: Arc<Mutex<FakeState>>,
}

impl FakeBackend {
    fn new() -> (Self, Arc<Mutex<FakeState>>) {
        let state = Arc::new(Mutex::new(FakeState::default()));
        (
            Self {
                state: Arc::clone(&state),
            },
            state,
        )
    }
}

impl TitleBackend for FakeBackend {
    fn start(
        &mut self,
        _target: &Target,
        map: &TitleMap,
        _scope: Option<&BTreeSet<String>>,
    ) -> Result<(), String> {
        let mut state = self.state.lock().unwrap();
        state.starts += 1;
        state.last_titles = map.translations.clone();
        Ok(())
    }

    fn set_enabled(&mut self, enabled: bool) -> Result<(), String> {
        self.state.lock().unwrap().enabled_calls.push(enabled);
        Ok(())
    }

    fn restore(&mut self) -> Result<RestoreReport, String> {
        let mut state = self.state.lock().unwrap();
        state.restore_calls += 1;
        if state.restore_pending && state.restore_calls == 1 {
            return Ok(RestoreReport {
                pending: true,
                restored: 0,
                panes: 3,
            });
        }
        Ok(RestoreReport {
            pending: false,
            restored: 2,
            panes: 3,
        })
    }

    fn stats(&mut self) -> Result<TitleStats, String> {
        Ok(TitleStats {
            running: true,
            paused: false,
            panes: 3,
            patched: 2,
            pending: 0,
            wake: None,
            errors: 0,
            error: String::new(),
        })
    }

    fn close(&mut self) -> bool {
        self.state.lock().unwrap().closed = true;
        true
    }

    fn restore_saved(&mut self, records: &[TitleRecord]) -> Result<Option<RestoreReport>, String> {
        let mut state = self.state.lock().unwrap();
        state.saved_calls += 1;
        state.saved = records.to_vec();
        if state.saved_pending {
            return Ok(Some(RestoreReport {
                pending: true,
                restored: 0,
                panes: 2,
            }));
        }
        Ok(Some(RestoreReport {
            pending: false,
            restored: records.len(),
            panes: 2,
        }))
    }
}

fn target(pid: u32) -> Target {
    Target::new(pid, 100 + pid as u64, "C:\\AE\\AfterFX.exe".to_string())
}

fn map(value: &str) -> TitleMap {
    TitleMap {
        translations: BTreeMap::from([("Burst".to_string(), value.to_string())]),
        real_names: BTreeSet::from(["Burst".to_string()]),
        title_names: BTreeMap::from([("CC Light Burst 2.5".to_string(), "Burst".to_string())]),
    }
}

fn effect(match_name: &str, title: &str) -> EffectRecord {
    EffectRecord {
        address: 1,
        display_name: title.to_string(),
        match_name: match_name.to_string(),
        category: "Test".to_string(),
    }
}

#[test]
fn title_map_filters_scope_and_requires_unambiguous_registered_names() {
    let effects = vec![
        effect("ADBE A", "Burst"),
        effect("ADBE B", "Glow"),
        effect("ADBE A", "Burst"),
    ];
    let translations = BTreeMap::from([
        ("Burst".to_string(), "爆裂".to_string()),
        ("Glow".to_string(), "辉光".to_string()),
    ]);
    let scope = EffectScope::only(["ADBE A".to_string()]);
    let map = TitleMap::from_effects(&effects, &translations, &scope).unwrap();
    assert_eq!(map.real_names, BTreeSet::from(["Burst".to_string()]));
    assert_eq!(map.title_names.len(), 1);
    assert_eq!(map.translations["Burst"], "爆裂");
    assert!(!map.translations.contains_key("Glow"));
}

#[test]
fn scoped_title_keeps_same_caption_assigned_to_its_effect_match() {
    let effect_id = "com.FXHOME.HitFilm.ColorDiffere";
    let other_id = "ADBE Color Difference Key";
    let caption = "Color Difference Key";
    let mut effects = vec![effect(effect_id, caption)];
    let scoped = format!("title\u{1f}{effect_id}\u{1f}name\u{1f}{caption}");
    let mut titles = BTreeMap::from([(scoped.clone(), "色差键控".to_owned())]);
    let scope = EffectScope::only([effect_id.to_owned()]);
    let map = TitleMap::from_effects(&effects, &titles, &scope).unwrap();
    assert_eq!(map.translations[&scoped], "色差键控");
    let disabled = TitleMap::from_effects(&effects, &titles, &EffectScope::only([])).unwrap();
    assert!(disabled.translations.is_empty());

    effects.push(effect(other_id, caption));
    let map = TitleMap::from_effects(&effects, &titles, &EffectScope::all()).unwrap();
    assert_eq!(map.translations, titles);
    assert_eq!(map.title_names[other_id], caption);
    let other_only = EffectScope::only([other_id.to_owned()]);
    assert!(
        TitleMap::from_effects(&effects, &titles, &other_only)
            .unwrap()
            .translations
            .is_empty()
    );
    titles.insert(caption.to_owned(), "手动译名".to_owned());
    let map = TitleMap::from_effects(&effects, &titles, &scope).unwrap();
    assert_eq!(map.translations[caption], "手动译名");
}

#[test]
fn padded_registered_title_uses_the_caption_key_within_its_original_scope() {
    let padded = " BCC+Linear Luma Key";
    let caption = "BCC+Linear Luma Key";
    let key = "BCC_LINEARLUMAKEY";
    let effects = [effect(key, padded), effect("BCC_OTHER", "Custom")];
    let scope = EffectScope::only([key.to_owned()]);
    for dictionary_key in [padded, caption] {
        let translations = BTreeMap::from([
            (dictionary_key.to_owned(), "线性亮度抠像".to_owned()),
            ("Custom".to_owned(), "自定义".to_owned()),
        ]);
        let map = TitleMap::from_effects(&effects, &translations, &scope).unwrap();
        assert_eq!(
            map.title_names,
            BTreeMap::from([(key.to_owned(), caption.to_owned())])
        );
        assert_eq!(map.real_names, BTreeSet::from([caption.to_owned()]));
        assert_eq!(
            map.translations,
            BTreeMap::from([(caption.to_owned(), "线性亮度抠像".to_owned())])
        );
    }
    let unchanged = BTreeMap::from([(caption.to_owned(), padded.to_owned())]);
    let unchanged = TitleMap::from_effects(&effects, &unchanged, &scope).unwrap();
    assert!(unchanged.translations.is_empty());
    assert_eq!(effects[0].display_name, padded);
}

#[test]
fn title_map_rejects_conflicting_registered_titles() {
    let effects = vec![effect("ADBE A", "Burst"), effect("ADBE A", "Glow")];
    assert!(TitleMap::from_effects(&effects, &BTreeMap::new(), &EffectScope::all()).is_err());
}

#[test]
fn apply_is_idempotent_and_mapping_change_restarts() {
    let (backend, state) = FakeBackend::new();
    let mut owner = EffectOwner::new(Box::new(backend));
    let t = target(42);
    let first = owner.apply(&t, 1, map("爆裂"), EffectScope::all()).unwrap();
    assert_eq!(first.panes, 3);
    assert_eq!(owner.phase(), Phase::Applied);

    owner.apply(&t, 1, map("爆裂"), EffectScope::all()).unwrap();
    owner
        .apply(&t, 2, map("爆裂2"), EffectScope::all())
        .unwrap();
    let state = state.lock().unwrap();
    assert_eq!(state.starts, 2);
    assert_eq!(state.restore_calls, 1);
    assert_eq!(state.last_titles["Burst"], "爆裂2");
}

#[test]
fn restore_pending_blocks_until_a_successful_retry() {
    let (backend, state) = FakeBackend::new();
    state.lock().unwrap().restore_pending = true;
    let mut owner = EffectOwner::new(Box::new(backend));
    let t = target(42);
    owner.apply(&t, 1, map("爆裂"), EffectScope::all()).unwrap();
    assert!(owner.restore().is_err());
    assert_eq!(owner.phase(), Phase::FailedRestoreRequired);
    assert!(owner.apply(&t, 2, map("爆裂"), EffectScope::all()).is_err());
    assert!(owner.restore().is_ok());
    assert_eq!(owner.phase(), Phase::Off);
    assert!(owner.close());
    assert_eq!(owner.phase(), Phase::Closed);
}

#[test]
fn broker_rejects_stale_generation_and_cross_host_restore() {
    let (backend, _) = FakeBackend::new();
    let mut broker = EffectBroker::new(EffectOwner::new(Box::new(backend)));
    let t = target(42);
    broker
        .ensure(2, &t, map("爆裂"), EffectScope::all())
        .unwrap();
    assert!(
        broker
            .ensure(1, &t, map("爆裂"), EffectScope::all())
            .is_err()
    );
    let other = target(43);
    assert!(broker.restore(3, &other).is_err());
    assert!(broker.stop(3, &t).is_ok());
}

#[test]
fn ownership_blocks_alias_conflicts_and_duplicate_writes() {
    let t = target(42);
    let same = OwnedParameter {
        address: 0x100,
        guid: [1; 16],
        parent: 0x10,
        effect_match_name: "ADBE A".into(),
        match_name: "ADBE P".into(),
    };
    let alias = OwnedParameter {
        effect_match_name: "ADBE B".into(),
        ..same.clone()
    };
    let mut registry = OwnershipRegistry::new();
    let report = registry.update(&t, &[same.clone(), alias, same.clone()]);
    assert_eq!(report.owners, 0);
    assert_eq!(report.conflicts, 1);
    assert!(registry.is_blocked(0x100));

    let clean = OwnedParameter {
        address: 0x200,
        ..same.clone()
    };
    let report = registry.update(&t, std::slice::from_ref(&clean));
    assert_eq!(report.owners, 1);
    let key = clean.key();
    let mut ledger = WriteLedger::new();
    ledger.reserve(&registry, &key, report.generation).unwrap();
    assert_eq!(
        ledger.reserve(&registry, &key, report.generation),
        Err(LedgerError::DuplicateWrite)
    );
    ledger.release(0x200);
    ledger.reserve(&registry, &key, report.generation).unwrap();
    assert!(
        ledger
            .reserve(&registry, &key, report.generation + 1)
            .is_err()
    );
}

#[test]
fn target_change_clears_previous_ownership_and_generation() {
    let first = target(42);
    let second = target(43);
    let row = OwnedParameter {
        address: 0x100,
        guid: [1; 16],
        parent: 0x10,
        effect_match_name: "ADBE A".into(),
        match_name: "ADBE P".into(),
    };
    let mut registry = OwnershipRegistry::new();
    let report = registry.update(&first, std::slice::from_ref(&row));
    assert_eq!(report.owners, 1);
    let report = registry.update(&second, &[]);
    assert_eq!(report.owners, 0);
    assert_eq!(registry.target(), Some(&second));
    assert_eq!(registry.generation(), 2);
}

fn saved_record() -> TitleRecord {
    TitleRecord {
        pane: "0x1000".into(),
        topic: "0x2000".into(),
        topic_table: None,
        original: "Burst".into(),
        translation: "爆裂".into(),
    }
}

#[test]
fn apply_with_saved_restores_old_panes_before_enabling() {
    let (backend, state) = FakeBackend::new();
    let mut owner = EffectOwner::new(Box::new(backend));
    let t = target(61);
    let saved = vec![saved_record()];
    owner
        .apply_with_saved(&t, 1, map("爆裂"), EffectScope::all(), &saved)
        .unwrap();
    let state = state.lock().unwrap();
    assert_eq!(state.saved_calls, 1);
    assert_eq!(state.saved, saved);
    assert_eq!(state.enabled_calls, vec![true]);
    assert_eq!(owner.phase(), Phase::Applied);
}

#[test]
fn pending_saved_restore_fails_closed_without_enabling() {
    let (backend, state) = FakeBackend::new();
    let mut owner = EffectOwner::new(Box::new(backend));
    state.lock().unwrap().saved_pending = true;
    let error = owner
        .apply_with_saved(
            &target(62),
            1,
            map("爆裂"),
            EffectScope::all(),
            &[saved_record()],
        )
        .unwrap_err();
    assert!(error.contains("restore-saved-pending"));
    assert_eq!(owner.phase(), Phase::FailedRestoreRequired);
    assert!(state.lock().unwrap().enabled_calls.is_empty());

    state.lock().unwrap().saved_pending = false;
    owner
        .apply_with_saved(
            &target(62),
            1,
            map("爆裂"),
            EffectScope::all(),
            &[saved_record()],
        )
        .unwrap();
    assert_eq!(owner.phase(), Phase::Applied);
    assert_eq!(state.lock().unwrap().enabled_calls, vec![false, true]);
}

#[test]
fn restore_saved_installs_an_empty_map_and_stays_disabled() {
    let (backend, state) = FakeBackend::new();
    let mut owner = EffectOwner::new(Box::new(backend));
    let t = target(63);
    owner.restore_saved(&t, &[saved_record()]).unwrap();
    let state = state.lock().unwrap();
    assert_eq!(state.starts, 1);
    assert!(state.last_titles.is_empty());
    assert_eq!(state.saved_calls, 1);
    assert_eq!(state.enabled_calls, vec![false]);
    drop(state);
    assert_eq!(owner.phase(), Phase::Off);
    assert!(!owner.needs_restore());
}
