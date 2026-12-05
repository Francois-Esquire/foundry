use std::collections::BTreeMap;

use rustc_hash::FxHashMap;

use crate::concepts::distribution::{
    ConceptDistributionPolicy, analyze_concept_distribution, attach_concept_distribution,
};
use crate::concepts::inventory::{
    ConceptEvidenceInput, ConceptEvidenceSource, ConceptInventoryPolicy, ConceptRelationshipKind,
    ConceptSurfaceInput, ConceptSymbolInput, SymbolKind, build_concept_inventory,
};
use crate::concepts::locality::{
    BehavioralLocalityPolicy, ConceptBehavioralLocalityInput, ModuleEdgeInput,
    analyze_concept_behavioral_locality,
};
use crate::concepts::overlap::{
    ConceptOverlapPolicy, analyze_concept_overlap, generate_overlap_pairs,
};
use crate::concepts::ownership::{
    ConceptOwnershipInput, ConceptOwnershipPolicy, OwnershipDeclarationInput,
    analyze_concept_ownership,
};
use crate::concepts::recentering::{
    ConceptRecenteringPolicy, RecenteringCandidateInput, analyze_concept_recentering_candidates,
};
use crate::config::policy::AnalysisPolicy;
use crate::discovery::{FileKind, ModuleRole, ModuleRoleKind};
use crate::evolution::churn::{
    EvolutionTarget, GitHistory, GitHistoryUnavailableReason, ModuleDependencyEdge,
    WorkspaceModuleGraph, analyze_churn,
};
use crate::evolution::coupling::analyze_change_coupling;
use crate::evolution::pressure::{
    EvolutionaryPressureInput, HotspotReportInput, analyze_evolutionary_pressure,
};
use crate::evolution::radius::analyze_change_radius;
use crate::surface::boundary_interactions::{
    BoundaryBreadth, BoundaryConcentration, BoundaryInteraction, BoundaryInteractionReport,
    BoundaryInteractionSummary, BoundaryInteractionTotals, BoundaryModuleContribution,
    BoundarySymbolsSummary, BoundaryUsageSummary, ConsumerModuleUsage, UsageNamespace,
};
use crate::surface::dependencies::{PackageConsumer, PackageDependency, SurfaceDependencies};
use crate::surface::gravity::{DirectedGraph, measure_gravity};
use crate::surface::pressure::StructuralPressureResult;
use crate::surface::report::{
    AssembleSurfaceReportInput, SurfaceAnchor, SurfaceLocalComplexity, SurfaceModuleGravity,
    SurfaceReport, SurfaceSymbol, SurfaceTarget, assemble_surface_report,
};

pub(crate) fn three_package_surface_reports() -> Vec<SurfaceReport> {
    let policy = AnalysisPolicy::default();
    let order_id = "packages/core/src/order.ts#Order";
    let core_file = "packages/core/src/order.ts";
    let svc_file = "packages/service/src/order-service.ts";
    let app_file = "packages/app/src/main.ts";

    let core_symbols = vec![SurfaceSymbol {
        id: order_id.to_owned(),
        name: "Order".to_owned(),
        kind: "interface".to_owned(),
        declaration_file: core_file.to_owned(),
        exported: true,
        package_public: true,
        external_references: 6,
        external_import_sites: 3,
        external_files: vec![svc_file.to_owned(), app_file.to_owned()],
        external_packages: vec!["@acme/service".to_owned(), "@acme/app".to_owned()],
        consumer_module_usage: vec![
            ConsumerModuleUsage {
                module: svc_file.to_owned(),
                package: "@acme/service".to_owned(),
                import_sites: 2,
                references: 4,
            },
            ConsumerModuleUsage {
                module: app_file.to_owned(),
                package: "@acme/app".to_owned(),
                import_sites: 1,
                references: 2,
            },
        ],
    }];

    let mut core_inventory = build_concept_inventory(
        "@acme/core",
        &[ConceptSymbolInput {
            id: order_id.to_owned(),
            name: "Order".to_owned(),
            kind: SymbolKind::Interface,
            declaration_file: core_file.to_owned(),
            declaration_package: "@acme/core".to_owned(),
            start_line: 1,
            exported: true,
        }],
        &[ConceptSurfaceInput {
            id: order_id.to_owned(),
            exported: true,
            package_public: true,
            external_references: 6,
            external_import_sites: 3,
        }],
        &[
            ConceptEvidenceInput {
                file: svc_file.to_owned(),
                package: "@acme/service".to_owned(),
                kind: ConceptRelationshipKind::Implements,
                line: 5,
                source: Some(ConceptEvidenceSource {
                    symbol_id: format!("{svc_file}#OrderImpl"),
                    name: "OrderImpl".to_owned(),
                    kind: SymbolKind::Class,
                }),
                target_id: order_id.to_owned(),
            },
            ConceptEvidenceInput {
                file: svc_file.to_owned(),
                package: "@acme/service".to_owned(),
                kind: ConceptRelationshipKind::ReturnType,
                line: 12,
                source: Some(ConceptEvidenceSource {
                    symbol_id: format!("{svc_file}#createOrder"),
                    name: "createOrder".to_owned(),
                    kind: SymbolKind::Function,
                }),
                target_id: order_id.to_owned(),
            },
            ConceptEvidenceInput {
                file: app_file.to_owned(),
                package: "@acme/app".to_owned(),
                kind: ConceptRelationshipKind::TypeReference,
                line: 8,
                source: Some(ConceptEvidenceSource {
                    symbol_id: format!("{app_file}#renderOrder"),
                    name: "renderOrder".to_owned(),
                    kind: SymbolKind::Function,
                }),
                target_id: order_id.to_owned(),
            },
        ],
        &ConceptInventoryPolicy::default(),
    );
    let core_dist =
        analyze_concept_distribution(&core_inventory, None, &ConceptDistributionPolicy::default());
    attach_concept_distribution(&mut core_inventory, &core_dist);

    let overlap_policy = ConceptOverlapPolicy::default();
    let core_plan = generate_overlap_pairs(
        "@acme/core",
        &[],
        &[],
        &core_inventory,
        None,
        &overlap_policy,
    );
    let core_overlap =
        analyze_concept_overlap(&core_plan, &core_inventory, None, &[], &overlap_policy);

    let mut decls: BTreeMap<String, BTreeMap<String, OwnershipDeclarationInput>> = BTreeMap::new();
    decls.entry(svc_file.to_owned()).or_default().insert(
        "createOrder".to_owned(),
        OwnershipDeclarationInput {
            bodied_members: None,
            contract_like: false,
            end_line: 20,
            kind: "function".to_owned(),
            name: "createOrder".to_owned(),
            start_line: 10,
        },
    );
    let mut pkg_by_file: FxHashMap<String, String> = FxHashMap::default();
    pkg_by_file.insert(core_file.to_owned(), "@acme/core".to_owned());
    pkg_by_file.insert(svc_file.to_owned(), "@acme/service".to_owned());
    pkg_by_file.insert(app_file.to_owned(), "@acme/app".to_owned());
    let empty_roles = FxHashMap::default();

    let core_ownership = analyze_concept_ownership(
        &ConceptOwnershipInput {
            target: "@acme/core",
            inventory: &core_inventory,
            overlap: &core_overlap,
            declarations_by_file: &decls,
            package_by_file: &pkg_by_file,
            architecture_signals: &[],
            anchor: None,
            temporal: None,
        },
        &ConceptOwnershipPolicy::default(),
    );
    let core_locality = analyze_concept_behavioral_locality(
        &ConceptBehavioralLocalityInput {
            target: "@acme/core",
            inventory: &core_inventory,
            overlap: &core_overlap,
            ownership: &core_ownership,
            package_by_file: &pkg_by_file,
            module_edges: &[
                ModuleEdgeInput {
                    from_file: svc_file.to_owned(),
                    to_file: core_file.to_owned(),
                },
                ModuleEdgeInput {
                    from_file: app_file.to_owned(),
                    to_file: svc_file.to_owned(),
                },
            ],
            module_roles: &empty_roles,
            anchor: None,
            temporal: None,
        },
        &BehavioralLocalityPolicy::default(),
    );

    let core_boundary = BoundaryInteractionReport {
        target: "@acme/core".to_owned(),
        summary: BoundaryInteractionSummary {
            incoming: BoundaryInteractionTotals {
                packages: 1,
                module_edges: 2,
                import_sites: 3,
                references: Some(6),
                symbols: 1,
            },
            outgoing: BoundaryInteractionTotals {
                packages: 0,
                module_edges: 0,
                import_sites: 0,
                references: Some(0),
                symbols: 0,
            },
            through_paths: 0,
        },
        incoming: vec![BoundaryInteraction {
            from: "@acme/service".to_owned(),
            to: "@acme/core".to_owned(),
            module_edges: 2,
            import_sites: 3,
            symbols: BoundarySymbolsSummary {
                distinct: 1,
                package_public: Some(1),
                references: Some(6),
                references_per_symbol: Some(6.0),
            },
            usage: BoundaryUsageSummary {
                namespace: UsageNamespace::Type,
                type_only_symbols: 1,
                value_only_symbols: 0,
                both_symbols: 0,
            },
            surface_coverage: Some(1.0),
            breadth: BoundaryBreadth {
                source_modules: 1,
                destination_modules: 1,
            },
            concentration: BoundaryConcentration {
                source_module_share: 1.0,
                destination_module_share: 1.0,
            },
            source_modules: vec![BoundaryModuleContribution {
                module: svc_file.to_owned(),
                module_edges: 2,
                import_sites: 3,
                references: Some(6),
                symbols: 1,
                share: 1.0,
            }],
            destination_modules: vec![BoundaryModuleContribution {
                module: core_file.to_owned(),
                module_edges: 2,
                import_sites: 3,
                references: Some(6),
                symbols: 1,
                share: 1.0,
            }],
        }],
        outgoing: Vec::new(),
    };

    let core_recentering = analyze_concept_recentering_candidates(
        &RecenteringCandidateInput {
            inventory: &core_inventory,
            overlap: &core_overlap,
            ownership: &core_ownership,
            locality: &core_locality,
            boundary_interactions: &core_boundary,
            incoming_concentration: &[],
            anchors: &[],
        },
        &ConceptRecenteringPolicy::default(),
    );

    let full_graph = DirectedGraph::new(
        ["@acme/app", "@acme/service", "@acme/core"],
        [
            ("@acme/app", "@acme/service"),
            ("@acme/service", "@acme/core"),
        ],
    );
    let gravity_all: BTreeMap<_, _> = measure_gravity(&full_graph).into_iter().collect();

    let make_empty_evo = |pkg: &str, path: &str, bi: &BoundaryInteractionReport| {
        let target_evo = EvolutionTarget {
            package_name: Some(pkg.to_owned()),
            rel_path: path.to_owned(),
        };
        let history = GitHistory::Unavailable {
            reason: GitHistoryUnavailableReason::NotCollected,
        };
        let g = WorkspaceModuleGraph::default();
        let churn = analyze_churn(&history, &target_evo, &policy.churn);
        let coupling = analyze_change_coupling(
            &history,
            &target_evo,
            &g,
            &policy.change_coupling,
            &policy.history,
            None,
        );
        let radius = analyze_change_radius(
            &history,
            &target_evo,
            &g,
            &policy.change_radius,
            &policy.history,
            None,
        );
        let evo_pressure = analyze_evolutionary_pressure(
            &EvolutionaryPressureInput {
                target: pkg.to_owned(),
                primary_consumer: None,
                gravity_modules: vec![],
                function_counts_by_file: FxHashMap::default(),
                leaf_profile_evidence: None,
                boundary_interactions: bi.clone(),
                structural_pressure_signals: vec![],
                churn: churn.clone(),
                hotspots: HotspotReportInput::Unavailable {
                    reason: GitHistoryUnavailableReason::NotCollected,
                },
                change_coupling: coupling.clone(),
                change_radius: radius.clone(),
            },
            &policy.evolutionary_pressure,
        );
        (churn, coupling, radius, evo_pressure)
    };

    let make_empty_concepts = |pkg: &str, bi: &BoundaryInteractionReport| {
        let inv = build_concept_inventory(pkg, &[], &[], &[], &ConceptInventoryPolicy::default());
        let plan = generate_overlap_pairs(pkg, &[], &[], &inv, None, &overlap_policy);
        let ov = analyze_concept_overlap(&plan, &inv, None, &[], &overlap_policy);
        let empty_decls = BTreeMap::new();
        let empty_pkgs = FxHashMap::default();
        let own = analyze_concept_ownership(
            &ConceptOwnershipInput {
                target: pkg,
                inventory: &inv,
                overlap: &ov,
                declarations_by_file: &empty_decls,
                package_by_file: &empty_pkgs,
                architecture_signals: &[],
                anchor: None,
                temporal: None,
            },
            &ConceptOwnershipPolicy::default(),
        );
        let loc = analyze_concept_behavioral_locality(
            &ConceptBehavioralLocalityInput {
                target: pkg,
                inventory: &inv,
                overlap: &ov,
                ownership: &own,
                package_by_file: &empty_pkgs,
                module_edges: &[],
                module_roles: &empty_roles,
                anchor: None,
                temporal: None,
            },
            &BehavioralLocalityPolicy::default(),
        );
        let rec = analyze_concept_recentering_candidates(
            &RecenteringCandidateInput {
                inventory: &inv,
                overlap: &ov,
                ownership: &own,
                locality: &loc,
                boundary_interactions: bi,
                incoming_concentration: &[],
                anchors: &[],
            },
            &ConceptRecenteringPolicy::default(),
        );
        (inv, ov, own, loc, rec)
    };

    let (c_churn, c_coup, c_rad, c_ep) =
        make_empty_evo("@acme/core", "packages/core", &core_boundary);
    let core_report = assemble_surface_report(AssembleSurfaceReportInput {
        target: SurfaceTarget {
            name: Some("@acme/core".to_owned()),
            boundary_type: "package".to_owned(),
            path: "packages/core".to_owned(),
        },
        anchor: Some(SurfaceAnchor {
            target: "@acme/core".to_owned(),
            reason: Some("canonical domain kernel".to_owned()),
        }),
        symbols: core_symbols,
        dependencies: SurfaceDependencies {
            incoming: vec![PackageConsumer {
                package: "@acme/service".to_owned(),
                references: 6,
                import_sites: 3,
                symbols_used: 1,
                reference_share: 1.0,
                surface_share: 1.0,
                module_edge_count: 1,
                module_edge_list: vec![ModuleDependencyEdge {
                    from_file: svc_file.to_owned(),
                    to_file: core_file.to_owned(),
                    type_only: Some(true),
                }],
            }],
            outgoing: vec![],
            consumer_packages: 1,
            dependency_packages: 0,
            average_symbol_distribution: 1.0,
            primary_consumer: None,
            shape_signals: vec![],
        },
        dependency_gravity: gravity_all.clone(),
        module_gravity: vec![SurfaceModuleGravity {
            id: core_file.to_owned(),
            role: Some(ModuleRole {
                entrypoint: false,
                kind: ModuleRoleKind::Internal,
                own_declarations: 1,
                re_exports: 0,
            }),
            file_kind: Some(FileKind::Source),
            fan_in: 1,
            fan_out: 0,
            transitive_dependencies: 0,
            transitive_dependents: 2,
        }],
        architectural_profile: vec![],
        boundary_interactions: core_boundary,
        structural_pressure: StructuralPressureResult {
            target: "@acme/core".to_owned(),
            signals: vec![],
            boundaries: vec![],
        },
        local_complexity: SurfaceLocalComplexity {
            functions: vec![],
            summary: serde_json::json!({}),
        },
        opportunities: vec![],
        ineligible_operations: vec![],
        plans: vec![],
        operators: vec![],
        churn: c_churn,
        hotspots: vec![],
        change_coupling: c_coup,
        change_radius: c_rad,
        evolutionary_pressure: c_ep,
        concept_inventory: core_inventory,
        concept_overlap: core_overlap,
        concept_ownership: core_ownership,
        concept_behavioral_locality: core_locality,
        recentering_candidates: core_recentering,
    });

    let svc_boundary = BoundaryInteractionReport {
        target: "@acme/service".to_owned(),
        summary: BoundaryInteractionSummary {
            incoming: BoundaryInteractionTotals {
                packages: 1,
                module_edges: 1,
                import_sites: 2,
                references: Some(2),
                symbols: 1,
            },
            outgoing: BoundaryInteractionTotals {
                packages: 1,
                module_edges: 2,
                import_sites: 3,
                references: None,
                symbols: 1,
            },
            through_paths: 1,
        },
        incoming: vec![BoundaryInteraction {
            from: "@acme/app".to_owned(),
            to: "@acme/service".to_owned(),
            module_edges: 1,
            import_sites: 2,
            symbols: BoundarySymbolsSummary {
                distinct: 1,
                package_public: Some(1),
                references: Some(2),
                references_per_symbol: Some(2.0),
            },
            usage: BoundaryUsageSummary {
                namespace: UsageNamespace::Value,
                type_only_symbols: 0,
                value_only_symbols: 1,
                both_symbols: 0,
            },
            surface_coverage: Some(1.0),
            breadth: BoundaryBreadth {
                source_modules: 1,
                destination_modules: 1,
            },
            concentration: BoundaryConcentration {
                source_module_share: 1.0,
                destination_module_share: 1.0,
            },
            source_modules: vec![BoundaryModuleContribution {
                module: app_file.to_owned(),
                module_edges: 1,
                import_sites: 2,
                references: Some(2),
                symbols: 1,
                share: 1.0,
            }],
            destination_modules: vec![BoundaryModuleContribution {
                module: svc_file.to_owned(),
                module_edges: 1,
                import_sites: 2,
                references: Some(2),
                symbols: 1,
                share: 1.0,
            }],
        }],
        outgoing: vec![BoundaryInteraction {
            from: "@acme/service".to_owned(),
            to: "@acme/core".to_owned(),
            module_edges: 2,
            import_sites: 3,
            symbols: BoundarySymbolsSummary {
                distinct: 1,
                package_public: None,
                references: None,
                references_per_symbol: None,
            },
            usage: BoundaryUsageSummary {
                namespace: UsageNamespace::Type,
                type_only_symbols: 1,
                value_only_symbols: 0,
                both_symbols: 0,
            },
            surface_coverage: None,
            breadth: BoundaryBreadth {
                source_modules: 1,
                destination_modules: 1,
            },
            concentration: BoundaryConcentration {
                source_module_share: 1.0,
                destination_module_share: 1.0,
            },
            source_modules: vec![BoundaryModuleContribution {
                module: svc_file.to_owned(),
                module_edges: 2,
                import_sites: 3,
                references: None,
                symbols: 1,
                share: 1.0,
            }],
            destination_modules: vec![BoundaryModuleContribution {
                module: core_file.to_owned(),
                module_edges: 2,
                import_sites: 3,
                references: None,
                symbols: 1,
                share: 1.0,
            }],
        }],
    };

    let (s_churn, s_coup, s_rad, s_ep) =
        make_empty_evo("@acme/service", "packages/service", &svc_boundary);
    let (s_inv, s_ov, s_own, s_loc, s_rec) = make_empty_concepts("@acme/service", &svc_boundary);
    let svc_report = assemble_surface_report(AssembleSurfaceReportInput {
        target: SurfaceTarget {
            name: Some("@acme/service".to_owned()),
            boundary_type: "package".to_owned(),
            path: "packages/service".to_owned(),
        },
        anchor: None,
        symbols: vec![],
        dependencies: SurfaceDependencies {
            incoming: vec![PackageConsumer {
                package: "@acme/app".to_owned(),
                references: 2,
                import_sites: 2,
                symbols_used: 1,
                reference_share: 1.0,
                surface_share: 1.0,
                module_edge_count: 1,
                module_edge_list: vec![ModuleDependencyEdge {
                    from_file: app_file.to_owned(),
                    to_file: svc_file.to_owned(),
                    type_only: Some(false),
                }],
            }],
            outgoing: vec![PackageDependency {
                package: "@acme/core".to_owned(),
                module_edges: 1,
                modules: vec![ModuleDependencyEdge {
                    from_file: svc_file.to_owned(),
                    to_file: core_file.to_owned(),
                    type_only: Some(true),
                }],
            }],
            consumer_packages: 1,
            dependency_packages: 1,
            average_symbol_distribution: 1.0,
            primary_consumer: None,
            shape_signals: vec![],
        },
        dependency_gravity: gravity_all.clone(),
        module_gravity: vec![SurfaceModuleGravity {
            id: svc_file.to_owned(),
            role: Some(ModuleRole {
                entrypoint: false,
                kind: ModuleRoleKind::Internal,
                own_declarations: 2,
                re_exports: 0,
            }),
            file_kind: Some(FileKind::Source),
            fan_in: 1,
            fan_out: 1,
            transitive_dependencies: 1,
            transitive_dependents: 1,
        }],
        architectural_profile: vec![],
        boundary_interactions: svc_boundary,
        structural_pressure: StructuralPressureResult {
            target: "@acme/service".to_owned(),
            signals: vec![],
            boundaries: vec![],
        },
        local_complexity: SurfaceLocalComplexity {
            functions: vec![],
            summary: serde_json::json!({}),
        },
        opportunities: vec![],
        ineligible_operations: vec![],
        plans: vec![],
        operators: vec![],
        churn: s_churn,
        hotspots: vec![],
        change_coupling: s_coup,
        change_radius: s_rad,
        evolutionary_pressure: s_ep,
        concept_inventory: s_inv,
        concept_overlap: s_ov,
        concept_ownership: s_own,
        concept_behavioral_locality: s_loc,
        recentering_candidates: s_rec,
    });

    let app_boundary = BoundaryInteractionReport {
        target: "@acme/app".to_owned(),
        summary: BoundaryInteractionSummary {
            incoming: BoundaryInteractionTotals {
                packages: 0,
                module_edges: 0,
                import_sites: 0,
                references: Some(0),
                symbols: 0,
            },
            outgoing: BoundaryInteractionTotals {
                packages: 1,
                module_edges: 1,
                import_sites: 2,
                references: None,
                symbols: 1,
            },
            through_paths: 0,
        },
        incoming: vec![],
        outgoing: vec![BoundaryInteraction {
            from: "@acme/app".to_owned(),
            to: "@acme/service".to_owned(),
            module_edges: 1,
            import_sites: 2,
            symbols: BoundarySymbolsSummary {
                distinct: 1,
                package_public: None,
                references: None,
                references_per_symbol: None,
            },
            usage: BoundaryUsageSummary {
                namespace: UsageNamespace::Value,
                type_only_symbols: 0,
                value_only_symbols: 1,
                both_symbols: 0,
            },
            surface_coverage: None,
            breadth: BoundaryBreadth {
                source_modules: 1,
                destination_modules: 1,
            },
            concentration: BoundaryConcentration {
                source_module_share: 1.0,
                destination_module_share: 1.0,
            },
            source_modules: vec![BoundaryModuleContribution {
                module: app_file.to_owned(),
                module_edges: 1,
                import_sites: 2,
                references: None,
                symbols: 1,
                share: 1.0,
            }],
            destination_modules: vec![BoundaryModuleContribution {
                module: svc_file.to_owned(),
                module_edges: 1,
                import_sites: 2,
                references: None,
                symbols: 1,
                share: 1.0,
            }],
        }],
    };

    let (a_churn, a_coup, a_rad, a_ep) = make_empty_evo("@acme/app", "packages/app", &app_boundary);
    let (a_inv, a_ov, a_own, a_loc, a_rec) = make_empty_concepts("@acme/app", &app_boundary);
    let app_report = assemble_surface_report(AssembleSurfaceReportInput {
        target: SurfaceTarget {
            name: Some("@acme/app".to_owned()),
            boundary_type: "package".to_owned(),
            path: "packages/app".to_owned(),
        },
        anchor: None,
        symbols: vec![],
        dependencies: SurfaceDependencies {
            incoming: vec![],
            outgoing: vec![PackageDependency {
                package: "@acme/service".to_owned(),
                module_edges: 1,
                modules: vec![ModuleDependencyEdge {
                    from_file: app_file.to_owned(),
                    to_file: svc_file.to_owned(),
                    type_only: Some(false),
                }],
            }],
            consumer_packages: 0,
            dependency_packages: 1,
            average_symbol_distribution: 0.0,
            primary_consumer: None,
            shape_signals: vec![],
        },
        dependency_gravity: gravity_all,
        module_gravity: vec![SurfaceModuleGravity {
            id: app_file.to_owned(),
            role: Some(ModuleRole {
                entrypoint: true,
                kind: ModuleRoleKind::Aggregator,
                own_declarations: 0,
                re_exports: 1,
            }),
            file_kind: Some(FileKind::Source),
            fan_in: 0,
            fan_out: 1,
            transitive_dependencies: 2,
            transitive_dependents: 0,
        }],
        architectural_profile: vec![],
        boundary_interactions: app_boundary,
        structural_pressure: StructuralPressureResult {
            target: "@acme/app".to_owned(),
            signals: vec![],
            boundaries: vec![],
        },
        local_complexity: SurfaceLocalComplexity {
            functions: vec![],
            summary: serde_json::json!({}),
        },
        opportunities: vec![],
        ineligible_operations: vec![],
        plans: vec![],
        operators: vec![],
        churn: a_churn,
        hotspots: vec![],
        change_coupling: a_coup,
        change_radius: a_rad,
        evolutionary_pressure: a_ep,
        concept_inventory: a_inv,
        concept_overlap: a_ov,
        concept_ownership: a_own,
        concept_behavioral_locality: a_loc,
        recentering_candidates: a_rec,
    });

    vec![core_report, svc_report, app_report]
}
