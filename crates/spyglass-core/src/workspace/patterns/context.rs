use std::collections::{BTreeMap, BTreeSet};

use indexmap::IndexMap;
use rustc_hash::{FxHashMap, FxHashSet};

use crate::concepts::recentering::{
    ArchitecturalReviewDisposition, ArchitecturalReviewUncertaintyKind, RecenteringScenarioKind,
    ScenarioImpactUncertaintyKind,
};
use crate::evolution::coupling::CouplingScope;
use crate::ordering::sorted_unique;
use crate::workspace::concepts::{
    WorkspaceConceptCoverage, WorkspaceConceptIntelligence, WorkspaceConceptPlacement,
};
use crate::workspace::graph::WorkspaceGraphAnalysis;
use crate::workspace::ingest::{
    WorkspaceArchitecturalReview, WorkspaceRecenteringFinding, WorkspaceRecenteringScenario,
    WorkspaceReport, WorkspaceScenarioImpact,
};
use crate::workspace::{edge_id, pair_id};

use super::reviews::review_gravity_center;
use super::types::{
    WorkspacePatternCoverage, WorkspacePatternEvidence, WorkspacePatternEvidenceSource,
    WorkspacePatternEvidenceStrength, WorkspacePatternSupport, WorkspacePatternsPolicy,
    WorkspaceReviewContext,
};

pub(super) fn ev(
    source: WorkspacePatternEvidenceSource,
    kind: &str,
    entities: Vec<String>,
    value: Option<serde_json::Value>,
) -> WorkspacePatternEvidence {
    WorkspacePatternEvidence {
        entities,
        kind: kind.to_owned(),
        source,
        value,
    }
}

#[derive(Default)]
pub(super) struct PairCouplings {
    pub(super) concepts: BTreeSet<String>,
    pub(super) ids: BTreeMap<String, usize>,
    pub(super) with_path: BTreeSet<String>,
}

#[derive(Clone)]
pub(super) struct ConversionPair {
    pub(super) bidirectional: bool,
    pub(super) converter_packages: Vec<String>,
    pub(super) id: String,
    pub(super) left: String,
    pub(super) left_package: String,
    pub(super) right: String,
    pub(super) right_package: String,
}

#[derive(Clone)]
pub(super) struct ReviewFact {
    pub(super) concept_id: String,
    pub(super) declared: String,
    pub(super) disposition: ArchitecturalReviewDisposition,
    pub(super) dominated_baseline: bool,
    pub(super) dominating_kinds: Vec<RecenteringScenarioKind>,
    pub(super) gravity_center: Option<String>,
    pub(super) impact_uncertainties: Vec<ScenarioImpactUncertaintyKind>,
    pub(super) unmeasured_edges: Vec<String>,
    pub(super) unresolved: Vec<ArchitecturalReviewUncertaintyKind>,
}

pub(super) struct ReviewIndex {
    pub(super) by_concept: FxHashMap<String, ReviewFact>,
    pub(super) facts: Vec<ReviewFact>,
}

pub(super) struct Context<'a> {
    pub(super) analyzed: FxHashSet<&'a str>,
    pub(super) authoritative: Vec<&'a WorkspaceConceptPlacement>,
    pub(super) concepts: &'a WorkspaceConceptIntelligence,
    pub(super) policy: &'a WorkspacePatternsPolicy,
    pub(super) conversions: IndexMap<String, Vec<ConversionPair>>,
    pub(super) couplings: BTreeMap<String, PairCouplings>,
    pub(super) edges: FxHashSet<(&'a str, &'a str)>,
    pub(super) graph: &'a WorkspaceGraphAnalysis,
    pub(super) layers: FxHashMap<&'a str, usize>,
    pub(super) placements: FxHashMap<&'a str, &'a WorkspaceConceptPlacement>,
    pub(super) reviews: ReviewIndex,
    pub(super) seams: FxHashSet<&'a str>,
    pub(super) workspace: &'a WorkspaceReport,
}

impl<'a> Context<'a> {
    pub(super) fn coverage_of<'b>(
        &self,
        packages: impl IntoIterator<Item = &'b str>,
    ) -> WorkspacePatternCoverage {
        for pkg in packages {
            if !self.analyzed.contains(pkg) {
                return WorkspacePatternCoverage::Partial;
            }
        }
        WorkspacePatternCoverage::Complete
    }

    pub(super) fn strength_of(
        &self,
        count: usize,
        minimum: usize,
        support: &WorkspacePatternSupport,
        coverage: WorkspacePatternCoverage,
    ) -> WorkspacePatternEvidenceStrength {
        let sources: FxHashSet<WorkspacePatternEvidenceSource> =
            support.observations.iter().map(|o| o.source).collect();
        let strong = count >= minimum.saturating_mul(self.policy.support_strong_multiplier);
        if strong && sources.len() >= 2 && coverage == WorkspacePatternCoverage::Complete {
            WorkspacePatternEvidenceStrength::Strong
        } else if (count >= minimum && sources.len() >= 2) || strong {
            WorkspacePatternEvidenceStrength::Moderate
        } else {
            WorkspacePatternEvidenceStrength::Limited
        }
    }

    pub(super) fn layer_of(&self, pkg: &str) -> Option<usize> {
        self.layers.get(pkg).copied()
    }

    pub(super) fn direct_edge(&self, a: &str, b: &str) -> Option<String> {
        if self.edges.contains(&(a, b)) {
            return Some(edge_id(a, b));
        }
        if self.edges.contains(&(b, a)) {
            return Some(edge_id(b, a));
        }
        None
    }

    pub(super) fn pair_couplings(&self, a: &str, b: &str) -> Option<&PairCouplings> {
        self.couplings.get(&pair_id(a, b))
    }
}

pub(super) fn support_of(
    concepts: impl IntoIterator<Item = String>,
    packages: impl IntoIterator<Item = String>,
    boundaries: impl IntoIterator<Item = String>,
    observations: Vec<WorkspacePatternEvidence>,
) -> WorkspacePatternSupport {
    let concepts = sorted_unique(concepts);
    let boundaries = sorted_unique(boundaries);
    let packages = sorted_unique(packages);
    WorkspacePatternSupport {
        boundary_count: boundaries.len(),
        concept_count: concepts.len(),
        boundaries,
        concepts,
        observations,
        packages,
    }
}

fn index_reviews(workspace: &WorkspaceReport) -> ReviewIndex {
    let rec = &workspace.architecture.recentering;
    let finding_by_id: FxHashMap<&str, &WorkspaceRecenteringFinding> =
        rec.findings.iter().map(|f| (f.id.as_str(), f)).collect();
    let scenario_by_id: FxHashMap<&str, &WorkspaceRecenteringScenario> =
        rec.scenarios.iter().map(|s| (s.id.as_str(), s)).collect();
    let impact_by_scenario: FxHashMap<&str, &WorkspaceScenarioImpact> = rec
        .impacts
        .iter()
        .map(|i| (i.scenario_id.as_str(), i))
        .collect();

    let mut reviews_sorted: Vec<&WorkspaceArchitecturalReview> = rec.reviews.iter().collect();
    reviews_sorted.sort_by(|a, b| a.concept_id.cmp(&b.concept_id));

    let mut facts = Vec::with_capacity(reviews_sorted.len());
    let mut by_concept = FxHashMap::default();
    for review in reviews_sorted {
        let finding = finding_by_id.get(review.finding_id.as_str()).copied();
        let declared = finding
            .map(|f| f.concept.package.clone())
            .unwrap_or_default();
        let gravity_center = finding.and_then(review_gravity_center);
        let mut dominating_kinds: Vec<RecenteringScenarioKind> = review
            .dominated
            .iter()
            .filter(|d| d.scenario_id == review.baseline_scenario_id)
            .filter_map(|d| scenario_by_id.get(d.dominated_by.as_str()).map(|s| s.kind))
            .collect();
        dominating_kinds.sort_by_key(|k| k.as_str());
        dominating_kinds.dedup();
        let dominated_baseline = !dominating_kinds.is_empty();

        let partial_impacts: Vec<&WorkspaceScenarioImpact> = review
            .unresolved
            .iter()
            .filter(|u| u.kind == ArchitecturalReviewUncertaintyKind::PartialSimulation)
            .flat_map(|u| u.scenario_ids.iter())
            .filter_map(|sid| impact_by_scenario.get(sid.as_str()).copied())
            .collect();

        let mut impact_uncertainties: Vec<ScenarioImpactUncertaintyKind> = partial_impacts
            .iter()
            .flat_map(|i| i.uncertainties.iter().copied())
            .collect();
        impact_uncertainties.sort_by_key(|k| k.as_str());
        impact_uncertainties.dedup();

        let unmeasured_edges = sorted_unique(
            partial_impacts
                .iter()
                .flat_map(|i| i.unmeasured_edges.iter().cloned()),
        );

        let mut unresolved: Vec<ArchitecturalReviewUncertaintyKind> =
            review.unresolved.iter().map(|u| u.kind).collect();
        unresolved.sort_by_key(|k| k.as_str());
        unresolved.dedup();

        let fact = ReviewFact {
            concept_id: review.concept_id.clone(),
            declared,
            disposition: review.disposition,
            dominated_baseline,
            dominating_kinds,
            gravity_center,
            impact_uncertainties,
            unmeasured_edges,
            unresolved,
        };
        by_concept.insert(fact.concept_id.clone(), fact.clone());
        facts.push(fact);
    }
    ReviewIndex { by_concept, facts }
}

pub(super) fn review_context_of(facts: &[&ReviewFact]) -> Option<WorkspaceReviewContext> {
    if facts.is_empty() {
        return None;
    }
    let mut dispositions = BTreeMap::new();
    let mut dominating_kinds = BTreeMap::new();
    for f in facts {
        *dispositions
            .entry(f.disposition.as_str().to_owned())
            .or_insert(0) += 1;
        for kind in &f.dominating_kinds {
            *dominating_kinds
                .entry(kind.as_str().to_owned())
                .or_insert(0) += 1;
        }
    }
    Some(WorkspaceReviewContext {
        credible_alternatives: sorted_unique(
            facts
                .iter()
                .filter(|f| f.disposition == ArchitecturalReviewDisposition::CredibleAlternative)
                .map(|f| f.concept_id.clone()),
        ),
        dispositions,
        dominated_baselines: sorted_unique(
            facts
                .iter()
                .filter(|f| f.dominated_baseline)
                .map(|f| f.concept_id.clone()),
        ),
        dominating_kinds,
        preserved: sorted_unique(
            facts
                .iter()
                .filter(|f| {
                    matches!(
                        f.disposition,
                        ArchitecturalReviewDisposition::PreserveCurrent
                            | ArchitecturalReviewDisposition::MultipleTradeoffs
                    )
                })
                .map(|f| f.concept_id.clone()),
        ),
        reviewed: facts.len(),
    })
}

pub(super) fn reviews_for(
    context: &Context<'_>,
    concept_ids: impl IntoIterator<Item = String>,
    predicate: impl Fn(&ReviewFact) -> bool,
) -> Option<WorkspaceReviewContext> {
    let ids = sorted_unique(concept_ids);
    let facts: Vec<&ReviewFact> = ids
        .iter()
        .filter_map(|id| context.reviews.by_concept.get(id))
        .filter(|fact| predicate(fact))
        .collect();
    review_context_of(&facts)
}

pub(super) fn build_context<'a>(
    workspace: &'a WorkspaceReport,
    graph: &'a WorkspaceGraphAnalysis,
    concepts: &'a WorkspaceConceptIntelligence,
    policy: &'a WorkspacePatternsPolicy,
) -> Context<'a> {
    let placements: FxHashMap<&'a str, &'a WorkspaceConceptPlacement> = concepts
        .concepts
        .iter()
        .map(|p| (p.concept.id.as_str(), p))
        .collect();
    let authoritative: Vec<&'a WorkspaceConceptPlacement> = concepts
        .concepts
        .iter()
        .filter(|p| p.coverage == WorkspaceConceptCoverage::Authoritative)
        .collect();

    let mut couplings: BTreeMap<String, PairCouplings> = BTreeMap::new();
    for placement in &authoritative {
        if let Some(evo) = &placement.evolution {
            for coupling in &evo.strong_member_couplings {
                if coupling.scope != CouplingScope::CrossPackage {
                    continue;
                }
                let key = pair_id(&coupling.left_package, &coupling.right_package);
                let entry = couplings.entry(key).or_default();
                entry
                    .ids
                    .insert(coupling.id.clone(), coupling.co_change_commits);
                entry.concepts.insert(placement.concept.id.clone());
                if coupling.dependency_path.forward.is_some()
                    || coupling.dependency_path.reverse.is_some()
                {
                    entry.with_path.insert(coupling.id.clone());
                }
            }
        }
    }

    let converters: FxHashMap<&str, &[String]> = concepts
        .relationships
        .pairs
        .iter()
        .map(|p| (p.pair.as_str(), p.converter_packages.as_slice()))
        .collect();
    let mut conversions: IndexMap<String, Vec<ConversionPair>> = IndexMap::new();
    for overlap in &workspace.concepts.overlaps {
        if !overlap.cross_package || overlap.conversions.is_empty() {
            continue;
        }
        let key = pair_id(&overlap.left.package, &overlap.right.package);
        conversions.entry(key).or_default().push(ConversionPair {
            bidirectional: overlap.bidirectional_conversion,
            converter_packages: converters
                .get(overlap.id.as_str())
                .map_or_else(Vec::new, |s| s.to_vec()),
            id: overlap.id.clone(),
            left: overlap.left.id.clone(),
            left_package: overlap.left.package.clone(),
            right: overlap.right.id.clone(),
            right_package: overlap.right.package.clone(),
        });
    }
    for list in conversions.values_mut() {
        list.sort_by(|a, b| a.id.cmp(&b.id));
    }

    Context {
        analyzed: workspace
            .packages
            .packages
            .iter()
            .filter(|p| p.analyzed)
            .map(|p| p.id.as_str())
            .collect(),
        authoritative,
        concepts,
        policy,
        conversions,
        couplings,
        edges: graph
            .edges
            .iter()
            .map(|e| (e.from.as_str(), e.to.as_str()))
            .collect(),
        graph,
        layers: graph
            .packages
            .iter()
            .map(|p| (p.package.as_str(), p.layer))
            .collect(),
        placements,
        reviews: index_reviews(workspace),
        seams: graph.seams.iter().map(|s| s.id.as_str()).collect(),
        workspace,
    }
}

pub(super) fn conversion_sides(
    pairs: &[ConversionPair],
    a: &str,
    b: &str,
) -> (Vec<String>, Vec<String>) {
    let side_a = sorted_unique(pairs.iter().map(|p| {
        if p.left_package == a {
            p.left.clone()
        } else {
            p.right.clone()
        }
    }));
    let side_b = sorted_unique(pairs.iter().map(|p| {
        if p.left_package == b {
            p.left.clone()
        } else {
            p.right.clone()
        }
    }));
    (side_a, side_b)
}

pub(super) fn two_sided(pairs: &[ConversionPair], a: &str, b: &str) -> bool {
    let (sa, sb) = conversion_sides(pairs, a, b);
    sa.len() >= 2 && sb.len() >= 2
}
