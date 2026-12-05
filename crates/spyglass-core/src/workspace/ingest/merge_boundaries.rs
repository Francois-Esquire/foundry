use crate::surface::boundary_interactions::BoundaryInteraction;
use crate::surface::report::SurfaceReport;
use crate::workspace::edge_id;

use super::ledger::{Ledger, Tables, to_json_val};
use super::types::{
    WorkspaceBoundary, WorkspaceBoundaryBreadth, WorkspaceBoundaryPerspective,
    WorkspaceBoundaryPerspectives, WorkspaceBoundarySymbols, WorkspaceBoundaryUsage,
    WorkspaceConflictObservation, WorkspaceConflictResolution, WorkspaceEntityKind,
    WorkspaceProvenance,
};

fn perspective_of(
    observed_by: &str,
    interaction: &BoundaryInteraction,
) -> WorkspaceBoundaryPerspective {
    WorkspaceBoundaryPerspective {
        breadth: WorkspaceBoundaryBreadth {
            source_modules: interaction.breadth.source_modules,
            destination_modules: interaction.breadth.destination_modules,
        },
        distinct_symbols: interaction.symbols.distinct,
        import_sites: interaction.import_sites,
        module_edges: interaction.module_edges,
        observed_by: observed_by.to_owned(),
        usage: WorkspaceBoundaryUsage {
            namespace: interaction.usage.namespace,
            type_only_symbols: interaction.usage.type_only_symbols,
            value_only_symbols: interaction.usage.value_only_symbols,
            both_symbols: interaction.usage.both_symbols,
        },
    }
}

#[derive(Clone, Copy)]
struct DestinationFacts {
    package_public: Option<usize>,
    references: Option<usize>,
    surface_coverage: Option<f64>,
}

fn canonical_boundary(
    id: String,
    from: String,
    to: String,
    lead: &WorkspaceBoundaryPerspective,
    perspectives: WorkspaceBoundaryPerspectives,
    destination_facts: Option<DestinationFacts>,
    verified: bool,
) -> WorkspaceBoundary {
    WorkspaceBoundary {
        breadth: lead.breadth,
        from,
        id,
        import_sites: lead.import_sites,
        module_edges: lead.module_edges,
        symbols: WorkspaceBoundarySymbols {
            distinct: lead.distinct_symbols,
            package_public: destination_facts.and_then(|f| f.package_public),
            references: destination_facts.and_then(|f| f.references),
        },
        surface_coverage: destination_facts.and_then(|f| f.surface_coverage),
        to,
        usage: lead.usage,
        perspectives,
        provenance: WorkspaceProvenance::default(),
        verified,
    }
}

pub(super) fn merge_boundaries(
    t: &mut Tables,
    ledger: &mut Ledger,
    report: &SurfaceReport,
    self_pkg: &str,
) {
    let incoming_iter = report
        .boundary_interactions
        .incoming
        .iter()
        .map(|i| (i, true));
    let outgoing_iter = report
        .boundary_interactions
        .outgoing
        .iter()
        .map(|i| (i, false));

    for (interaction, is_destination) in incoming_iter.chain(outgoing_iter) {
        let id = edge_id(&interaction.from, &interaction.to);
        let perspective = perspective_of(self_pkg, interaction);
        let dest_facts = is_destination.then_some(DestinationFacts {
            package_public: interaction.symbols.package_public,
            references: interaction.symbols.references,
            surface_coverage: interaction.surface_coverage,
        });
        let initial_perspectives = if is_destination {
            WorkspaceBoundaryPerspectives {
                source: None,
                destination: Some(perspective.clone()),
            }
        } else {
            WorkspaceBoundaryPerspectives {
                source: Some(perspective.clone()),
                destination: None,
            }
        };
        let fresh = canonical_boundary(
            id.clone(),
            interaction.from.clone(),
            interaction.to.clone(),
            &perspective,
            initial_perspectives,
            dest_facts,
            false,
        );

        let from = interaction.from.clone();
        let to = interaction.to.clone();
        t.boundaries.observe(
            ledger,
            id.clone(),
            self_pkg,
            fresh,
            |ledger, existing, _incoming, (prev_src, cur_src)| {
                let other = if is_destination {
                    existing.perspectives.source.clone()
                } else {
                    existing.perspectives.destination.clone()
                };
                let Some(other) = other else {
                    let field = if is_destination {
                        "destination"
                    } else {
                        "source"
                    };
                    let prev_val = if is_destination {
                        to_json_val(&existing.perspectives.destination)
                    } else {
                        to_json_val(&existing.perspectives.source)
                    };
                    ledger.cross_check(
                        WorkspaceEntityKind::Boundary,
                        &id,
                        field,
                        vec![
                            WorkspaceConflictObservation {
                                source_package: prev_src.to_owned(),
                                value: prev_val,
                            },
                            WorkspaceConflictObservation {
                                source_package: cur_src.to_owned(),
                                value: to_json_val(&perspective),
                            },
                        ],
                        WorkspaceConflictResolution::Unresolved,
                    );
                    return;
                };

                let mut perspectives = existing.perspectives.clone();
                if is_destination {
                    perspectives.destination = Some(perspective.clone());
                } else {
                    perspectives.source = Some(perspective.clone());
                }

                let verified = ledger.cross_check(
                    WorkspaceEntityKind::Boundary,
                    &id,
                    "moduleEdges",
                    vec![
                        WorkspaceConflictObservation {
                            source_package: other.observed_by.clone(),
                            value: to_json_val(&other.module_edges),
                        },
                        WorkspaceConflictObservation {
                            source_package: perspective.observed_by.clone(),
                            value: to_json_val(&perspective.module_edges),
                        },
                    ],
                    WorkspaceConflictResolution::Unresolved,
                );

                for (field, a, b) in [
                    (
                        "importSites",
                        to_json_val(&other.import_sites),
                        to_json_val(&perspective.import_sites),
                    ),
                    (
                        "distinctSymbols",
                        to_json_val(&other.distinct_symbols),
                        to_json_val(&perspective.distinct_symbols),
                    ),
                    (
                        "usage",
                        to_json_val(&other.usage),
                        to_json_val(&perspective.usage),
                    ),
                    (
                        "breadth",
                        to_json_val(&other.breadth),
                        to_json_val(&perspective.breadth),
                    ),
                ] {
                    ledger.cross_check(
                        WorkspaceEntityKind::Boundary,
                        &id,
                        field,
                        vec![
                            WorkspaceConflictObservation {
                                source_package: other.observed_by.clone(),
                                value: a,
                            },
                            WorkspaceConflictObservation {
                                source_package: perspective.observed_by.clone(),
                                value: b,
                            },
                        ],
                        WorkspaceConflictResolution::TargetScoped,
                    );
                }

                let facts = if is_destination {
                    dest_facts
                } else {
                    Some(DestinationFacts {
                        package_public: existing.symbols.package_public,
                        references: existing.symbols.references,
                        surface_coverage: existing.surface_coverage,
                    })
                };
                let lead = if is_destination { &perspective } else { &other };
                *existing =
                    canonical_boundary(id.clone(), from, to, lead, perspectives, facts, verified);
            },
        );
    }
}
