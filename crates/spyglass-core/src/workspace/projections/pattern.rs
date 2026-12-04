use std::collections::BTreeMap;

use crate::workspace::patterns::{WorkspacePatternCoverage, WorkspacePatternEvidence};

use super::context::{WorkspaceProjectionContext, limitation, refs_of, short_id};
use super::types::{
    PatternListFilter, ProjectionDetail, ProjectionInsight, ProjectionInsightSupport,
    WorkspacePatternFamily, WorkspacePatternIndexEntry, WorkspacePatternProjection,
    WorkspaceProjectionScope, WorkspaceReviewContextProjection,
};

struct PatternDetailParts {
    structure: BTreeMap<String, serde_json::Value>,
    reviews: Option<WorkspaceReviewContextProjection>,
    observations: Vec<WorkspacePatternEvidence>,
    headline: String,
}

fn short_label(ids: &[String]) -> String {
    ids.iter()
        .map(|s| short_id(s))
        .collect::<Vec<_>>()
        .join(", ")
}

fn package_role_detail(
    context: &WorkspaceProjectionContext<'_>,
    entry: &WorkspacePatternIndexEntry,
) -> PatternDetailParts {
    let (kind, pkg) = entry.source_id.split_once(':').unwrap_or(("", ""));
    let profile = context.profile_by_id.get(pkg).copied();
    let role = profile.and_then(|p| p.roles.iter().find(|r| r.kind.as_str() == kind));
    let mut structure = BTreeMap::new();
    structure.insert(
        "directionTargets".to_owned(),
        serde_json::json!(profile.map_or(0, |p| p.counts.direction_targets)),
    );
    structure.insert("package".to_owned(), serde_json::json!(pkg));
    structure.insert("role".to_owned(), serde_json::json!(kind));
    structure.insert(
        "sourcePackages".to_owned(),
        serde_json::json!(role.map(|r| r.source_packages.clone()).unwrap_or_default()),
    );
    let headline = format!(
        "{} · {kind} · {} concepts from {} packages",
        short_id(pkg),
        entry.concept_count,
        role.map_or(0, |r| r.source_packages.len())
    );
    PatternDetailParts {
        structure,
        reviews: profile.and_then(|p| p.reviews.clone()),
        observations: role
            .map(|r| r.support.observations.clone())
            .unwrap_or_default(),
        headline,
    }
}

fn package_pair_detail(
    context: &WorkspaceProjectionContext<'_>,
    entry: &WorkspacePatternIndexEntry,
) -> PatternDetailParts {
    let pair = context
        .pair_pattern_by_id
        .get(entry.source_id.as_str())
        .copied();
    let empty: &[String] = &[];
    let mut structure = BTreeMap::new();
    structure.insert(
        "behavior".to_owned(),
        serde_json::json!(pair.map_or(empty, |p| p.concept_roles.behavior.as_slice())),
    );
    structure.insert(
        "conversion".to_owned(),
        serde_json::json!(pair.map_or(empty, |p| p.concept_roles.conversion.as_slice())),
    );
    structure.insert(
        "conversionPairs".to_owned(),
        serde_json::json!(pair.map_or(empty, |p| p.conversion_pairs.as_slice())),
    );
    structure.insert(
        "couplings".to_owned(),
        serde_json::json!(pair.map_or(empty, |p| p.evolution.couplings.as_slice())),
    );
    structure.insert(
        "directEdge".to_owned(),
        serde_json::json!(pair.and_then(|p| p.graph.direct_edge.as_deref())),
    );
    structure.insert(
        "from".to_owned(),
        serde_json::json!(pair.map_or("", |p| p.from.as_str())),
    );
    structure.insert(
        "implementation".to_owned(),
        serde_json::json!(pair.map_or(empty, |p| p.concept_roles.implementation.as_slice())),
    );
    structure.insert(
        "representation".to_owned(),
        serde_json::json!(pair.map_or(empty, |p| p.concept_roles.representation.as_slice())),
    );
    structure.insert(
        "staticForward".to_owned(),
        serde_json::json!(pair.and_then(|p| p.graph.forward)),
    );
    structure.insert(
        "staticReverse".to_owned(),
        serde_json::json!(pair.and_then(|p| p.graph.reverse)),
    );
    structure.insert(
        "to".to_owned(),
        serde_json::json!(pair.map_or("", |p| p.to.as_str())),
    );
    structure.insert(
        "usage".to_owned(),
        serde_json::json!(pair.map_or(empty, |p| p.concept_roles.usage.as_slice())),
    );
    structure.insert(
        "usageOnly".to_owned(),
        serde_json::json!(pair.is_some_and(|p| p.graph.usage_only)),
    );
    let headline = format!(
        "{} → {} · {} · {} concepts",
        short_id(pair.map_or("", |p| p.from.as_str())),
        short_id(pair.map_or("", |p| p.to.as_str())),
        entry.kinds.join(", "),
        entry.concept_count
    );
    PatternDetailParts {
        structure,
        reviews: pair.and_then(|p| p.reviews.clone()),
        observations: pair
            .map(|p| p.support.observations.clone())
            .unwrap_or_default(),
        headline,
    }
}

fn boundary_pattern_detail(
    context: &WorkspaceProjectionContext<'_>,
    entry: &WorkspacePatternIndexEntry,
) -> PatternDetailParts {
    let b = context
        .boundary_pattern_by_id
        .get(entry.source_id.as_str())
        .copied();
    let mut structure = BTreeMap::new();
    structure.insert(
        "alternativeRoutes".to_owned(),
        serde_json::json!(b.map_or(0, |x| x.graph.alternative_routes)),
    );
    structure.insert(
        "behavior".to_owned(),
        serde_json::json!(b.map_or(0, |x| x.role_load.behavior)),
    );
    structure.insert(
        "conversion".to_owned(),
        serde_json::json!(b.map_or(0, |x| x.role_load.conversion)),
    );
    structure.insert(
        "couplings".to_owned(),
        serde_json::json!(b.map(|x| x.evolution.couplings.clone()).unwrap_or_default()),
    );
    structure.insert(
        "from".to_owned(),
        serde_json::json!(b.map_or("", |x| x.from.as_str())),
    );
    structure.insert(
        "implementation".to_owned(),
        serde_json::json!(b.map_or(0, |x| x.role_load.implementation)),
    );
    structure.insert(
        "importSites".to_owned(),
        serde_json::json!(b.and_then(|x| x.graph.import_sites)),
    );
    structure.insert(
        "moduleEdges".to_owned(),
        serde_json::json!(b.map_or(0, |x| x.graph.module_edges)),
    );
    structure.insert(
        "representation".to_owned(),
        serde_json::json!(b.map_or(0, |x| x.role_load.representation)),
    );
    structure.insert(
        "seam".to_owned(),
        serde_json::json!(b.is_some_and(|x| x.graph.seam)),
    );
    structure.insert(
        "semanticUse".to_owned(),
        serde_json::json!(b.map_or(0, |x| x.role_load.semantic_use)),
    );
    structure.insert(
        "severedPairs".to_owned(),
        serde_json::json!(b.map_or(0, |x| x.graph.severed_pairs)),
    );
    structure.insert(
        "to".to_owned(),
        serde_json::json!(b.map_or("", |x| x.to.as_str())),
    );
    let vol = b
        .and_then(|x| x.graph.import_sites)
        .unwrap_or_else(|| b.map_or(0, |x| x.graph.module_edges));
    let unit = if b.and_then(|x| x.graph.import_sites).is_none() {
        "module edges"
    } else {
        "import sites"
    };
    let headline = format!(
        "{}→{} · {} · {} concepts · {vol} {unit}",
        short_id(b.map_or("", |x| x.from.as_str())),
        short_id(b.map_or("", |x| x.to.as_str())),
        entry.kinds.join(", "),
        entry.concept_count
    );
    PatternDetailParts {
        structure,
        reviews: None,
        observations: b
            .map(|x| x.support.observations.clone())
            .unwrap_or_default(),
        headline,
    }
}

fn concept_pattern_detail(
    context: &WorkspaceProjectionContext<'_>,
    entry: &WorkspacePatternIndexEntry,
) -> PatternDetailParts {
    let pat = context
        .patterns
        .concept_patterns
        .iter()
        .find(|c| c.id == entry.source_id);
    let headline = format!(
        "{} · {} concepts · {}",
        entry.kinds.join(", "),
        entry.concept_count,
        short_label(&entry.packages)
    );
    PatternDetailParts {
        structure: pat.map(|p| p.structure.clone()).unwrap_or_default(),
        reviews: pat.and_then(|p| p.reviews.clone()),
        observations: pat
            .map(|p| p.support.observations.clone())
            .unwrap_or_default(),
        headline,
    }
}

fn evolutionary_pattern_detail(
    context: &WorkspaceProjectionContext<'_>,
    entry: &WorkspacePatternIndexEntry,
) -> PatternDetailParts {
    let pat = context
        .patterns
        .evolutionary_patterns
        .iter()
        .find(|e| e.id == entry.source_id);
    let mut structure = BTreeMap::new();
    structure.insert("boundaries".to_owned(), serde_json::json!(entry.boundaries));
    structure.insert(
        "coChangeCommits".to_owned(),
        serde_json::json!(pat.map_or(0, |p| p.co_change_commits)),
    );
    structure.insert(
        "couplings".to_owned(),
        serde_json::json!(pat.map(|p| p.couplings.clone()).unwrap_or_default()),
    );
    structure.insert("packages".to_owned(), serde_json::json!(entry.packages));
    let headline = format!(
        "{} · {} · {} couplings · {} commits",
        short_label(&entry.packages).replacen(", ", " ↔ ", 1),
        entry.kinds.join(", "),
        pat.map_or(0, |p| p.couplings.len()),
        pat.map_or(0, |p| p.co_change_commits)
    );
    PatternDetailParts {
        structure,
        reviews: None,
        observations: pat
            .map(|p| p.support.observations.clone())
            .unwrap_or_default(),
        headline,
    }
}

#[must_use]
pub fn project_workspace_pattern(
    context: &WorkspaceProjectionContext<'_>,
    id: &str,
    detail: ProjectionDetail,
) -> Option<WorkspacePatternProjection> {
    let &idx = context.pattern_idx_by_id.get(id)?;
    let entry = &context.index.patterns[idx];

    let parts = match entry.family {
        WorkspacePatternFamily::PackageRole => package_role_detail(context, entry),
        WorkspacePatternFamily::PackagePair => package_pair_detail(context, entry),
        WorkspacePatternFamily::Boundary => boundary_pattern_detail(context, entry),
        WorkspacePatternFamily::Concept => concept_pattern_detail(context, entry),
        WorkspacePatternFamily::Evolutionary => evolutionary_pattern_detail(context, entry),
    };

    let mut detail_lines = vec![format!(
        "{} evidence · {} coverage",
        entry.strength.as_str(),
        entry.coverage.as_str()
    )];
    for s in context.patterns.statements.iter().filter(|s| {
        s.pattern_ids
            .iter()
            .any(|pid| pid == &entry.source_id || pid == id)
    }) {
        detail_lines.push(s.detail.clone());
    }

    let mut cautions = Vec::new();
    if entry.coverage == WorkspacePatternCoverage::Partial {
        cautions.push(limitation(
            "partial-coverage",
            WorkspaceProjectionScope::Pattern,
            entry.packages.clone(),
            "A supporting package was not analyzed; support counts are lower bounds.",
        ));
    }

    let all_refs = refs_of(&parts.observations);
    let insight_refs = if detail == ProjectionDetail::Summary {
        Vec::new()
    } else {
        all_refs.clone()
    };

    Some(WorkspacePatternProjection {
        boundaries: entry.boundaries.clone(),
        cautions,
        concept_count: entry.concept_count,
        concepts: entry.concepts.clone(),
        coverage: entry.coverage,
        evidence_refs: (detail == ProjectionDetail::Evidence).then_some(all_refs),
        family: entry.family,
        id: id.to_owned(),
        insight: ProjectionInsight {
            detail: Some(detail_lines),
            evidence_refs: insight_refs,
            headline: parts.headline,
            support: ProjectionInsightSupport {
                count: Some(entry.concept_count),
                entity_ids: Some(entry.concepts.clone()),
            },
        },
        kinds: entry.kinds.clone(),
        packages: entry.packages.clone(),
        reviews: parts.reviews,
        strength: entry.strength,
        structure: parts.structure,
    })
}

#[must_use]
pub fn list_workspace_patterns(
    context: &WorkspaceProjectionContext<'_>,
    filter: &PatternListFilter,
) -> Vec<WorkspacePatternIndexEntry> {
    context
        .index
        .patterns
        .iter()
        .filter(|p| {
            filter.family.is_none_or(|f| p.family == f)
                && filter
                    .kind
                    .as_deref()
                    .is_none_or(|k| p.kinds.iter().any(|x| x == k))
                && filter
                    .package
                    .as_deref()
                    .is_none_or(|pkg| p.packages.iter().any(|x| x == pkg))
                && filter.strength.is_none_or(|s| p.strength == s)
        })
        .cloned()
        .collect()
}
