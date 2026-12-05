use rustc_hash::{FxHashMap, FxHashSet};

use crate::concepts::recentering::candidates::{ConceptRecenteringPolicy, RecenteringBoundaryUse};
use crate::concepts::recentering::edge_label;
use crate::concepts::recentering::scenarios::{ScenarioPlacement, ScenarioResponsibility};
use crate::ordering::{js_locale_compare, sorted_unique};

use super::types::{
    ImpactCertainty, ScenarioBoundaryOutcome, ScenarioBoundaryState, ScenarioDependencyEdge,
    ScenarioImpactFacts, ScenarioMetricDelta,
};

pub(super) fn packages_of(
    placement: &ScenarioPlacement,
    responsibility: ScenarioResponsibility,
) -> &[String] {
    placement
        .responsibilities
        .iter()
        .find(|row| row.responsibility == responsibility)
        .map_or(&[], |row| row.packages.as_slice())
}

pub(super) fn responsibilities_of(
    placement: &ScenarioPlacement,
    pkg: &str,
) -> Vec<ScenarioResponsibility> {
    placement
        .responsibilities
        .iter()
        .filter(|row| row.packages.iter().any(|p| p == pkg))
        .map(|row| row.responsibility)
        .collect()
}

fn responsibility_bit(responsibility: ScenarioResponsibility) -> u8 {
    match responsibility {
        ScenarioResponsibility::SemanticContract => 1 << 0,
        ScenarioResponsibility::DomainBehavior => 1 << 1,
        ScenarioResponsibility::Implementation => 1 << 2,
        ScenarioResponsibility::Persistence => 1 << 3,
        ScenarioResponsibility::Representation => 1 << 4,
        ScenarioResponsibility::Conversion => 1 << 5,
        ScenarioResponsibility::Integration => 1 << 6,
        ScenarioResponsibility::Consumption => 1 << 7,
    }
}

fn responsibility_mask(placement: &ScenarioPlacement, pkg: &str) -> u8 {
    let mut mask = 0u8;
    for row in &placement.responsibilities {
        if row.packages.iter().any(|p| p == pkg) {
            mask |= responsibility_bit(row.responsibility);
        }
    }
    mask
}

pub(super) fn same_set(left: &[String], right: &[String]) -> bool {
    if left == right {
        return true;
    }
    let mut l: Vec<&str> = left.iter().map(String::as_str).collect();
    l.sort_unstable();
    l.dedup();
    let mut r: Vec<&str> = right.iter().map(String::as_str).collect();
    r.sort_unstable();
    r.dedup();
    l == r
}

pub(super) fn metric(
    current: Option<i64>,
    predicted: Option<i64>,
    certainty: ImpactCertainty,
) -> ScenarioMetricDelta {
    let delta = match (current, predicted) {
        (Some(c), Some(p)) => Some(p - c),
        _ => None,
    };
    ScenarioMetricDelta {
        certainty,
        current,
        delta,
        predicted,
    }
}

#[derive(Debug, Clone)]
pub(super) struct Relocation {
    pub(super) to: Option<String>,
}

pub(super) fn leaves_responsibility(
    current: &ScenarioPlacement,
    proposed: &ScenarioPlacement,
    pkg: &str,
    responsibility: ScenarioResponsibility,
) -> bool {
    packages_of(current, responsibility)
        .iter()
        .any(|p| p == pkg)
        && !packages_of(proposed, responsibility)
            .iter()
            .any(|p| p == pkg)
}

pub(super) fn single_destination(
    proposed: &ScenarioPlacement,
    responsibility: ScenarioResponsibility,
) -> Option<&str> {
    let pkgs = packages_of(proposed, responsibility);
    if pkgs.len() == 1 {
        Some(pkgs[0].as_str())
    } else {
        None
    }
}

pub(super) fn compute_relocations(
    facts: &ScenarioImpactFacts,
    current: &ScenarioPlacement,
    proposed: &ScenarioPlacement,
) -> FxHashMap<String, Relocation> {
    let mut out: FxHashMap<String, Relocation> = FxHashMap::default();
    let mut place = |module: &str, to: Option<&str>| {
        if let Some(found) = out.get_mut(module) {
            if found.to.as_deref() != to {
                found.to = None;
            }
        } else {
            out.insert(
                module.to_string(),
                Relocation {
                    to: to.map(str::to_string),
                },
            );
        }
    };

    for row in &facts.modules {
        if row.return_count > 0
            && leaves_responsibility(
                current,
                proposed,
                &row.package,
                ScenarioResponsibility::DomainBehavior,
            )
        {
            place(
                &row.module,
                single_destination(proposed, ScenarioResponsibility::DomainBehavior),
            );
        }
        if row.implementation > 0
            && leaves_responsibility(
                current,
                proposed,
                &row.package,
                ScenarioResponsibility::Implementation,
            )
        {
            place(
                &row.module,
                single_destination(proposed, ScenarioResponsibility::Implementation),
            );
        }
        if row.conversion > 0
            && leaves_responsibility(
                current,
                proposed,
                &row.package,
                ScenarioResponsibility::Conversion,
            )
        {
            place(
                &row.module,
                single_destination(proposed, ScenarioResponsibility::Conversion),
            );
        }
    }
    if proposed.semantic_center != current.semantic_center {
        place(&facts.seed.module, Some(&proposed.semantic_center));
    }
    out
}

pub(super) struct EdgePlan {
    pub(super) added: Vec<ScenarioDependencyEdge>,
    pub(super) current: Vec<ScenarioDependencyEdge>,
    pub(super) states: Vec<ScenarioBoundaryState>,
}

fn collect_existing_edges(
    facts: &ScenarioImpactFacts,
    home: &str,
) -> (Vec<(String, String)>, FxHashSet<String>) {
    let mut seen: FxHashSet<String> = FxHashSet::default();
    let mut edges: Vec<(String, String)> = Vec::new();
    for edge in facts
        .edges
        .iter()
        .map(|e| (e.from.clone(), e.to.clone()))
        .chain(
            facts
                .seed_importers
                .iter()
                .filter(|row| row.package != home)
                .map(|row| (row.package.clone(), home.to_string())),
        )
    {
        let label = edge_label(&edge.0, &edge.1);
        if seen.insert(label) {
            edges.push(edge);
        }
    }
    edges.sort_by(|a, b| js_locale_compare(&a.0, &b.0).then_with(|| js_locale_compare(&a.1, &b.1)));
    (edges, seen)
}

struct EdgeEvalContext<'a> {
    facts: &'a ScenarioImpactFacts,
    current: &'a ScenarioPlacement,
    proposed: &'a ScenarioPlacement,
    moves: &'a FxHashMap<String, Relocation>,
    home: &'a str,
    semantic_moves: bool,
    require_exclusive: bool,
}

fn evaluate_edge(
    ctx: &EdgeEvalContext<'_>,
    from: &str,
    to: &str,
    boundary: Option<&RecenteringBoundaryUse>,
) -> (ScenarioDependencyEdge, ScenarioBoundaryState) {
    let label = edge_label(from, to);
    let seed_imports = ctx
        .facts
        .seed_importers
        .iter()
        .find(|row| row.package == from)
        .map_or(0, |row| row.import_sites);
    let concept_modules = match boundary {
        None => Vec::new(),
        Some(b) => sorted_unique(
            b.concept_importing_modules
                .iter()
                .chain(b.concept_imported_modules.iter())
                .cloned(),
        ),
    };
    let importing_sites = boundary.map(|b| {
        b.concept_import_sites_by_module
            .iter()
            .map(|r| r.import_sites)
            .sum::<usize>()
    });
    let imported_sites = match boundary {
        Some(b) => Some(
            b.concept_imported_sites_by_module
                .iter()
                .map(|r| r.import_sites)
                .sum::<usize>(),
        ),
        None if to == ctx.home => Some(seed_imports),
        None => None,
    };
    let concept_import_sites = imported_sites;
    let exclusive = boundary.is_some_and(|b| {
        b.import_sites > 0
            && if ctx.require_exclusive {
                imported_sites == Some(b.import_sites)
            } else {
                importing_sites == Some(b.import_sites)
            }
    });

    let dependency = ScenarioDependencyEdge {
        concept_import_sites,
        concept_modules: concept_modules.clone(),
        exclusive,
        from: from.to_string(),
        import_sites: boundary.map(|b| b.import_sites),
        measured: boundary.is_some(),
        to: to.to_string(),
    };

    let leaves_edge = |module: &str| -> bool {
        ctx.moves.contains_key(module) && (module != ctx.facts.seed.module || ctx.semantic_moves)
    };
    let vacated: Vec<String> = concept_modules
        .iter()
        .filter(|m| leaves_edge(m))
        .cloned()
        .collect();
    let remaining: Vec<String> = concept_modules
        .iter()
        .filter(|m| !leaves_edge(m))
        .cloned()
        .collect();
    let side_empties =
        |modules: &[String]| !modules.is_empty() && modules.iter().all(|m| leaves_edge(m));
    let interaction_ends = boundary.is_some_and(|b| {
        side_empties(&b.concept_importing_modules) || side_empties(&b.concept_imported_modules)
    });
    let endpoint_changed = responsibility_mask(ctx.current, from)
        != responsibility_mask(ctx.proposed, from)
        || responsibility_mask(ctx.current, to) != responsibility_mask(ctx.proposed, to);
    let contract_retargets = ctx.semantic_moves
        && vacated.iter().any(|m| m == &ctx.facts.seed.module)
        && to == ctx.home
        && from != ctx.proposed.semantic_center;

    let (outcome, certainty) = if boundary.is_none() {
        if endpoint_changed {
            (ScenarioBoundaryOutcome::Uncertain, ImpactCertainty::Unknown)
        } else {
            (ScenarioBoundaryOutcome::Preserved, ImpactCertainty::Certain)
        }
    } else if contract_retargets {
        (ScenarioBoundaryOutcome::Uncertain, ImpactCertainty::Unknown)
    } else if vacated.is_empty() {
        (ScenarioBoundaryOutcome::Preserved, ImpactCertainty::Certain)
    } else if interaction_ends && exclusive {
        (
            ScenarioBoundaryOutcome::Eliminated,
            ImpactCertainty::Conditional,
        )
    } else {
        (
            ScenarioBoundaryOutcome::Reduced,
            ImpactCertainty::Conditional,
        )
    };

    let vacated_set: FxHashSet<&str> = vacated.iter().map(String::as_str).collect();
    let vacated_import_sites = boundary.map(|b| {
        let src_sum: usize = b
            .concept_import_sites_by_module
            .iter()
            .filter(|r| vacated_set.contains(r.module.as_str()))
            .map(|r| r.import_sites)
            .sum();
        let dst_sum: usize = b
            .concept_imported_sites_by_module
            .iter()
            .filter(|r| vacated_set.contains(r.module.as_str()))
            .map(|r| r.import_sites)
            .sum();
        b.import_sites.min(src_sum + dst_sum)
    });

    let state = ScenarioBoundaryState {
        certainty,
        concept_import_sites: concept_import_sites.map(|v| v as i64),
        concept_import_sites_removed: vacated_import_sites,
        concept_interaction_ends: interaction_ends && !contract_retargets,
        edge: label,
        exclusive,
        from: from.to_string(),
        import_sites: dependency.import_sites,
        outcome,
        remaining_modules: remaining,
        to: to.to_string(),
        vacated_modules: vacated,
    };
    (dependency, state)
}

fn collect_added_edges(
    proposed: &ScenarioPlacement,
    home: &str,
    moves: &FxHashMap<String, Relocation>,
    span: &[String],
    seen: &mut FxHashSet<String>,
) -> Vec<ScenarioDependencyEdge> {
    let mut added: Vec<ScenarioDependencyEdge> = Vec::new();
    let mut needs = |from: &str, to: &str| {
        if from == to {
            return;
        }
        let label = edge_label(from, to);
        if !seen.insert(label) {
            return;
        }
        added.push(ScenarioDependencyEdge {
            concept_import_sites: None,
            concept_modules: Vec::new(),
            exclusive: false,
            from: from.to_string(),
            import_sites: None,
            measured: false,
            to: to.to_string(),
        });
    };

    let center = proposed.semantic_center.as_str();
    let non_consumer_mask = !(responsibility_bit(ScenarioResponsibility::Consumption)
        | responsibility_bit(ScenarioResponsibility::SemanticContract));
    for pkg in span {
        let has_non_consumer = (responsibility_mask(proposed, pkg) & non_consumer_mask) != 0;
        if has_non_consumer && pkg != center && center != home {
            needs(pkg, center);
        }
    }
    for mov in moves.values() {
        if let Some(to) = mov.to.as_deref()
            && to != center
        {
            needs(to, center);
        }
    }
    added.sort_by(|a, b| {
        js_locale_compare(&a.from, &b.from).then_with(|| js_locale_compare(&a.to, &b.to))
    });
    added
}

pub(super) fn plan_edges(
    facts: &ScenarioImpactFacts,
    current: &ScenarioPlacement,
    proposed: &ScenarioPlacement,
    moves: &FxHashMap<String, Relocation>,
    span: &[String],
    policy: &ConceptRecenteringPolicy,
) -> EdgePlan {
    let home = current.semantic_center.as_str();
    let mut measured: FxHashMap<String, &RecenteringBoundaryUse> = FxHashMap::default();
    for boundary in &facts.boundaries {
        measured.insert(edge_label(&boundary.from, &boundary.to), boundary);
    }

    let (edges, mut seen) = collect_existing_edges(facts, home);
    let eval_ctx = EdgeEvalContext {
        facts,
        current,
        proposed,
        moves,
        home,
        semantic_moves: proposed.semantic_center != home,
        require_exclusive: policy
            .impact
            .require_exclusive_concept_contribution_for_elimination,
    };

    let mut current_edges: Vec<ScenarioDependencyEdge> = Vec::with_capacity(edges.len());
    let mut states: Vec<ScenarioBoundaryState> = Vec::with_capacity(edges.len());
    for (from, to) in &edges {
        let label = edge_label(from, to);
        let boundary = measured.get(&label).copied();
        let (dep, state) = evaluate_edge(&eval_ctx, from, to, boundary);
        current_edges.push(dep);
        states.push(state);
    }

    let added = collect_added_edges(proposed, home, moves, span, &mut seen);
    EdgePlan {
        added,
        current: current_edges,
        states,
    }
}
