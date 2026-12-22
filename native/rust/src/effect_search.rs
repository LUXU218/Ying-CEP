use std::collections::{HashMap, HashSet};

use memchr::memmem;

/// The desktop prepares Unicode search keys before building the index.
pub struct Effect {
    pub match_name: Vec<u8>,
    pub sort_name: Vec<u8>,
    pub selected: bool,
    pub legacy: bool,
    pub full_names: Vec<Vec<u8>>,
    pub names: Vec<Vec<u8>>,
    pub abbreviations: Vec<Vec<u8>>,
    pub metadata: Vec<Vec<u8>>,
}

#[derive(Default)]
pub struct Query<'a> {
    pub full_name: &'a [u8],
    pub tokens: &'a [Vec<u8>],
    pub selected_only: bool,
    pub favorites_only: bool,
    pub favorites: &'a [Vec<u8>],
    pub recent: &'a [Vec<u8>],
    pub limit: Option<isize>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Origin {
    Search,
    Favorite,
    Recent,
}

pub struct SearchIndex {
    effects: Vec<Effect>,
}

impl SearchIndex {
    pub fn new(effects: Vec<Effect>) -> Self {
        Self { effects }
    }

    pub fn find(&self, query: Query<'_>) -> Vec<(usize, Origin)> {
        if query.limit == Some(0) || (query.full_name.is_empty() && query.favorites.is_empty() && query.recent.is_empty()) {
            return Vec::new();
        }
        let favorites: HashSet<&[u8]> = query.favorites.iter().map(Vec::as_slice).collect();
        let mut available = HashMap::with_capacity(self.effects.len());
        let mut exact = Vec::new();
        for (row, effect) in self.effects.iter().enumerate() {
            let id = effect.match_name.as_slice();
            if !query.full_name.is_empty() && has_name(&effect.full_names, query.full_name) {
                exact.push(row);
            }
            if (!query.selected_only || effect.selected)
                && (!query.favorites_only || favorites.contains(id)) {
                available.insert(id, row);
            }
        }

        let mut picks = if query.full_name.is_empty() {
            query.favorites.iter().map(|id| (id, Origin::Favorite))
                .chain(query.recent.iter().map(|id| (id, Origin::Recent)))
                .filter_map(|(id, origin)| available.remove(id.as_slice()).map(|row| (row, origin)))
                .collect()
        } else if !exact.is_empty() {
            // Keep complete-name searches exact even when a filter hides every hit.
            exact.retain(|&row| available.contains_key(self.effects[row].match_name.as_slice()));
            exact.sort_by_key(|&row| self.sort_key(row));
            exact.into_iter().map(|row| (row, Origin::Search)).collect()
        } else {
            self.rank_words(available.into_values(), query.tokens)
        };
        if let Some(limit) = query.limit {
            let end = if limit < 0 {
                picks.len().saturating_sub(limit.unsigned_abs())
            } else {
                limit as usize
            };
            picks.truncate(end);
        }
        picks
    }

    fn sort_key(&self, row: usize) -> (bool, &[u8], &[u8]) {
        let effect = &self.effects[row];
        (effect.legacy, &effect.sort_name, &effect.match_name)
    }

    fn rank_words(
        &self,
        available: impl Iterator<Item = usize>,
        tokens: &[Vec<u8>],
    ) -> Vec<(usize, Origin)> {
        if tokens.is_empty() {
            return Vec::new();
        }
        let whole = tokens.concat();
        let mut matches: Vec<_> = available
            .filter_map(|row| {
                let effect = &self.effects[row];
                let score = tokens.iter().try_fold(0, |total, token| {
                    token_score(token, effect).map(|score| total + score)
                })?;
                Some((!has_name(&effect.names, &whole), score, row))
            })
            .collect();
        matches.sort_unstable_by_key(|&(partial, score, row)| (partial, score, self.sort_key(row)));
        matches.into_iter().map(|(_, _, row)| (row, Origin::Search)).collect()
    }
}

fn has_name(names: &[Vec<u8>], key: &[u8]) -> bool {
    names.iter().any(|name| name == key)
}

fn contains_token(names: &[Vec<u8>], token: &[u8]) -> bool {
    names.iter().any(|name| memmem::find(name, token).is_some())
}

fn token_score(token: &[u8], effect: &Effect) -> Option<usize> {
    if has_name(&effect.names, token) {
        Some(0)
    } else if effect.names.iter().any(|name| name.starts_with(token)) {
        Some(1)
    } else if contains_token(&effect.names, token) {
        Some(2)
    } else if contains_token(&effect.abbreviations, token) {
        Some(3)
    } else if contains_token(&effect.metadata, token) {
        Some(4)
    } else {
        None
    }
}
