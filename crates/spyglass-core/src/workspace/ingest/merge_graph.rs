use crate::discovery::{FileKind, ModuleRole};
use crate::evolution::churn::ModuleDependencyEdge;
use crate::surface::report::SurfaceReport;
use crate::workspace::edge_id;

use super::ledger::{Ledger, Tables, to_json_val};
use super::merge_package::mention_package;
use super::types::{
    WorkspaceConflictObservation, WorkspaceConflictResolution, WorkspaceDependencyEdge,
    WorkspaceEntityKind, WorkspaceModuleEdge, WorkspaceModuleGravity, WorkspaceModuleNode,
    WorkspaceProvenance,
};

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
        |ledger, existing, incoming, (prev_src, cur_src)| match (existing.role, incoming.role) {
            (_, None) => {}
            (None, Some(_)) => {
                existing.role = incoming.role;
                if incoming.file_kind.is_some() {
                    existing.file_kind = incoming.file_kind;
                }
                if incoming.gravity.is_some() {
                    existing.gravity = incoming.gravity;
                }
                if incoming.package.is_some() {
                    existing.package = incoming.package;
                }
            }
            (Some(er), Some(ir)) => {
                ledger.cross_check(
                    WorkspaceEntityKind::Module,
                    &id,
                    "role",
                    vec![
                        WorkspaceConflictObservation {
                            source_package: prev_src.to_owned(),
                            value: to_json_val(&er),
                        },
                        WorkspaceConflictObservation {
                            source_package: cur_src.to_owned(),
                            value: to_json_val(&ir),
                        },
                    ],
                    WorkspaceConflictResolution::Unresolved,
                );
            }
        },
    );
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
    let value = WorkspaceDependencyEdge {
        from: from.to_owned(),
        id: id.clone(),
        module_edges: edges.len(),
        provenance: WorkspaceProvenance::default(),
        to: to.to_owned(),
        verified: false,
    };
    t.dependency_edges.observe(
        ledger,
        id.clone(),
        self_pkg,
        value,
        |ledger, existing, incoming, (prev_src, cur_src)| {
            existing.verified = ledger.cross_check(
                WorkspaceEntityKind::DependencyEdge,
                &id,
                "moduleEdges",
                vec![
                    WorkspaceConflictObservation {
                        source_package: prev_src.to_owned(),
                        value: to_json_val(&existing.module_edges),
                    },
                    WorkspaceConflictObservation {
                        source_package: cur_src.to_owned(),
                        value: to_json_val(&incoming.module_edges),
                    },
                ],
                WorkspaceConflictResolution::Unresolved,
            );
        },
    );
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
