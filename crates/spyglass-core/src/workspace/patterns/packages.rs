use std::collections::BTreeMap;

use rustc_hash::{FxHashMap, FxHashSet};

use crate::ordering::sorted_unique;
use crate::workspace::concepts::{
    WorkspaceBoundaryConceptLoad, WorkspaceConceptPackageRole, WorkspaceConceptPlacement,
};
use crate::workspace::graph::WorkspacePackageGraphAnalysis;

use super::context::{Context, ConversionPair, ev, reviews_for, support_of};
use super::types::{
    WorkspaceArchitecturalRole, WorkspaceArchitecturalRoleKind, WorkspacePackageRoleCounts,
    WorkspacePackageRoleGraph, WorkspacePackageRoleProfile, WorkspacePatternEvidence,
    WorkspacePatternEvidenceSource,
};

pub(super) struct PackageFacts<'a> {
    conversions_owned: Vec<&'a ConversionPair>,
    cross_package_declared: Vec<&'a WorkspaceConceptPlacement>,
    declared: Vec<&'a WorkspaceConceptPlacement>,
    direction_targets: Vec<String>,
    foreign_implements: Vec<&'a WorkspaceConceptPlacement>,
    foreign_behaves: Vec<&'a WorkspaceConceptPlacement>,
    foreign_represents: Vec<&'a WorkspaceConceptPlacement>,
    foreign_uses: Vec<&'a WorkspaceConceptPlacement>,
    foreign_converts: Vec<&'a WorkspaceConceptPlacement>,
    package: String,
    projected: Vec<&'a WorkspaceConceptPlacement>,
    projected_seen: FxHashSet<&'a str>,
}

impl<'a> PackageFacts<'a> {
    fn new(pkg: &str) -> Self {
        Self {
            conversions_owned: Vec::new(),
            cross_package_declared: Vec::new(),
            declared: Vec::new(),
            direction_targets: Vec::new(),
            foreign_implements: Vec::new(),
            foreign_behaves: Vec::new(),
            foreign_represents: Vec::new(),
            foreign_uses: Vec::new(),
            foreign_converts: Vec::new(),
            package: pkg.to_owned(),
            projected: Vec::new(),
            projected_seen: FxHashSet::default(),
        }
    }
}

pub(super) fn collect_package_facts<'c, 'a>(
    context: &'c Context<'a>,
) -> BTreeMap<String, PackageFacts<'c>> {
    let mut facts: BTreeMap<String, PackageFacts<'c>> = BTreeMap::new();
    for pkg in &context.workspace.packages.packages {
        facts
            .entry(pkg.id.clone())
            .or_insert_with(|| PackageFacts::new(&pkg.id));
    }

    for &placement in &context.authoritative {
        let declared = placement.presence.declared_package.as_str();
        let own = facts
            .entry(declared.to_owned())
            .or_insert_with(|| PackageFacts::new(declared));
        own.declared.push(placement);
        if placement.presence.packages.len() > 1 {
            own.cross_package_declared.push(placement);
        }

        for role_entry in &placement.presence.roles {
            if role_entry.package == declared {
                continue;
            }
            let entry = facts
                .entry(role_entry.package.clone())
                .or_insert_with(|| PackageFacts::new(&role_entry.package));
            for role in &role_entry.roles {
                match role {
                    WorkspaceConceptPackageRole::Implements => {
                        entry.foreign_implements.push(placement);
                    }
                    WorkspaceConceptPackageRole::Behaves => entry.foreign_behaves.push(placement),
                    WorkspaceConceptPackageRole::Represents => {
                        entry.foreign_represents.push(placement);
                    }
                    WorkspaceConceptPackageRole::Uses => entry.foreign_uses.push(placement),
                    WorkspaceConceptPackageRole::Converts => entry.foreign_converts.push(placement),
                    WorkspaceConceptPackageRole::Declares => {}
                }
            }
        }

        for rel in &placement.relationships.conversions {
            if rel.cross_package {
                let entry = facts
                    .entry(rel.other_package.clone())
                    .or_insert_with(|| PackageFacts::new(&rel.other_package));
                if entry.projected_seen.insert(placement.concept.id.as_str()) {
                    entry.projected.push(placement);
                }
            }
        }
    }

    for dir in &context.concepts.directions {
        facts
            .entry(dir.from.clone())
            .or_insert_with(|| PackageFacts::new(&dir.from))
            .direction_targets
            .push(dir.to.clone());
    }

    for list in context.conversions.values() {
        for pair in list {
            for converter in &pair.converter_packages {
                facts
                    .entry(converter.clone())
                    .or_insert_with(|| PackageFacts::new(converter))
                    .conversions_owned
                    .push(pair);
            }
        }
    }

    for entry in facts.values_mut() {
        entry.direction_targets = sorted_unique(entry.direction_targets.drain(..));
    }
    facts
}

fn distinct_declared(placements: &[&WorkspaceConceptPlacement]) -> Vec<String> {
    sorted_unique(
        placements
            .iter()
            .map(|p| p.presence.declared_package.clone()),
    )
}

fn build_role(
    context: &Context<'_>,
    kind: WorkspaceArchitecturalRoleKind,
    pkg: &str,
    concept_ids: Vec<String>,
    source_packages: Vec<String>,
    observations: Vec<WorkspacePatternEvidence>,
    minimum: usize,
) -> WorkspaceArchitecturalRole {
    let mut pkgs = vec![pkg.to_owned()];
    pkgs.extend(source_packages.iter().cloned());
    let support = support_of(concept_ids, pkgs, Vec::<String>::new(), observations);
    let coverage = context.coverage_of(support.packages.iter().map(String::as_str));
    let strength = context.strength_of(support.concept_count, minimum, &support, coverage);
    WorkspaceArchitecturalRole {
        coverage,
        kind,
        package: pkg.to_owned(),
        source_packages,
        strength,
        support,
    }
}

pub(super) struct RoleCandidate {
    pub(super) count: usize,
    pub(super) kind: WorkspaceArchitecturalRoleKind,
}

#[derive(Clone, Copy)]
enum CorroborationKind {
    Incoming,
    Implementation,
    Representation,
    Conversion,
    SemanticUse,
}

impl CorroborationKind {
    const fn evidence_kind(self) -> &'static str {
        match self {
            Self::Incoming => "concept-bearing-dependents",
            Self::Implementation => "implementation-edges",
            Self::Representation => "representation-edges",
            Self::Conversion => "conversion-edges",
            Self::SemanticUse => "semanticUse-edges",
        }
    }
}

fn corroboration_evidence(
    loads: &[WorkspaceBoundaryConceptLoad],
    pkg: &str,
    kind: CorroborationKind,
) -> Vec<WorkspacePatternEvidence> {
    let edges: Vec<String> = loads
        .iter()
        .filter(|l| match kind {
            CorroborationKind::Incoming => l.to == pkg,
            CorroborationKind::Implementation => l.from == pkg && l.roles.implementation > 0,
            CorroborationKind::Representation => l.from == pkg && l.roles.representation > 0,
            CorroborationKind::Conversion => l.from == pkg && l.roles.conversion > 0,
            CorroborationKind::SemanticUse => l.from == pkg && l.roles.semantic_use > 0,
        })
        .map(|l| l.boundary_id.clone())
        .collect();
    if edges.is_empty() {
        return Vec::new();
    }
    let count = edges.len();
    vec![ev(
        WorkspacePatternEvidenceSource::Boundary,
        kind.evidence_kind(),
        edges,
        Some(serde_json::json!(count)),
    )]
}

fn detect_semantic_center(
    context: &Context<'_>,
    entry: &PackageFacts<'_>,
    loads: &[WorkspaceBoundaryConceptLoad],
    candidates: &mut Vec<RoleCandidate>,
) -> Option<WorkspaceArchitecturalRole> {
    let policy = context.policy;
    let pkg = entry.package.as_str();
    let semantic = &entry.cross_package_declared;
    candidates.push(RoleCandidate {
        count: semantic.len(),
        kind: WorkspaceArchitecturalRoleKind::SemanticCenter,
    });
    if semantic.len() < policy.support_min_concepts
        || entry.direction_targets.len() < policy.support_min_source_packages
    {
        return None;
    }
    let mut obs = vec![
        ev(
            WorkspacePatternEvidenceSource::WorkspaceConcepts,
            "declared-cross-package",
            vec![pkg.to_owned()],
            Some(serde_json::json!(semantic.len())),
        ),
        ev(
            WorkspacePatternEvidenceSource::WorkspaceConcepts,
            "direction-targets",
            entry.direction_targets.clone(),
            Some(serde_json::json!(entry.direction_targets.len())),
        ),
    ];
    obs.extend(corroboration_evidence(
        loads,
        pkg,
        CorroborationKind::Incoming,
    ));
    Some(build_role(
        context,
        WorkspaceArchitecturalRoleKind::SemanticCenter,
        pkg,
        semantic.iter().map(|p| p.concept.id.clone()).collect(),
        vec![pkg.to_owned()],
        obs,
        policy.support_min_concepts,
    ))
}

fn detect_implementation_center(
    context: &Context<'_>,
    entry: &PackageFacts<'_>,
    loads: &[WorkspaceBoundaryConceptLoad],
    candidates: &mut Vec<RoleCandidate>,
) -> Option<WorkspaceArchitecturalRole> {
    let policy = context.policy;
    let pkg = entry.package.as_str();
    let implemented = &entry.foreign_implements;
    let impl_sources = distinct_declared(implemented);
    candidates.push(RoleCandidate {
        count: implemented.len(),
        kind: WorkspaceArchitecturalRoleKind::ImplementationCenter,
    });
    if implemented.len() < policy.support_min_concepts
        || impl_sources.len() < policy.support_min_source_packages
    {
        return None;
    }
    let mut obs = vec![
        ev(
            WorkspacePatternEvidenceSource::WorkspaceConcepts,
            "implements-foreign",
            implemented.iter().map(|p| p.concept.id.clone()).collect(),
            Some(serde_json::json!(implemented.len())),
        ),
        ev(
            WorkspacePatternEvidenceSource::WorkspaceConcepts,
            "semantic-sources",
            impl_sources.clone(),
            Some(serde_json::json!(impl_sources.len())),
        ),
    ];
    obs.extend(corroboration_evidence(
        loads,
        pkg,
        CorroborationKind::Implementation,
    ));
    Some(build_role(
        context,
        WorkspaceArchitecturalRoleKind::ImplementationCenter,
        pkg,
        implemented.iter().map(|p| p.concept.id.clone()).collect(),
        impl_sources,
        obs,
        policy.support_min_concepts,
    ))
}

fn detect_representation_center(
    context: &Context<'_>,
    entry: &PackageFacts<'_>,
    loads: &[WorkspaceBoundaryConceptLoad],
    candidates: &mut Vec<RoleCandidate>,
) -> Option<WorkspaceArchitecturalRole> {
    let policy = context.policy;
    let pkg = entry.package.as_str();
    let rep_ids: FxHashSet<&str> = entry
        .foreign_represents
        .iter()
        .map(|p| p.concept.id.as_str())
        .collect();
    let projected: Vec<&WorkspaceConceptPlacement> = entry
        .projected
        .iter()
        .copied()
        .filter(|p| rep_ids.contains(p.concept.id.as_str()))
        .collect();
    let proj_sources = distinct_declared(&projected);
    candidates.push(RoleCandidate {
        count: projected.len(),
        kind: WorkspaceArchitecturalRoleKind::RepresentationCenter,
    });
    if projected.len() < policy.support_min_concepts
        || proj_sources.len() < policy.support_min_source_packages
    {
        return None;
    }
    let conv_pairs = sorted_unique(projected.iter().flat_map(|p| {
        p.relationships
            .conversions
            .iter()
            .filter(|r| r.other_package == pkg)
            .map(|r| r.pair.clone())
    }));
    let mut obs = vec![
        ev(
            WorkspacePatternEvidenceSource::WorkspaceConcepts,
            "represents-foreign-with-conversion",
            projected.iter().map(|p| p.concept.id.clone()).collect(),
            Some(serde_json::json!(projected.len())),
        ),
        ev(
            WorkspacePatternEvidenceSource::Boundary,
            "conversion-pairs",
            conv_pairs,
            None,
        ),
    ];
    obs.extend(corroboration_evidence(
        loads,
        pkg,
        CorroborationKind::Representation,
    ));
    Some(build_role(
        context,
        WorkspaceArchitecturalRoleKind::RepresentationCenter,
        pkg,
        projected.iter().map(|p| p.concept.id.clone()).collect(),
        proj_sources,
        obs,
        policy.support_min_concepts,
    ))
}

fn detect_conversion_center(
    context: &Context<'_>,
    entry: &PackageFacts<'_>,
    loads: &[WorkspaceBoundaryConceptLoad],
    candidates: &mut Vec<RoleCandidate>,
) -> Option<WorkspaceArchitecturalRole> {
    let policy = context.policy;
    let pkg = entry.package.as_str();
    let converted = sorted_unique(entry.conversions_owned.iter().flat_map(|pair| {
        let mut v = Vec::new();
        if pair.left_package != pkg {
            v.push(pair.left.clone());
        }
        if pair.right_package != pkg {
            v.push(pair.right.clone());
        }
        v
    }));
    let converted_sources = sorted_unique(entry.conversions_owned.iter().flat_map(|pair| {
        [pair.left_package.clone(), pair.right_package.clone()]
            .into_iter()
            .filter(|p| p != pkg)
    }));
    candidates.push(RoleCandidate {
        count: converted.len(),
        kind: WorkspaceArchitecturalRoleKind::ConversionCenter,
    });
    if converted.len() < policy.support_min_concepts
        || converted_sources.len() < policy.support_min_source_packages
    {
        return None;
    }
    let mut obs = vec![
        ev(
            WorkspacePatternEvidenceSource::WorkspaceConcepts,
            "converts-foreign",
            converted.clone(),
            Some(serde_json::json!(converted.len())),
        ),
        ev(
            WorkspacePatternEvidenceSource::Boundary,
            "conversion-pairs",
            entry
                .conversions_owned
                .iter()
                .map(|p| p.id.clone())
                .collect(),
            Some(serde_json::json!(entry.conversions_owned.len())),
        ),
    ];
    obs.extend(corroboration_evidence(
        loads,
        pkg,
        CorroborationKind::Conversion,
    ));
    Some(build_role(
        context,
        WorkspaceArchitecturalRoleKind::ConversionCenter,
        pkg,
        converted,
        converted_sources,
        obs,
        policy.support_min_concepts,
    ))
}

fn detect_consumption_center(
    context: &Context<'_>,
    entry: &PackageFacts<'_>,
    loads: &[WorkspaceBoundaryConceptLoad],
    candidates: &mut Vec<RoleCandidate>,
) -> Option<WorkspaceArchitecturalRole> {
    let policy = context.policy;
    let pkg = entry.package.as_str();
    let used = &entry.foreign_uses;
    let used_sources = distinct_declared(used);
    candidates.push(RoleCandidate {
        count: used.len(),
        kind: WorkspaceArchitecturalRoleKind::ConsumptionCenter,
    });
    if used.len() < policy.consumption_min_concepts
        || used_sources.len() < policy.consumption_min_source_packages
    {
        return None;
    }
    let mut obs = vec![
        ev(
            WorkspacePatternEvidenceSource::WorkspaceConcepts,
            "uses-foreign",
            used.iter().map(|p| p.concept.id.clone()).collect(),
            Some(serde_json::json!(used.len())),
        ),
        ev(
            WorkspacePatternEvidenceSource::WorkspaceConcepts,
            "semantic-sources",
            used_sources.clone(),
            Some(serde_json::json!(used_sources.len())),
        ),
    ];
    obs.extend(corroboration_evidence(
        loads,
        pkg,
        CorroborationKind::SemanticUse,
    ));
    Some(build_role(
        context,
        WorkspaceArchitecturalRoleKind::ConsumptionCenter,
        pkg,
        used.iter().map(|p| p.concept.id.clone()).collect(),
        used_sources,
        obs,
        policy.consumption_min_concepts,
    ))
}

pub(super) fn packages_of(
    context: &Context<'_>,
    facts: &BTreeMap<String, PackageFacts<'_>>,
    candidates: &mut Vec<RoleCandidate>,
) -> Vec<WorkspacePackageRoleProfile> {
    let graph_nodes: FxHashMap<&str, &WorkspacePackageGraphAnalysis> = context
        .graph
        .packages
        .iter()
        .map(|p| (p.package.as_str(), p))
        .collect();
    let profiles: FxHashMap<&str, Vec<String>> = context
        .workspace
        .architecture
        .packages
        .iter()
        .map(|p| {
            (
                p.package.as_str(),
                p.profile_signals
                    .iter()
                    .map(|s| s.as_str().to_owned())
                    .collect(),
            )
        })
        .collect();
    let loads = &context.concepts.boundaries;

    facts
        .values()
        .map(|entry| {
            let pkg = entry.package.as_str();
            let mut roles = Vec::new();
            if let Some(r) = detect_semantic_center(context, entry, loads, candidates) {
                roles.push(r);
            }
            if let Some(r) = detect_implementation_center(context, entry, loads, candidates) {
                roles.push(r);
            }
            if let Some(r) = detect_representation_center(context, entry, loads, candidates) {
                roles.push(r);
            }
            if let Some(r) = detect_conversion_center(context, entry, loads, candidates) {
                roles.push(r);
            }
            if let Some(r) = detect_consumption_center(context, entry, loads, candidates) {
                roles.push(r);
            }

            let foreign_sources = sorted_unique(
                distinct_declared(&entry.foreign_implements)
                    .into_iter()
                    .chain(distinct_declared(&entry.foreign_behaves))
                    .chain(distinct_declared(&entry.foreign_represents))
                    .chain(distinct_declared(&entry.foreign_uses))
                    .chain(distinct_declared(&entry.foreign_converts)),
            );
            let reviews = reviews_for(
                context,
                entry.declared.iter().map(|p| p.concept.id.clone()),
                |_| true,
            );
            let graph = graph_nodes.get(pkg).map(|node| WorkspacePackageRoleGraph {
                articulation: node.articulation,
                dependency_reach_share: node.reach.dependency_share,
                dependent_reach_share: node.reach.dependent_share,
                fan_in: node.direct.fan_in,
                fan_out: node.direct.fan_out,
                layer: node.layer,
                role: node.role,
            });

            WorkspacePackageRoleProfile {
                analyzed: context.analyzed.contains(pkg),
                counts: WorkspacePackageRoleCounts {
                    conversions_owned: entry.conversions_owned.len(),
                    declared: entry.declared.len(),
                    declared_cross_package: entry.cross_package_declared.len(),
                    direction_targets: entry.direction_targets.len(),
                    foreign_behaved: entry.foreign_behaves.len(),
                    foreign_converted: entry.foreign_converts.len(),
                    foreign_implemented: entry.foreign_implements.len(),
                    foreign_represented: entry.foreign_represents.len(),
                    foreign_sources: foreign_sources.len(),
                    foreign_used: entry.foreign_uses.len(),
                },
                graph,
                package: pkg.to_owned(),
                profile_signals: profiles.get(pkg).cloned().unwrap_or_default(),
                reviews,
                roles,
            }
        })
        .collect()
}
