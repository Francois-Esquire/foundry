use std::collections::BTreeMap;

use rustc_hash::{FxHashMap, FxHashSet};

use crate::concepts::recentering::{DominatedScenario, RecenteringScenarioKind};
use crate::ordering::sorted_unique;
use crate::workspace::concepts::{
    WorkspaceBoundaryConceptLoad, WorkspaceConceptDependencyPath, WorkspaceConceptDirection,
    WorkspaceConceptIntelligence, WorkspaceConceptPairTopology, WorkspaceConceptPlacement,
    WorkspacePackageConceptRoleSummary,
};
use crate::workspace::edge_id;
use crate::workspace::graph::{
    WorkspaceGraphAnalysis, WorkspacePackageGraphAnalysis, WorkspacePackageGraphEdge,
};
use crate::workspace::ingest::{
    WorkspaceArchitecturalReview, WorkspaceBoundary, WorkspaceConcept, WorkspaceConceptOverlap,
    WorkspacePackage, WorkspaceRecenteringFinding, WorkspaceRecenteringScenario, WorkspaceReport,
    WorkspaceScenarioImpact,
};
use crate::workspace::intelligence::WorkspaceIntelligence;
use crate::workspace::patterns::{
    WorkspaceArchitecturalPatterns, WorkspaceBoundaryPattern, WorkspacePackagePairPattern,
    WorkspacePackageRoleProfile, WorkspacePatternEvidence, WorkspacePatternEvidenceSource,
    review_gravity_center,
};

use super::types::{
    ConceptDirectionProjection, ConceptDirectionRole, ProjectionCoverage, ProjectionEntityKind,
    ProjectionEvidenceRef, ProjectionEvidenceSource, ReviewDominatedEntry, ReviewUnresolvedEntry,
    StaticDependencyDirection, WorkspaceLimitationProjection, WorkspacePatternFamily,
    WorkspacePatternIndexEntry, WorkspaceProjectionIndex, WorkspaceProjectionScope,
    WorkspaceQueryEntity, WorkspaceReviewProjection,
};

pub struct WorkspaceProjectionContext<'a> {
    pub workspace: &'a WorkspaceReport,
    pub graph: &'a WorkspaceGraphAnalysis,
    pub concepts: &'a WorkspaceConceptIntelligence,
    pub patterns: &'a WorkspaceArchitecturalPatterns,
    pub policy_version: u32,
    pub index: WorkspaceProjectionIndex,
    pub(super) boundary_by_id: FxHashMap<&'a str, &'a WorkspaceBoundary>,
    pub(super) boundary_pattern_by_id: FxHashMap<&'a str, &'a WorkspaceBoundaryPattern>,
    pub(super) concept_by_id: FxHashMap<&'a str, &'a WorkspaceConcept>,
    pub(super) edge_by_id: FxHashMap<&'a str, &'a WorkspacePackageGraphEdge>,
    pub(super) finding_by_id: FxHashMap<&'a str, &'a WorkspaceRecenteringFinding>,
    pub(super) graph_node_by_id: FxHashMap<&'a str, &'a WorkspacePackageGraphAnalysis>,
    pub(super) impact_by_scenario: FxHashMap<&'a str, &'a WorkspaceScenarioImpact>,
    pub(super) load_by_boundary: FxHashMap<&'a str, &'a WorkspaceBoundaryConceptLoad>,
    pub(super) overlap_by_id: FxHashMap<&'a str, &'a WorkspaceConceptOverlap>,
    pub(super) package_by_id: FxHashMap<&'a str, &'a WorkspacePackage>,
    pub(super) pair_pattern_by_id: FxHashMap<&'a str, &'a WorkspacePackagePairPattern>,
    pub(super) pair_topology_by_id: FxHashMap<&'a str, &'a WorkspaceConceptPairTopology>,
    pub(super) pattern_idx_by_id: FxHashMap<String, usize>,
    pub(super) placement_by_id: FxHashMap<&'a str, &'a WorkspaceConceptPlacement>,
    pub(super) profile_by_id: FxHashMap<&'a str, &'a WorkspacePackageRoleProfile>,
    pub(super) review_by_concept: FxHashMap<&'a str, &'a WorkspaceArchitecturalReview>,
    pub(super) role_summary_by_id: FxHashMap<&'a str, &'a WorkspacePackageConceptRoleSummary>,
    pub(super) scenario_by_id: FxHashMap<&'a str, &'a WorkspaceRecenteringScenario>,
    pub(super) scenarios_by_finding: FxHashMap<&'a str, Vec<&'a WorkspaceRecenteringScenario>>,
    pub(super) seam_ids: FxHashSet<&'a str>,
}

pub(super) fn short_id(id: &str) -> &str {
    if let Some(rest) = id.strip_prefix('@')
        && let Some((scope, tail)) = rest.split_once('/')
        && !scope.is_empty()
    {
        return tail;
    }
    id
}

pub(super) fn ratio(count: usize, total: usize) -> Option<f64> {
    if total > 0 {
        Some(count as f64 / total as f64)
    } else {
        None
    }
}

fn pattern_entries(patterns: &WorkspaceArchitecturalPatterns) -> Vec<WorkspacePatternIndexEntry> {
    let mut entries = Vec::new();
    for profile in &patterns.packages {
        for role in &profile.roles {
            let source_id = format!("{}:{}", role.kind.as_str(), profile.package);
            let mut pkgs = vec![profile.package.clone()];
            pkgs.extend(role.source_packages.iter().cloned());
            entries.push(WorkspacePatternIndexEntry {
                boundaries: role.support.boundaries.clone(),
                concept_count: role.support.concept_count,
                concepts: role.support.concepts.clone(),
                coverage: role.coverage,
                family: WorkspacePatternFamily::PackageRole,
                id: format!("role:{source_id}"),
                kinds: vec![role.kind.as_str().to_owned()],
                packages: sorted_unique(pkgs),
                source_id,
                strength: role.strength,
            });
        }
    }
    for pair in &patterns.package_pairs {
        if pair.patterns.is_empty() {
            continue;
        }
        entries.push(WorkspacePatternIndexEntry {
            boundaries: pair.support.boundaries.clone(),
            concept_count: pair.concept_count,
            concepts: pair.support.concepts.clone(),
            coverage: pair.coverage,
            family: WorkspacePatternFamily::PackagePair,
            id: format!("pair:{}", pair.id),
            kinds: pair
                .patterns
                .iter()
                .map(|p| p.as_str().to_owned())
                .collect(),
            packages: sorted_unique([pair.from.clone(), pair.to.clone()]),
            source_id: pair.id.clone(),
            strength: pair.strength,
        });
    }
    for boundary in &patterns.boundaries {
        if boundary.kinds.is_empty() {
            continue;
        }
        entries.push(WorkspacePatternIndexEntry {
            boundaries: vec![boundary.boundary_id.clone()],
            concept_count: boundary.concept_load,
            concepts: boundary.support.concepts.clone(),
            coverage: boundary.coverage,
            family: WorkspacePatternFamily::Boundary,
            id: format!("boundary:{}", boundary.boundary_id),
            kinds: boundary
                .kinds
                .iter()
                .map(|k| k.as_str().to_owned())
                .collect(),
            packages: sorted_unique([boundary.from.clone(), boundary.to.clone()]),
            source_id: boundary.boundary_id.clone(),
            strength: boundary.strength,
        });
    }
    for pattern in &patterns.concept_patterns {
        entries.push(WorkspacePatternIndexEntry {
            boundaries: pattern.support.boundaries.clone(),
            concept_count: pattern.support.concept_count,
            concepts: pattern.concepts.clone(),
            coverage: pattern.coverage,
            family: WorkspacePatternFamily::Concept,
            id: format!("concept:{}", pattern.id),
            kinds: vec![pattern.kind.as_str().to_owned()],
            packages: pattern.packages.clone(),
            source_id: pattern.id.clone(),
            strength: pattern.strength,
        });
    }
    for pattern in &patterns.evolutionary_patterns {
        entries.push(WorkspacePatternIndexEntry {
            boundaries: pattern.boundaries.clone(),
            concept_count: pattern.concepts.len(),
            concepts: pattern.concepts.clone(),
            coverage: pattern.coverage,
            family: WorkspacePatternFamily::Evolutionary,
            id: format!("evolutionary:{}", pattern.id),
            kinds: pattern
                .kinds
                .iter()
                .map(|k| k.as_str().to_owned())
                .collect(),
            packages: pattern.packages.clone(),
            source_id: pattern.id.clone(),
            strength: pattern.strength,
        });
    }
    entries.sort_by(|a, b| a.id.cmp(&b.id));
    entries
}

fn entities_of(
    workspace: &WorkspaceReport,
    concept_by_id: &FxHashMap<&str, &WorkspaceConcept>,
    patterns: &[WorkspacePatternIndexEntry],
) -> Vec<WorkspaceQueryEntity> {
    let mut entities = Vec::new();
    for pkg in &workspace.packages.packages {
        let alias = short_id(&pkg.id);
        entities.push(WorkspaceQueryEntity {
            aliases: (alias != pkg.id).then(|| vec![alias.to_owned()]),
            id: pkg.id.clone(),
            kind: ProjectionEntityKind::Package,
            name: pkg.name.clone(),
            package: None,
        });
    }
    for concept in &workspace.concepts.concepts {
        entities.push(WorkspaceQueryEntity {
            aliases: Some(vec![format!(
                "{}:{}",
                short_id(&concept.package),
                concept.name
            )]),
            id: concept.id.clone(),
            kind: ProjectionEntityKind::Concept,
            name: concept.name.clone(),
            package: Some(concept.package.clone()),
        });
    }
    for boundary in &workspace.boundaries.boundaries {
        entities.push(WorkspaceQueryEntity {
            aliases: Some(sorted_unique([
                edge_id(short_id(&boundary.from), short_id(&boundary.to)),
                format!("{}->{}", boundary.from, boundary.to),
                format!("{}->{}", short_id(&boundary.from), short_id(&boundary.to)),
            ])),
            id: boundary.id.clone(),
            kind: ProjectionEntityKind::Boundary,
            name: boundary.id.clone(),
            package: None,
        });
    }
    for pattern in patterns {
        entities.push(WorkspaceQueryEntity {
            aliases: None,
            id: pattern.id.clone(),
            kind: ProjectionEntityKind::Pattern,
            name: pattern.source_id.clone(),
            package: None,
        });
    }
    for review in &workspace.architecture.recentering.reviews {
        let concept = concept_by_id.get(review.concept_id.as_str()).copied();
        entities.push(WorkspaceQueryEntity {
            aliases: Some(vec![review.concept_id.clone()]),
            id: review.finding_id.clone(),
            kind: ProjectionEntityKind::Review,
            name: concept
                .map(|c| c.name.clone())
                .unwrap_or_else(|| review.concept_id.clone()),
            package: concept.map(|c| c.package.clone()),
        });
    }
    entities.sort_by(|a, b| {
        a.kind
            .as_str()
            .cmp(b.kind.as_str())
            .then_with(|| a.id.cmp(&b.id))
    });
    entities
}

fn build_index(
    workspace: &WorkspaceReport,
    concept_by_id: &FxHashMap<&str, &WorkspaceConcept>,
    patterns: Vec<WorkspacePatternIndexEntry>,
) -> WorkspaceProjectionIndex {
    let mut patterns_by_package: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut patterns_by_concept: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut patterns_by_boundary: BTreeMap<String, Vec<String>> = BTreeMap::new();

    for p in &patterns {
        for pkg in &p.packages {
            patterns_by_package
                .entry(pkg.clone())
                .or_default()
                .push(p.id.clone());
        }
        for c in &p.concepts {
            patterns_by_concept
                .entry(c.clone())
                .or_default()
                .push(p.id.clone());
        }
        for b in &p.boundaries {
            patterns_by_boundary
                .entry(b.clone())
                .or_default()
                .push(p.id.clone());
        }
    }
    for list in patterns_by_package.values_mut() {
        *list = sorted_unique(list.drain(..));
    }
    for list in patterns_by_concept.values_mut() {
        *list = sorted_unique(list.drain(..));
    }
    for list in patterns_by_boundary.values_mut() {
        *list = sorted_unique(list.drain(..));
    }

    let mut boundaries_by_package: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for b in &workspace.boundaries.boundaries {
        boundaries_by_package
            .entry(b.from.clone())
            .or_default()
            .push(b.id.clone());
        boundaries_by_package
            .entry(b.to.clone())
            .or_default()
            .push(b.id.clone());
    }
    for list in boundaries_by_package.values_mut() {
        *list = sorted_unique(list.drain(..));
    }

    let mut gravity_center_by_finding = BTreeMap::new();
    let mut sorted_findings: Vec<&WorkspaceRecenteringFinding> =
        workspace.architecture.recentering.findings.iter().collect();
    sorted_findings.sort_by(|a, b| a.id.cmp(&b.id));
    for finding in sorted_findings {
        if let Some(center) = review_gravity_center(finding) {
            gravity_center_by_finding.insert(finding.id.clone(), center);
        }
    }

    let entities = entities_of(workspace, concept_by_id, &patterns);
    WorkspaceProjectionIndex {
        boundaries_by_package,
        concepts_by_package: workspace.concepts.by_package.clone(),
        entities,
        gravity_center_by_finding,
        patterns,
        patterns_by_boundary,
        patterns_by_concept,
        patterns_by_package,
    }
}

fn build_load_by_boundary<'a>(
    concepts: &'a WorkspaceConceptIntelligence,
) -> FxHashMap<&'a str, &'a WorkspaceBoundaryConceptLoad> {
    let mut map: FxHashMap<&'a str, &'a WorkspaceBoundaryConceptLoad> = FxHashMap::default();
    for load in concepts.boundaries.iter().chain(concepts.seams.iter()) {
        map.insert(load.boundary_id.as_str(), load);
    }
    map
}

fn build_scenarios_by_finding<'a>(
    scenarios: &'a [WorkspaceRecenteringScenario],
) -> FxHashMap<&'a str, Vec<&'a WorkspaceRecenteringScenario>> {
    let mut map: FxHashMap<&'a str, Vec<&'a WorkspaceRecenteringScenario>> = FxHashMap::default();
    for scenario in scenarios {
        map.entry(scenario.finding_id.as_str())
            .or_default()
            .push(scenario);
    }
    map
}

#[must_use]
pub fn create_projection_context<'a>(
    workspace: &'a WorkspaceReport,
    intelligence: &'a WorkspaceIntelligence,
) -> WorkspaceProjectionContext<'a> {
    let concept_by_id: FxHashMap<&'a str, &'a WorkspaceConcept> = workspace
        .concepts
        .concepts
        .iter()
        .map(|c| (c.id.as_str(), c))
        .collect();
    let entries = pattern_entries(&intelligence.patterns);
    let pattern_idx_by_id: FxHashMap<String, usize> = entries
        .iter()
        .enumerate()
        .map(|(idx, p)| (p.id.clone(), idx))
        .collect();
    let index = build_index(workspace, &concept_by_id, entries);
    let rec = &workspace.architecture.recentering;

    WorkspaceProjectionContext {
        workspace,
        graph: &intelligence.graph,
        concepts: &intelligence.concepts,
        patterns: &intelligence.patterns,
        policy_version: intelligence.policy_version,
        index,
        boundary_by_id: workspace
            .boundaries
            .boundaries
            .iter()
            .map(|b| (b.id.as_str(), b))
            .collect(),
        boundary_pattern_by_id: intelligence
            .patterns
            .boundaries
            .iter()
            .map(|b| (b.boundary_id.as_str(), b))
            .collect(),
        concept_by_id,
        edge_by_id: intelligence
            .graph
            .edges
            .iter()
            .map(|e| (e.id.as_str(), e))
            .collect(),
        finding_by_id: rec.findings.iter().map(|f| (f.id.as_str(), f)).collect(),
        graph_node_by_id: intelligence
            .graph
            .packages
            .iter()
            .map(|p| (p.package.as_str(), p))
            .collect(),
        impact_by_scenario: rec
            .impacts
            .iter()
            .map(|i| (i.scenario_id.as_str(), i))
            .collect(),
        load_by_boundary: build_load_by_boundary(&intelligence.concepts),
        overlap_by_id: workspace
            .concepts
            .overlaps
            .iter()
            .map(|o| (o.id.as_str(), o))
            .collect(),
        package_by_id: workspace
            .packages
            .packages
            .iter()
            .map(|p| (p.id.as_str(), p))
            .collect(),
        pair_pattern_by_id: intelligence
            .patterns
            .package_pairs
            .iter()
            .map(|p| (p.id.as_str(), p))
            .collect(),
        pair_topology_by_id: intelligence
            .concepts
            .relationships
            .pairs
            .iter()
            .map(|p| (p.pair.as_str(), p))
            .collect(),
        pattern_idx_by_id,
        placement_by_id: intelligence
            .concepts
            .concepts
            .iter()
            .map(|p| (p.concept.id.as_str(), p))
            .collect(),
        profile_by_id: intelligence
            .patterns
            .packages
            .iter()
            .map(|p| (p.package.as_str(), p))
            .collect(),
        review_by_concept: rec
            .reviews
            .iter()
            .map(|r| (r.concept_id.as_str(), r))
            .collect(),
        role_summary_by_id: intelligence
            .concepts
            .package_roles
            .iter()
            .map(|r| (r.package.as_str(), r))
            .collect(),
        scenario_by_id: rec.scenarios.iter().map(|s| (s.id.as_str(), s)).collect(),
        scenarios_by_finding: build_scenarios_by_finding(&rec.scenarios),
        seam_ids: intelligence
            .graph
            .seams
            .iter()
            .map(|s| s.id.as_str())
            .collect(),
    }
}

pub(super) fn projection_coverage(context: &WorkspaceProjectionContext<'_>) -> ProjectionCoverage {
    let cov = &context.workspace.ingestion.coverage;
    ProjectionCoverage {
        certainty: context.graph.certainty,
        missing_packages: cov.missing_packages.clone(),
        packages_analyzed: cov.packages_analyzed,
        packages_known: cov.population.unwrap_or(cov.packages_known),
    }
}

pub(super) fn project_direction(
    direction: &WorkspaceConceptDirection,
) -> ConceptDirectionProjection {
    let static_dependency_direction = if direction.dependency_path.forward.is_some() {
        StaticDependencyDirection::Forward
    } else if direction.dependency_path.reverse.is_some() {
        StaticDependencyDirection::Reverse
    } else if direction.dependency_path.usage_only {
        StaticDependencyDirection::UsageOnly
    } else {
        StaticDependencyDirection::None
    };
    ConceptDirectionProjection {
        concepts: direction.concepts.clone(),
        count: direction.count,
        dependency_path: WorkspaceConceptDependencyPath {
            forward: direction.dependency_path.forward,
            reverse: direction.dependency_path.reverse,
        },
        from: direction.from.clone(),
        id: direction.id.clone(),
        role: ConceptDirectionRole::from_direction_kind(direction.kind),
        static_dependency_direction,
        to: direction.to.clone(),
    }
}

fn map_evidence_source(source: WorkspacePatternEvidenceSource) -> ProjectionEvidenceSource {
    match source {
        WorkspacePatternEvidenceSource::Anchor
        | WorkspacePatternEvidenceSource::Boundary
        | WorkspacePatternEvidenceSource::Evolution
        | WorkspacePatternEvidenceSource::PackageProfile => ProjectionEvidenceSource::Workspace,
        WorkspacePatternEvidenceSource::V8Review => ProjectionEvidenceSource::V8Review,
        WorkspacePatternEvidenceSource::WorkspaceConcepts => ProjectionEvidenceSource::Concept,
        WorkspacePatternEvidenceSource::WorkspaceGraph => ProjectionEvidenceSource::Graph,
    }
}

pub(super) fn refs_of(observations: &[WorkspacePatternEvidence]) -> Vec<ProjectionEvidenceRef> {
    observations
        .iter()
        .map(|o| ProjectionEvidenceRef {
            entity_ids: o.entities.clone(),
            kind: o.kind.clone(),
            source: map_evidence_source(o.source),
            value: o.value.clone(),
        })
        .collect()
}

pub(super) fn limitation(
    kind: impl Into<String>,
    scope: WorkspaceProjectionScope,
    entities: Vec<String>,
    detail: impl Into<String>,
) -> WorkspaceLimitationProjection {
    WorkspaceLimitationProjection {
        detail: detail.into(),
        entities,
        kind: kind.into(),
        scope,
    }
}

fn review_of(
    context: &WorkspaceProjectionContext<'_>,
    review: &WorkspaceArchitecturalReview,
) -> WorkspaceReviewProjection {
    let finding = context
        .finding_by_id
        .get(review.finding_id.as_str())
        .copied();
    let baseline_dominators: Vec<&DominatedScenario> = review
        .dominated
        .iter()
        .filter(|d| d.scenario_id == review.baseline_scenario_id)
        .collect();
    let mut dominating_kinds: Vec<RecenteringScenarioKind> = baseline_dominators
        .iter()
        .filter_map(|d| {
            context
                .scenario_by_id
                .get(d.dominated_by.as_str())
                .map(|s| s.kind)
        })
        .collect();
    dominating_kinds.sort_by_key(|k| k.as_str());
    dominating_kinds.dedup();

    WorkspaceReviewProjection {
        baseline_dominated: !baseline_dominators.is_empty(),
        baseline_scenario_id: review.baseline_scenario_id.clone(),
        concept_id: review.concept_id.clone(),
        declared_package: finding
            .map(|f| f.concept.package.clone())
            .unwrap_or_default(),
        disposition: review.disposition,
        dominated_scenarios: review
            .dominated
            .iter()
            .map(|d| ReviewDominatedEntry {
                dominated_by: d.dominated_by.clone(),
                scenario_id: d.scenario_id.clone(),
            })
            .collect(),
        dominating_kinds,
        finding_id: review.finding_id.clone(),
        gravity_center: context
            .index
            .gravity_center_by_finding
            .get(&review.finding_id)
            .cloned(),
        invalid_scenarios: review.invalid.clone(),
        unresolved: review
            .unresolved
            .iter()
            .map(|u| ReviewUnresolvedEntry {
                kind: u.kind,
                scenario_ids: u.scenario_ids.clone(),
            })
            .collect(),
        viable_scenarios: review.viable.clone(),
    }
}

#[must_use]
pub fn project_workspace_review(
    context: &WorkspaceProjectionContext<'_>,
    concept_id: &str,
) -> Option<WorkspaceReviewProjection> {
    context
        .review_by_concept
        .get(concept_id)
        .map(|r| review_of(context, r))
}

#[must_use]
pub fn project_all_reviews(
    context: &WorkspaceProjectionContext<'_>,
) -> Vec<WorkspaceReviewProjection> {
    let mut reviews: Vec<&WorkspaceArchitecturalReview> = context
        .workspace
        .architecture
        .recentering
        .reviews
        .iter()
        .collect();
    reviews.sort_by(|a, b| a.concept_id.cmp(&b.concept_id));
    reviews.into_iter().map(|r| review_of(context, r)).collect()
}
