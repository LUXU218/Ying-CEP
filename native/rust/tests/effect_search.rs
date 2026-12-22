use aelocalizer_core::effect_search::{Effect, Origin, Query, SearchIndex};

fn effect(id: &str, name: &str, aliases: &[&str], selected: bool, legacy: bool) -> Effect {
    Effect {
        match_name: id.as_bytes().to_vec(),
        sort_name: name.as_bytes().to_vec(),
        selected,
        legacy,
        full_names: vec![name.as_bytes().to_vec()],
        names: aliases
            .iter()
            .map(|name| name.as_bytes().to_vec())
            .collect(),
        abbreviations: vec![b"ss".to_vec()],
        metadata: vec![b"sapphire".to_vec()],
    }
}

#[test]
fn filtered_exact_match_does_not_turn_into_a_fuzzy_match() {
    let index = SearchIndex::new(vec![
        effect("S_Shake", "s_shake", &["sshake"], false, false),
        effect("BCC_Shake", "bcc shake", &["shake"], true, false),
    ]);
    let query = Query {
        full_name: b"s_shake",
        tokens: &[b"s".to_vec(), b"shake".to_vec()],
        selected_only: true,
        ..Query::default()
    };
    assert!(index.find(query).is_empty());
}

#[test]
fn ranks_complete_names_then_word_scores_and_current_editions() {
    let index = SearchIndex::new(vec![
        effect("effect-prefix", "a", &["shakes"], true, false),
        effect("effect-old", "s old", &["shake"], true, true),
        effect("effect-new", "s new", &["shake"], true, false),
        effect("effect-search", "s unrelated", &["s"], true, false),
    ]);
    let query = Query {
        full_name: b"shake",
        tokens: &[b"shake".to_vec()],
        limit: Some(2),
        ..Query::default()
    };
    assert_eq!(
        index.find(query),
        vec![(2, Origin::Search), (1, Origin::Search)]
    );
}

#[test]
fn history_keeps_favorite_order_deduplicates_and_respects_limits() {
    let index = SearchIndex::new(vec![
        effect("a", "A", &["a"], true, false),
        effect("b", "B", &["b"], false, false),
        effect("c", "C", &["c"], true, false),
        effect("d", "D", &["d"], true, false),
    ]);
    let query = Query {
        selected_only: true,
        favorites: &[b"b".to_vec(), b"c".to_vec(), b"c".to_vec()],
        recent: &[b"c".to_vec(), b"d".to_vec(), b"a".to_vec()],
        limit: Some(-1),
        ..Query::default()
    };
    assert_eq!(
        index.find(query),
        vec![(2, Origin::Favorite), (3, Origin::Recent)]
    );
}
