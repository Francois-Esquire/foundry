use serde::Serialize;

use crate::discovery::{FileKind, ModuleRole};
use crate::evolution::churn::ModuleDependencyEdge;
use crate::surface::report::SurfaceReport;
use crate::workspace::edge_id;

use super::ledger::{Ledger, NormalizedModuleEdge, Tables, to_json_val};
use super::merge_package::mention_package;
use super::types::{
    WorkspaceConflictObservation, WorkspaceConflictResolution, WorkspaceDependencyEdge,
    WorkspaceEntityKind, WorkspaceModuleEdge, WorkspaceModuleGravity, WorkspaceModuleNode,
    WorkspaceProvenance,
};

fn reconcile_optional_field<T: Serialize>(
    ledger: &mut Ledger,
    id: &str,
    field: &str,
    existing: &mut Option<T>,
    incoming: Option<T>,
    (prev_src, cur_src): (&str, &str),
) {
    let Some(inc) = incoming else {
        return;
    };
    if let Some(ex) = existing.as_ref() {
        ledger.cross_check(
            WorkspaceEntityKind::Module,
            id,
            field,
            vec![
                WorkspaceConflictObservation {
                    source_package: prev_src.to_owned(),
                    value: to_json_val(ex),
                },
                WorkspaceConflictObservation {
                    source_package: cur_src.to_owned(),
                    value: to_json_val(&inc),
                },
            ],
            WorkspaceConflictResolution::Unresolved,
        );
    } else {
        *existing = Some(inc);
    }
}

fn observe_module_gravity(
    t: &mut Tables,
    ledger: &mut Ledger,
    self_pkg: &str,
    id: String,
    role: Option<ModuleRole>,
    file_kind: Option<FileKind>,
    gravity: WorkspaceModuleGravity,
) {
    let value = WorkspaceModuleNode {
        file_kind,
        gravity: Some(gravity),
        id: id.clone(),
        package: Some(self_pkg.to_owned()),
        provenance: WorkspaceProvenance::default(),
        role,
    };
    t.modules.observe(
        ledger,
        id.clone(),
        self_pkg,
        value,
        |ledger, existing, incoming, by| {
            let was_stub = existing.role.is_none()
                && existing.file_kind.is_none()
                && existing.gravity.is_none();
            let gained_role = existing.role.is_none() && incoming.role.is_some();
            reconcile_optional_field(ledger, &id, "role", &mut existing.role, incoming.role, by);
            reconcile_optional_field(
                ledger,
                &id,
                "fileKind",
                &mut existing.file_kind,
                incoming.file_kind,
                by,
            );
            reconcile_optional_field(
                ledger,
                &id,
                "gravity",
                &mut existing.gravity,
                incoming.gravity,
                by,
            );
            if (was_stub || gained_role || existing.package.is_none())
                && let Some(pkg) = incoming.package
            {
                existing.package = Some(pkg);
            }
        },
    );
}

fn normalize_module_edges(edges: &[ModuleDependencyEdge]) -> Vec<NormalizedModuleEdge> {
    let mut normalized: Vec<NormalizedModuleEdge> = edges
        .iter()
        .map(|edge| NormalizedModuleEdge {
            from: edge.from_file.clone(),
            to: edge.to_file.clone(),
            type_only: edge.type_only,
        })
        .collect();
    normalized.sort();
    normalized.dedup();
    normalized
}

fn observe_dependency_edges(
    t: &mut Tables,
    ledger: &mut Ledger,
    self_pkg: &str,
    from: &str,
    to: &str,
    edges: &[ModuleDependencyEdge],
) {
    let id = edge_id(from, to);
    let normalized = normalize_module_edges(edges);
    let value = WorkspaceDependencyEdge {
        from: from.to_owned(),
        id: id.clone(),
        module_edges: normalized.len(),
        provenance: WorkspaceProvenance::default(),
        to: to.to_owned(),
        verified: false,
    };
    let existing_members = t.dependency_edge_members.get(&id).cloned();
    t.dependency_edges.observe(
        ledger,
        id.clone(),
        self_pkg,
        value,
        |ledger, existing, _incoming, (prev_src, cur_src)| {
            let prev_edges = existing_members.as_deref().unwrap_or(&[]);
            existing.verified = ledger.cross_check(
                WorkspaceEntityKind::DependencyEdge,
                &id,
                "moduleEdges",
                vec![
                    WorkspaceConflictObservation {
                        source_package: prev_src.to_owned(),
                        value: to_json_val(&prev_edges),
                    },
                    WorkspaceConflictObservation {
                        source_package: cur_src.to_owned(),
                        value: to_json_val(&normalized),
                    },
                ],
                WorkspaceConflictResolution::Unresolved,
            );
        },
    );
    t.dependency_edge_members.entry(id).or_insert(normalized);
    for edge in edges {
        let mod_edge_id = edge_id(&edge.from_file, &edge.to_file);
        t.module_edges.observe_keep(
            ledger,
            mod_edge_id.clone(),
            self_pkg,
            WorkspaceModuleEdge {
                from: edge.from_file.clone(),
                from_package: from.to_owned(),
                id: mod_edge_id,
                provenance: WorkspaceProvenance::default(),
                to: edge.to_file.clone(),
                to_package: to.to_owned(),
                type_only: edge.type_only,
            },
        );
        t.modules.observe_keep(
            ledger,
            edge.from_file.clone(),
            self_pkg,
            WorkspaceModuleNode {
                file_kind: None,
                gravity: None,
                id: edge.from_file.clone(),
                package: Some(from.to_owned()),
                provenance: WorkspaceProvenance::default(),
                role: None,
            },
        );
        t.modules.observe_keep(
            ledger,
            edge.to_file.clone(),
            self_pkg,
            WorkspaceModuleNode {
                file_kind: None,
                gravity: None,
                id: edge.to_file.clone(),
                package: Some(to.to_owned()),
                provenance: WorkspaceProvenance::default(),
                role: None,
            },
        );
    }
}

pub(super) fn merge_graph(
    t: &mut Tables,
    ledger: &mut Ledger,
    report: &SurfaceReport,
    self_pkg: &str,
) {
    for module in &report.module_gravity {
        observe_module_gravity(
            t,
            ledger,
            self_pkg,
            module.id.clone(),
            module.role,
            module.file_kind,
            WorkspaceModuleGravity {
                fan_in: module.fan_in,
                fan_out: module.fan_out,
                transitive_dependents: module.transitive_dependents,
                transitive_dependencies: module.transitive_dependencies,
            },
        );
    }

    for consumer in &report.dependencies.incoming {
        mention_package(t, ledger, self_pkg, &consumer.package);
        observe_dependency_edges(
            t,
            ledger,
            self_pkg,
            &consumer.package,
            self_pkg,
            &consumer.module_edge_list,
        );
    }
    for dep in &report.dependencies.outgoing {
        mention_package(t, ledger, self_pkg, &dep.package);
        observe_dependency_edges(t, ledger, self_pkg, self_pkg, &dep.package, &dep.modules);
    }
}
