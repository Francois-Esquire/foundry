use rustc_hash::FxHashSet;

use crate::concepts::recentering::impact::{
    HistoricalEvidenceAlignment, ImpactCertainty, IntentCompatibility, ScenarioImpactAnalysis,
};
use crate::concepts::recentering::scenarios::ScenarioConstraint;

use super::types::{
    ArchitecturalReviewDimension, ScenarioDimensionComparison, ScenarioDimensionRelation,
};

fn worst<I: IntoIterator<Item = ImpactCertainty>>(values: I) -> ImpactCertainty {
    values
        .into_iter()
        .fold(ImpactCertainty::Certain, std::cmp::max)
}

const fn intent_rank(compatibility: IntentCompatibility) -> i64 {
    match compatibility {
        IntentCompatibility::Compatible => 2,
        IntentCompatibility::Constrained => 1,
        IntentCompatibility::Incompatible => 0,
    }
}

const fn alignment_rank(alignment: HistoricalEvidenceAlignment) -> Option<i64> {
    match alignment {
        HistoricalEvidenceAlignment::Improves => Some(2),
        HistoricalEvidenceAlignment::Unchanged => Some(1),
        HistoricalEvidenceAlignment::Mixed => Some(0),
        HistoricalEvidenceAlignment::Unknown => None,
    }
}

pub(super) fn intent_of(item: &ScenarioImpactAnalysis) -> IntentCompatibility {
    let declared = item.impact.intent.compatibility;
    if declared != IntentCompatibility::Compatible {
        return declared;
    }
    let constrained = item.constraints.iter().any(|row| {
        matches!(
            row.constraint,
            ScenarioConstraint::PublicContract { .. }
                | ScenarioConstraint::RepresentationBoundary { .. }
                | ScenarioConstraint::Anchor { .. }
        )
    });
    if constrained {
        IntentCompatibility::Constrained
    } else {
        IntentCompatibility::Compatible
    }
}

struct DimensionSignal {
    certainty: ImpactCertainty,
    evidence: Option<String>,
    relation: ScenarioDimensionRelation,
}

fn eval_signal(
    label: &str,
    left: Option<i64>,
    right: Option<i64>,
    lower_is_better: bool,
    certainty: ImpactCertainty,
) -> DimensionSignal {
    let (Some(l), Some(r)) = (left, right) else {
        let l_str = left.map_or_else(|| "unknown".to_string(), |v| v.to_string());
        let r_str = right.map_or_else(|| "unknown".to_string(), |v| v.to_string());
        return DimensionSignal {
            certainty: ImpactCertainty::Unknown,
            evidence: Some(format!("{label} {l_str} vs {r_str}")),
            relation: ScenarioDimensionRelation::Unknown,
        };
    };
    if l == r {
        return DimensionSignal {
            certainty: ImpactCertainty::Certain,
            evidence: None,
            relation: ScenarioDimensionRelation::Equivalent,
        };
    }
    let left_better = if lower_is_better { l < r } else { l > r };
    DimensionSignal {
        certainty,
        evidence: Some(format!("{label} {l} vs {r}")),
        relation: if left_better {
            ScenarioDimensionRelation::LeftBetter
        } else {
            ScenarioDimensionRelation::RightBetter
        },
    }
}

fn combine_signals(
    dimension: ArchitecturalReviewDimension,
    signals: Vec<DimensionSignal>,
    notes: Vec<String>,
) -> ScenarioDimensionComparison {
    let mut evidence: Vec<String> = signals.iter().filter_map(|s| s.evidence.clone()).collect();
    evidence.extend(notes);

    let differing: Vec<&DimensionSignal> = signals
        .iter()
        .filter(|s| s.relation != ScenarioDimensionRelation::Equivalent)
        .collect();
    let certainty = worst(differing.iter().map(|s| s.certainty));
    if differing
        .iter()
        .any(|s| s.relation == ScenarioDimensionRelation::Unknown)
    {
        return ScenarioDimensionComparison {
            certainty: ImpactCertainty::Unknown,
            dimension,
            evidence,
            relation: ScenarioDimensionRelation::Unknown,
        };
    }
    let left = differing
        .iter()
        .any(|s| s.relation == ScenarioDimensionRelation::LeftBetter);
    let right = differing
        .iter()
        .any(|s| s.relation == ScenarioDimensionRelation::RightBetter);
    let relation = match (left, right) {
        (true, true) => ScenarioDimensionRelation::Tradeoff,
        (true, false) => ScenarioDimensionRelation::LeftBetter,
        (false, true) => ScenarioDimensionRelation::RightBetter,
        (false, false) => ScenarioDimensionRelation::Equivalent,
    };
    ScenarioDimensionComparison {
        certainty,
        dimension,
        evidence,
        relation,
    }
}

pub(super) fn governing_packages(item: &ScenarioImpactAnalysis) -> Option<Vec<String>> {
    let rows = &item.impact.behavior.predicted_by_package;
    if rows.iter().any(|row| row.governing.is_none()) {
        return None;
    }
    let mut pkgs: Vec<String> = rows
        .iter()
        .filter(|row| row.governing.unwrap_or(0) > 0)
        .map(|row| row.package.clone())
        .collect();
    pkgs.sort();
    Some(pkgs)
}

fn weak_only_packages(item: &ScenarioImpactAnalysis) -> usize {
    let span: FxHashSet<&str> = item
        .impact
        .locality
        .predicted
        .source_packages
        .iter()
        .map(String::as_str)
        .collect();
    item.impact
        .behavior
        .predicted_by_package
        .iter()
        .filter(|row| {
            span.contains(row.package.as_str())
                && row.governing.unwrap_or(0)
                    + row.implementation.unwrap_or(0)
                    + row.conversion.unwrap_or(0)
                    == 0
                && row.weak > 0
        })
        .count()
}

fn sites_removed(item: &ScenarioImpactAnalysis) -> i64 {
    item.impact
        .boundaries
        .reduced
        .iter()
        .map(|row| row.concept_import_sites_removed as i64)
        .sum()
}

fn boundary_certainty(item: &ScenarioImpactAnalysis) -> ImpactCertainty {
    worst(
        std::iter::once(ImpactCertainty::Conditional)
            .chain(item.impact.boundaries.reduced.iter().map(|r| r.certainty)),
    )
}

pub(super) fn dependency_dimension(
    left: &ScenarioImpactAnalysis,
    right: &ScenarioImpactAnalysis,
) -> ScenarioDimensionComparison {
    let l = &left.impact.dependency;
    let r = &right.impact.dependency;
    let unmeasured = !l.uncertain.is_empty() || !r.uncertain.is_empty();
    let certainty = if unmeasured {
        ImpactCertainty::Unknown
    } else {
        ImpactCertainty::Conditional
    };
    let notes = if unmeasured {
        vec![format!(
            "edges with unsettled fate {} vs {}",
            l.uncertain.len(),
            r.uncertain.len()
        )]
    } else {
        Vec::new()
    };
    combine_signals(
        ArchitecturalReviewDimension::Dependency,
        vec![
            eval_signal(
                "package edges removed",
                Some(l.removed.len() as i64),
                Some(r.removed.len() as i64),
                false,
                certainty,
            ),
            eval_signal(
                "package edges added",
                Some(l.added.len() as i64),
                Some(r.added.len() as i64),
                true,
                certainty,
            ),
        ],
        notes,
    )
}

pub(super) fn boundary_dimension(
    left: &ScenarioImpactAnalysis,
    right: &ScenarioImpactAnalysis,
) -> ScenarioDimensionComparison {
    let l = &left.impact.boundaries;
    let r = &right.impact.boundaries;
    let certainty = worst([boundary_certainty(left), boundary_certainty(right)]);
    combine_signals(
        ArchitecturalReviewDimension::Boundary,
        vec![
            eval_signal(
                "boundaries eliminated",
                Some(l.eliminated.len() as i64),
                Some(r.eliminated.len() as i64),
                false,
                certainty,
            ),
            eval_signal(
                "concept import sites removed",
                Some(sites_removed(left)),
                Some(sites_removed(right)),
                false,
                certainty,
            ),
            eval_signal(
                "boundaries added",
                Some(l.added.len() as i64),
                Some(r.added.len() as i64),
                true,
                certainty,
            ),
        ],
        Vec::new(),
    )
}

pub(super) fn locality_dimension(
    left: &ScenarioImpactAnalysis,
    right: &ScenarioImpactAnalysis,
) -> ScenarioDimensionComparison {
    let l = &left.impact.locality;
    let r = &right.impact.locality;
    let span_delta = l.source_package_count.predicted.unwrap_or(0)
        - r.source_package_count.predicted.unwrap_or(0);
    let weak_delta = weak_only_packages(left) as i64 - weak_only_packages(right) as i64;
    let mut notes = Vec::new();
    let mut signals = Vec::new();
    if span_delta != 0 && span_delta == weak_delta {
        let lp = l
            .source_package_count
            .predicted
            .map_or_else(|| "null".to_string(), |v| v.to_string());
        let rp = r
            .source_package_count
            .predicted
            .map_or_else(|| "null".to_string(), |v| v.to_string());
        notes.push(format!(
            "packages {lp} vs {rp}: difference is packages holding only parameter consumption, not graded"
        ));
    } else {
        signals.push(eval_signal(
            "packages",
            l.source_package_count.predicted,
            r.source_package_count.predicted,
            true,
            worst([
                l.source_package_count.certainty,
                r.source_package_count.certainty,
            ]),
        ));
    }
    signals.push(eval_signal(
        "behavior edges",
        l.behavioral_boundary_edges.predicted,
        r.behavioral_boundary_edges.predicted,
        true,
        worst([
            l.behavioral_boundary_edges.certainty,
            r.behavioral_boundary_edges.certainty,
        ]),
    ));
    signals.push(eval_signal(
        "disconnected pairs",
        l.disconnected_behavior_pairs.predicted,
        r.disconnected_behavior_pairs.predicted,
        true,
        worst([
            l.disconnected_behavior_pairs.certainty,
            r.disconnected_behavior_pairs.certainty,
        ]),
    ));
    combine_signals(ArchitecturalReviewDimension::Locality, signals, notes)
}

pub(super) fn surface_dimension(
    left: &ScenarioImpactAnalysis,
    right: &ScenarioImpactAnalysis,
) -> ScenarioDimensionComparison {
    let describe = |item: &ScenarioImpactAnalysis| -> String {
        if item.impact.surface.package_public_contract_relocated {
            format!(
                "package-public contract relocates {} \u{2192} {}",
                item.impact.surface.public_exposure_removed.join(", "),
                item.impact.surface.public_exposure_added.join(", ")
            )
        } else {
            format!(
                "package-public contract stays in {}",
                item.baseline.semantic_center
            )
        }
    };
    let mut row = eval_signal(
        "public contract relocations",
        Some(i64::from(
            left.impact.surface.package_public_contract_relocated,
        )),
        Some(i64::from(
            right.impact.surface.package_public_contract_relocated,
        )),
        true,
        ImpactCertainty::Certain,
    );
    row.evidence = None;
    let notes = if row.relation == ScenarioDimensionRelation::Equivalent {
        Vec::new()
    } else {
        vec![describe(left), describe(right)]
    };
    combine_signals(ArchitecturalReviewDimension::Surface, vec![row], notes)
}

pub(super) fn behavior_dimension(
    left: &ScenarioImpactAnalysis,
    right: &ScenarioImpactAnalysis,
) -> ScenarioDimensionComparison {
    let l = governing_packages(left);
    let r = governing_packages(right);
    let unplaced = left.impact.behavior.governing_behavior_unplaced > 0
        || right.impact.behavior.governing_behavior_unplaced > 0;
    let certainty = if unplaced {
        ImpactCertainty::Unknown
    } else {
        worst([
            left.impact.behavior.certainty,
            right.impact.behavior.certainty,
        ])
    };
    let row = eval_signal(
        "governing behavior packages",
        l.as_ref().map(|v| v.len() as i64),
        r.as_ref().map(|v| v.len() as i64),
        true,
        certainty,
    );
    let notes = match (&l, &r) {
        (Some(lv), Some(rv))
            if row.relation == ScenarioDimensionRelation::Equivalent && lv != rv =>
        {
            vec![format!(
                "governing behavior in {} vs {}",
                lv.join(", "),
                rv.join(", ")
            )]
        }
        _ => Vec::new(),
    };
    combine_signals(ArchitecturalReviewDimension::Behavior, vec![row], notes)
}

pub(super) fn representation_dimension(
    left: &ScenarioImpactAnalysis,
    right: &ScenarioImpactAnalysis,
) -> ScenarioDimensionComparison {
    let l = &left.impact.representation;
    let r = &right.impact.representation;
    let certainty = worst([l.certainty, r.certainty]);
    combine_signals(
        ArchitecturalReviewDimension::Representation,
        vec![
            eval_signal(
                "representation boundaries made explicit",
                Some(l.representation_boundaries_added.len() as i64),
                Some(r.representation_boundaries_added.len() as i64),
                false,
                certainty,
            ),
            eval_signal(
                "representation boundaries removed",
                Some(l.representation_boundaries_removed.len() as i64),
                Some(r.representation_boundaries_removed.len() as i64),
                true,
                certainty,
            ),
            eval_signal(
                "persistence representations preserved",
                Some(l.persistence_representations_preserved.len() as i64),
                Some(r.persistence_representations_preserved.len() as i64),
                false,
                certainty,
            ),
        ],
        Vec::new(),
    )
}

pub(super) fn implementation_dimension(
    left: &ScenarioImpactAnalysis,
    right: &ScenarioImpactAnalysis,
) -> ScenarioDimensionComparison {
    let l = &left.impact.implementation;
    let r = &right.impact.implementation;
    let mut l_reloc = l.relocated_implementation_responsibility.clone();
    l_reloc.sort();
    let mut r_reloc = r.relocated_implementation_responsibility.clone();
    r_reloc.sort();
    let same = l_reloc == r_reloc
        && l.parallel_implementation_preserved == r.parallel_implementation_preserved;
    let describe = |item: &ScenarioImpactAnalysis| -> String {
        let impl_impact = &item.impact.implementation;
        if !impl_impact
            .relocated_implementation_responsibility
            .is_empty()
        {
            format!(
                "implementation responsibility relocates from {}",
                impl_impact
                    .relocated_implementation_responsibility
                    .join(", ")
            )
        } else if impl_impact.parallel_implementation_preserved {
            "parallel implementations preserved".to_string()
        } else {
            "implementation centers unchanged".to_string()
        }
    };
    ScenarioDimensionComparison {
        certainty: ImpactCertainty::Certain,
        dimension: ArchitecturalReviewDimension::Implementation,
        evidence: if same {
            Vec::new()
        } else {
            vec![describe(left), describe(right)]
        },
        relation: if same {
            ScenarioDimensionRelation::Equivalent
        } else {
            ScenarioDimensionRelation::Tradeoff
        },
    }
}

pub(super) fn evolution_dimension(
    left: &ScenarioImpactAnalysis,
    right: &ScenarioImpactAnalysis,
) -> ScenarioDimensionComparison {
    let l = &left.impact.evolution;
    let r = &right.impact.evolution;
    combine_signals(
        ArchitecturalReviewDimension::Evolution,
        vec![
            eval_signal(
                "historical alignment",
                alignment_rank(l.historical_evidence_alignment),
                alignment_rank(r.historical_evidence_alignment),
                false,
                ImpactCertainty::Conditional,
            ),
            eval_signal(
                "coupled pairs co-located",
                Some(l.coupling_relationships_co_located as i64),
                Some(r.coupling_relationships_co_located as i64),
                false,
                ImpactCertainty::Conditional,
            ),
            eval_signal(
                "coupled pairs still cross-boundary",
                Some(l.coupling_relationships_still_cross_boundary as i64),
                Some(r.coupling_relationships_still_cross_boundary as i64),
                true,
                ImpactCertainty::Conditional,
            ),
        ],
        Vec::new(),
    )
}

pub(super) fn intent_dimension(
    left: &ScenarioImpactAnalysis,
    right: &ScenarioImpactAnalysis,
) -> ScenarioDimensionComparison {
    let l_intent = intent_of(left);
    let r_intent = intent_of(right);
    let mut row = eval_signal(
        "intent compatibility",
        Some(intent_rank(l_intent)),
        Some(intent_rank(r_intent)),
        false,
        ImpactCertainty::Certain,
    );
    row.evidence = None;
    let notes = if row.relation == ScenarioDimensionRelation::Equivalent {
        Vec::new()
    } else {
        let l_viol = if left.impact.intent.anchors_violated.is_empty() {
            String::new()
        } else {
            format!(
                " (violates {})",
                left.impact.intent.anchors_violated.join(", ")
            )
        };
        let r_viol = if right.impact.intent.anchors_violated.is_empty() {
            String::new()
        } else {
            format!(
                " (violates {})",
                right.impact.intent.anchors_violated.join(", ")
            )
        };
        vec![format!(
            "{}{l_viol} vs {}{r_viol}",
            l_intent.as_str(),
            r_intent.as_str()
        )]
    };
    combine_signals(ArchitecturalReviewDimension::Intent, vec![row], notes)
}

pub(super) fn compare_uncertainty_dimension(
    left: &ScenarioImpactAnalysis,
    right: &ScenarioImpactAnalysis,
) -> ScenarioDimensionComparison {
    let kinds_of = |item: &ScenarioImpactAnalysis| -> Vec<&'static str> {
        let mut set: Vec<&'static str> =
            item.uncertainties.iter().map(|r| r.kind.as_str()).collect();
        set.sort();
        set.dedup();
        set
    };
    let l = kinds_of(left);
    let r = kinds_of(right);
    let same = l == r;
    let fmt = |v: &[&str]| {
        if v.is_empty() {
            "none".to_string()
        } else {
            v.join(", ")
        }
    };
    ScenarioDimensionComparison {
        certainty: if same {
            ImpactCertainty::Certain
        } else {
            ImpactCertainty::Unknown
        },
        dimension: ArchitecturalReviewDimension::Uncertainty,
        evidence: if same {
            Vec::new()
        } else {
            vec![format!("{} vs {}", fmt(&l), fmt(&r))]
        },
        relation: if same {
            ScenarioDimensionRelation::Equivalent
        } else {
            ScenarioDimensionRelation::Unknown
        },
    }
}
