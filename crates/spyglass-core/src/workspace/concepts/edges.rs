use std::collections::{BTreeMap, BTreeSet};

use rustc_hash::FxHashMap;

use crate::workspace::ingest::{WorkspaceConcept, WorkspaceConceptOverlap};

use super::evolution::ModulePackageResolver;
use super::topology::GraphIndex;
use super::types::{
    ConceptEdgeRole, WorkspaceConceptEdge, WorkspaceConceptEdgeStructure,
    WorkspaceConceptEdgeVolume, WorkspaceConceptEvidence, WorkspaceConceptEvidenceKind,
    WorkspaceConceptPackageRole, WorkspaceConceptPresence, WorkspaceConceptRoleEntry,
};

pub(super) struct RoleTable {
    pub(super) contract_only: BTreeSet<String>,
    pub(super) roles: BTreeMap<String, BTreeSet<WorkspaceConceptPackageRole>>,
}

impl RoleTable {
    pub(super) fn add(&mut self, pkg: &str, role: Option<WorkspaceConceptPackageRole>) {
        let set = self.roles.entry(pkg.to_owned()).or_default();
        if let Some(r) = role {
            set.insert(r);
        }
    }

    pub(super) fn with_role(&self, role: WorkspaceConceptPackageRole) -> Vec<String> {
        self.roles
            .iter()
            .filter(|(_, set)| set.contains(&role))
            .map(|(pkg, _)| pkg.clone())
            .collect()
    }
}

pub(super) fn roles_of(
    concept: &WorkspaceConcept,
    overlaps: &FxHashMap<&str, &WorkspaceConceptOverlap>,
    resolver: &ModulePackageResolver,
) -> RoleTable {
    let mut table = RoleTable {
        contract_only: BTreeSet::new(),
        roles: BTreeMap::new(),
    };
    table.add(
        &concept.package,
        Some(WorkspaceConceptPackageRole::Declares),
    );
    if let Some(dist) = &concept.distribution {
        for pkg in &dist.packages {
            table.add(pkg, None);
        }
    }
    if let Some(reps) = &concept.representations {
        for p in &reps.by_package {
            if p.representations > 0 {
                table.add(&p.package, Some(WorkspaceConceptPackageRole::Represents));
            }
        }
    }
    if let Some(own) = &concept.ownership {
        for p in &own.participation {
            if p.representations > 0 {
                table.add(&p.package, Some(WorkspaceConceptPackageRole::Represents));
            }
            if p.implementations > 0 {
                table.add(&p.package, Some(WorkspaceConceptPackageRole::Implements));
            }
            if p.references > 0 {
                table.add(&p.package, Some(WorkspaceConceptPackageRole::Uses));
            }
            if p.conversions > 0 {
                table.add(&p.package, Some(WorkspaceConceptPackageRole::Converts));
            }
        }
    }
    if let Some(loc) = &concept.locality {
        for p in &loc.behavior {
            if p.implementation_behaviors > 0 || p.conversion_behaviors > 0 {
                table.add(&p.package, Some(WorkspaceConceptPackageRole::Behaves));
            } else if p.source_behaviors > 0 {
                table.contract_only.insert(p.package.clone());
                table.add(&p.package, None);
            }
        }
    }
    for id in &concept.overlaps {
        if let Some(pair) = overlaps.get(id.as_str()) {
            for conv in &pair.conversions {
                if let Some(pkg) = resolver.resolve(&conv.file) {
                    table.add(&pkg, Some(WorkspaceConceptPackageRole::Converts));
                }
            }
        }
    }
    table
}

pub(super) fn presence_of(
    concept: &WorkspaceConcept,
    table: &RoleTable,
) -> WorkspaceConceptPresence {
    let packages: Vec<String> = table.roles.keys().cloned().collect();
    let roles: Vec<WorkspaceConceptRoleEntry> = packages
        .iter()
        .map(|pkg| WorkspaceConceptRoleEntry {
            package: pkg.clone(),
            roles: WorkspaceConceptPackageRole::ALL
                .iter()
                .copied()
                .filter(|r| table.roles.get(pkg).is_some_and(|set| set.contains(r)))
                .collect(),
        })
        .collect();
    WorkspaceConceptPresence {
        behavior_packages: table.with_role(WorkspaceConceptPackageRole::Behaves),
        contract_behavior_packages: table.contract_only.iter().cloned().collect(),
        converter_packages: table.with_role(WorkspaceConceptPackageRole::Converts),
        declared_package: concept.package.clone(),
        implementation_packages: table.with_role(WorkspaceConceptPackageRole::Implements),
        packages,
        reference_packages: table.with_role(WorkspaceConceptPackageRole::Uses),
        representation_packages: table.with_role(WorkspaceConceptPackageRole::Represents),
        roles,
    }
}

pub(super) fn concept_edges(
    index: &GraphIndex<'_>,
    presence: &WorkspaceConceptPresence,
    table: &RoleTable,
) -> Vec<WorkspaceConceptEdge> {
    let mut edges = Vec::new();
    for from in &presence.packages {
        let pkg_roles = table.roles.get(from);
        let roles: Vec<ConceptEdgeRole> = ConceptEdgeRole::ALL
            .iter()
            .copied()
            .filter(|&edge_role| {
                pkg_roles.is_some_and(|set| set.iter().any(|r| r.edge_role() == Some(edge_role)))
            })
            .collect();
        if roles.is_empty() {
            continue;
        }
        for to in &presence.packages {
            if from == to {
                continue;
            }
            let Some(&edge) = index.edges.get(&(from.as_str(), to.as_str())) else {
                continue;
            };
            let roles_joined = roles
                .iter()
                .map(|r| r.as_str())
                .collect::<Vec<_>>()
                .join(",");
            edges.push(WorkspaceConceptEdge {
                evidence: vec![
                    WorkspaceConceptEvidence {
                        entities: vec![from.clone()],
                        kind: WorkspaceConceptEvidenceKind::PackageRole,
                        value: Some(serde_json::json!(roles_joined)),
                    },
                    WorkspaceConceptEvidence {
                        entities: vec![edge.id.clone()],
                        kind: WorkspaceConceptEvidenceKind::DependencyEdge,
                        value: None,
                    },
                    WorkspaceConceptEvidence {
                        entities: vec![edge.id.clone()],
                        kind: WorkspaceConceptEvidenceKind::Boundary,
                        value: Some(serde_json::json!(edge.weights.module_edges)),
                    },
                ],
                from: from.clone(),
                from_declared: from == &presence.declared_package,
                id: edge.id.clone(),
                roles: roles.clone(),
                structure: WorkspaceConceptEdgeStructure {
                    alternative_routes: edge.alternative_routes,
                    seam: index.seams.contains(edge.id.as_str()),
                    severed_pairs: edge.severed_pairs,
                    weak_bridge: edge.weak_bridge,
                },
                to: to.clone(),
                to_declared: to == &presence.declared_package,
                volume: WorkspaceConceptEdgeVolume {
                    distinct_symbols: edge.weights.distinct_symbols,
                    import_sites: edge.weights.import_sites,
                    module_edges: edge.weights.module_edges,
                    references: edge.weights.references,
                },
            });
        }
    }
    edges.sort_by(|a, b| a.id.cmp(&b.id));
    edges
}
