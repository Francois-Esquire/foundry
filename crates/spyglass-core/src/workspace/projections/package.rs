use crate::workspace::concepts::WorkspacePackageConceptParticipating;
use crate::workspace::patterns::{WorkspacePatternCoverage, WorkspaceReviewPatternScope};

use super::context::{
    WorkspaceProjectionContext, limitation, project_direction, projection_coverage, refs_of,
};
use super::types::{
    ArchitecturalRoleProjection, BoundaryDirection, BoundarySummaryProjection,
    ConceptDirectionProjection, PackageConceptCountsProjection, PackageForeignConceptCounts,
    PackageGraphProjectionSummary, PackageReviewDirectionEntry, PackageSummaryConceptTotals,
    PackageSummaryDirectionTotals, PackageSummaryRoleEntry, PackageSurfaceProjectionSummary,
    ProjectionDetail, ProjectionEvidenceRef, ProjectionEvidenceSource, WorkspacePackageProjection,
    WorkspacePackageReviewProjection, WorkspacePackageSummaryProjection, WorkspaceProjectionScope,
};

#[must_use]
pub fn project_workspace_package(
    context: &WorkspaceProjectionContext<'_>,
    id: &str,
    detail: ProjectionDetail,
) -> Option<WorkspacePackageProjection> {
    let pkg = context.package_by_id.get(id).copied()?;
    let node = context.graph_node_by_id.get(id).copied();
    let profile = context.profile_by_id.get(id).copied();
    let summary = context.role_summary_by_id.get(id).copied();

    let roles: Vec<ArchitecturalRoleProjection> = profile
        .map(|p| {
            p.roles
                .iter()
                .map(|r| ArchitecturalRoleProjection {
                    concept_count: r.support.concept_count,
                    concept_ids: r.support.concepts.clone(),
                    coverage: r.coverage,
                    kind: r.kind,
                    pattern_id: format!("role:{}:{id}", r.kind.as_str()),
                    source_packages: r.source_packages.clone(),
                    strength: r.strength,
                })
                .collect()
        })
        .unwrap_or_default();

    let mut incoming: Vec<ConceptDirectionProjection> = context
        .concepts
        .directions
        .iter()
        .filter(|d| d.to == id)
        .map(project_direction)
        .collect();
    incoming.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.id.cmp(&b.id)));
    let mut outgoing: Vec<ConceptDirectionProjection> = context
        .concepts
        .directions
        .iter()
        .filter(|d| d.from == id)
        .map(project_direction)
        .collect();
    outgoing.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.id.cmp(&b.id)));

    let mut boundaries: Vec<BoundarySummaryProjection> = context
        .index
        .boundaries_by_package
        .get(id)
        .map(|bids| {
            bids.iter()
                .filter_map(|bid| {
                    let b = context.boundary_by_id.get(bid.as_str()).copied()?;
                    let edge = context.edge_by_id.get(bid.as_str()).copied();
                    Some(BoundarySummaryProjection {
                        boundary_id: bid.clone(),
                        concept_count: context
                            .load_by_boundary
                            .get(bid.as_str())
                            .map_or(0, |l| l.concept_count),
                        direction: if b.from == id {
                            BoundaryDirection::Outgoing
                        } else {
                            BoundaryDirection::Incoming
                        },
                        from: b.from.clone(),
                        import_sites: Some(b.import_sites),
                        module_edges: b.module_edges,
                        patterns: context
                            .boundary_pattern_by_id
                            .get(bid.as_str())
                            .map(|p| p.kinds.clone())
                            .unwrap_or_default(),
                        seam: context.seam_ids.contains(bid.as_str()),
                        severed_pairs: edge.map(|e| e.severed_pairs),
                        to: b.to.clone(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    boundaries.sort_by(|a, b| a.boundary_id.cmp(&b.boundary_id));

    let declaring = context
        .patterns
        .review_patterns
        .iter()
        .find(|r| r.scope == WorkspaceReviewPatternScope::Package && r.id == id);
    let gravity = context
        .patterns
        .review_patterns
        .iter()
        .find(|r| r.scope == WorkspaceReviewPatternScope::GravityCenter && r.id == id);
    let review_directions: Vec<PackageReviewDirectionEntry> = context
        .patterns
        .review_patterns
        .iter()
        .filter(|r| {
            r.scope == WorkspaceReviewPatternScope::Direction
                && r.entity_ids.iter().any(|e| e == id)
        })
        .map(|r| PackageReviewDirectionEntry {
            from: r.entity_ids.first().cloned().unwrap_or_default(),
            reviews: r.reviews.clone(),
            to: r.entity_ids.get(1).cloned().unwrap_or_default(),
        })
        .collect();

    let mut cautions = Vec::new();
    if !pkg.analyzed {
        cautions.push(limitation(
            "package-not-analyzed",
            WorkspaceProjectionScope::Package,
            vec![id.to_owned()],
            "No report for this package; it is known only as an edge or concept endpoint, so every count here is what other packages observed.",
        ));
    }
    if node.is_none() {
        cautions.push(limitation(
            "package-not-in-graph",
            WorkspaceProjectionScope::Package,
            vec![id.to_owned()],
            "Not a node of the workspace package graph; no layer, reach, or structure facts.",
        ));
    }
    let partial_roles: Vec<String> = roles
        .iter()
        .filter(|r| r.coverage == WorkspacePatternCoverage::Partial)
        .map(|r| r.pattern_id.clone())
        .collect();
    if !partial_roles.is_empty() {
        cautions.push(limitation(
            "partial-coverage",
            WorkspaceProjectionScope::Package,
            partial_roles,
            "A supporting package of these roles was not analyzed; their counts are lower bounds.",
        ));
    }

    let evidence_refs = (detail == ProjectionDetail::Evidence).then(|| {
        let mut refs = Vec::new();
        if node.is_some() {
            refs.push(ProjectionEvidenceRef {
                entity_ids: vec![id.to_owned()],
                kind: "package-node".to_owned(),
                source: ProjectionEvidenceSource::Graph,
                value: None,
            });
        }
        if let Some(prof) = profile {
            for r in &prof.roles {
                refs.push(ProjectionEvidenceRef {
                    entity_ids: r.support.concepts.clone(),
                    kind: r.kind.as_str().to_owned(),
                    source: ProjectionEvidenceSource::Pattern,
                    value: Some(serde_json::json!(r.support.concept_count)),
                });
                refs.extend(refs_of(&r.support.observations));
            }
        }
        for d in incoming.iter().chain(&outgoing) {
            refs.push(ProjectionEvidenceRef {
                entity_ids: vec![d.id.clone()],
                kind: "direction".to_owned(),
                source: ProjectionEvidenceSource::Concept,
                value: Some(serde_json::json!(d.count)),
            });
        }
        for b in &boundaries {
            refs.push(ProjectionEvidenceRef {
                entity_ids: vec![b.boundary_id.clone()],
                kind: "boundary".to_owned(),
                source: ProjectionEvidenceSource::Workspace,
                value: None,
            });
        }
        for rev_pat in [declaring, gravity].into_iter().flatten() {
            let mut eids = rev_pat.reviews.dominated_baselines.clone();
            eids.extend(rev_pat.reviews.credible_alternatives.iter().cloned());
            eids.extend(rev_pat.reviews.preserved.iter().cloned());
            refs.push(ProjectionEvidenceRef {
                entity_ids: eids,
                kind: format!("review-pattern:{}", rev_pat.scope.as_str()),
                source: ProjectionEvidenceSource::V8Review,
                value: Some(serde_json::json!(rev_pat.reviews.reviewed)),
            });
        }
        refs
    });

    Some(WorkspacePackageProjection {
        analyzed: pkg.analyzed,
        anchored: pkg.anchored,
        anchor_reason: pkg.anchor_reason.clone(),
        boundaries,
        cautions,
        concepts: PackageConceptCountsProjection {
            behavior_centers: summary.map_or(0, |s| s.behavior_centers),
            conversions_owned: profile.map_or(0, |p| p.counts.conversions_owned),
            declared: summary.map_or(0, |s| s.declared_concepts),
            declared_cross_package: profile.map_or(0, |p| p.counts.declared_cross_package),
            evolution_centers: summary.map_or(0, |s| s.evolution_centers),
            foreign: PackageForeignConceptCounts {
                behaved: profile.map_or(0, |p| p.counts.foreign_behaved),
                converted: profile.map_or(0, |p| p.counts.foreign_converted),
                implemented: profile.map_or(0, |p| p.counts.foreign_implemented),
                represented: profile.map_or(0, |p| p.counts.foreign_represented),
                sources: profile.map_or(0, |p| p.counts.foreign_sources),
                used: profile.map_or(0, |p| p.counts.foreign_used),
            },
            implementation_centers: summary.map_or(0, |s| s.implementation_centers),
            participating: summary
                .map_or_else(WorkspacePackageConceptParticipating::default, |s| {
                    s.participating
                }),
            representation_centers: summary.map_or(0, |s| s.representation_centers),
            semantic_centers: summary.map_or(0, |s| s.semantic_centers),
            usage_centers: summary.map_or(0, |s| s.usage_centers),
        },
        coverage: projection_coverage(context),
        evidence_refs,
        graph: node.map(|n| PackageGraphProjectionSummary {
            articulation: n.articulation,
            betweenness: n.betweenness,
            component: n.component.clone(),
            cycle: n.cycle,
            dependency_reach: n.transitive.dependencies,
            dependency_reach_share: n.reach.dependency_share,
            dependent_reach: n.transitive.dependents,
            dependent_reach_share: n.reach.dependent_share,
            fan_in: n.direct.fan_in,
            fan_out: n.direct.fan_out,
            layer: n.layer,
            role: n.role,
        }),
        incoming_directions: incoming,
        name: pkg.name.clone(),
        outgoing_directions: outgoing,
        package: id.to_owned(),
        patterns: context
            .index
            .patterns_by_package
            .get(id)
            .cloned()
            .unwrap_or_default(),
        profile_signals: profile
            .map(|p| p.profile_signals.clone())
            .unwrap_or_default(),
        reviews: WorkspacePackageReviewProjection {
            as_declaring_package: declaring.map(|r| r.reviews.clone()),
            as_gravity_center: gravity.map(|r| r.reviews.clone()),
            directions: review_directions,
        },
        roles,
        surface: pkg
            .surface
            .as_ref()
            .map(|s| PackageSurfaceProjectionSummary {
                consumer_packages: s.consumer_packages,
                dependency_packages: s.dependency_packages,
                export_utilization: s.export_utilization,
                externally_used_symbols: s.externally_used_symbols,
                package_public_symbols: s.package_public_symbols,
                shape_signals: s.shape_signals.clone(),
                total_symbols: s.total_symbols,
            }),
    })
}

#[must_use]
pub fn summarize_workspace_package(
    projection: &WorkspacePackageProjection,
) -> WorkspacePackageSummaryProjection {
    WorkspacePackageSummaryProjection {
        analyzed: projection.analyzed,
        boundaries: projection.boundaries.len(),
        cautions: projection.cautions.iter().map(|c| c.kind.clone()).collect(),
        concepts: PackageSummaryConceptTotals {
            declared: projection.concepts.declared,
            participating: projection.concepts.participating.total,
        },
        coverage: projection.coverage.clone(),
        directions: PackageSummaryDirectionTotals {
            incoming: projection.incoming_directions.len(),
            outgoing: projection.outgoing_directions.len(),
        },
        package: projection.package.clone(),
        patterns: projection.patterns.len(),
        reviewed: projection
            .reviews
            .as_declaring_package
            .as_ref()
            .map_or(0, |r| r.reviewed)
            + projection
                .reviews
                .as_gravity_center
                .as_ref()
                .map_or(0, |r| r.reviewed),
        roles: projection
            .roles
            .iter()
            .map(|r| PackageSummaryRoleEntry {
                concept_count: r.concept_count,
                kind: r.kind,
                strength: r.strength,
            })
            .collect(),
    }
}
