use std::collections::BTreeMap;

use rustc_hash::{FxHashMap, FxHashSet};

use spyglass_core::concepts::distribution::{
    ConceptDistributionPolicy, analyze_concept_distribution, attach_concept_distribution,
};
use spyglass_core::concepts::inventory::{
    ConceptEvidenceInput, ConceptEvidenceSource, ConceptInventoryPolicy,
    ConceptRelationshipKind as InventoryRelationshipKind, ConceptSeedKind as InventorySeedKind,
    ConceptSurfaceInput, ConceptSymbolInput, SymbolKind as InventorySymbolKind,
    build_concept_inventory,
};
use spyglass_core::concepts::locality::{
    BehavioralLocalityPolicy, ConceptBehavioralLocalityInput, ModuleEdgeInput,
    analyze_concept_behavioral_locality,
};
use spyglass_core::concepts::overlap::{
    ConceptAssignability, ConceptOverlapPolicy, OverlapConversionInput, OverlapDeclarationInput,
    OverlapPairStructuralInput, analyze_concept_overlap, generate_overlap_pairs,
};
use spyglass_core::concepts::ownership::{
    ConceptOwnershipInput, ConceptOwnershipPolicy, OwnershipClassMemberInput,
    OwnershipDeclarationInput, analyze_concept_ownership,
};
use spyglass_core::concepts::recentering::{
    ConceptRecenteringPolicy, RecenteringCandidateInput, analyze_concept_recentering_candidates,
};
use spyglass_core::config::AnalysisPolicy;
use spyglass_core::config::policy::ANALYSIS_POLICY_VERSION;
use spyglass_core::discovery::{FileKind, ModuleRoleKind};
use spyglass_core::evolution::churn::{
    EvolutionTarget, GitHistory, ROOT_OWNER, WorkspaceModuleGraph, analyze_churn,
};
use spyglass_core::evolution::coupling::{
    ChangeCouplingReport, FileChangeCouplingPair, analyze_change_coupling,
};
use spyglass_core::evolution::hotspots::FileHotspot;
use spyglass_core::evolution::pressure::{
    ArchitecturalIntentProfile, EvidenceValue, EvolutionaryPressureInput, HotspotFileRef,
    HotspotReportInput, HotspotSummaryInput, ModuleGravitySummary, ProfileEvidenceItem,
    StructuralPressureSignalInput, analyze_evolutionary_pressure,
};
use spyglass_core::evolution::radius::analyze_change_radius;
use spyglass_core::internals::pipeline::PackageInternals;
use spyglass_core::surface::boundary_interactions::{
    BoundaryInteractionInput, BoundaryModuleEdge, BoundarySurfaceSymbol, ConsumerSymbolUsage,
    IncomingBoundaryConsumer, OutgoingBoundaryDependency, OutgoingImportSite, UsageNamespace,
    analyze_boundary_interactions,
};
use spyglass_core::surface::dependencies::{
    PackageConsumer, PackageDependency, SurfaceDependencies,
};
use spyglass_core::surface::gravity::GravityMetrics;
use spyglass_core::surface::pressure::{StructuralPressureInput, analyze_structural_pressure};
use spyglass_core::surface::profile::ArchitecturalProfileSignal;
use spyglass_core::surface::report::{
    SURFACE_REPORT_SCHEMA_VERSION, SurfaceLocalComplexity, SurfaceModuleGravity, SurfaceReport,
    SurfaceTarget,
};
use spyglass_ts::types::{
    OverlapPairFacts, OverlapPairQuery, PackageLocalFacts, WorkspacePackageFacts, WorkspaceSnapshot,
};

use crate::discovery::DiscoveredPackage;
use crate::surface_envelope::{
    HotspotReportV35, SurfaceCoreInputV35, SurfaceReportV35, build_surface_core_v35,
};

use super::evolution::{
    build_temporal_distribution, build_temporal_locality, build_temporal_ownership,
    compute_incoming_module_concentration,
};
use super::graph::owner_package_of_file;

pub struct SurfaceBuildContext<'a> {
    pub packages: &'a [DiscoveredPackage],
    pub snapshot: &'a WorkspaceSnapshot,
    pub workspace_files: &'a BTreeMap<String, String>,
    pub package_patterns: &'a [String],
    pub git_history: &'a GitHistory,
    pub module_graph: &'a WorkspaceModuleGraph,
    pub package_gravity: &'a BTreeMap<String, GravityMetrics>,
    pub module_gravity: &'a BTreeMap<String, GravityMetrics>,
    pub policy: &'a AnalysisPolicy,
}

pub(crate) fn compute_public_symbol_ids<'a>(
    pkg: &DiscoveredPackage,
    local_facts: Option<&'a PackageLocalFacts>,
    pkg_facts: Option<&'a WorkspacePackageFacts>,
) -> FxHashSet<&'a str> {
    let mut public_ids: FxHashSet<&'a str> = FxHashSet::default();
    if let Some(lf) = local_facts {
        for sym in &lf.symbols {
            if sym.package_public {
                public_ids.insert(sym.id.as_str());
            }
        }
        return public_ids;
    }
    let Some(pf) = pkg_facts else {
        return public_ids;
    };
    let has_wildcard = pkg.export_subpaths.iter().any(|s| s.contains('*'));
    let entrypoints_resolvable = pkg.boundary_type == "package"
        && !has_wildcard
        && !pf.export_graph.entrypoints.is_empty()
        && pf.export_graph.entrypoints.iter().all(|ep| ep.resolved);
    if entrypoints_resolvable {
        let mut exposed_ids: FxHashSet<&'a str> = FxHashSet::default();
        for ep in &pf.export_graph.entrypoints {
            for id in ep.exposed_symbols.keys() {
                exposed_ids.insert(id.as_str());
            }
        }
        for sym in &pf.symbols {
            if sym.exported && exposed_ids.contains(sym.id.as_str()) {
                public_ids.insert(sym.id.as_str());
            }
        }
    } else {
        for sym in &pf.symbols {
            if sym.exported {
                public_ids.insert(sym.id.as_str());
            }
        }
    }
    public_ids
}

pub fn build_surface_report_for_package<F>(
    pkg: &DiscoveredPackage,
    ctx: &SurfaceBuildContext<'_>,
    local_facts: Option<&PackageLocalFacts>,
    _internals: Option<&PackageInternals>,
    mut evaluate_overlap_pairs: F,
) -> SurfaceReportV35
where
    F: FnMut(&[OverlapPairQuery]) -> Vec<OverlapPairFacts>,
{
    let target_id = pkg.id.as_str();
    let pkg_facts = ctx.snapshot.packages.get(&pkg.path);
    let path_to_id: FxHashMap<&str, &str> = ctx
        .packages
        .iter()
        .map(|p| (p.path.as_str(), p.id.as_str()))
        .collect();

    let target = SurfaceTarget {
        name: pkg.name.clone(),
        boundary_type: pkg.boundary_type.clone(),
        path: pkg.path.clone(),
    };
    let anchor = None;

    let evo_target = EvolutionTarget {
        rel_path: pkg.path.clone(),
        package_name: pkg.name.clone(),
    };
    let churn = analyze_churn(ctx.git_history, &evo_target, &ctx.policy.churn);

    let core = build_surface_core_v35(&SurfaceCoreInputV35 {
        pkg,
        all_packages: ctx.packages,
        target: &target,
        anchor: anchor.as_ref(),
        churn: &churn,
        pkg_facts,
        local_facts,
        file_imports: Some(&ctx.snapshot.file_imports),
        workspace_files: Some(ctx.workspace_files),
        package_patterns: ctx.package_patterns,
        module_graph: ctx.module_graph,
        package_gravity: ctx.package_gravity,
        module_gravity: ctx.module_gravity,
        policy: ctx.policy,
    });

    let boundary_symbols: Vec<BoundarySurfaceSymbol> = core
        .symbols
        .iter()
        .map(|s| BoundarySurfaceSymbol {
            id: s.id.clone(),
            declaration_file: s.declaration_file.clone(),
            package_public: s.package_public,
            consumer_module_usage: s
                .consumer_module_usage
                .iter()
                .filter(|u| u.package != ROOT_OWNER && u.package != target_id)
                .cloned()
                .collect(),
        })
        .collect();

    let incoming_boundary_consumers: Vec<IncomingBoundaryConsumer> = core
        .dependencies
        .incoming
        .iter()
        .filter(|c| c.package != ROOT_OWNER && c.package != target_id)
        .map(|consumer| {
            let mut symbols: Vec<ConsumerSymbolUsage> = consumer
                .symbols
                .iter()
                .map(|s| ConsumerSymbolUsage {
                    symbol_id: s.symbol_id.clone(),
                    import_sites: s.import_sites,
                    references: s.references,
                    usage_namespace: s.usage_namespace,
                })
                .collect();
            symbols.sort_by(|a, b| a.symbol_id.cmp(&b.symbol_id));
            let module_edges: Vec<BoundaryModuleEdge> = consumer
                .module_edges
                .iter()
                .map(|e| BoundaryModuleEdge {
                    from_file: e.from_file.clone(),
                    to_file: e.to_file.clone(),
                    type_only: e.type_only,
                })
                .collect();
            IncomingBoundaryConsumer {
                package: consumer.package.clone(),
                usage_namespace: consumer.usage_namespace,
                module_edges,
                symbols,
            }
        })
        .collect();

    let outgoing_boundary_deps: Vec<OutgoingBoundaryDependency> = core
        .dependencies
        .outgoing
        .iter()
        .filter(|d| d.package != ROOT_OWNER && d.package != target_id)
        .map(|dep| OutgoingBoundaryDependency {
            package: dep.package.clone(),
            modules: dep
                .modules
                .iter()
                .map(|e| BoundaryModuleEdge {
                    from_file: e.from_file.clone(),
                    to_file: e.to_file.clone(),
                    type_only: e.type_only,
                })
                .collect(),
        })
        .collect();

    let outgoing_import_sites: Vec<OutgoingImportSite> = pkg_facts
        .map(|pf| {
            pf.outgoing_imports
                .iter()
                .filter_map(|imp| {
                    let dep_pkg = owner_package_of_file(&imp.imported_file, ctx.packages)
                        .or_else(|| owner_package_of_file(&imp.declaration_module, ctx.packages))?;
                    if dep_pkg == target_id {
                        return None;
                    }
                    Some(OutgoingImportSite {
                        declaration_module: imp.declaration_module.clone(),
                        package: dep_pkg.to_owned(),
                        source_module: imp.source_module.clone(),
                        symbol_key: imp.symbol_key.clone(),
                        symbol_name: imp.symbol_name.clone(),
                        type_declaration: imp.type_declaration,
                        type_only: imp.type_only,
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    let boundary_interactions = analyze_boundary_interactions(
        &BoundaryInteractionInput {
            target: target_id.to_owned(),
            package_public_symbols: core.summary.package_public_symbols,
            symbols: boundary_symbols,
            incoming: incoming_boundary_consumers,
            outgoing: outgoing_boundary_deps,
        },
        &outgoing_import_sites,
    );

    let branch_heavy_threshold = ctx
        .policy
        .structural_pressure
        .internal_branch_heavy_control_flow;
    let mut branch_heavy_functions = 0usize;
    let mut function_counts_by_file: FxHashMap<String, usize> = FxHashMap::default();
    for func in &core.local_complexity.functions {
        *function_counts_by_file
            .entry(func.file.clone())
            .or_insert(0) += 1;
        if func.metrics.decisions.control_flow >= branch_heavy_threshold {
            branch_heavy_functions += 1;
        }
    }

    let target_gravity = &core.dependency_gravity.target;
    let fan_in = target_gravity.direct.fan_in;
    let fan_out = target_gravity.direct.fan_out;
    let dependency_reach = target_gravity.reach.dependencies;
    let upstream_depth = target_gravity.depth.upstream;
    let downstream_depth = target_gravity.depth.downstream;

    let max_module_depth = core
        .dependency_gravity
        .modules
        .iter()
        .map(|m| m.depth.downstream.max(m.depth.upstream))
        .max()
        .unwrap_or(0);
    let mut top_internal_module: Option<(String, usize)> = None;
    for m in &core.dependency_gravity.modules {
        if m.file_kind == Some(FileKind::Source)
            && m.role.map(|r| r.kind) != Some(ModuleRoleKind::Aggregator)
        {
            let better = top_internal_module
                .as_ref()
                .is_none_or(|(_, best_fan_in)| m.direct.fan_in > *best_fan_in);
            if better {
                top_internal_module = Some((m.node.id.clone(), m.direct.fan_in));
            }
        }
    }

    let target_intent = ArchitecturalIntentProfile {
        anchored: core.architectural_profile.target.intent.anchored,
        anchor_reason: core
            .architectural_profile
            .target
            .intent
            .anchor_reason
            .clone(),
        designed_exports: core.architectural_profile.target.intent.designed_exports,
        publishable: core.architectural_profile.target.intent.publishable,
    };

    let structural_pressure = analyze_structural_pressure(
        &StructuralPressureInput {
            target_id: target_id.to_owned(),
            intent: target_intent,
            package_public_symbols: core.summary.package_public_symbols,
            export_utilization: core.summary.export_utilization,
            unused_external_exports: core.summary.unused_external_exports,
            primary_consumer_package: core
                .dependencies
                .primary_consumer
                .as_ref()
                .map(|p| p.package.clone()),
            primary_consumer_share: core
                .dependencies
                .primary_consumer
                .as_ref()
                .map(|p| p.reference_share),
            consumer_packages: core.dependencies.consumer_packages,
            fan_in,
            fan_out,
            dependency_reach,
            upstream_depth,
            downstream_depth,
            max_module_depth,
            top_internal_module,
            branch_heavy_functions,
            boundary_interactions: boundary_interactions.clone(),
        },
        &ctx.policy.structural_pressure,
    );

    let change_coupling = analyze_change_coupling(
        ctx.git_history,
        &evo_target,
        ctx.module_graph,
        &ctx.policy.change_coupling,
        &ctx.policy.history,
        ctx.policy.churn.window_days,
    );
    let change_radius = analyze_change_radius(
        ctx.git_history,
        &evo_target,
        ctx.module_graph,
        &ctx.policy.change_radius,
        &ctx.policy.history,
        ctx.policy.churn.window_days,
    );

    let module_roles_map: FxHashMap<String, ModuleRoleKind> = core
        .dependency_gravity
        .modules
        .iter()
        .filter_map(|m| m.role.map(|r| (m.node.id.clone(), r.kind)))
        .collect();

    let gravity_modules: Vec<ModuleGravitySummary> = core
        .dependency_gravity
        .modules
        .iter()
        .map(|m| ModuleGravitySummary {
            id: m.node.id.clone(),
            fan_in: m.direct.fan_in,
            fan_out: m.direct.fan_out,
            role: m.role.map(|r| r.kind),
        })
        .collect();

    let hotspot_report_input = match &core.hotspots {
        HotspotReportV35::Available(data) => HotspotReportInput::Available(HotspotSummaryInput {
            hotspots: data.files.len(),
            files: data
                .files
                .iter()
                .map(|h| HotspotFileRef {
                    file: h.file.clone(),
                    module_fan_in: h
                        .architecture
                        .as_ref()
                        .and_then(|a| a.module_gravity.map(|g| g.fan_in)),
                })
                .collect(),
        }),
        HotspotReportV35::Unavailable(u) => HotspotReportInput::Unavailable { reason: u.reason },
    };

    let pressure_signal_inputs: Vec<StructuralPressureSignalInput> = structural_pressure
        .signals
        .iter()
        .map(|sig| StructuralPressureSignalInput {
            kind: sig.kind,
            intent: sig.intent.clone(),
            evidence: sig.evidence.clone(),
        })
        .collect();

    let leaf_profile_evidence = core
        .architectural_profile
        .target
        .signals
        .iter()
        .find(|s| s.signal == ArchitecturalProfileSignal::LeafLike)
        .map(|sig| {
            sig.evidence
                .iter()
                .map(|item| ProfileEvidenceItem {
                    metric: item.metric.clone(),
                    value: json_to_evidence_value(&item.value),
                })
                .collect()
        });

    let evolutionary_pressure = analyze_evolutionary_pressure(
        &EvolutionaryPressureInput {
            target: target_id.to_owned(),
            primary_consumer: core
                .dependencies
                .primary_consumer
                .as_ref()
                .map(|p| p.package.clone()),
            gravity_modules,
            function_counts_by_file,
            leaf_profile_evidence,
            boundary_interactions: boundary_interactions.clone(),
            structural_pressure_signals: pressure_signal_inputs,
            churn: churn.clone(),
            hotspots: hotspot_report_input,
            change_coupling: change_coupling.clone(),
            change_radius: change_radius.clone(),
        },
        &ctx.policy.evolutionary_pressure,
    );

    let concept_inventory_policy =
        ConceptInventoryPolicy::from_seed_kind_names(&ctx.policy.extraction.seed_kinds);
    let concept_symbols: Vec<ConceptSymbolInput> = pkg_facts
        .map(|pf| {
            pf.symbols
                .iter()
                .map(|s| ConceptSymbolInput {
                    id: s.id.clone(),
                    name: s.name.clone(),
                    kind: InventorySymbolKind::from_str_lossy(&s.kind),
                    declaration_file: s.declaration_file.clone(),
                    declaration_package: target_id.to_owned(),
                    start_line: s.start_line,
                    exported: s.exported,
                })
                .collect()
        })
        .unwrap_or_default();
    let concept_surface: Vec<ConceptSurfaceInput> = core
        .symbols
        .iter()
        .map(|s| ConceptSurfaceInput {
            id: s.id.clone(),
            exported: s.exported,
            package_public: s.package_public,
            external_references: s.external_references,
            external_import_sites: s.external_import_sites,
        })
        .collect();
    let concept_evidence: Vec<ConceptEvidenceInput> = pkg_facts
        .map(|pf| {
            pf.concept_evidence
                .iter()
                .filter_map(|ev| {
                    let kind = InventoryRelationshipKind::parse(&ev.kind)?;
                    let owner = ctx.module_graph.owner_of(&ev.file).to_owned();
                    Some(ConceptEvidenceInput {
                        file: ev.file.clone(),
                        package: owner,
                        kind,
                        line: ev.line,
                        source: ev.source.as_ref().map(|s| ConceptEvidenceSource {
                            symbol_id: s.symbol_id.clone(),
                            name: s.name.clone(),
                            kind: InventorySymbolKind::from_str_lossy(&s.kind),
                        }),
                        target_id: ev.target_id.clone(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    let mut concept_inventory = build_concept_inventory(
        target_id,
        &concept_symbols,
        &concept_surface,
        &concept_evidence,
        &concept_inventory_policy,
    );

    let concept_coupling_pairs: &[FileChangeCouplingPair] = match &change_coupling {
        ChangeCouplingReport::Available(d) => &d.file_pairs,
        ChangeCouplingReport::Unavailable { .. } => &[],
    };
    let temporal_dist = build_temporal_distribution(
        &churn,
        &core.hotspots,
        &change_coupling,
        concept_coupling_pairs,
    );
    let dist_report = analyze_concept_distribution(
        &concept_inventory,
        temporal_dist.as_ref(),
        &ConceptDistributionPolicy::default(),
    );
    attach_concept_distribution(&mut concept_inventory, &dist_report);

    let overlap_policy = ConceptOverlapPolicy::default();
    let overlap_decls: Vec<OverlapDeclarationInput> = ctx
        .snapshot
        .overlap
        .declarations
        .iter()
        .filter_map(|d| {
            let kind = InventorySeedKind::parse(&d.kind)?;
            let owner = ctx.module_graph.owner_of(&d.file).to_owned();
            let seed_of_packages: Vec<String> = d
                .seed_of_packages
                .iter()
                .map(|p| {
                    path_to_id
                        .get(p.as_str())
                        .copied()
                        .unwrap_or(p.as_str())
                        .to_owned()
                })
                .collect();
            Some(OverlapDeclarationInput {
                declaration_key: d.declaration_key.clone(),
                file: d.file.clone(),
                id: d.id.clone(),
                kind,
                name: d.name.clone(),
                package: owner,
                seed_of_packages,
                syntax_properties: d.syntax_properties.clone(),
            })
        })
        .collect();
    let overlap_convs: Vec<OverlapConversionInput> = ctx
        .snapshot
        .overlap
        .conversions
        .iter()
        .map(|c| OverlapConversionInput {
            file: c.file.clone(),
            from_id: c.from_id.clone(),
            from_key: c.from_key.clone(),
            function: c.function.clone(),
            to_id: c.to_id.clone(),
            to_key: c.to_key.clone(),
        })
        .collect();

    let coupling_slice = (!concept_coupling_pairs.is_empty()).then_some(concept_coupling_pairs);
    let overlap_plan = generate_overlap_pairs(
        target_id,
        &overlap_decls,
        &overlap_convs,
        &concept_inventory,
        coupling_slice,
        &overlap_policy,
    );
    let pair_queries: Vec<OverlapPairQuery> = overlap_plan
        .pairs
        .iter()
        .map(|p| OverlapPairQuery {
            left_key: p.left_key.clone(),
            right_key: p.right_key.clone(),
        })
        .collect();
    let evaluated_pairs: Vec<OverlapPairStructuralInput> = if pair_queries.is_empty() {
        Vec::new()
    } else {
        evaluate_overlap_pairs(&pair_queries)
            .into_iter()
            .map(to_overlap_pair_structural)
            .collect()
    };
    let concept_overlap = analyze_concept_overlap(
        &overlap_plan,
        &concept_inventory,
        coupling_slice,
        &evaluated_pairs,
        &overlap_policy,
    );

    let declarations_by_file = build_ownership_declarations(ctx.snapshot);
    let arch_signal_names: Vec<String> = core
        .architectural_profile
        .target
        .signals
        .iter()
        .map(|s| s.signal.as_str().to_owned())
        .collect();

    let aggregator_files: FxHashSet<String> = module_roles_map
        .iter()
        .filter_map(|(k, v)| (*v == ModuleRoleKind::Aggregator).then_some(k.clone()))
        .collect();
    let temporal_ownership = build_temporal_ownership(
        &churn,
        &core.hotspots,
        &change_coupling,
        concept_coupling_pairs,
        aggregator_files,
    );

    let concept_ownership = analyze_concept_ownership(
        &ConceptOwnershipInput {
            target: target_id,
            inventory: &concept_inventory,
            overlap: &concept_overlap,
            declarations_by_file: &declarations_by_file,
            package_by_file: &ctx.module_graph.owners,
            architecture_signals: &arch_signal_names,
            anchor: None,
            temporal: temporal_ownership.as_ref(),
        },
        &ConceptOwnershipPolicy::default(),
    );

    let in_boundary = |file: &str| -> bool {
        if pkg.path.is_empty() || pkg.path == "." {
            false
        } else {
            file == pkg.path
                || (file.starts_with(&pkg.path)
                    && file.as_bytes().get(pkg.path.len()) == Some(&b'/'))
        }
    };
    let mut locality_package_by_file: FxHashMap<String, String> = FxHashMap::default();
    for module in &ctx.module_graph.modules {
        if in_boundary(module) {
            locality_package_by_file.insert(module.clone(), target_id.to_owned());
            continue;
        }
        if let Some(owner) = ctx.module_graph.owners.get(module)
            && owner != ROOT_OWNER
        {
            locality_package_by_file.insert(module.clone(), owner.clone());
        }
    }
    let locality_edges: Vec<ModuleEdgeInput> = ctx
        .module_graph
        .edges
        .iter()
        .filter(|e| {
            locality_package_by_file.contains_key(&e.from_file)
                && locality_package_by_file.contains_key(&e.to_file)
        })
        .map(|e| ModuleEdgeInput {
            from_file: e.from_file.clone(),
            to_file: e.to_file.clone(),
        })
        .collect();
    let temporal_locality = build_temporal_locality(
        &churn,
        &core.hotspots,
        &change_coupling,
        concept_coupling_pairs,
    );

    let concept_behavioral_locality = analyze_concept_behavioral_locality(
        &ConceptBehavioralLocalityInput {
            target: target_id,
            inventory: &concept_inventory,
            overlap: &concept_overlap,
            ownership: &concept_ownership,
            package_by_file: &locality_package_by_file,
            module_edges: &locality_edges,
            module_roles: &module_roles_map,
            anchor: None,
            temporal: temporal_locality.as_ref(),
        },
        &BehavioralLocalityPolicy::default(),
    );

    let incoming_concentration = compute_incoming_module_concentration(&boundary_interactions);
    let recentering_candidates = analyze_concept_recentering_candidates(
        &RecenteringCandidateInput {
            inventory: &concept_inventory,
            overlap: &concept_overlap,
            ownership: &concept_ownership,
            locality: &concept_behavioral_locality,
            boundary_interactions: &boundary_interactions,
            incoming_concentration: &incoming_concentration,
            anchors: &[],
        },
        &ConceptRecenteringPolicy::default(),
    );

    SurfaceReportV35 {
        policy_version: ANALYSIS_POLICY_VERSION,
        schema_version: SURFACE_REPORT_SCHEMA_VERSION,
        target,
        anchor,
        architectural_profile: core.architectural_profile,
        boundary_interactions,
        change_coupling,
        change_radius,
        churn,
        concept_behavioral_locality,
        concept_inventory,
        concept_overlap,
        concept_ownership,
        dependencies: core.dependencies,
        dependency_gravity: core.dependency_gravity,
        evolutionary_pressure,
        hotspots: core.hotspots,
        ineligible_operations: core.ineligible_operations,
        local_complexity: core.local_complexity,
        operators: core.operators,
        opportunities: core.opportunities,
        plans: core.plans,
        recentering_candidates,
        structural_pressure,
        summary: core.summary,
        symbols: core.symbols,
    }
}

#[must_use]
pub fn to_ingest_surface_report(v35: &SurfaceReportV35) -> SurfaceReport {
    let incoming: Vec<PackageConsumer> = v35
        .dependencies
        .incoming
        .iter()
        .filter(|c| c.package != ROOT_OWNER)
        .map(|c| PackageConsumer {
            package: c.package.clone(),
            references: c.references,
            import_sites: c.import_sites,
            symbols_used: c.symbols_used,
            reference_share: c.reference_share,
            surface_share: c.surface_share,
            module_edge_count: c.module_edges.len(),
            module_edge_list: c.module_edges.clone(),
        })
        .collect();
    let outgoing: Vec<PackageDependency> = v35
        .dependencies
        .outgoing
        .iter()
        .filter(|d| d.package != ROOT_OWNER)
        .map(|d| PackageDependency {
            package: d.package.clone(),
            module_edges: d.module_edges,
            modules: d.modules.clone(),
        })
        .collect();
    let primary_consumer = v35
        .dependencies
        .primary_consumer
        .clone()
        .filter(|p| p.package != ROOT_OWNER);
    let dependencies = SurfaceDependencies {
        consumer_packages: incoming.len(),
        dependency_packages: outgoing.len(),
        incoming,
        outgoing,
        average_symbol_distribution: v35.dependencies.average_symbol_distribution,
        primary_consumer,
        shape_signals: v35.dependencies.shape_signals.clone(),
    };

    let t = &v35.dependency_gravity.target;
    let gravity_key = if t.node.id.is_empty() {
        ".".to_owned()
    } else {
        t.node.id.clone()
    };
    let mut dependency_gravity = BTreeMap::new();
    dependency_gravity.insert(
        gravity_key,
        GravityMetrics {
            fan_in: t.direct.fan_in,
            fan_out: t.direct.fan_out,
            transitive_dependents: t.transitive.dependents,
            transitive_dependencies: t.transitive.dependencies,
            dependent_reach: t.reach.dependents,
            dependency_reach: t.reach.dependencies,
            upstream_depth: t.depth.upstream,
            downstream_depth: t.depth.downstream,
            cycle_member: t.cycle.member,
            cycle_size: t.cycle.size,
        },
    );

    let module_gravity: Vec<SurfaceModuleGravity> = v35
        .dependency_gravity
        .modules
        .iter()
        .map(|m| SurfaceModuleGravity {
            id: m.node.id.clone(),
            role: m.role,
            file_kind: m.file_kind,
            fan_in: m.direct.fan_in,
            fan_out: m.direct.fan_out,
            transitive_dependencies: m.transitive.dependencies,
            transitive_dependents: m.transitive.dependents,
        })
        .collect();

    let architectural_profile: Vec<ArchitecturalProfileSignal> = v35
        .architectural_profile
        .target
        .signals
        .iter()
        .map(|s| s.signal)
        .collect();

    let hotspots: Vec<FileHotspot> = match &v35.hotspots {
        HotspotReportV35::Available(data) => data
            .files
            .iter()
            .map(|h| FileHotspot {
                file: h.file.clone(),
                commits: h.evolution.commits,
                commit_percentile: h.evolution.commit_percentile,
                complexity_percentile: h.rank.complexity_percentile,
                max_control_flow_decisions: h.complexity.control_flow_decisions.max,
                signals: h.signals.clone(),
            })
            .collect(),
        HotspotReportV35::Unavailable(_) => Vec::new(),
    };

    SurfaceReport {
        policy_version: v35.policy_version,
        schema_version: v35.schema_version,
        target: v35.target.clone(),
        anchor: v35.anchor.clone(),
        summary: v35.summary.clone(),
        symbols: Vec::new(),
        dependencies,
        dependency_gravity,
        dependency_gravity_population: Some(v35.dependency_gravity.population.packages),
        module_gravity,
        architectural_profile,
        boundary_interactions: v35.boundary_interactions.clone(),
        structural_pressure: v35.structural_pressure.clone(),
        local_complexity: SurfaceLocalComplexity {
            functions: Vec::new(),
            summary: serde_json::Value::Null,
        },
        opportunities: Vec::new(),
        ineligible_operations: Vec::new(),
        plans: Vec::new(),
        operators: Vec::new(),
        churn: v35.churn.clone(),
        hotspots,
        change_coupling: v35.change_coupling.clone(),
        change_radius: v35.change_radius.clone(),
        evolutionary_pressure: v35.evolutionary_pressure.clone(),
        concept_inventory: v35.concept_inventory.clone(),
        concept_overlap: v35.concept_overlap.clone(),
        concept_ownership: v35.concept_ownership.clone(),
        concept_behavioral_locality: v35.concept_behavioral_locality.clone(),
        recentering_candidates: v35.recentering_candidates.clone(),
    }
}

fn json_to_evidence_value(value: &serde_json::Value) -> EvidenceValue {
    match value {
        serde_json::Value::Bool(b) => EvidenceValue::Bool(*b),
        serde_json::Value::Number(n) => {
            if let Some(u) = n.as_u64() {
                EvidenceValue::Int(u)
            } else {
                EvidenceValue::Float(n.as_f64().unwrap_or(0.0))
            }
        }
        serde_json::Value::String(s) => EvidenceValue::Text(s.clone()),
        other => EvidenceValue::Text(other.to_string()),
    }
}

pub(crate) fn usage_namespace_of(saw_type: bool, saw_value: bool) -> UsageNamespace {
    match (saw_type, saw_value) {
        (true, true) => UsageNamespace::Both,
        (true, false) => UsageNamespace::Type,
        (false, true) => UsageNamespace::Value,
        (false, false) => UsageNamespace::None,
    }
}

fn to_overlap_pair_structural(facts: OverlapPairFacts) -> OverlapPairStructuralInput {
    OverlapPairStructuralInput {
        left_key: facts.left_key,
        right_key: facts.right_key,
        assignability: facts
            .assignability
            .as_deref()
            .and_then(ConceptAssignability::parse),
        has_structure: facts.has_structure,
        left_data_like: facts.left_data_like,
        right_data_like: facts.right_data_like,
        left_error_like: facts.left_error_like,
        right_error_like: facts.right_error_like,
        left_property_count: facts.left_property_count,
        right_property_count: facts.right_property_count,
        shared_properties: facts.shared_properties,
        compatible_shared_properties: facts.compatible_shared_properties,
        left_only_properties: facts.left_only_properties,
        right_only_properties: facts.right_only_properties,
    }
}

fn build_ownership_declarations(
    snapshot: &WorkspaceSnapshot,
) -> BTreeMap<String, BTreeMap<String, OwnershipDeclarationInput>> {
    snapshot
        .ownership_declarations
        .iter()
        .map(|(file, file_decls)| {
            let mapped: BTreeMap<String, OwnershipDeclarationInput> = file_decls
                .declarations
                .iter()
                .map(|(name, decl)| {
                    (
                        name.clone(),
                        OwnershipDeclarationInput {
                            bodied_members: decl.bodied_members.as_ref().map(|members| {
                                members
                                    .iter()
                                    .map(|m| OwnershipClassMemberInput {
                                        end_line: m.end_line,
                                        kind: m.kind.clone(),
                                        name: m.name.clone(),
                                        start_line: m.start_line,
                                    })
                                    .collect()
                            }),
                            contract_like: decl.contract_like,
                            end_line: decl.end_line,
                            kind: decl.kind.clone(),
                            name: decl.name.clone(),
                            start_line: decl.start_line,
                        },
                    )
                })
                .collect();
            (file.clone(), mapped)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use spyglass_core::config::AnalysisPolicy;
    use spyglass_core::surface::pressure::StructuralPressureKind;
    use spyglass_core::surface::profile::ArchitecturalProfileSignal;

    use crate::model::{AnalyzeOptions, SpyglassSdk};
    use crate::vfs::{GitHistoryInput, MemoryFs};

    #[test]
    fn bridges_structural_pressure_concentration_and_evolutionary_static_evidence() {
        let git_log = concat!(
            "\x011111111\02026-01-10T10:00:00Z\0alice@example.com\0",
            "\n10\t2\tpackages/shared/src/index.ts\0",
            "5\t1\tpackages/leaf/src/index.ts\0",
            "\x012222222\02026-01-12T10:00:00Z\0bob@example.com\0",
            "\n8\t1\tpackages/shared/src/index.ts\0",
            "4\t0\tpackages/leaf/src/index.ts\0",
            "\x013333333\02026-01-14T10:00:00Z\0carol@example.com\0",
            "\n12\t3\tpackages/shared/src/index.ts\0",
            "6\t2\tpackages/leaf/src/index.ts\0",
        );

        let fs = MemoryFs::new("/pressure-repo")
            .with_git_history(GitHistoryInput {
                log: git_log.to_owned(),
                shallow: false,
                tracked_files: None,
            })
            .with_file(
                "package.json",
                r#"{"name":"pressure-repo","private":true,"workspaces":["packages/*"]}"#,
            )
            .with_file(
                "tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler","target":"ES2022","strict":false}}"#,
            )
            .with_file(
                "packages/shared/package.json",
                r#"{"name":"@acme/shared","private":true,"exports":{".":"./src/index.ts"}}"#,
            )
            .with_file(
                "packages/shared/src/index.ts",
                "export function coreA(): number { return 1; }\nexport function coreB(): number { return 2; }\n",
            )
            .with_file(
                "packages/leaf/package.json",
                r#"{"name":"@acme/leaf","private":true,"exports":{".":"./src/index.ts"}}"#,
            )
            .with_file(
                "packages/leaf/src/index.ts",
                "import { coreA, coreB } from '@acme/shared';\nexport function runLeaf(): number { return coreA() + coreB() + coreA(); }\n",
            )
            .with_file(
                "packages/app/package.json",
                r#"{"name":"@acme/app","private":true,"exports":{".":"./src/index.ts"}}"#,
            )
            .with_file(
                "packages/app/src/index.ts",
                "import { coreA } from '@acme/shared';\nexport function runApp(): number { return coreA() + coreA(); }\n",
            );

        let mut policy = AnalysisPolicy::default();
        policy.structural_pressure.centralization_min_fan_in = 2;
        policy
            .structural_pressure
            .centralization_min_incoming_references = 2;
        policy
            .structural_pressure
            .centralization_min_destination_concentration = 0.5;
        policy.evolutionary_pressure.min_commits = 1;
        policy.evolutionary_pressure.min_package_commits = 1;
        policy
            .evolutionary_pressure
            .low_evolution_max_cross_package_rate = 1.0;
        policy.architectural_profiles.leaf_min_fan_out = 1;

        let options = AnalyzeOptions {
            policy,
            include_internals: false,
            analyzed_at: Some("2026-01-15T00:00:00Z".to_owned()),
            ..AnalyzeOptions::default()
        };

        let model = SpyglassSdk::new()
            .analyze(&fs, &options)
            .expect("analyze pressure workspace");

        let shared = model.surface("@acme/shared").expect("@acme/shared report");
        let cent = shared
            .structural_pressure
            .signals
            .iter()
            .find(|s| s.kind == StructuralPressureKind::CentralizationPressure)
            .expect("centralization pressure signal across multiple consumers");
        assert!(!cent.evidence.is_empty());

        let evo_json =
            serde_json::to_value(&shared.evolutionary_pressure).expect("serialize evo pressure");
        let has_static_evidence =
            evo_json["reinforced"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|item| {
                    item["staticEvidence"]
                        .as_array()
                        .is_some_and(|arr| !arr.is_empty())
                })
                || evo_json["tensions"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|item| {
                        item["evidence"]["static"]
                            .as_array()
                            .is_some_and(|arr| !arr.is_empty())
                    });
        assert!(has_static_evidence, "expected static evidence: {evo_json}");

        let leaf = model.surface("@acme/leaf").expect("@acme/leaf report");
        let leaf_sig = leaf
            .architectural_profile
            .target
            .signals
            .iter()
            .find(|s| s.signal == ArchitecturalProfileSignal::LeafLike)
            .expect("leaf-like architectural profile signal");
        assert!(!leaf_sig.evidence.is_empty());
    }
}
