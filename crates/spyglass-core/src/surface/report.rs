use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::concepts::inventory::ConceptInventoryReport;
use crate::concepts::locality::ConceptBehavioralLocalityReport;
use crate::concepts::overlap::ConceptOverlapReport;
use crate::concepts::ownership::ConceptOwnershipReport;
use crate::concepts::recentering::ConceptRecenteringReport;
use crate::config::policy::ANALYSIS_POLICY_VERSION;
use crate::discovery::{FileKind, ModuleRole};
use crate::evolution::churn::ChurnReport;
use crate::evolution::coupling::ChangeCouplingReport;
use crate::evolution::hotspots::FileHotspot;
use crate::evolution::pressure::EvolutionaryPressureReport;
use crate::evolution::radius::ChangeRadiusReport;
use crate::ordering::share;
use crate::surface::boundary_interactions::{BoundaryInteractionReport, ConsumerModuleUsage};
use crate::surface::dependencies::SurfaceDependencies;
use crate::surface::gravity::GravityMetrics;
use crate::surface::opportunities::{IneligibleOperation, Opportunity};
use crate::surface::pressure::StructuralPressureResult;
use crate::surface::profile::ArchitecturalProfileSignal;

pub const SURFACE_REPORT_SCHEMA_VERSION: u32 = 35;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SurfaceTarget {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub boundary_type: String,
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SurfaceAnchor {
    pub target: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SurfaceSummary {
    pub declared_surface_ratio: f64,
    pub export_utilization: f64,
    pub externally_used_symbols: usize,
    pub external_surface_ratio: f64,
    pub module_exported_symbols: usize,
    pub module_only_exports: usize,
    pub package_public_symbols: usize,
    pub total_symbols: usize,
    pub unused_external_exports: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SurfaceSymbol {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub declaration_file: String,
    pub exported: bool,
    pub package_public: bool,
    pub external_references: usize,
    pub external_import_sites: usize,
    pub external_files: Vec<String>,
    pub external_packages: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub consumer_module_usage: Vec<ConsumerModuleUsage>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SurfaceOperatorSummary {
    pub kind: String,
    pub opportunities: usize,
    pub plans: usize,
    pub executable: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SurfaceLocalComplexity {
    pub functions: Vec<serde_json::Value>,
    pub summary: serde_json::Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SurfaceModuleGravity {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<ModuleRole>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_kind: Option<FileKind>,
    pub fan_in: usize,
    pub fan_out: usize,
    pub transitive_dependencies: usize,
    pub transitive_dependents: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SurfaceReport {
    pub policy_version: u32,
    pub schema_version: u32,
    pub target: SurfaceTarget,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor: Option<SurfaceAnchor>,
    pub summary: SurfaceSummary,
    pub symbols: Vec<SurfaceSymbol>,
    pub dependencies: SurfaceDependencies,
    pub dependency_gravity: BTreeMap<String, GravityMetrics>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dependency_gravity_population: Option<usize>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub module_gravity: Vec<SurfaceModuleGravity>,
    pub architectural_profile: Vec<ArchitecturalProfileSignal>,
    pub boundary_interactions: BoundaryInteractionReport,
    pub structural_pressure: StructuralPressureResult,
    pub local_complexity: SurfaceLocalComplexity,
    pub opportunities: Vec<Opportunity>,
    pub ineligible_operations: Vec<IneligibleOperation>,
    pub plans: Vec<serde_json::Value>,
    pub operators: Vec<SurfaceOperatorSummary>,
    pub churn: ChurnReport,
    pub hotspots: Vec<FileHotspot>,
    pub change_coupling: ChangeCouplingReport,
    pub change_radius: ChangeRadiusReport,
    pub evolutionary_pressure: EvolutionaryPressureReport,
    pub concept_inventory: ConceptInventoryReport,
    pub concept_overlap: ConceptOverlapReport,
    pub concept_ownership: ConceptOwnershipReport,
    pub concept_behavioral_locality: ConceptBehavioralLocalityReport,
    pub recentering_candidates: ConceptRecenteringReport,
}

#[must_use]
pub fn compute_surface_summary(symbols: &[SurfaceSymbol]) -> SurfaceSummary {
    let total_symbols = symbols.len();
    let module_exported_symbols = symbols.iter().filter(|s| s.exported).count();
    let package_public_symbols = symbols.iter().filter(|s| s.package_public).count();
    let externally_used_symbols = symbols
        .iter()
        .filter(|s| s.package_public && (s.external_references + s.external_import_sites > 0))
        .count();

    SurfaceSummary {
        declared_surface_ratio: share(package_public_symbols, total_symbols),
        export_utilization: share(externally_used_symbols, package_public_symbols),
        externally_used_symbols,
        external_surface_ratio: share(externally_used_symbols, total_symbols),
        module_exported_symbols,
        module_only_exports: module_exported_symbols.saturating_sub(package_public_symbols),
        package_public_symbols,
        total_symbols,
        unused_external_exports: package_public_symbols.saturating_sub(externally_used_symbols),
    }
}

#[derive(Debug, Clone)]
pub struct AssembleSurfaceReportInput {
    pub target: SurfaceTarget,
    pub anchor: Option<SurfaceAnchor>,
    pub symbols: Vec<SurfaceSymbol>,
    pub dependencies: SurfaceDependencies,
    pub dependency_gravity: BTreeMap<String, GravityMetrics>,
    pub module_gravity: Vec<SurfaceModuleGravity>,
    pub architectural_profile: Vec<ArchitecturalProfileSignal>,
    pub boundary_interactions: BoundaryInteractionReport,
    pub structural_pressure: StructuralPressureResult,
    pub local_complexity: SurfaceLocalComplexity,
    pub opportunities: Vec<Opportunity>,
    pub ineligible_operations: Vec<IneligibleOperation>,
    pub plans: Vec<serde_json::Value>,
    pub operators: Vec<SurfaceOperatorSummary>,
    pub churn: ChurnReport,
    pub hotspots: Vec<FileHotspot>,
    pub change_coupling: ChangeCouplingReport,
    pub change_radius: ChangeRadiusReport,
    pub evolutionary_pressure: EvolutionaryPressureReport,
    pub concept_inventory: ConceptInventoryReport,
    pub concept_overlap: ConceptOverlapReport,
    pub concept_ownership: ConceptOwnershipReport,
    pub concept_behavioral_locality: ConceptBehavioralLocalityReport,
    pub recentering_candidates: ConceptRecenteringReport,
}

#[must_use]
pub fn assemble_surface_report(input: AssembleSurfaceReportInput) -> SurfaceReport {
    let summary = compute_surface_summary(&input.symbols);
    SurfaceReport {
        policy_version: ANALYSIS_POLICY_VERSION,
        schema_version: SURFACE_REPORT_SCHEMA_VERSION,
        target: input.target,
        anchor: input.anchor,
        summary,
        symbols: input.symbols,
        dependencies: input.dependencies,
        dependency_gravity: input.dependency_gravity,
        dependency_gravity_population: None,
        module_gravity: input.module_gravity,
        architectural_profile: input.architectural_profile,
        boundary_interactions: input.boundary_interactions,
        structural_pressure: input.structural_pressure,
        local_complexity: input.local_complexity,
        opportunities: input.opportunities,
        ineligible_operations: input.ineligible_operations,
        plans: input.plans,
        operators: input.operators,
        churn: input.churn,
        hotspots: input.hotspots,
        change_coupling: input.change_coupling,
        change_radius: input.change_radius,
        evolutionary_pressure: input.evolutionary_pressure,
        concept_inventory: input.concept_inventory,
        concept_overlap: input.concept_overlap,
        concept_ownership: input.concept_ownership,
        concept_behavioral_locality: input.concept_behavioral_locality,
        recentering_candidates: input.recentering_candidates,
    }
}

#[cfg(test)]
mod tests {
    use rustc_hash::FxHashMap;

    use super::*;
    use crate::concepts::inventory::{ConceptInventoryPolicy, build_concept_inventory};
    use crate::concepts::locality::{
        BehavioralLocalityPolicy, ConceptBehavioralLocalityInput,
        analyze_concept_behavioral_locality,
    };
    use crate::concepts::overlap::{
        ConceptOverlapPolicy, analyze_concept_overlap, generate_overlap_pairs,
    };
    use crate::concepts::ownership::{
        ConceptOwnershipInput, ConceptOwnershipPolicy, analyze_concept_ownership,
    };
    use crate::concepts::recentering::{
        ConceptRecenteringPolicy, RecenteringCandidateInput, analyze_concept_recentering_candidates,
    };
    use crate::config::policy::AnalysisPolicy;
    use crate::evolution::churn::{
        EvolutionTarget, GitHistory, GitHistoryUnavailableReason, WorkspaceModuleGraph,
        analyze_churn,
    };
    use crate::evolution::coupling::analyze_change_coupling;
    use crate::evolution::pressure::{
        EvolutionaryPressureInput, HotspotReportInput, analyze_evolutionary_pressure,
    };
    use crate::evolution::radius::analyze_change_radius;
    use crate::surface::boundary_interactions::{
        BoundaryInteractionInput, analyze_boundary_interactions,
    };
    use crate::surface::gravity::{DirectedGraph, measure_gravity};
    use crate::surface::pressure::{
        ArchitecturalIntentProfile, StructuralPressureInput, analyze_structural_pressure,
    };

    #[test]
    fn assembles_complete_surface_report_schema_v35_with_all_fields() {
        let policy = AnalysisPolicy::default();
        let symbols = vec![
            SurfaceSymbol {
                id: "packages/core/src/index.ts#Foo".to_owned(),
                name: "Foo".to_owned(),
                kind: "interface".to_owned(),
                declaration_file: "packages/core/src/index.ts".to_owned(),
                exported: true,
                package_public: true,
                external_references: 2,
                external_import_sites: 1,
                external_files: vec!["packages/app/src/main.ts".to_owned()],
                external_packages: vec!["@acme/app".to_owned()],
                consumer_module_usage: vec![],
            },
            SurfaceSymbol {
                id: "packages/core/src/internal.ts#helper".to_owned(),
                name: "helper".to_owned(),
                kind: "function".to_owned(),
                declaration_file: "packages/core/src/internal.ts".to_owned(),
                exported: true,
                package_public: false,
                external_references: 0,
                external_import_sites: 0,
                external_files: vec![],
                external_packages: vec![],
                consumer_module_usage: vec![],
            },
        ];

        let target_evo = EvolutionTarget {
            package_name: Some("@acme/core".to_owned()),
            rel_path: "packages/core".to_owned(),
        };
        let history = GitHistory::Unavailable {
            reason: GitHistoryUnavailableReason::NotCollected,
        };
        let graph = WorkspaceModuleGraph::default();
        let churn = analyze_churn(&history, &target_evo, &policy.churn);
        let coupling = analyze_change_coupling(
            &history,
            &target_evo,
            &graph,
            &policy.change_coupling,
            &policy.history,
            None,
        );
        let radius = analyze_change_radius(
            &history,
            &target_evo,
            &graph,
            &policy.change_radius,
            &policy.history,
            None,
        );
        let boundary_interactions = analyze_boundary_interactions(
            &BoundaryInteractionInput {
                target: "@acme/core".to_owned(),
                package_public_symbols: 1,
                symbols: vec![],
                incoming: vec![],
                outgoing: vec![],
            },
            &[],
        );
        let structural_pressure = analyze_structural_pressure(
            &StructuralPressureInput {
                target_id: "@acme/core".to_owned(),
                intent: ArchitecturalIntentProfile::default(),
                package_public_symbols: 1,
                export_utilization: 1.0,
                unused_external_exports: 0,
                primary_consumer_package: Some("@acme/app".to_owned()),
                primary_consumer_share: Some(1.0),
                consumer_packages: 1,
                fan_in: 1,
                fan_out: 0,
                dependency_reach: 0.0,
                upstream_depth: 0,
                downstream_depth: 0,
                max_module_depth: 0,
                top_internal_module: None,
                branch_heavy_functions: 0,
                boundary_interactions: boundary_interactions.clone(),
            },
            &policy.structural_pressure,
        );
        let evolutionary_pressure = analyze_evolutionary_pressure(
            &EvolutionaryPressureInput {
                target: "@acme/core".to_owned(),
                primary_consumer: Some("@acme/app".to_owned()),
                gravity_modules: vec![],
                function_counts_by_file: FxHashMap::default(),
                leaf_profile_evidence: None,
                boundary_interactions: boundary_interactions.clone(),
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

        let concept_inventory = build_concept_inventory(
            "@acme/core",
            &[],
            &[],
            &[],
            &ConceptInventoryPolicy::default(),
        );
        let overlap_policy = ConceptOverlapPolicy::default();
        let overlap_plan = generate_overlap_pairs(
            "@acme/core",
            &[],
            &[],
            &concept_inventory,
            None,
            &overlap_policy,
        );
        let concept_overlap = analyze_concept_overlap(
            &overlap_plan,
            &concept_inventory,
            None,
            &[],
            &overlap_policy,
        );
        let empty_decls = BTreeMap::new();
        let empty_pkgs = FxHashMap::default();
        let empty_roles = FxHashMap::default();
        let concept_ownership = analyze_concept_ownership(
            &ConceptOwnershipInput {
                target: "@acme/core",
                inventory: &concept_inventory,
                overlap: &concept_overlap,
                declarations_by_file: &empty_decls,
                package_by_file: &empty_pkgs,
                architecture_signals: &[],
                anchor: None,
                temporal: None,
            },
            &ConceptOwnershipPolicy::default(),
        );
        let concept_behavioral_locality = analyze_concept_behavioral_locality(
            &ConceptBehavioralLocalityInput {
                target: "@acme/core",
                inventory: &concept_inventory,
                overlap: &concept_overlap,
                ownership: &concept_ownership,
                package_by_file: &empty_pkgs,
                module_edges: &[],
                module_roles: &empty_roles,
                anchor: None,
                temporal: None,
            },
            &BehavioralLocalityPolicy::default(),
        );
        let recentering_candidates = analyze_concept_recentering_candidates(
            &RecenteringCandidateInput {
                inventory: &concept_inventory,
                overlap: &concept_overlap,
                ownership: &concept_ownership,
                locality: &concept_behavioral_locality,
                boundary_interactions: &boundary_interactions,
                incoming_concentration: &[],
                anchors: &[],
            },
            &ConceptRecenteringPolicy::default(),
        );

        let gravity: BTreeMap<String, GravityMetrics> =
            measure_gravity(&DirectedGraph::new(["@acme/core"], []))
                .into_iter()
                .collect();

        let report = assemble_surface_report(AssembleSurfaceReportInput {
            target: SurfaceTarget {
                name: Some("@acme/core".to_owned()),
                boundary_type: "package".to_owned(),
                path: "packages/core".to_owned(),
            },
            anchor: None,
            symbols,
            dependencies: SurfaceDependencies {
                incoming: vec![],
                outgoing: vec![],
                consumer_packages: 0,
                dependency_packages: 0,
                average_symbol_distribution: 0.0,
                primary_consumer: None,
                shape_signals: vec![],
            },
            dependency_gravity: gravity,
            module_gravity: vec![],
            architectural_profile: vec![],
            boundary_interactions,
            structural_pressure,
            local_complexity: SurfaceLocalComplexity {
                functions: vec![],
                summary: serde_json::json!({}),
            },
            opportunities: vec![],
            ineligible_operations: vec![],
            plans: vec![],
            operators: vec![],
            churn,
            hotspots: vec![],
            change_coupling: coupling,
            change_radius: radius,
            evolutionary_pressure,
            concept_inventory,
            concept_overlap,
            concept_ownership,
            concept_behavioral_locality,
            recentering_candidates,
        });

        assert_eq!(report.schema_version, 35);
        assert_eq!(report.policy_version, ANALYSIS_POLICY_VERSION);
        assert_eq!(report.summary.total_symbols, 2);
        assert_eq!(report.summary.package_public_symbols, 1);
        assert_eq!(report.summary.externally_used_symbols, 1);
        assert_eq!(report.summary.module_only_exports, 1);

        let json = serde_json::to_value(&report).expect("serialize SurfaceReport");
        for key in [
            "policyVersion",
            "schemaVersion",
            "target",
            "summary",
            "symbols",
            "dependencies",
            "dependencyGravity",
            "architecturalProfile",
            "boundaryInteractions",
            "structuralPressure",
            "localComplexity",
            "opportunities",
            "ineligibleOperations",
            "plans",
            "operators",
            "churn",
            "hotspots",
            "changeCoupling",
            "changeRadius",
            "evolutionaryPressure",
            "conceptInventory",
            "conceptOverlap",
            "conceptOwnership",
            "conceptBehavioralLocality",
            "recenteringCandidates",
        ] {
            assert!(json.get(key).is_some(), "missing SurfaceReport key {key}");
        }
    }
}
