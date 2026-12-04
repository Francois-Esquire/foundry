use crate::ordering::sorted_unique;
use crate::workspace::concepts::{
    WorkspaceBoundaryConceptLoad, WorkspaceConceptIntelligence, WorkspaceConceptPlacement,
    WorkspaceConceptPropagation,
};
use crate::workspace::graph::{WorkspaceGraphAnalysis, WorkspaceGraphCertainty};
use crate::workspace::ingest::WorkspaceReport;

use super::concepts::ConceptCandidates;
use super::context::Context;
use super::packages::RoleCandidate;
use super::types::{
    WorkspaceArchitecturalRoleKind, WorkspaceArchitectureStatement,
    WorkspaceArchitectureStatementKind, WorkspaceBoundaryPattern, WorkspaceConceptPattern,
    WorkspaceConceptPatternKind, WorkspaceCoveragePattern, WorkspaceCoveragePatternKind,
    WorkspaceEvolutionaryPattern, WorkspacePackagePairPattern, WorkspacePackageRoleProfile,
    WorkspacePatternCaution, WorkspacePatternCautionKind, WorkspacePatternEvidenceStrength,
    WorkspacePatternSummary, WorkspacePatternThreshold, WorkspacePatternsPolicy,
    WorkspaceReviewPattern, WorkspaceThresholdCounts,
};

fn format_json_val(v: Option<&serde_json::Value>) -> String {
    match v {
        Some(serde_json::Value::String(s)) => s.clone(),
        Some(serde_json::Value::Array(arr)) => arr
            .iter()
            .map(|item| format_json_val(Some(item)))
            .collect::<Vec<_>>()
            .join(","),
        Some(other) => other.to_string(),
        None => "undefined".to_owned(),
    }
}

pub(super) fn statements_of(
    context: &Context<'_>,
    packages: &[WorkspacePackageRoleProfile],
    concept_patterns: &[WorkspaceConceptPattern],
) -> Vec<WorkspaceArchitectureStatement> {
    let policy = context.policy;
    let mut out = Vec::new();

    let cross_package: Vec<&WorkspaceConceptPlacement> = context
        .authoritative
        .iter()
        .copied()
        .filter(|p| p.presence.packages.len() > 1)
        .collect();
    let upstream: Vec<&WorkspaceConceptPlacement> = cross_package
        .iter()
        .copied()
        .filter(|p| p.propagation == WorkspaceConceptPropagation::Upstream)
        .collect();
    let downstream_count = cross_package
        .iter()
        .filter(|p| p.propagation == WorkspaceConceptPropagation::Downstream)
        .count();
    if upstream.len() >= policy.support_min_concepts && upstream.len() > downstream_count {
        out.push(WorkspaceArchitectureStatement {
            concept_count: upstream.len(),
            detail: format!(
                "{} cross-package concepts are declared in a lower layer than every connected role package; {downstream_count} the reverse.",
                upstream.len()
            ),
            kind: WorkspaceArchitectureStatementKind::SemanticUpstreamConsumption,
            packages: sorted_unique(
                upstream
                    .iter()
                    .map(|p| p.presence.declared_package.clone()),
            ),
            pattern_ids: Vec::new(),
        });
    }

    let role_specs = [
        (
            WorkspaceArchitectureStatementKind::DownstreamImplementationConvergence,
            WorkspaceArchitecturalRoleKind::ImplementationCenter,
            "implements",
        ),
        (
            WorkspaceArchitectureStatementKind::ConsumptionConcentration,
            WorkspaceArchitecturalRoleKind::ConsumptionCenter,
            "uses",
        ),
        (
            WorkspaceArchitectureStatementKind::ConversionConcentration,
            WorkspaceArchitecturalRoleKind::ConversionCenter,
            "converts",
        ),
    ];
    for (stmt_kind, role_kind, verb) in role_specs {
        for profile in packages {
            for r in profile.roles.iter().filter(|r| r.kind == role_kind) {
                out.push(WorkspaceArchitectureStatement {
                    concept_count: r.support.concept_count,
                    detail: format!(
                        "{} {verb} {} concepts declared in {} other packages.",
                        r.package,
                        r.support.concept_count,
                        r.source_packages.len()
                    ),
                    kind: stmt_kind,
                    packages: r.support.packages.clone(),
                    pattern_ids: vec![format!("{}:{}", role_kind.as_str(), r.package)],
                });
            }
        }
    }

    for pattern in concept_patterns {
        match pattern.kind {
            WorkspaceConceptPatternKind::ParallelContractImplementations => {
                out.push(WorkspaceArchitectureStatement {
                    concept_count: pattern.concepts.len(),
                    detail: format!(
                        "{} contract families are implemented both in their declaring package and in {}.",
                        pattern.concepts.len(),
                        format_json_val(pattern.structure.get("externalImplementationPackages"))
                    ),
                    kind: WorkspaceArchitectureStatementKind::ParallelImplementationMotif,
                    packages: pattern.packages.clone(),
                    pattern_ids: vec![pattern.id.clone()],
                });
            }
            WorkspaceConceptPatternKind::CrossPackageConversionProjection => {
                out.push(WorkspaceArchitectureStatement {
                    concept_count: pattern.concepts.len(),
                    detail: format!(
                        "{} explicit conversion pairs join {}.",
                        format_json_val(pattern.structure.get("pairs")),
                        format_json_val(pattern.structure.get("packages"))
                    ),
                    kind: WorkspaceArchitectureStatementKind::ConversionProjectionMotif,
                    packages: pattern.packages.clone(),
                    pattern_ids: vec![pattern.id.clone()],
                });
            }
            WorkspaceConceptPatternKind::RepeatedBehaviorExternalization => {
                out.push(WorkspaceArchitectureStatement {
                    concept_count: pattern.concepts.len(),
                    detail: format!(
                        "{} reviewed baselines with behavior centered in {} are dominated by re-homing that behavior.",
                        pattern.concepts.len(),
                        format_json_val(pattern.structure.get("gravityCenter"))
                    ),
                    kind: WorkspaceArchitectureStatementKind::ReviewTensionConcentration,
                    packages: pattern.packages.clone(),
                    pattern_ids: vec![pattern.id.clone()],
                });
            }
            WorkspaceConceptPatternKind::SharedSemanticPrimitive
            | WorkspaceConceptPatternKind::CrossLayerContract => {}
        }
    }

    out
}

fn threshold(name: &str, value: usize, supports: &[usize]) -> WorkspacePatternThreshold {
    let at = |n: usize| supports.iter().filter(|&&s| s >= n).count();
    WorkspacePatternThreshold {
        counts: WorkspaceThresholdCounts {
            above: at(value.saturating_add(1)),
            at: at(value),
            below: at(value.saturating_sub(1)),
        },
        name: name.to_owned(),
        value,
    }
}

pub(super) fn thresholds_of(
    concepts: &WorkspaceConceptIntelligence,
    policy: &WorkspacePatternsPolicy,
    role_candidates: &[RoleCandidate],
    package_pairs: &[WorkspacePackagePairPattern],
    concept_candidates: &ConceptCandidates,
    coupling_candidates: &[usize],
) -> Vec<WorkspacePatternThreshold> {
    let loads: Vec<&WorkspaceBoundaryConceptLoad> = concepts
        .boundaries
        .iter()
        .chain(concepts.seams.iter())
        .collect();
    let role_supports = |kind: WorkspaceArchitecturalRoleKind| -> Vec<usize> {
        role_candidates
            .iter()
            .filter(|c| c.kind == kind)
            .map(|c| c.count)
            .collect()
    };

    let pair_impl: Vec<usize> = package_pairs
        .iter()
        .map(|p| p.concept_roles.implementation.len())
        .collect();
    let pair_usage: Vec<usize> = package_pairs
        .iter()
        .map(|p| p.concept_roles.usage.len())
        .collect();
    let pair_rev: Vec<usize> = package_pairs
        .iter()
        .map(|p| p.reviews.as_ref().map_or(0, |r| r.reviewed))
        .collect();
    let load_sites: Vec<usize> = loads
        .iter()
        .map(|l| l.volume.import_sites.unwrap_or(0))
        .collect();
    let load_concepts: Vec<usize> = loads.iter().map(|l| l.concept_count).collect();

    vec![
        threshold(
            "roles.semantic-center.minConcepts",
            policy.support_min_concepts,
            &role_supports(WorkspaceArchitecturalRoleKind::SemanticCenter),
        ),
        threshold(
            "roles.implementation-center.minConcepts",
            policy.support_min_concepts,
            &role_supports(WorkspaceArchitecturalRoleKind::ImplementationCenter),
        ),
        threshold(
            "roles.representation-center.minConcepts",
            policy.support_min_concepts,
            &role_supports(WorkspaceArchitecturalRoleKind::RepresentationCenter),
        ),
        threshold(
            "roles.conversion-center.minConcepts",
            policy.support_min_concepts,
            &role_supports(WorkspaceArchitecturalRoleKind::ConversionCenter),
        ),
        threshold(
            "roles.consumption-center.minConcepts",
            policy.consumption_min_concepts,
            &role_supports(WorkspaceArchitecturalRoleKind::ConsumptionCenter),
        ),
        threshold(
            "pairs.implementation-channel.minConcepts",
            policy.support_min_concepts,
            &pair_impl,
        ),
        threshold(
            "pairs.repeated-consumption.minConcepts",
            policy.support_min_concepts,
            &pair_usage,
        ),
        threshold(
            "pairs.reviewed.minReviewedConcepts",
            policy.support_min_reviewed_concepts,
            &pair_rev,
        ),
        threshold(
            "boundaries.minImportSites",
            policy.boundaries_min_import_sites,
            &load_sites,
        ),
        threshold(
            "boundaries.minConcepts",
            policy.boundaries_min_concepts,
            &load_concepts,
        ),
        threshold(
            "concepts.parallel-contract-implementations.minConcepts",
            policy.support_min_concepts,
            &concept_candidates.parallel,
        ),
        threshold(
            "concepts.cross-package-conversion-projection.minConversionPairs",
            policy.support_min_conversion_pairs,
            &concept_candidates.projection,
        ),
        threshold(
            "concepts.shared-semantic-primitive.minConcepts",
            policy.support_min_concepts,
            &concept_candidates.primitive,
        ),
        threshold(
            "concepts.cross-layer-contract.minConcepts",
            policy.support_min_concepts,
            &concept_candidates.cross_layer,
        ),
        threshold(
            "concepts.repeated-behavior-externalization.minReviewedConcepts",
            policy.support_min_reviewed_concepts,
            &concept_candidates.externalization,
        ),
        threshold(
            "evolution.minCouplings",
            policy.support_min_couplings,
            coupling_candidates,
        ),
    ]
}

pub(super) fn cautions_of(
    workspace: &WorkspaceReport,
    graph: &WorkspaceGraphAnalysis,
    policy: &WorkspacePatternsPolicy,
    package_pairs: &[WorkspacePackagePairPattern],
    coverage_patterns: &[WorkspaceCoveragePattern],
) -> Vec<WorkspacePatternCaution> {
    let mut cautions = Vec::new();
    if graph.certainty == WorkspaceGraphCertainty::Partial {
        cautions.push(WorkspacePatternCaution {
            detail: "Package coverage is partial; patterns describe analyzed packages only."
                .to_owned(),
            entities: workspace.ingestion.coverage.missing_packages.clone(),
            kind: WorkspacePatternCautionKind::PartialCoverage,
        });
        cautions.push(WorkspacePatternCaution {
            detail: "Every support count is at least the stated number within current coverage, not a repository total.".to_owned(),
            entities: Vec::new(),
            kind: WorkspacePatternCautionKind::LowerBoundSupport,
        });
    }
    let unreviewed_pairs: Vec<String> = package_pairs
        .iter()
        .filter(|p| {
            p.concept_count >= policy.support_min_concepts
                && p.reviews.as_ref().map_or(0, |r| r.reviewed)
                    < policy.support_min_reviewed_concepts
        })
        .map(|p| p.id.clone())
        .collect();
    if !unreviewed_pairs.is_empty() {
        cautions.push(WorkspacePatternCaution {
            detail: format!(
                "{} package pairs at pattern support have fewer than {} reviewed concepts; review-dependent direction patterns are absent there, not resolved.",
                unreviewed_pairs.len(),
                policy.support_min_reviewed_concepts
            ),
            entities: unreviewed_pairs,
            kind: WorkspacePatternCautionKind::SparseReviewCoverage,
        });
    }
    if let Some(wiring) = coverage_patterns
        .iter()
        .find(|c| c.kind == WorkspaceCoveragePatternKind::CompositionRootGap)
    {
        cautions.push(WorkspacePatternCaution {
            detail: "integration-center needs per-concept construction evidence, which the workspace model does not carry.".to_owned(),
            entities: wiring.entities.clone(),
            kind: WorkspacePatternCautionKind::NoWiringEvidence,
        });
    }
    cautions
}

pub(super) fn summary_of(
    packages: &[WorkspacePackageRoleProfile],
    package_pairs: &[WorkspacePackagePairPattern],
    boundaries: &[WorkspaceBoundaryPattern],
    concept_patterns: &[WorkspaceConceptPattern],
    evolutionary_patterns: &[WorkspaceEvolutionaryPattern],
    review_patterns: &[WorkspaceReviewPattern],
    coverage_patterns: &[WorkspaceCoveragePattern],
) -> WorkspacePatternSummary {
    let mut strong = 0usize;
    let mut moderate = 0usize;
    let mut limited = 0usize;
    let mut count_strength = |s: WorkspacePatternEvidenceStrength| match s {
        WorkspacePatternEvidenceStrength::Strong => strong += 1,
        WorkspacePatternEvidenceStrength::Moderate => moderate += 1,
        WorkspacePatternEvidenceStrength::Limited => limited += 1,
    };
    for p in packages {
        for r in &p.roles {
            count_strength(r.strength);
        }
    }
    for p in package_pairs.iter().filter(|p| !p.patterns.is_empty()) {
        count_strength(p.strength);
    }
    for b in boundaries {
        count_strength(b.strength);
    }
    for c in concept_patterns {
        count_strength(c.strength);
    }
    for e in evolutionary_patterns {
        count_strength(e.strength);
    }

    let role_count: usize = packages.iter().map(|p| p.roles.len()).sum();

    WorkspacePatternSummary {
        boundary_patterns: boundaries.len(),
        concept_patterns: concept_patterns.len(),
        coverage_patterns: coverage_patterns.len(),
        evolutionary_patterns: evolutionary_patterns.len(),
        limited,
        moderate,
        package_pair_patterns: package_pairs
            .iter()
            .filter(|p| !p.patterns.is_empty())
            .count(),
        package_roles: role_count,
        packages_with_roles: packages.iter().filter(|p| !p.roles.is_empty()).count(),
        review_patterns: review_patterns.len(),
        strong,
    }
}
