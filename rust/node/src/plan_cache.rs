use rustc_hash::FxHashMap;
use std::borrow::Borrow;
use std::hash::{Hash, Hasher};

#[derive(Eq)]
struct PlanKey {
    selector: Vec<u16>,
    jquery_enabled: bool,
    not_equal_operator: bool,
    forgiving: bool,
    custom_operator: Option<String>,
    grammar: Option<String>,
}

struct PlanKeyRef<'a> {
    selector: &'a [u16],
    jquery_enabled: bool,
    not_equal_operator: bool,
    forgiving: bool,
    custom_operator: Option<&'a str>,
    grammar: Option<&'a str>,
}

trait PlanKeyLike {
    fn key_parts(&self) -> (&[u16], bool, bool, bool, Option<&str>, Option<&str>);
}

impl PlanKeyLike for PlanKey {
    fn key_parts(&self) -> (&[u16], bool, bool, bool, Option<&str>, Option<&str>) {
        (
            &self.selector,
            self.jquery_enabled,
            self.not_equal_operator,
            self.forgiving,
            self.custom_operator.as_deref(),
            self.grammar.as_deref(),
        )
    }
}

impl PlanKeyLike for PlanKeyRef<'_> {
    fn key_parts(&self) -> (&[u16], bool, bool, bool, Option<&str>, Option<&str>) {
        (
            self.selector,
            self.jquery_enabled,
            self.not_equal_operator,
            self.forgiving,
            self.custom_operator,
            self.grammar,
        )
    }
}

impl<'a> Borrow<dyn PlanKeyLike + 'a> for PlanKey {
    fn borrow(&self) -> &(dyn PlanKeyLike + 'a) {
        self
    }
}

impl PartialEq for dyn PlanKeyLike + '_ {
    fn eq(&self, other: &Self) -> bool {
        self.key_parts() == other.key_parts()
    }
}

impl Eq for dyn PlanKeyLike + '_ {}

impl Hash for dyn PlanKeyLike + '_ {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.key_parts().hash(state);
    }
}

impl PartialEq for PlanKey {
    fn eq(&self, other: &Self) -> bool {
        self.key_parts() == other.key_parts()
    }
}

impl Hash for PlanKey {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.key_parts().hash(state);
    }
}

#[derive(Clone, Copy)]
pub(crate) struct PlanOptionsRef<'a> {
    pub(crate) grammar: Option<&'a str>,
    pub(crate) jquery_enabled: bool,
    pub(crate) not_equal_operator: bool,
    pub(crate) forgiving: bool,
    pub(crate) custom_operator: Option<&'a str>,
}

#[cfg(test)]
#[derive(Clone)]
pub(crate) struct PlanOptions {
    pub(crate) grammar: Option<String>,
    pub(crate) jquery_enabled: bool,
    pub(crate) not_equal_operator: bool,
    pub(crate) forgiving: bool,
    pub(crate) custom_operator: Option<String>,
}

/// Node-hosted compiled selector plans, bounded by the engine's configured budgets.
pub(crate) struct PlanCache<V> {
    entries: FxHashMap<PlanKey, Option<V>>,
    bytes: usize,
    limit: usize,
    byte_limit: usize,
}

impl<V> Default for PlanCache<V> {
    fn default() -> Self {
        Self {
            entries: FxHashMap::default(),
            bytes: 0,
            limit: 4096,
            byte_limit: 4 * 1024 * 1024,
        }
    }
}

impl<V: Clone> PlanCache<V> {
    #[cfg(test)]
    pub(crate) fn get_or_compile(
        &mut self,
        selector: &[u16],
        options: &PlanOptions,
        cache_limit: usize,
        cache_bytes: usize,
        compile: impl FnOnce() -> Option<V>,
    ) -> Option<V> {
        self.get_or_compile_borrowed(
            selector,
            PlanOptionsRef {
                grammar: options.grammar.as_deref(),
                jquery_enabled: options.jquery_enabled,
                not_equal_operator: options.not_equal_operator,
                forgiving: options.forgiving,
                custom_operator: options.custom_operator.as_deref(),
            },
            cache_limit,
            cache_bytes,
            compile,
        )
    }

    pub(crate) fn get_or_compile_borrowed(
        &mut self,
        selector: &[u16],
        options: PlanOptionsRef<'_>,
        cache_limit: usize,
        cache_bytes: usize,
        compile: impl FnOnce() -> Option<V>,
    ) -> Option<V> {
        if self.limit != cache_limit || self.byte_limit != cache_bytes {
            self.clear();
            self.limit = cache_limit;
            self.byte_limit = cache_bytes;
        }
        let custom_operator_bytes = options
            .custom_operator
            .map_or(0, |operator| operator.len().saturating_mul(2));
        let estimate = selector
            .len()
            .saturating_mul(2)
            .saturating_add(options.grammar.map_or(0, str::len))
            .saturating_add(custom_operator_bytes)
            .saturating_add(256);
        if selector.len() > 4096 || cache_limit == 0 || estimate > cache_bytes {
            return compile();
        }
        let lookup = PlanKeyRef {
            selector,
            jquery_enabled: options.jquery_enabled,
            not_equal_operator: options.not_equal_operator,
            forgiving: options.forgiving,
            custom_operator: options.custom_operator,
            grammar: options.grammar,
        };
        if let Some(plan) = self.entries.get(&lookup as &dyn PlanKeyLike) {
            return plan.clone();
        }

        let plan = compile();
        if self.entries.len() >= cache_limit || estimate > cache_bytes - self.bytes {
            self.clear();
        }
        let owned_key = PlanKey {
            selector: selector.to_vec(),
            jquery_enabled: options.jquery_enabled,
            not_equal_operator: options.not_equal_operator,
            forgiving: options.forgiving,
            custom_operator: options.custom_operator.map(str::to_owned),
            grammar: options.grammar.map(str::to_owned),
        };
        self.entries.insert(owned_key, plan.clone());
        self.bytes += estimate;
        plan
    }

    pub(crate) fn clear(&mut self) {
        self.entries.clear();
        self.bytes = 0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    fn compile(
        cache: &mut PlanCache<usize>,
        selector: &str,
        limit: usize,
        bytes: usize,
        compilations: &Cell<usize>,
    ) -> Option<usize> {
        let units: Vec<u16> = selector.encode_utf16().collect();
        cache.get_or_compile(
            &units,
            &PlanOptions {
                grammar: None,
                jquery_enabled: false,
                not_equal_operator: false,
                forgiving: true,
                custom_operator: None,
            },
            limit,
            bytes,
            || {
                let next = compilations.get() + 1;
                compilations.set(next);
                Some(next)
            },
        )
    }

    #[test]
    fn cache_budgets_control_retention_and_config_changes_clear_old_plans() {
        let compilations = Cell::new(0);
        let mut cache = PlanCache::default();

        assert_eq!(compile(&mut cache, ".a", 8, 4096, &compilations), Some(1));
        assert_eq!(compile(&mut cache, ".a", 8, 4096, &compilations), Some(1));
        assert_eq!(compilations.get(), 1);

        assert_eq!(compile(&mut cache, ".a", 0, 0, &compilations), Some(2));
        assert_eq!(compile(&mut cache, ".a", 0, 0, &compilations), Some(3));
        assert_eq!(compilations.get(), 3);

        assert_eq!(compile(&mut cache, ".a", 8, 0, &compilations), Some(4));
        assert_eq!(compile(&mut cache, ".a", 8, 0, &compilations), Some(5));
        assert_eq!(compilations.get(), 5);
    }

    #[test]
    fn cache_limit_evicts_old_selector_plans() {
        let compilations = Cell::new(0);
        let mut cache = PlanCache::default();

        assert_eq!(compile(&mut cache, ".a", 1, 4096, &compilations), Some(1));
        assert_eq!(compile(&mut cache, ".b", 1, 4096, &compilations), Some(2));
        assert_eq!(compile(&mut cache, ".a", 1, 4096, &compilations), Some(3));
        assert_eq!(compilations.get(), 3);
    }

    #[test]
    fn explicit_clear_forgets_retained_selector_plans() {
        let compilations = Cell::new(0);
        let mut cache = PlanCache::default();

        assert_eq!(compile(&mut cache, ".a", 8, 4096, &compilations), Some(1));
        cache.clear();
        assert_eq!(compile(&mut cache, ".a", 8, 4096, &compilations), Some(2));
        assert_eq!(compilations.get(), 2);
    }

    #[test]
    fn declarative_operator_mode_is_part_of_the_plan_cache_key() {
        let compilations = Cell::new(0);
        let mut cache = PlanCache::default();
        let selector: Vec<u16> = "[data-score@=\"2\"]".encode_utf16().collect();
        let mut compile_with = |custom_operator: Option<&str>| {
            cache.get_or_compile(
                &selector,
                &PlanOptions {
                    grammar: None,
                    jquery_enabled: false,
                    not_equal_operator: false,
                    forgiving: true,
                    custom_operator: custom_operator.map(str::to_owned),
                },
                8,
                4096,
                || {
                    let next = compilations.get() + 1;
                    compilations.set(next);
                    Some(next)
                },
            )
        };

        assert_eq!(compile_with(Some("@==")), Some(1));
        assert_eq!(compile_with(Some("@==")), Some(1));
        assert_eq!(compile_with(Some("@=!")), Some(2));
        assert_eq!(compile_with(None), Some(3));
        assert_eq!(compile_with(Some("@==%=!")), Some(4));
        assert_eq!(compile_with(Some("@==%=!")), Some(4));
        assert_eq!(compilations.get(), 4);
    }

    #[test]
    fn independent_engine_caches_keep_their_budgets_and_entries() {
        let compilations = Cell::new(0);
        let mut engines: FxHashMap<u32, PlanCache<usize>> = FxHashMap::default();

        let first = engines.entry(1).or_default();
        assert_eq!(compile(first, ".shared", 8, 4096, &compilations), Some(1));
        let second = engines.entry(2).or_default();
        assert_eq!(compile(second, ".shared", 8, 4096, &compilations), Some(2));

        // Reconfiguring engine 1 clears only its own cache. Engine 2 retains
        // the compiled plan for the same selector and configuration.
        let first = engines.entry(1).or_default();
        assert_eq!(compile(first, ".shared", 0, 0, &compilations), Some(3));
        let second = engines.entry(2).or_default();
        assert_eq!(compile(second, ".shared", 8, 4096, &compilations), Some(2));
        assert_eq!(compilations.get(), 3);
    }

    #[test]
    fn plan_key_equality_matches_all_fields() {
        let k1 = PlanKey {
            selector: ".a".encode_utf16().collect(),
            jquery_enabled: true,
            not_equal_operator: false,
            forgiving: true,
            custom_operator: Some("@==".to_owned()),
            grammar: Some("=".to_owned()),
        };
        let k2 = PlanKey {
            selector: ".a".encode_utf16().collect(),
            jquery_enabled: true,
            not_equal_operator: false,
            forgiving: true,
            custom_operator: Some("@==".to_owned()),
            grammar: Some("=".to_owned()),
        };
        let k3 = PlanKey {
            selector: ".b".encode_utf16().collect(),
            jquery_enabled: true,
            not_equal_operator: false,
            forgiving: true,
            custom_operator: Some("@==".to_owned()),
            grammar: Some("=".to_owned()),
        };
        assert!(k1 == k2);
        assert!(k1 != k3);
    }
}
