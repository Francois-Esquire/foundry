use crate::workspace::edge_id;

use super::context::{
    WorkspaceProjectionContext, project_all_reviews, project_direction, projection_coverage,
    short_id,
};
use super::types::{
    BoundaryRankMetric, ConceptDirectionFilter, ConceptDirectionProjection, ConceptRankMetric,
    PackageRankMetric, ProjectionEntityKind, ReviewListFilter, WorkspaceDirectionListProjection,
    WorkspaceEntityResolution, WorkspaceQueryEntity, WorkspaceRankEntry, WorkspaceRankProjection,
    WorkspaceRankQuery, WorkspaceReviewListProjection, WorkspaceReviewProjection,
    WorkspaceSearchMode, WorkspaceSearchProjection,
};

#[must_use]
pub fn rank_workspace(
    context: &WorkspaceProjectionContext<'_>,
    query: WorkspaceRankQuery,
) -> WorkspaceRankProjection {
    let (mut entries, limit) = match query {
        WorkspaceRankQuery::Packages { metric, limit } => {
            let entries: Vec<WorkspaceRankEntry> = context
                .workspace
                .packages
                .packages
                .iter()
                .map(|pkg| {
                    let summary = context.role_summary_by_id.get(pkg.id.as_str()).copied();
                    let profile = context.profile_by_id.get(pkg.id.as_str()).copied();
                    let node = context.graph_node_by_id.get(pkg.id.as_str()).copied();
                    let val = match metric {
                        PackageRankMetric::BehaviorCenters => {
                            summary.map_or(0, |s| s.behavior_centers)
                        }
                        PackageRankMetric::DeclaredConcepts => {
                            summary.map_or(0, |s| s.declared_concepts)
                        }
                        PackageRankMetric::DependencyReach => {
                            node.map_or(0, |n| n.transitive.dependencies)
                        }
                        PackageRankMetric::DependentReach => {
                            node.map_or(0, |n| n.transitive.dependents)
                        }
                        PackageRankMetric::FanIn => node.map_or(0, |n| n.direct.fan_in),
                        PackageRankMetric::FanOut => node.map_or(0, |n| n.direct.fan_out),
                        PackageRankMetric::ForeignImplemented => {
                            profile.map_or(0, |p| p.counts.foreign_implemented)
                        }
                        PackageRankMetric::ForeignUsed => {
                            profile.map_or(0, |p| p.counts.foreign_used)
                        }
                        PackageRankMetric::ImplementationCenters => {
                            summary.map_or(0, |s| s.implementation_centers)
                        }
                        PackageRankMetric::RepresentationCenters => {
                            summary.map_or(0, |s| s.representation_centers)
                        }
                        PackageRankMetric::RoleCount => profile.map_or(0, |p| p.roles.len()),
                        PackageRankMetric::SemanticCenters => {
                            summary.map_or(0, |s| s.semantic_centers)
                        }
                        PackageRankMetric::UsageCenters => summary.map_or(0, |s| s.usage_centers),
                    };
                    WorkspaceRankEntry {
                        denominator: None,
                        id: pkg.id.clone(),
                        kind: ProjectionEntityKind::Package,
                        label: short_id(&pkg.id).to_owned(),
                        numerator: None,
                        value: val as f64,
                    }
                })
                .collect();
            (entries, limit)
        }
        WorkspaceRankQuery::Boundaries { metric, limit } => {
            let entries: Vec<WorkspaceRankEntry> = context
                .workspace
                .boundaries
                .boundaries
                .iter()
                .map(|b| {
                    let load = context.load_by_boundary.get(b.id.as_str()).copied();
                    let edge = context.edge_by_id.get(b.id.as_str()).copied();
                    let concept_count = load.map_or(0, |l| l.concept_count);
                    let value = match metric {
                        BoundaryRankMetric::BehaviorConcepts => {
                            load.map_or(0, |l| l.roles.behavior) as f64
                        }
                        BoundaryRankMetric::Concepts => concept_count as f64,
                        BoundaryRankMetric::ConceptsPerImportSite => {
                            if b.import_sites > 0 {
                                concept_count as f64 / b.import_sites as f64
                            } else {
                                0.0
                            }
                        }
                        BoundaryRankMetric::ImplementationConcepts => {
                            load.map_or(0, |l| l.roles.implementation) as f64
                        }
                        BoundaryRankMetric::ImportSites => b.import_sites as f64,
                        BoundaryRankMetric::ModuleEdges => b.module_edges as f64,
                        BoundaryRankMetric::SeveredPairs => {
                            edge.map_or(0, |e| e.severed_pairs) as f64
                        }
                    };
                    let is_ratio = metric == BoundaryRankMetric::ConceptsPerImportSite;
                    WorkspaceRankEntry {
                        denominator: is_ratio.then_some(b.import_sites),
                        id: b.id.clone(),
                        kind: ProjectionEntityKind::Boundary,
                        label: edge_id(short_id(&b.from), short_id(&b.to)),
                        numerator: is_ratio.then_some(concept_count),
                        value,
                    }
                })
                .collect();
            (entries, limit)
        }
        WorkspaceRankQuery::Concepts { metric, limit } => {
            let entries: Vec<WorkspaceRankEntry> = context
                .concepts
                .concepts
                .iter()
                .map(|p| {
                    let val = match metric {
                        ConceptRankMetric::BehaviorLayerSpan => {
                            p.span.behavior_layer_span.unwrap_or(0)
                        }
                        ConceptRankMetric::Boundaries => p.span.boundary_count,
                        ConceptRankMetric::CrossPackageCouplings => p
                            .evolution
                            .as_ref()
                            .map_or(0, |e| e.cross_package_couplings),
                        ConceptRankMetric::ImplementationPackages => {
                            p.extent.implementation_packages
                        }
                        ConceptRankMetric::Packages => p.presence.packages.len(),
                        ConceptRankMetric::ReferencePackages => p.extent.reference_packages,
                        ConceptRankMetric::ResponsibilityLayerSpan => {
                            p.span.responsibility_layer_span.unwrap_or(0)
                        }
                    };
                    WorkspaceRankEntry {
                        denominator: None,
                        id: p.concept.id.clone(),
                        kind: ProjectionEntityKind::Concept,
                        label: format!("{} ({})", p.concept.name, short_id(&p.concept.package)),
                        numerator: None,
                        value: val as f64,
                    }
                })
                .collect();
            (entries, limit)
        }
    };

    entries.retain(|e| e.value > 0.0);
    entries.sort_by(|a, b| b.value.total_cmp(&a.value).then_with(|| a.id.cmp(&b.id)));
    let total = entries.len();
    if let Some(lim) = limit {
        entries.truncate(lim);
    }
    WorkspaceRankProjection {
        coverage: projection_coverage(context),
        entries,
        query,
        sort: "value desc, id asc".to_owned(),
        total,
    }
}

#[must_use]
pub fn list_concept_directions(
    context: &WorkspaceProjectionContext<'_>,
    filter: &ConceptDirectionFilter,
) -> WorkspaceDirectionListProjection {
    let mut directions: Vec<ConceptDirectionProjection> = context
        .concepts
        .directions
        .iter()
        .map(project_direction)
        .filter(|d| {
            filter.from.as_deref().is_none_or(|f| d.from == f)
                && filter.to.as_deref().is_none_or(|t| d.to == t)
                && filter.role.is_none_or(|r| d.role == r)
                && filter.min_count.is_none_or(|m| d.count >= m)
        })
        .collect();
    directions.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.id.cmp(&b.id)));
    WorkspaceDirectionListProjection {
        directions,
        filter: filter.clone(),
        sort: "count desc, id asc".to_owned(),
    }
}

#[must_use]
pub fn list_workspace_reviews(
    context: &WorkspaceProjectionContext<'_>,
    filter: &ReviewListFilter,
) -> WorkspaceReviewListProjection {
    let reviews: Vec<WorkspaceReviewProjection> = project_all_reviews(context)
        .into_iter()
        .filter(|r| {
            filter.disposition.is_none_or(|d| r.disposition == d)
                && filter
                    .baseline_dominated
                    .is_none_or(|b| r.baseline_dominated == b)
                && filter
                    .declared_package
                    .as_deref()
                    .is_none_or(|p| r.declared_package == p)
                && filter
                    .gravity_center
                    .as_deref()
                    .is_none_or(|g| r.gravity_center.as_deref() == Some(g))
        })
        .collect();
    WorkspaceReviewListProjection {
        filter: filter.clone(),
        reviews,
        sort: "conceptId asc".to_owned(),
    }
}

#[must_use]
pub fn search_workspace(
    context: &WorkspaceProjectionContext<'_>,
    text: &str,
    mode: WorkspaceSearchMode,
    kinds: Option<&[ProjectionEntityKind]>,
) -> WorkspaceSearchProjection {
    let needle = text.to_lowercase();
    let matches: Vec<WorkspaceQueryEntity> = context
        .index
        .entities
        .iter()
        .filter(|e| {
            if let Some(ks) = kinds
                && !ks.contains(&e.kind)
            {
                return false;
            }
            let mut keys = vec![e.id.to_lowercase(), e.name.to_lowercase()];
            if let Some(aliases) = &e.aliases {
                for a in aliases {
                    keys.push(a.to_lowercase());
                }
            }
            match mode {
                WorkspaceSearchMode::Exact => keys.iter().any(|k| k == &needle),
                WorkspaceSearchMode::Prefix => keys.iter().any(|k| k.starts_with(&needle)),
                WorkspaceSearchMode::Contains => keys.iter().any(|k| k.contains(&needle)),
            }
        })
        .cloned()
        .collect();

    WorkspaceSearchProjection {
        kinds: kinds.map(|ks| ks.to_vec()),
        matches,
        mode,
        text: text.to_owned(),
    }
}

#[must_use]
pub fn resolve_workspace_entity(
    context: &WorkspaceProjectionContext<'_>,
    text: &str,
    kind: Option<ProjectionEntityKind>,
) -> WorkspaceEntityResolution {
    let pool: Vec<&WorkspaceQueryEntity> = context
        .index
        .entities
        .iter()
        .filter(|e| kind.is_none_or(|k| e.kind == k))
        .collect();
    if let Some(&exact) = pool.iter().find(|e| e.id == text) {
        return WorkspaceEntityResolution::Resolved {
            entity: exact.clone(),
        };
    }
    let named: Vec<WorkspaceQueryEntity> = pool
        .into_iter()
        .filter(|e| {
            e.name == text
                || e.aliases
                    .as_ref()
                    .is_some_and(|al| al.iter().any(|a| a == text))
        })
        .cloned()
        .collect();
    let mut iter = named.into_iter();
    match (iter.next(), iter.next()) {
        (None, _) => WorkspaceEntityResolution::NotFound,
        (Some(entity), None) => WorkspaceEntityResolution::Resolved { entity },
        (Some(first), Some(second)) => {
            let mut candidates = vec![first, second];
            candidates.extend(iter);
            WorkspaceEntityResolution::Ambiguous { candidates }
        }
    }
}
