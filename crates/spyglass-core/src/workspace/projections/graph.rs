use rustc_hash::{FxHashMap, FxHashSet};

use crate::ordering::sorted_unique;
use crate::workspace::edge_id;
use crate::workspace::patterns::WorkspaceReviewPatternScope;

use super::context::{
    WorkspaceProjectionContext, project_direction, projection_coverage, short_id,
};
use super::types::{
    ConceptDirectionRole, ConceptGraphEdge, ConceptGraphEdgeKind, ConceptGraphMetadata,
    ConceptGraphNode, ConceptGraphNodeKind, DependencyEdgeConcepts, DependencyEdgeStructureSummary,
    DependencyEdgeWeightsSummary, DirectionEdgeConcepts, WorkspaceConceptGraphProjection,
    WorkspaceDependencyEdgeProjection, WorkspaceDirectionEdgeProjection, WorkspaceGraphFilter,
    WorkspaceGraphGroupKind, WorkspaceGraphNodeMetricsSummary, WorkspaceGraphPreset,
    WorkspaceGraphProjection, WorkspaceGraphProjectionEdge, WorkspaceGraphProjectionGroup,
    WorkspaceGraphProjectionMetadata, WorkspaceGraphProjectionNode, WorkspaceReviewEdgeProjection,
};

struct PresetSpec {
    dependency: bool,
    edge_source: &'static str,
    review: bool,
    roles: &'static [ConceptDirectionRole],
    seams_only: bool,
}

fn preset_spec(preset: WorkspaceGraphPreset) -> PresetSpec {
    match preset {
        WorkspaceGraphPreset::ArchitectureOverview => PresetSpec {
            dependency: true,
            edge_source: "package dependency edges + every semantic direction + declared→gravity-center review directions",
            review: true,
            roles: ConceptDirectionRole::ALL,
            seams_only: false,
        },
        WorkspaceGraphPreset::ArchitectureReview => PresetSpec {
            dependency: false,
            edge_source: "declared package → gravity center review directions (V9.3)",
            review: true,
            roles: &[],
            seams_only: false,
        },
        WorkspaceGraphPreset::BehaviorFlow => PresetSpec {
            dependency: false,
            edge_source: "semantic→behavior directions (V9.2)",
            review: false,
            roles: &[ConceptDirectionRole::Behavior],
            seams_only: false,
        },
        WorkspaceGraphPreset::ConversionFlow => PresetSpec {
            dependency: false,
            edge_source: "semantic→conversion directions (V9.2)",
            review: false,
            roles: &[ConceptDirectionRole::Conversion],
            seams_only: false,
        },
        WorkspaceGraphPreset::DependencyTopology => PresetSpec {
            dependency: true,
            edge_source: "package dependency edges (V9.1 package graph)",
            review: false,
            roles: &[],
            seams_only: false,
        },
        WorkspaceGraphPreset::ImplementationFlow => PresetSpec {
            dependency: false,
            edge_source: "semantic→implementation directions (V9.2)",
            review: false,
            roles: &[ConceptDirectionRole::Implementation],
            seams_only: false,
        },
        WorkspaceGraphPreset::RepresentationFlow => PresetSpec {
            dependency: false,
            edge_source: "semantic→representation directions (V9.2)",
            review: false,
            roles: &[ConceptDirectionRole::Representation],
            seams_only: false,
        },
        WorkspaceGraphPreset::StructuralSeam => PresetSpec {
            dependency: true,
            edge_source: "package dependency edges that are V9.1 seams",
            review: false,
            roles: &[],
            seams_only: true,
        },
        WorkspaceGraphPreset::UsageFlow => PresetSpec {
            dependency: false,
            edge_source: "semantic→usage directions (V9.2)",
            review: false,
            roles: &[ConceptDirectionRole::Usage],
            seams_only: false,
        },
    }
}

#[must_use]
pub fn project_workspace_graph(
    context: &WorkspaceProjectionContext<'_>,
    preset: WorkspaceGraphPreset,
    filter: &WorkspaceGraphFilter,
) -> WorkspaceGraphProjection {
    let spec = preset_spec(preset);
    let keep: Option<FxHashSet<&str>> = filter
        .packages
        .as_ref()
        .map(|list| list.iter().map(String::as_str).collect());
    let kept = |id: &str| keep.as_ref().is_none_or(|set| set.contains(id));

    let mut edges: Vec<WorkspaceGraphProjectionEdge> = Vec::new();
    if spec.dependency {
        let mut dep_edges: Vec<WorkspaceDependencyEdgeProjection> = context
            .graph
            .edges
            .iter()
            .filter(|e| !spec.seams_only || context.seam_ids.contains(e.id.as_str()))
            .map(|e| {
                let load = context.load_by_boundary.get(e.id.as_str()).copied();
                WorkspaceDependencyEdgeProjection {
                    concepts: DependencyEdgeConcepts {
                        behavior: load.map_or(0, |l| l.roles.behavior),
                        conversion: load.map_or(0, |l| l.roles.conversion),
                        implementation: load.map_or(0, |l| l.roles.implementation),
                        representation: load.map_or(0, |l| l.roles.representation),
                        semantic_use: load.map_or(0, |l| l.roles.semantic_use),
                        total: load.map_or(0, |l| l.concept_count),
                    },
                    dependency: DependencyEdgeWeightsSummary {
                        import_sites: e.weights.import_sites,
                        module_edges: e.weights.module_edges,
                        references: e.weights.references,
                    },
                    from: e.from.clone(),
                    id: e.id.clone(),
                    patterns: context
                        .boundary_pattern_by_id
                        .get(e.id.as_str())
                        .map(|p| p.kinds.clone())
                        .unwrap_or_default(),
                    structure: DependencyEdgeStructureSummary {
                        alternative_routes: e.alternative_routes,
                        seam: context.seam_ids.contains(e.id.as_str()),
                        severed_pairs: e.severed_pairs,
                        weak_bridge: e.weak_bridge,
                    },
                    to: e.to.clone(),
                }
            })
            .collect();
        dep_edges.sort_by(|a, b| a.id.cmp(&b.id));
        edges.extend(
            dep_edges
                .into_iter()
                .map(WorkspaceGraphProjectionEdge::Dependency),
        );
    }
    if !spec.roles.is_empty() {
        let mut dir_edges: Vec<WorkspaceDirectionEdgeProjection> = context
            .concepts
            .directions
            .iter()
            .map(project_direction)
            .filter(|d| spec.roles.contains(&d.role))
            .map(|d| {
                let pair_key = edge_id(&d.from, &d.to);
                WorkspaceDirectionEdgeProjection {
                    concepts: DirectionEdgeConcepts {
                        concept_ids: d.concepts,
                        count: d.count,
                    },
                    from: d.from,
                    id: format!("direction:{}", d.id),
                    pair_patterns: context
                        .pair_pattern_by_id
                        .get(pair_key.as_str())
                        .map(|p| p.patterns.clone())
                        .unwrap_or_default(),
                    role: d.role,
                    static_dependency_direction: d.static_dependency_direction,
                    to: d.to,
                }
            })
            .collect();
        dir_edges.sort_by(|a, b| a.id.cmp(&b.id));
        edges.extend(
            dir_edges
                .into_iter()
                .map(WorkspaceGraphProjectionEdge::Direction),
        );
    }
    if spec.review {
        let mut rev_edges: Vec<WorkspaceReviewEdgeProjection> = context
            .patterns
            .review_patterns
            .iter()
            .filter(|r| r.scope == WorkspaceReviewPatternScope::Direction)
            .map(|r| WorkspaceReviewEdgeProjection {
                from: r.entity_ids.first().cloned().unwrap_or_default(),
                id: format!("review:{}", r.id),
                reviews: r.reviews.clone(),
                to: r.entity_ids.get(1).cloned().unwrap_or_default(),
            })
            .collect();
        rev_edges.sort_by(|a, b| a.id.cmp(&b.id));
        edges.extend(
            rev_edges
                .into_iter()
                .map(WorkspaceGraphProjectionEdge::Review),
        );
    }

    edges.retain(|e| {
        kept(e.source_pkg())
            && kept(e.to_pkg())
            && filter
                .min_concepts
                .is_none_or(|min| e.concept_count() >= min)
    });

    let touched: FxHashSet<&str> = edges
        .iter()
        .flat_map(|e| [e.source_pkg(), e.to_pkg()])
        .collect();

    let mut nodes: Vec<WorkspaceGraphProjectionNode> = context
        .workspace
        .packages
        .packages
        .iter()
        .filter(|pkg| {
            kept(&pkg.id)
                && (filter.connected_only != Some(true) || touched.contains(pkg.id.as_str()))
        })
        .map(|pkg| {
            let node = context.graph_node_by_id.get(pkg.id.as_str()).copied();
            let profile = context.profile_by_id.get(pkg.id.as_str()).copied();
            let summary = context.role_summary_by_id.get(pkg.id.as_str()).copied();
            let mut cautions = Vec::new();
            if !pkg.analyzed {
                cautions.push("package-not-analyzed".to_owned());
            }
            if node.is_none() {
                cautions.push("package-not-in-graph".to_owned());
            }
            WorkspaceGraphProjectionNode {
                analyzed: pkg.analyzed,
                anchored: pkg.anchored,
                cautions,
                graph_role: node.map(|n| n.role),
                id: pkg.id.clone(),
                kind: "package".to_owned(),
                label: short_id(&pkg.id).to_owned(),
                layer: node.map(|n| n.layer),
                metrics: WorkspaceGraphNodeMetricsSummary {
                    declared_concepts: summary.map_or(0, |s| s.declared_concepts),
                    fan_in: node.map_or(0, |n| n.direct.fan_in),
                    fan_out: node.map_or(0, |n| n.direct.fan_out),
                    participating_concepts: summary.map_or(0, |s| s.participating.total),
                },
                roles: profile
                    .map(|p| p.roles.iter().map(|r| r.kind).collect())
                    .unwrap_or_default(),
            }
        })
        .collect();
    nodes.sort_by(|a, b| a.id.cmp(&b.id));

    let node_ids: FxHashSet<&str> = nodes.iter().map(|n| n.id.as_str()).collect();
    let mut groups = Vec::new();
    for l in &context.graph.layers.package_layers {
        let members: Vec<String> = l
            .nodes
            .iter()
            .filter(|n| node_ids.contains(n.as_str()))
            .cloned()
            .collect();
        if !members.is_empty() {
            groups.push(WorkspaceGraphProjectionGroup {
                id: format!("layer-{}", l.index),
                kind: WorkspaceGraphGroupKind::Layer,
                members,
            });
        }
    }
    for c in &context.graph.topology.package_components {
        let members: Vec<String> = c
            .nodes
            .iter()
            .filter(|n| node_ids.contains(n.as_str()))
            .cloned()
            .collect();
        if !members.is_empty() {
            groups.push(WorkspaceGraphProjectionGroup {
                id: format!("component-{}", c.id),
                kind: WorkspaceGraphGroupKind::Component,
                members,
            });
        }
    }

    WorkspaceGraphProjection {
        edges,
        groups,
        metadata: WorkspaceGraphProjectionMetadata {
            coverage: projection_coverage(context),
            edge_source: spec.edge_source.to_owned(),
            filter: filter.clone(),
            preset,
            scope: "workspace".to_owned(),
        },
        nodes,
    }
}

#[must_use]
pub fn project_concept_graph(
    context: &WorkspaceProjectionContext<'_>,
    concept_id: &str,
) -> Option<WorkspaceConceptGraphProjection> {
    let placement = context.placement_by_id.get(concept_id).copied()?;
    let layers: FxHashMap<&str, Option<usize>> = placement
        .topology
        .package_layers
        .iter()
        .map(|l| (l.package.as_str(), l.layer))
        .collect();
    let packages = sorted_unique(placement.presence.packages.iter().cloned());

    let mut nodes = vec![ConceptGraphNode {
        focus: true,
        id: concept_id.to_owned(),
        kind: ConceptGraphNodeKind::Concept,
        label: placement.concept.name.clone(),
        layer: None,
        package: Some(placement.concept.package.clone()),
    }];
    for pkg in &packages {
        nodes.push(ConceptGraphNode {
            focus: false,
            id: pkg.clone(),
            kind: ConceptGraphNodeKind::Package,
            label: short_id(pkg).to_owned(),
            layer: Some(layers.get(pkg.as_str()).copied().flatten()),
            package: None,
        });
    }

    let mut edges = Vec::new();
    for entry in &placement.presence.roles {
        for &role in &entry.roles {
            let kind = ConceptGraphEdgeKind::from_role(role);
            edges.push(ConceptGraphEdge {
                conversion: None,
                from: concept_id.to_owned(),
                id: format!("{}:{}", edge_id(concept_id, &entry.package), kind.as_str()),
                import_sites: None,
                kind,
                module_edges: None,
                shapes: None,
                to: entry.package.clone(),
            });
        }
    }

    let mut node_ids: FxHashSet<&str> = FxHashSet::default();
    node_ids.insert(concept_id);
    for pkg in &packages {
        node_ids.insert(pkg.as_str());
    }

    let mut partners = placement.relationships.overlaps.clone();
    partners.sort_by(|a, b| a.other.cmp(&b.other));
    for rel in &partners {
        if node_ids.insert(rel.other.as_str()) {
            let other = context.concept_by_id.get(rel.other.as_str()).copied();
            nodes.push(ConceptGraphNode {
                focus: false,
                id: rel.other.clone(),
                kind: ConceptGraphNodeKind::Concept,
                label: other.map(|o| o.name.clone()).unwrap_or_else(|| {
                    rel.other
                        .rsplit('#')
                        .next()
                        .unwrap_or(&rel.other)
                        .to_owned()
                }),
                layer: None,
                package: Some(rel.other_package.clone()),
            });
        }
        edges.push(ConceptGraphEdge {
            conversion: Some(!rel.conversions.is_empty()),
            from: concept_id.to_owned(),
            id: format!("overlap:{}", rel.pair),
            import_sites: None,
            kind: ConceptGraphEdgeKind::Overlap,
            module_edges: None,
            shapes: Some(rel.shapes.clone()),
            to: rel.other.clone(),
        });
    }

    let included: FxHashSet<&str> = packages.iter().map(String::as_str).collect();
    for edge in &placement.topology.edges {
        if !(included.contains(edge.from.as_str()) && included.contains(edge.to.as_str())) {
            continue;
        }
        edges.push(ConceptGraphEdge {
            conversion: None,
            from: edge.from.clone(),
            id: format!("dependency:{}", edge.id),
            import_sites: Some(edge.volume.import_sites),
            kind: ConceptGraphEdgeKind::Dependency,
            module_edges: Some(edge.volume.module_edges),
            shapes: None,
            to: edge.to.clone(),
        });
    }
    edges.sort_by(|a, b| a.id.cmp(&b.id));

    Some(WorkspaceConceptGraphProjection {
        concept: concept_id.to_owned(),
        edges,
        metadata: ConceptGraphMetadata {
            coverage: projection_coverage(context),
            scope: "concept".to_owned(),
        },
        nodes,
    })
}
