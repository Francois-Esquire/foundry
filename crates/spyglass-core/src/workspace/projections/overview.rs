use rustc_hash::FxHashMap;

use crate::concepts::recentering::ArchitecturalReviewDisposition;
use crate::workspace::patterns::WorkspacePatternEvidenceStrength;

use super::context::{WorkspaceProjectionContext, limitation, projection_coverage};
use super::types::{
    OverviewArchitectureSection, OverviewStatementSummary, OverviewStrengthCounts,
    OverviewTopologySection, OverviewWorkspaceTotals, ProjectionEntityKind, ProjectionSummary,
    WORKSPACE_PROJECTION_SCHEMA_VERSION, WorkspaceLimitationProjection,
    WorkspaceOverviewProjection, WorkspaceProjectionScope, WorkspaceReviewTotals,
};

#[must_use]
pub fn project_workspace_overview(
    context: &WorkspaceProjectionContext<'_>,
) -> WorkspaceOverviewProjection {
    let sort_summary = |a: &ProjectionSummary, b: &ProjectionSummary| {
        let ra = a.strength.map_or(3, WorkspacePatternEvidenceStrength::rank);
        let rb = b.strength.map_or(3, WorkspacePatternEvidenceStrength::rank);
        ra.cmp(&rb)
            .then_with(|| b.count.cmp(&a.count))
            .then_with(|| a.entity_id.cmp(&b.entity_id))
    };

    let mut package_roles: Vec<ProjectionSummary> = context
        .patterns
        .packages
        .iter()
        .flat_map(|p| {
            p.roles.iter().map(move |r| ProjectionSummary {
                count: r.support.concept_count,
                entity_id: p.package.clone(),
                entity_kind: ProjectionEntityKind::Package,
                kinds: vec![r.kind.as_str().to_owned()],
                strength: Some(r.strength),
            })
        })
        .collect();
    package_roles.sort_by(sort_summary);

    let mut concept_patterns: Vec<ProjectionSummary> = context
        .patterns
        .concept_patterns
        .iter()
        .map(|c| ProjectionSummary {
            count: c.support.concept_count,
            entity_id: format!("concept:{}", c.id),
            entity_kind: ProjectionEntityKind::Pattern,
            kinds: vec![c.kind.as_str().to_owned()],
            strength: Some(c.strength),
        })
        .collect();
    concept_patterns.sort_by(sort_summary);

    let mut boundary_patterns: Vec<ProjectionSummary> = context
        .patterns
        .boundaries
        .iter()
        .filter(|b| !b.kinds.is_empty())
        .map(|b| ProjectionSummary {
            count: b.concept_load,
            entity_id: b.boundary_id.clone(),
            entity_kind: ProjectionEntityKind::Boundary,
            kinds: b.kinds.iter().map(|k| k.as_str().to_owned()).collect(),
            strength: Some(b.strength),
        })
        .collect();
    boundary_patterns.sort_by(sort_summary);

    let reviews = &context.workspace.architecture.recentering.reviews;
    let count_disp =
        |d: ArchitecturalReviewDisposition| reviews.iter().filter(|r| r.disposition == d).count();

    let mut lim_index: FxHashMap<String, usize> = FxHashMap::default();
    let mut limitations: Vec<WorkspaceLimitationProjection> = Vec::new();
    let mut push_lim = |l: WorkspaceLimitationProjection| {
        let key = format!("{}|{}", l.kind, l.detail);
        if let Some(&idx) = lim_index.get(&key) {
            limitations[idx] = l;
        } else {
            let idx = limitations.len();
            lim_index.insert(key, idx);
            limitations.push(l);
        }
    };
    for gap in &context.patterns.coverage_patterns {
        push_lim(limitation(
            gap.kind.as_str(),
            WorkspaceProjectionScope::Workspace,
            gap.entities.clone(),
            gap.detail.clone(),
        ));
    }
    for c in &context.graph.cautions {
        push_lim(limitation(
            c.kind.as_str(),
            WorkspaceProjectionScope::Workspace,
            c.entities.clone(),
            c.detail.clone(),
        ));
    }
    for c in &context.concepts.cautions {
        push_lim(limitation(
            c.kind.as_str(),
            WorkspaceProjectionScope::Workspace,
            c.entities.clone(),
            c.detail.clone(),
        ));
    }
    for c in &context.patterns.cautions {
        push_lim(limitation(
            c.kind.as_str(),
            WorkspaceProjectionScope::Workspace,
            c.entities.clone(),
            c.detail.clone(),
        ));
    }

    WorkspaceOverviewProjection {
        architecture: OverviewArchitectureSection {
            boundary_patterns,
            concept_patterns,
            package_roles,
            statements: context
                .patterns
                .statements
                .iter()
                .map(|s| OverviewStatementSummary {
                    detail: s.detail.clone(),
                    kind: s.kind.as_str().to_owned(),
                    pattern_ids: s.pattern_ids.clone(),
                })
                .collect(),
            strength: OverviewStrengthCounts {
                limited: context.patterns.summary.limited,
                moderate: context.patterns.summary.moderate,
                strong: context.patterns.summary.strong,
            },
        },
        coverage: projection_coverage(context),
        limitations,
        policy_version: Some(context.policy_version),
        projection_schema_version: WORKSPACE_PROJECTION_SCHEMA_VERSION,
        reviews: WorkspaceReviewTotals {
            credible_alternatives: count_disp(ArchitecturalReviewDisposition::CredibleAlternative),
            dominated_baselines: reviews
                .iter()
                .filter(|r| {
                    r.dominated
                        .iter()
                        .any(|d| d.scenario_id == r.baseline_scenario_id)
                })
                .count(),
            insufficient_evidence: count_disp(ArchitecturalReviewDisposition::InsufficientEvidence),
            intent_blocked: count_disp(ArchitecturalReviewDisposition::IntentBlocked),
            preserve_current: count_disp(ArchitecturalReviewDisposition::PreserveCurrent),
            reviewed: reviews.len(),
            tradeoffs: count_disp(ArchitecturalReviewDisposition::MultipleTradeoffs),
        },
        topology: OverviewTopologySection {
            articulation: context.graph.topology.articulation_packages.clone(),
            components: context.graph.topology.connected_components,
            cycles: context.graph.summary.cycles,
            isolated: context.graph.topology.package_isolated.clone(),
            max_depth: context.graph.layers.max_package_depth,
            seams: context.graph.seams.iter().map(|s| s.id.clone()).collect(),
            sinks: context.graph.topology.package_sinks.clone(),
            sources: context.graph.topology.package_sources.clone(),
        },
        workspace: OverviewWorkspaceTotals {
            analyzed_packages: context.workspace.ingestion.coverage.packages_analyzed,
            authoritative_concepts: context.concepts.summary.authoritative,
            boundaries: context.workspace.boundaries.boundaries.len(),
            concept_bearing_boundaries: context.concepts.summary.concept_bearing_boundaries,
            concepts: context.concepts.summary.concepts,
            conversion_pairs: context.concepts.summary.conversion_pairs,
            modules: context.graph.population.modules,
            overlap_pairs: context.concepts.summary.overlap_pairs,
            packages: context.workspace.packages.packages.len(),
        },
        workspace_schema_version: context.workspace.workspace_schema_version,
    }
}
