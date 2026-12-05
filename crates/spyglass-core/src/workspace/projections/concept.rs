use rustc_hash::FxHashMap;

use crate::ordering::sorted_unique;
use crate::workspace::concepts::WorkspaceConceptPlacement;
use crate::workspace::ingest::{
    WorkspaceConcept, WorkspaceConceptBehaviorPackage, WorkspaceRecenteringFinding,
    WorkspaceRecenteringScenario,
};

use super::context::{WorkspaceProjectionContext, limitation, project_workspace_review, ratio};
use super::types::{
    ConceptCentersLayers, ConceptCentersProjection, ConceptDistributionProjection,
    ConceptEdgeProjection, ConceptEvolutionProjection, ConceptFindingProjection,
    ConceptLocalityBehaviorTotals, ConceptLocalityProjection, ConceptObservedCenterProjection,
    ConceptOwnershipProjection, ConceptParticipationProjection, ConceptRecenteringProjection,
    ConceptRelationshipConversionEntry, ConceptRelationshipPath, ConceptRelationshipProjection,
    ConceptRelationshipsSummaryProjection, ConceptSummaryCenters, ConceptTopologyProjection,
    ProjectionDetail, ProjectionEvidenceRef, ProjectionEvidenceSource, ProjectionShare,
    WorkspaceConceptProjection, WorkspaceConceptSummaryProjection, WorkspaceProjectionScope,
    WorkspaceReviewProjection, WorkspaceScenarioImpactProjection, WorkspaceScenarioProjection,
};

fn largest_share(rows: &[(String, usize)]) -> Option<ProjectionShare> {
    let total: usize = rows.iter().map(|(_, c)| *c).sum();
    let (pkg, count) = rows
        .iter()
        .max_by(|a, b| a.1.cmp(&b.1).then_with(|| b.0.cmp(&a.0)))?;
    if *count == 0 {
        return None;
    }
    Some(ProjectionShare {
        count: Some(*count),
        package: pkg.clone(),
        share: ratio(*count, total),
        total,
    })
}

fn build_concept_relationships(
    context: &WorkspaceProjectionContext<'_>,
    placement: &WorkspaceConceptPlacement,
) -> Vec<ConceptRelationshipProjection> {
    placement
        .relationships
        .overlaps
        .iter()
        .map(|rel| {
            let other_name = context
                .overlap_by_id
                .get(rel.pair.as_str())
                .map(|o| {
                    if o.left.id == rel.other {
                        o.left.name.clone()
                    } else {
                        o.right.name.clone()
                    }
                })
                .unwrap_or_else(|| {
                    rel.other
                        .rsplit('#')
                        .next()
                        .unwrap_or(&rel.other)
                        .to_owned()
                });
            let pair = context.pair_topology_by_id.get(rel.pair.as_str()).copied();
            ConceptRelationshipProjection {
                bidirectional_conversion: rel.bidirectional_conversion,
                conversions: rel
                    .conversions
                    .iter()
                    .map(|c| ConceptRelationshipConversionEntry {
                        direction: c.direction,
                        function: c.function.clone(),
                        package: c.package.clone(),
                    })
                    .collect(),
                cross_package: rel.cross_package,
                other: rel.other.clone(),
                other_name,
                other_package: rel.other_package.clone(),
                pair: rel.pair.clone(),
                path: pair.map(|p| ConceptRelationshipPath {
                    direct_edge: p.direct_edge.clone(),
                    forward: p.path.forward,
                    reverse: p.path.reverse,
                }),
                shapes: rel.shapes.clone(),
            }
        })
        .collect()
}

fn build_concept_scenarios(
    context: &WorkspaceProjectionContext<'_>,
    finding: Option<&WorkspaceRecenteringFinding>,
) -> Vec<WorkspaceScenarioProjection> {
    let mut scenarios_raw: Vec<&WorkspaceRecenteringScenario> = finding
        .and_then(|f| context.scenarios_by_finding.get(f.id.as_str()))
        .cloned()
        .unwrap_or_default();
    scenarios_raw.sort_by(|a, b| a.id.cmp(&b.id));
    scenarios_raw
        .into_iter()
        .map(|s| {
            let impact = context.impact_by_scenario.get(s.id.as_str()).copied();
            WorkspaceScenarioProjection {
                confidence: s.confidence,
                constraints: s.constraints.clone(),
                id: s.id.clone(),
                impact: impact.map(|i| WorkspaceScenarioImpactProjection {
                    certainty: i.certainty,
                    changes: i.changes.clone(),
                    status: i.status,
                    uncertainties: i.uncertainties.clone(),
                    unmeasured_edges: i.unmeasured_edges.clone(),
                }),
                kind: s.kind,
                proposed_center: s.proposed_center.clone(),
                status: s.status,
            }
        })
        .collect()
}

fn build_concept_participation(
    placement: &WorkspaceConceptPlacement,
    canonical: &WorkspaceConcept,
    behavior_rows: &[WorkspaceConceptBehaviorPackage],
) -> Vec<ConceptParticipationProjection> {
    let all_pkgs = sorted_unique(
        placement
            .presence
            .packages
            .iter()
            .cloned()
            .chain(
                canonical
                    .ownership
                    .iter()
                    .flat_map(|o| o.participation.iter().map(|p| p.package.clone())),
            )
            .chain(behavior_rows.iter().map(|b| b.package.clone())),
    );
    let layers_map: FxHashMap<&str, Option<usize>> = placement
        .topology
        .package_layers
        .iter()
        .map(|l| (l.package.as_str(), l.layer))
        .collect();
    let own_by_pkg: FxHashMap<&str, _> = canonical
        .ownership
        .iter()
        .flat_map(|o| o.participation.iter())
        .map(|p| (p.package.as_str(), p))
        .collect();
    let beh_by_pkg: FxHashMap<&str, &WorkspaceConceptBehaviorPackage> = behavior_rows
        .iter()
        .map(|b| (b.package.as_str(), b))
        .collect();
    let roles_by_pkg: FxHashMap<&str, _> = placement
        .presence
        .roles
        .iter()
        .map(|r| (r.package.as_str(), r.roles.as_slice()))
        .collect();
    all_pkgs
        .into_iter()
        .map(|pkg| {
            let own = own_by_pkg.get(pkg.as_str()).copied();
            let beh = beh_by_pkg.get(pkg.as_str()).copied();
            ConceptParticipationProjection {
                contract_behaviors: beh.map_or(0, |b| b.contract_behaviors),
                conversion_behaviors: beh.map_or(0, |b| b.conversion_behaviors),
                conversions: own.map_or(0, |o| o.conversions),
                implementation_behaviors: beh.map_or(0, |b| b.implementation_behaviors),
                implementations: own.map_or(0, |o| o.implementations),
                layer: layers_map.get(pkg.as_str()).copied().flatten(),
                package: pkg.clone(),
                references: own.map_or(0, |o| o.references),
                representations: own.map_or(0, |o| o.representations),
                roles: roles_by_pkg
                    .get(pkg.as_str())
                    .map(|r| r.to_vec())
                    .unwrap_or_default(),
                source_behaviors: beh.map_or(0, |b| b.source_behaviors),
                story_behaviors: beh.map_or(0, |b| b.story_behaviors),
                test_behaviors: beh.map_or(0, |b| b.test_behaviors),
            }
        })
        .collect()
}

fn build_concept_evidence_refs(
    context: &WorkspaceProjectionContext<'_>,
    id: &str,
    placement: &WorkspaceConceptPlacement,
    overlaps: &[ConceptRelationshipProjection],
    finding: Option<&WorkspaceRecenteringFinding>,
    review: Option<&WorkspaceReviewProjection>,
) -> Vec<ProjectionEvidenceRef> {
    let mut refs = vec![ProjectionEvidenceRef {
        entity_ids: vec![id.to_owned()],
        kind: "concept".to_owned(),
        source: ProjectionEvidenceSource::Workspace,
        value: None,
    }];
    for r in &placement.presence.roles {
        let joined = r
            .roles
            .iter()
            .map(|role| role.as_str())
            .collect::<Vec<_>>()
            .join(",");
        refs.push(ProjectionEvidenceRef {
            entity_ids: vec![r.package.clone()],
            kind: "package-role".to_owned(),
            source: ProjectionEvidenceSource::Concept,
            value: Some(serde_json::json!(joined)),
        });
    }
    for e in &placement.topology.edges {
        for ev in &e.evidence {
            refs.push(ProjectionEvidenceRef {
                entity_ids: ev.entities.clone(),
                kind: ev.kind.as_str().to_owned(),
                source: ProjectionEvidenceSource::Concept,
                value: ev.value.clone(),
            });
        }
    }
    for o in overlaps {
        refs.push(ProjectionEvidenceRef {
            entity_ids: vec![o.pair.clone()],
            kind: "overlap".to_owned(),
            source: ProjectionEvidenceSource::Workspace,
            value: None,
        });
    }
    if let Some(evo) = &placement.evolution {
        for c in &evo.strong_member_couplings {
            refs.push(ProjectionEvidenceRef {
                entity_ids: vec![c.id.clone()],
                kind: "coupling".to_owned(),
                source: ProjectionEvidenceSource::Workspace,
                value: Some(serde_json::json!(c.co_change_commits)),
            });
        }
    }
    if let Some(pats) = context.index.patterns_by_concept.get(id) {
        for p in pats {
            refs.push(ProjectionEvidenceRef {
                entity_ids: vec![p.clone()],
                kind: "pattern".to_owned(),
                source: ProjectionEvidenceSource::Pattern,
                value: None,
            });
        }
    }
    if let Some(f) = finding {
        refs.push(ProjectionEvidenceRef {
            entity_ids: vec![f.id.clone()],
            kind: "finding".to_owned(),
            source: ProjectionEvidenceSource::V8Review,
            value: None,
        });
    }
    if let Some(r) = review {
        refs.push(ProjectionEvidenceRef {
            entity_ids: vec![r.finding_id.clone()],
            kind: "review".to_owned(),
            source: ProjectionEvidenceSource::V8Review,
            value: Some(serde_json::json!(r.disposition.as_str())),
        });
    }
    refs
}

#[must_use]
pub fn project_workspace_concept(
    context: &WorkspaceProjectionContext<'_>,
    id: &str,
    detail: ProjectionDetail,
) -> Option<WorkspaceConceptProjection> {
    let placement = context.placement_by_id.get(id).copied()?;
    let canonical = context.concept_by_id.get(id).copied()?;

    let behavior_rows = canonical
        .locality
        .as_ref()
        .map(|l| l.behavior.as_slice())
        .unwrap_or(&[]);
    let sum_source: usize = behavior_rows.iter().map(|b| b.source_behaviors).sum();
    let sum_test: usize = behavior_rows.iter().map(|b| b.test_behaviors).sum();
    let sum_story: usize = behavior_rows.iter().map(|b| b.story_behaviors).sum();
    let sum_contract: usize = behavior_rows.iter().map(|b| b.contract_behaviors).sum();
    let sum_impl: usize = behavior_rows
        .iter()
        .map(|b| b.implementation_behaviors)
        .sum();
    let sum_conv: usize = behavior_rows.iter().map(|b| b.conversion_behaviors).sum();

    let reference_share = canonical.distribution.as_ref().and_then(|dist| {
        let primary = dist.primary_package.as_ref()?;
        let count = canonical
            .ownership
            .as_ref()
            .and_then(|o| o.participation.iter().find(|p| &p.package == primary))
            .map(|p| p.references);
        Some(ProjectionShare {
            count,
            package: primary.clone(),
            share: dist.primary_share,
            total: dist.references,
        })
    });
    let behavior_share = canonical.locality.as_ref().and_then(|loc| {
        let primary = loc.primary_package.as_ref()?;
        let count = behavior_rows
            .iter()
            .find(|b| &b.package == primary)
            .map(|b| b.source_behaviors);
        Some(ProjectionShare {
            count,
            package: primary.clone(),
            share: loc.primary_package_share,
            total: sum_source,
        })
    });

    let overlaps = build_concept_relationships(context, placement);
    let finding = canonical
        .recentering
        .as_ref()
        .and_then(|r| r.finding_id.as_deref())
        .and_then(|fid| context.finding_by_id.get(fid).copied());
    let scenarios = build_concept_scenarios(context, finding);
    let review = project_workspace_review(context, id);
    let participation = build_concept_participation(placement, canonical, behavior_rows);

    let evidence_refs = (detail == ProjectionDetail::Evidence).then(|| {
        build_concept_evidence_refs(context, id, placement, &overlaps, finding, review.as_ref())
    });

    let rep_rows: Vec<(String, usize)> = canonical
        .representations
        .as_ref()
        .map(|r| {
            r.by_package
                .iter()
                .map(|p| (p.package.clone(), p.representations))
                .collect()
        })
        .unwrap_or_default();

    Some(WorkspaceConceptProjection {
        cautions: placement
            .cautions
            .iter()
            .map(|c| {
                limitation(
                    c.kind.as_str(),
                    WorkspaceProjectionScope::Concept,
                    c.entities.clone(),
                    c.detail.clone(),
                )
            })
            .collect(),
        centers: placement
            .centers
            .as_ref()
            .map(|c| ConceptCentersProjection {
                behavior: c.behavior.clone(),
                evolution: c.evolution.clone(),
                implementations: c.implementations.clone(),
                layers: ConceptCentersLayers {
                    behavior: c.graph_context.behavior_layer,
                    representation: c.graph_context.representation_layer,
                    semantic: c.graph_context.semantic_layer,
                    usage: c.graph_context.usage_layer,
                },
                representation: c.representation.clone(),
                semantic: c.semantic.clone(),
                usage: c.usage.clone(),
            }),
        concept: placement.concept.clone(),
        coverage: placement.coverage,
        distribution: canonical
            .distribution
            .as_ref()
            .map(|dist| ConceptDistributionProjection {
                modules: dist.module_count,
                packages: dist.packages.len(),
                references: reference_share,
                representations: largest_share(&rep_rows),
                shapes: dist.shapes.clone(),
                source_behavior: behavior_share,
            }),
        evidence_refs,
        evolution: placement
            .evolution
            .as_ref()
            .map(|evo| ConceptEvolutionProjection {
                co_change_commits: evo
                    .strong_member_couplings
                    .iter()
                    .map(|c| c.co_change_commits)
                    .sum(),
                contextual_couplings: evo.contextual_couplings.len(),
                cross_package_couplings: evo.cross_package_couplings,
                historically_active_packages: evo.historically_active_packages.clone(),
                hotspot_modules: canonical
                    .evolution
                    .as_ref()
                    .map(|e| e.hotspot_modules.clone())
                    .unwrap_or_default(),
                hotspot_packages: evo.hotspot_packages.clone(),
                strong_member_couplings: evo.strong_member_couplings.clone(),
            }),
        extent: placement.extent,
        flow: placement.flow.clone(),
        locality: canonical
            .locality
            .as_ref()
            .map(|loc| ConceptLocalityProjection {
                anchored: loc.anchored,
                behavior: ConceptLocalityBehaviorTotals {
                    contract: sum_contract,
                    conversion: sum_conv,
                    implementation: sum_impl,
                    source: sum_source,
                    story: sum_story,
                    test: sum_test,
                },
                modifiers: loc.modifiers.clone(),
                module_count: loc.module_count,
                package_boundary_count: loc.package_boundary_count,
                package_count: loc.package_count,
                shape: loc.shape,
                source_module_count: loc.source_module_count,
            }),
        ownership: canonical
            .ownership
            .as_ref()
            .map(|own| ConceptOwnershipProjection {
                alignment: own.alignment,
                tensions: own.tensions.clone(),
            }),
        participation,
        patterns: context
            .index
            .patterns_by_concept
            .get(id)
            .cloned()
            .unwrap_or_default(),
        presence: placement.presence.clone(),
        propagation: placement.propagation,
        recentering: canonical
            .recentering
            .as_ref()
            .map(|rec| ConceptRecenteringProjection {
                finding: finding.map(|f| ConceptFindingProjection {
                    anchored: f.anchored,
                    evidence_confidence: f.evidence_confidence,
                    id: f.id.clone(),
                    mismatch: f.mismatch,
                    observed_centers: f
                        .observed_centers
                        .iter()
                        .map(|c| ConceptObservedCenterProjection {
                            gravity: c.gravity,
                            target: c.target.clone(),
                        })
                        .collect(),
                    signal: f.signal,
                }),
                review,
                scenarios,
                status: rec.status,
            }),
        relationships: ConceptRelationshipsSummaryProjection {
            conversion_pairs: placement.relationships.conversions.len(),
            overlap_pairs: overlaps.len(),
            overlaps,
        },
        shapes: placement.shapes.clone(),
        span: placement.span,
        topology: ConceptTopologyProjection {
            components: placement.topology.components.clone(),
            disconnected_packages: placement.topology.disconnected_packages.clone(),
            edges: placement
                .topology
                .edges
                .iter()
                .map(|e| ConceptEdgeProjection {
                    alternative_routes: e.structure.alternative_routes,
                    from: e.from.clone(),
                    from_declared: e.from_declared,
                    id: e.id.clone(),
                    import_sites: e.volume.import_sites,
                    module_edges: e.volume.module_edges,
                    references: e.volume.references,
                    roles: e.roles.clone(),
                    seam: e.structure.seam,
                    severed_pairs: e.structure.severed_pairs,
                    to: e.to.clone(),
                    to_declared: e.to_declared,
                })
                .collect(),
            layers: placement.topology.package_layers.clone(),
            participating_packages: placement.topology.participating_packages.clone(),
            paths: placement.topology.paths.clone(),
            unknown_packages: placement.topology.unknown_packages.clone(),
            usage_only_edges: placement.topology.usage_only_edges.clone(),
        },
    })
}

#[must_use]
pub fn summarize_workspace_concept(
    projection: &WorkspaceConceptProjection,
) -> WorkspaceConceptSummaryProjection {
    WorkspaceConceptSummaryProjection {
        boundaries: projection.span.boundary_count,
        cautions: projection.cautions.iter().map(|c| c.kind.clone()).collect(),
        centers: projection.centers.as_ref().map(|c| ConceptSummaryCenters {
            behavior: c.behavior.clone(),
            implementations: c.implementations.clone(),
            representation: c.representation.clone(),
            semantic: c.semantic.clone(),
            usage: c.usage.clone(),
        }),
        concept: projection.concept.clone(),
        coverage: projection.coverage,
        locality_shape: projection.locality.as_ref().map(|l| l.shape),
        ownership_alignment: projection.ownership.as_ref().map(|o| o.alignment),
        packages: projection.presence.packages.len(),
        patterns: projection.patterns.len(),
        propagation: projection.propagation,
        review_disposition: projection
            .recentering
            .as_ref()
            .and_then(|r| r.review.as_ref())
            .map(|r| r.disposition),
        shapes: projection.shapes.clone(),
    }
}
