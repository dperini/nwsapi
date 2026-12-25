#[cfg(feature = "full-dom")]
use super::{cascade, CandidateCache, CompiledSelector, PreparedList, SelectorError, Tree};
#[cfg(feature = "full-dom")]
use lru::LruCache;
#[cfg(feature = "full-dom")]
use rustc_hash::FxBuildHasher;
#[cfg(feature = "full-dom")]
use std::borrow::Borrow;
#[cfg(feature = "full-dom")]
use std::{hash::Hash, rc::Rc};

/// Policy for errors emitted by the configurable selector API.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum SelectorErrorMode {
    /// Return the error to the caller.
    #[default]
    Return,
    /// Ignore the error and produce no result.
    Ignore,
    /// Report the error through the application's Rust logger and produce no result.
    Log,
}

/// Options for the native selector engine.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct SelectorConfig {
    /// Maximum retained entries in each compiled-plan cache.
    pub cache_limit: usize,
    /// Estimated byte budget for each compiled-plan cache.
    pub cache_bytes: usize,
    /// Ignore invalid alternatives in forgiving lists in checked selector APIs.
    pub forgiving: bool,
    /// Return duplicate IDs from direct lookups and ID-seeded document queries.
    /// Element-rooted selector queries retain duplicate IDs either way.
    pub ids_dupes: bool,
    /// Use the configured bulk `:has()` routing policy.
    pub route_planner: bool,
    /// Retain NWSAPI's reserved `USR_EVENT` compatibility option.
    /// This flag has no selector-engine behavior.
    pub usr_event: bool,
    /// How configured compilation and explicit error emission handle syntax errors.
    pub error_mode: SelectorErrorMode,
}

impl Default for SelectorConfig {
    fn default() -> Self {
        Self {
            cache_limit: 4096,
            cache_bytes: 4 * 1024 * 1024,
            forgiving: true,
            ids_dupes: true,
            route_planner: true,
            usr_event: true,
            error_mode: SelectorErrorMode::Return,
        }
    }
}

impl SelectorConfig {
    /// Map NWSAPI's `VERBOSITY` and `LOGERRORS` options to native error handling.
    ///
    /// Verbose mode returns syntax errors to the caller. Otherwise, errors are
    /// either sent to the Rust `log` facade or silently suppressed. A host that
    /// needs JavaScript `console.log` output should log at its JS boundary.
    #[must_use]
    pub const fn with_nwsapi_error_options(mut self, verbosity: bool, log_errors: bool) -> Self {
        self.error_mode = if verbosity {
            SelectorErrorMode::Return
        } else if log_errors {
            SelectorErrorMode::Log
        } else {
            SelectorErrorMode::Ignore
        };
        self
    }
}

#[cfg(feature = "full-dom")]
pub(crate) struct PlanCache<K> {
    entries: Option<LruCache<K, (Rc<PreparedList>, usize), FxBuildHasher>>,
    admission: u32,
    bytes: usize,
}

#[cfg(feature = "full-dom")]
impl<K: Eq + Hash> Default for PlanCache<K> {
    fn default() -> Self {
        Self {
            entries: None,
            admission: nwsapi_has::engine_constants::BLOOM_H2_SEED,
            bytes: 0,
        }
    }
}

#[cfg(feature = "full-dom")]
impl<K: Eq + Hash> PlanCache<K> {
    pub(super) fn get<Q>(&mut self, key: &Q) -> Option<Rc<PreparedList>>
    where
        K: Borrow<Q>,
        Q: Hash + Eq + ?Sized,
    {
        self.entries
            .as_mut()
            .and_then(|e| e.get(key))
            .map(|(plan, _)| Rc::clone(plan))
    }

    pub(super) fn get_with_key<Q>(&mut self, key: &Q) -> Option<(K, Rc<PreparedList>)>
    where
        K: Borrow<Q> + Clone,
        Q: Hash + Eq + ?Sized,
    {
        self.entries
            .as_mut()?
            .get_key_value(key)
            .map(|(k, (plan, _))| (k.clone(), Rc::clone(plan)))
    }

    pub(super) fn retain_plan(
        &mut self,
        config: SelectorConfig,
        key_bytes: usize,
        key: impl FnOnce() -> K,
        plan: &Rc<PreparedList>,
    ) {
        self.insert_plan(config, key_bytes, key, plan, false);
    }

    fn insert_plan(
        &mut self,
        config: SelectorConfig,
        key_bytes: usize,
        key: impl FnOnce() -> K,
        plan: &Rc<PreparedList>,
        replacing: bool,
    ) {
        // Charge the key separately so a short alias cannot hide a large plan.
        let estimate = plan
            .source_bytes
            .saturating_mul(15)
            .saturating_add(key_bytes)
            .saturating_add(256);
        if config.cache_limit == 0 || estimate > config.cache_bytes {
            return;
        }
        let entries = self
            .entries
            .get_or_insert_with(|| LruCache::unbounded_with_hasher(FxBuildHasher));
        if entries.len() >= config.cache_limit || estimate > config.cache_bytes - self.bytes {
            // Match the overflow admission sequence used by v3's weighted caches.
            if !replacing {
                self.admission ^= self.admission << 13;
                self.admission ^= self.admission >> 17;
                self.admission ^= self.admission << 5;
                if self.admission & 7 != 0 {
                    return;
                }
            }
            while entries.len() >= config.cache_limit || estimate > config.cache_bytes - self.bytes
            {
                let (_, (_, weight)) = entries.pop_lru().expect("overflow requires a resident");
                self.bytes -= weight;
            }
        }
        entries.put(key(), (plan.clone(), estimate));
        self.bytes += estimate;
    }
}

/// Access to one native adapter resolver cache, bounded by the tree's current options.
#[cfg(feature = "full-dom")]
pub struct ResolverCache<'a> {
    cache: &'a mut PlanCache<String>,
    config: SelectorConfig,
}

#[cfg(feature = "full-dom")]
impl ResolverCache<'_> {
    pub fn get(&mut self, key: &str) -> Option<CompiledSelector> {
        self.cache.get(key).map(CompiledSelector)
    }

    #[must_use]
    pub fn has(&self, key: &str) -> bool {
        self.cache.entries.as_ref().is_some_and(|e| e.contains(key))
    }

    #[must_use]
    pub fn size(&self) -> usize {
        self.cache.entries.as_ref().map_or(0, lru::LruCache::len)
    }

    #[must_use]
    pub fn bytes(&self) -> usize {
        self.cache.bytes
    }

    pub fn clear(&mut self) {
        *self.cache = PlanCache::default();
    }

    pub fn set(&mut self, key: &str, plan: CompiledSelector) -> CompiledSelector {
        let previous = self.cache.entries.as_mut().and_then(|e| e.pop(key));
        let replacing = previous.is_some();
        if let Some((_, weight)) = previous {
            self.cache.bytes -= weight;
        }
        self.cache.insert_plan(
            self.config,
            key.len(),
            || key.to_owned(),
            &plan.0,
            replacing,
        );
        plan
    }
}

#[cfg(feature = "full-dom")]
impl Tree {
    /// Compiled single-arm matchers keyed by v3's mode and callback prefix.
    pub fn match_lambdas(&mut self) -> ResolverCache<'_> {
        ResolverCache {
            cache: self.match_lambdas.get_mut(),
            config: self.selector_config,
        }
    }

    /// Compiled selection arms used by the native adapter.
    pub fn select_lambdas(&mut self) -> ResolverCache<'_> {
        ResolverCache {
            cache: self.select_lambdas.get_mut(),
            config: self.selector_config,
        }
    }

    /// Matching plans used by the native adapter's matches and closest operations.
    pub fn match_resolvers(&mut self) -> ResolverCache<'_> {
        ResolverCache {
            cache: self.match_resolvers.get_mut(),
            config: self.selector_config,
        }
    }

    /// Selection plans used by the native adapter's first and all operations.
    pub fn select_resolvers(&mut self) -> ResolverCache<'_> {
        ResolverCache {
            cache: self.select_resolvers.get_mut(),
            config: self.selector_config,
        }
    }

    /// Return current native selector options.
    #[must_use]
    pub fn selector_config(&self) -> SelectorConfig {
        self.selector_config
    }

    /// Apply selector options. Changing selector behavior clears retained caches;
    /// changing only the reserved `usr_event` value preserves compiled plans.
    pub fn configure_selectors(&mut self, config: SelectorConfig) {
        let mut previous_behavior = self.selector_config;
        previous_behavior.usr_event = config.usr_event;
        let behavior_changed = previous_behavior != config;
        if self.selector_config != config {
            self.selector_config = config;
        }
        if behavior_changed {
            self.clear_selector_caches();
        }
    }

    /// Look up a retained match/selection plan without parsing or populating the cache.
    #[must_use]
    pub fn cached_selector(&self, source: &str) -> Option<CompiledSelector> {
        self.parse_cache
            .borrow_mut()
            .get(source)
            .map(CompiledSelector)
    }

    /// Look up a plan by its original UTF-16 code units.
    #[must_use]
    pub fn cached_selector_units(&self, source: &[u16]) -> Option<CompiledSelector> {
        self.units_parse_cache
            .borrow_mut()
            .get(source)
            .map(CompiledSelector)
    }

    /// Drop retained scalar and UTF-16 selector plans. Previously acquired plans remain usable.
    pub fn clear_compiled_selectors(&mut self) {
        *self.parse_cache.get_mut() = PlanCache::default();
        *self.units_parse_cache.get_mut() = PlanCache::default();
    }

    /// Clear this tree's compiled-plan, candidate and result caches.
    pub fn clear_selector_caches(&mut self) {
        self.clear_compiled_selectors();
        self.match_lambdas().clear();
        self.select_lambdas().clear();
        self.match_resolvers().clear();
        self.select_resolvers().clear();
        *self.query_candidates.get_mut() = CandidateCache::default();
        *self.qcache.get_mut() = super::super::tree::QueryCache::default();
        self.last_first_key.set(0);
    }

    /// Report a selector error using this tree's configured error policy.
    ///
    /// # Errors
    ///
    /// Returns the supplied error when the policy is `SelectorErrorMode::Return`.
    pub fn emit(&self, error: SelectorError) -> Result<(), SelectorError> {
        match self.selector_config.error_mode {
            SelectorErrorMode::Return => Err(error),
            SelectorErrorMode::Ignore => Ok(()),
            SelectorErrorMode::Log => {
                #[cfg(feature = "full-dom")]
                log::warn!(target: "nwsapi", "{error}");
                #[cfg(not(feature = "full-dom"))]
                let _ = error;
                Ok(())
            }
        }
    }

    /// Compile a selector using the configured error policy.
    ///
    /// Returns an empty option when the policy suppresses a syntax error.
    ///
    /// # Errors
    ///
    /// Returns a syntax error when the policy is `SelectorErrorMode::Return`.
    pub fn compile_configured(
        &self,
        source: &str,
    ) -> Result<Option<CompiledSelector>, SelectorError> {
        match self.compile_selector(source) {
            Ok(plan) => Ok(Some(plan)),
            Err(error) => self.emit(error).map(|()| None),
        }
    }

    pub(super) fn validate_selector(&self, source: &str) -> Result<(), SelectorError> {
        cascade::validate_dom(source, self.selector_config.forgiving)
    }
}

#[cfg(all(test, feature = "html-parser"))]
mod tests {
    use super::*;

    #[test]
    fn reserved_user_event_option_round_trips_without_changing_queries() {
        let mut tree = Tree::parse("<p id=target></p>");
        let target = tree.query_selector("#target").unwrap();
        assert!(tree.selector_config().usr_event);
        let plan = tree.compile_selector("p").unwrap();
        tree.select_resolvers().set("p", plan);

        tree.configure_selectors(SelectorConfig {
            usr_event: false,
            ..tree.selector_config()
        });

        assert!(!tree.selector_config().usr_event);
        assert_eq!(tree.select_resolvers().size(), 1);
        assert_eq!(&*tree.query_selector_all("p"), &[target]);
    }

    #[test]
    fn growing_existing_plan_evicts_an_older_entry_without_sampling() {
        let mut tree = Tree::parse("<p></p>");
        tree.configure_selectors(SelectorConfig {
            cache_bytes: 600,
            ..SelectorConfig::default()
        });
        let small = tree.compile_selector("p").unwrap();
        let larger = tree.compile_selector(".abcdefgh").unwrap();
        let mut cache = tree.match_resolvers();
        cache.set("a", small.clone());
        cache.set("b", small);
        cache.set("b", larger);
        assert!(!cache.has("a"));
        assert!(cache.has("b"));
    }

    #[test]
    fn oversized_plan_replaces_a_cached_alias_without_retaining_it() {
        let mut tree = Tree::parse("<p></p>");
        tree.configure_selectors(SelectorConfig {
            cache_bytes: 512,
            ..SelectorConfig::default()
        });
        let small = tree.compile_selector("p").unwrap();
        let large = tree
            .compile_selector(&format!(".{}", "x".repeat(128)))
            .unwrap();
        let mut cache = tree.select_resolvers();
        cache.set("q", small);
        assert!(cache.has("q"));
        cache.set("q", large);
        assert_eq!(cache.size(), 0);
        assert_eq!(cache.bytes(), 0);
    }

    #[test]
    fn overflow_admissions_follow_v3_and_evict_the_least_recent_plan() {
        let mut tree = Tree::parse("<p></p>");
        tree.configure_selectors(SelectorConfig {
            cache_limit: 2,
            ..SelectorConfig::default()
        });
        tree.compile_selector(".first").unwrap();
        tree.compile_selector(".second").unwrap();
        tree.compile_selector(".first").unwrap();
        for index in 1..=7 {
            let source = format!(".candidate{index}");
            tree.compile_selector(&source).unwrap();
            assert_eq!(tree.cached_selector(&source).is_some(), index == 7);
        }
        assert!(tree.cached_selector(".first").is_some());
        assert!(tree.cached_selector(".second").is_none());
    }

    #[test]
    fn retained_selectors_remain_executable_after_cache_clear() {
        let mut tree = Tree::parse("<p></p>");
        let units: Vec<_> = "p".encode_utf16().collect();
        assert!(tree.cached_selector("p").is_none());
        tree.compile_selector("p").unwrap();
        assert!(tree.cached_selector_units(&units).is_none());
        tree.compile_selector_units(&units).unwrap();
        let scalar = tree.cached_selector("p").unwrap();
        let utf16 = tree.cached_selector_units(&units).unwrap();
        tree.clear_compiled_selectors();
        assert!(tree.cached_selector("p").is_none());
        assert!(tree.cached_selector_units(&units).is_none());
        assert_eq!(scalar.select(&tree, None).len(), 1);
        assert_eq!(utf16.select(&tree, None), scalar.select(&tree, None));
    }

    #[test]
    fn maps_nwsapi_verbosity_and_logging_options() {
        let base = SelectorConfig::default();
        let mut tree = Tree::parse("<p></p>");
        for (verbosity, log_errors, mode) in [
            (true, true, SelectorErrorMode::Return),
            (true, false, SelectorErrorMode::Return),
            (false, true, SelectorErrorMode::Log),
            (false, false, SelectorErrorMode::Ignore),
        ] {
            let config = base.with_nwsapi_error_options(verbosity, log_errors);
            assert_eq!(config.error_mode, mode);
            tree.configure_selectors(config);
            let result = tree.compile_configured("p >> b");
            if verbosity {
                assert!(result.is_err());
            } else {
                assert!(matches!(result, Ok(None)));
            }
        }
    }

    #[test]
    fn configured_errors_can_be_returned_or_suppressed() {
        let mut tree = Tree::parse("<p></p>");
        let error = SelectorError::EmptyCompound;
        assert_eq!(tree.emit(error.clone()), Err(error));
        assert!(tree.compile_configured("p >> b").is_err());
        let config = SelectorConfig {
            error_mode: SelectorErrorMode::Ignore,
            ..tree.selector_config()
        };
        tree.configure_selectors(config);
        assert!(tree.compile_configured("p >> b").unwrap().is_none());
        assert!(tree.compile_selector("p >> b").is_err());
        assert!(tree
            .compile_configured("p")
            .unwrap()
            .unwrap()
            .exists(&tree, None));
    }

    #[test]
    fn cache_budgets_cover_scalar_and_unit_plans_and_clear_existing_results() {
        let mut tree = Tree::parse("<p class=a></p><p class=b></p>");
        let units: Vec<_> = ".a".encode_utf16().collect();
        let before = tree.query_selector_all(".a");
        tree.query_selector_all_units(&units);
        assert_eq!(
            tree.parse_cache
                .get_mut()
                .entries
                .as_ref()
                .map_or(0, lru::LruCache::len),
            1
        );
        assert_eq!(
            tree.units_parse_cache
                .get_mut()
                .entries
                .as_ref()
                .map_or(0, lru::LruCache::len),
            1
        );

        let mut config = tree.selector_config();
        config.cache_limit = 0;
        tree.configure_selectors(config);
        assert!(tree.qcache.get_mut().map.is_empty());
        assert!(tree
            .parse_cache
            .get_mut()
            .entries
            .as_ref()
            .is_none_or(lru::LruCache::is_empty));
        assert!(tree
            .units_parse_cache
            .get_mut()
            .entries
            .as_ref()
            .is_none_or(lru::LruCache::is_empty));
        assert_eq!(tree.query_selector_all(".a"), before);
        tree.query_selector_all_units(&units);
        assert!(tree
            .parse_cache
            .get_mut()
            .entries
            .as_ref()
            .is_none_or(lru::LruCache::is_empty));
        assert!(tree
            .units_parse_cache
            .get_mut()
            .entries
            .as_ref()
            .is_none_or(lru::LruCache::is_empty));

        config.cache_limit = 10;
        config.cache_bytes = 320;
        tree.configure_selectors(config);
        tree.compile_selector(".a").unwrap();
        tree.compile_selector(".b").unwrap();
        assert_eq!(
            tree.parse_cache
                .get_mut()
                .entries
                .as_ref()
                .map_or(0, lru::LruCache::len),
            1
        );
        assert!(tree
            .parse_cache
            .get_mut()
            .entries
            .as_ref()
            .is_some_and(|e| e.contains(".a")));
        tree.compile_selector_units(&units).unwrap();
        assert_eq!(
            tree.units_parse_cache
                .get_mut()
                .entries
                .as_ref()
                .map_or(0, lru::LruCache::len),
            1
        );
        tree.clear_selector_caches();
        assert!(tree
            .units_parse_cache
            .get_mut()
            .entries
            .as_ref()
            .is_none_or(lru::LruCache::is_empty));
        assert!(tree
            .parse_cache
            .get_mut()
            .entries
            .as_ref()
            .is_none_or(lru::LruCache::is_empty));
    }

    #[test]
    fn configuration_controls_checked_forgiveness_duplicate_lookup_and_routing() {
        let mut tree = Tree::parse("<main><p id=x class=a><b class=b></b></p><p id=x></p></main>");
        assert!(tree.compile_selector("main > :is(.a, :unknown)").is_ok());
        assert_eq!(tree.by_id(None, "x").len(), 2);
        tree.set_bulk_has_planner(Some(|_| panic!("disabled planner was called")));
        let config = SelectorConfig {
            forgiving: false,
            ids_dupes: false,
            route_planner: false,
            ..tree.selector_config()
        };
        tree.configure_selectors(config);
        assert!(tree.compile_selector("main > :is(.a, :unknown)").is_err());
        assert!(tree
            .query_selector_all_checked("main > :where(.a, :unknown)")
            .is_err());
        assert!(tree.compile_selector("main > :is(.a, .b)").is_ok());
        assert_eq!(
            tree.by_id(None, "x"),
            [tree.get_element_by_id("x").unwrap()]
        );
        assert_eq!(
            tree.compile_selector(".a:has(> .b)")
                .unwrap()
                .select(&tree, None)
                .len(),
            1
        );
    }

    #[test]
    fn duplicate_id_selector_seeds_follow_document_query_context_and_order() {
        let mut tree =
            Tree::parse("<main><i id=x class=a></i><b id=x class=a></b><i id=y></i></main>");
        let first_x = tree.query_selector("i#x").unwrap();
        let second_x = tree.query_selector("b#x").unwrap();
        let y = tree.query_selector("#y").unwrap();
        let main = tree.query_selector("main").unwrap();
        tree.configure_selectors(SelectorConfig {
            ids_dupes: false,
            ..tree.selector_config()
        });

        assert_eq!(&*tree.query_selector_all("#x"), &[first_x]);
        assert_eq!(&*tree.query_selector_all(".a#x"), &[first_x]);
        assert_eq!(&*tree.query_selector_all("#x.a"), &[first_x, second_x]);
        assert_eq!(&*tree.query_selector_all(":is(#x)"), &[first_x, second_x]);
        assert_eq!(&*tree.query_selector_all("#x, #y"), &[first_x, y]);
        assert_eq!(
            tree.compile_selector(".a#x")
                .unwrap()
                .select(&tree, Some(main)),
            [first_x, second_x]
        );
        let selector_units: Vec<_> = ".a#x".encode_utf16().collect();
        assert_eq!(
            &*tree.query_selector_all_from_units(tree.root(), &selector_units),
            &[first_x]
        );
    }

    #[test]
    fn fast_caches_invalidate_at_version_zero_and_across_trees() {
        // Regression 1: `last_first_*` L0 cache MUST invalidate even when `tree.version == 0`.
        let mut tree = Tree::parse("<!DOCTYPE html><div id='a'></div><div id='a'></div>");
        tree.version = 0;
        let sel_id = tree.compile_selector("#a").unwrap();
        let first_a = sel_id.first(&tree, None).unwrap();
        assert_eq!(tree.last_first_ver.get(), 0);
        assert_eq!(tree.last_first_key.get(), sel_id.0.id);

        tree.clear_selector_caches();
        assert_eq!(
            tree.last_first_key.get(),
            0,
            "clear_selector_caches must zero last_first_key even at version == 0"
        );
        // Re-populate and verify collect_unreachable also invalidates at version == 0.
        assert_eq!(sel_id.first(&tree, None), Some(first_a));
        let gc_res = tree.collect_unreachable(
            &[],
            crate::rtdom::tree::CollectionBudget {
                max_nodes: 1024,
                max_edges: 4096,
                max_payload_bytes: 1 << 20,
            },
        );
        assert!(gc_res.is_ok());
        assert_eq!(
            tree.last_first_key.get(),
            0,
            "collect_unreachable must zero last_first_key even at version == 0"
        );

        // Regression 2: `prepared_exact_fast` respects `ids_dupes` toggle and `bulk_has_planner`.
        let all_dupes = sel_id.select(&tree, None);
        assert_eq!(all_dupes.len(), 2);
        tree.configure_selectors(SelectorConfig {
            ids_dupes: false,
            ..tree.selector_config()
        });
        assert_eq!(sel_id.select(&tree, None), vec![first_a]);
        tree.configure_selectors(SelectorConfig {
            ids_dupes: true,
            ..tree.selector_config()
        });
        assert_eq!(sel_id.select(&tree, None).len(), 2);

        // Regression 3: `SelectorSet::match_all` validates `tree_id` AND `snap_weak` liveness.
        let set = crate::SelectorSet::compile(&["div p", ".note"]).unwrap();
        let mut tree_a =
            Tree::parse("<!DOCTYPE html><div><p class='note'>a</p></div>");
        let mut tree_b = Tree::parse("<!DOCTYPE html><span>none</span>");
        // Force identical version to simulate version-base collision across distinct trees.
        tree_a.version = 42;
        tree_b.version = 42;
        let res_a = set.match_all(&tree_a, None);
        assert_eq!(res_a.matches[0].len(), 1);
        assert_eq!(res_a.matches[1].len(), 1);
        let res_b = set.match_all(&tree_b, None);
        assert_eq!(res_b.matches[0].len(), 0);
        assert_eq!(res_b.matches[1].len(), 0);

        // Also verify `clear_selector_caches` invalidates `SelectorSet` fast path even without version bump.
        let res_a2 = set.match_all(&tree_a, None);
        assert_eq!(res_a2.matches[0].len(), 1);
        tree_a.clear_selector_caches();
        let res_a3 = set.match_all(&tree_a, None);
        assert_eq!(res_a3.matches[0].len(), 1);
    }
}

#[cfg(all(test, feature = "html-parser"))]
mod relative_tests {
    use super::*;

    #[test]
    fn relative_plans_distinguish_children_descendants_and_siblings() {
        let tree = Tree::parse("<main><div><i></i></div></main><aside></aside>");
        let main = tree.query_selector("main").unwrap();
        assert!(tree
            .compile_relative_selector("i")
            .unwrap()
            .exists(&tree, main));
        assert!(!tree
            .compile_relative_selector("> i")
            .unwrap()
            .exists(&tree, main));
        assert!(tree
            .compile_relative_selector("+ aside, > i")
            .unwrap()
            .exists(&tree, main));
        assert!(tree.compile_relative_selector("> i,").is_err());
        assert!(tree
            .compile_relative_selector("> i), ::before, :has(i")
            .is_err());
    }
}
