use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use spyglass_core::concepts::inventory::ConceptInventoryReport;
use spyglass_core::concepts::locality::ConceptBehavioralLocalityReport;
use spyglass_core::concepts::overlap::ConceptOverlapReport;
use spyglass_core::concepts::ownership::ConceptOwnershipReport;
use spyglass_core::concepts::recentering::ConceptRecenteringReport;
use spyglass_core::config::AnalysisPolicy;
use spyglass_core::evolution::churn::{ChurnReport, ModuleDependencyEdge, WorkspaceModuleGraph};
use spyglass_core::evolution::coupling::ChangeCouplingReport;
use spyglass_core::evolution::pressure::EvolutionaryPressureReport;
use spyglass_core::evolution::radius::ChangeRadiusReport;
use spyglass_core::surface::boundary_interactions::{BoundaryInteractionReport, UsageNamespace};
use spyglass_core::surface::gravity::GravityMetrics;
use spyglass_core::surface::opportunities::{OpportunityCaution, ReductionOperation};
use spyglass_core::surface::pressure::StructuralPressureResult;
use spyglass_core::surface::report::{SurfaceAnchor, SurfaceSummary, SurfaceTarget};
use spyglass_ts::types::{FileImportRecord, PackageLocalFacts, WorkspacePackageFacts};

use crate::discovery::DiscoveredPackage;

use super::complexity::LocalComplexityReportV35;
use super::dependencies::{SurfaceDependenciesV35, SymbolDependencyUsageV35};
use super::gravity::DependencyGravityReportV35;
use super::hotspots::HotspotReportV35;
use super::operators::OperatorSummaryV35;
use super::opportunities::{
    IneligibleOperationV35, ReductionEvidenceV35, ReductionOpportunityV35, ReductionSubjectV35,
};
use super::profile::ArchitecturalProfileReportV35;
use super::symbols::SurfaceSymbolV35;

pub struct SurfaceCoreInputV35<'a> {
    pub pkg: &'a DiscoveredPackage,
    pub all_packages: &'a [DiscoveredPackage],
    pub target: &'a SurfaceTarget,
    pub anchor: Option<&'a SurfaceAnchor>,
    pub churn: &'a ChurnReport,
    pub pkg_facts: Option<&'a WorkspacePackageFacts>,
    pub local_facts: Option<&'a PackageLocalFacts>,
    pub file_imports: Option<&'a BTreeMap<String, Vec<FileImportRecord>>>,
    pub workspace_files: Option<&'a BTreeMap<String, String>>,
    pub package_patterns: &'a [String],
    pub module_graph: &'a WorkspaceModuleGraph,
    pub package_gravity: &'a BTreeMap<String, GravityMetrics>,
    pub module_gravity: &'a BTreeMap<String, GravityMetrics>,
    pub policy: &'a AnalysisPolicy,
}

#[derive(Debug, Clone)]
pub struct SurfaceCoreFieldsV35 {
    pub symbols: Vec<SurfaceSymbolV35>,
    pub summary: SurfaceSummary,
    pub dependencies: SurfaceDependenciesV35,
    pub dependency_gravity: DependencyGravityReportV35,
    pub local_complexity: LocalComplexityReportV35,
    pub hotspots: HotspotReportV35,
    pub opportunities: Vec<ReductionOpportunityV35>,
    pub ineligible_operations: Vec<IneligibleOperationV35>,
    pub plans: Vec<ReductionPlanV35>,
    pub operators: Vec<OperatorSummaryV35>,
    pub architectural_profile: ArchitecturalProfileReportV35,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SurfaceReportV35 {
    pub policy_version: u32,
    pub schema_version: u32,
    pub target: SurfaceTarget,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor: Option<SurfaceAnchor>,
    pub architectural_profile: ArchitecturalProfileReportV35,
    pub boundary_interactions: BoundaryInteractionReport,
    pub change_coupling: ChangeCouplingReport,
    pub change_radius: ChangeRadiusReport,
    pub churn: ChurnReport,
    pub concept_behavioral_locality: ConceptBehavioralLocalityReport,
    pub concept_inventory: ConceptInventoryReport,
    pub concept_overlap: ConceptOverlapReport,
    pub concept_ownership: ConceptOwnershipReport,
    pub dependencies: SurfaceDependenciesV35,
    pub dependency_gravity: DependencyGravityReportV35,
    pub evolutionary_pressure: EvolutionaryPressureReport,
    pub hotspots: HotspotReportV35,
    pub ineligible_operations: Vec<IneligibleOperationV35>,
    pub local_complexity: LocalComplexityReportV35,
    pub operators: Vec<OperatorSummaryV35>,
    pub opportunities: Vec<ReductionOpportunityV35>,
    pub plans: Vec<ReductionPlanV35>,
    pub recentering_candidates: ConceptRecenteringReport,
    pub structural_pressure: StructuralPressureResult,
    pub summary: SurfaceSummary,
    pub symbols: Vec<SurfaceSymbolV35>,
}

spyglass_core::wire_enum! {
    pub enum PlanStatusV35 {
        Ready = "ready",
        Blocked = "blocked",
        Unsupported = "unsupported",
    }
}

spyglass_core::wire_enum! {
    pub enum PublicRouteKindV35 {
        NamedExport = "named-export",
        NamedReexport = "named-reexport",
        TypeExport = "type-export",
        SubpathExport = "subpath-export",
        StarExport = "star-export",
        Other = "other",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicExposureRouteV35 {
    pub chain: Vec<String>,
    pub entrypoint: String,
    pub exported_name: String,
    pub file: String,
    pub kind: PublicRouteKindV35,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub statement: Option<String>,
}

spyglass_core::wire_enum! {
    pub enum PlannedChangeKindV35 {
        RemovePublicExport = "remove-public-export",
        RewritePublicExport = "rewrite-public-export",
        MoveFile = "move-file",
        RewriteImport = "rewrite-import",
        InternalizeSurface = "internalize-surface",
        RemovePackageDependency = "remove-package-dependency",
        RemovePackageBoundary = "remove-package-boundary",
        UpdateProjectReference = "update-project-reference",
        ReviewConfig = "review-config",
        Unsupported = "unsupported",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlannedChangeV35 {
    pub description: String,
    pub file: String,
    pub kind: PlannedChangeKindV35,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanBlockerV35 {
    pub detail: String,
    pub reason: String,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructuralDeltaV35 {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exported_symbols: Option<isize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub externally_used_symbols: Option<isize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub files_moved: Option<isize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub import_sites_rewritten: Option<isize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package_boundaries: Option<isize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package_dependency_edges: Option<isize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_symbols: Option<isize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unused_external_exports: Option<isize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanPackageRefV35 {
    pub package: String,
    pub path: String,
}

spyglass_core::wire_enum! {
    pub enum FoldFileKindV35 {
        Source = "source",
        Test = "test",
        Config = "config",
        Other = "other",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FoldFileV35 {
    pub file: String,
    pub kind: FoldFileKindV35,
}

spyglass_core::wire_enum! {
    pub enum FoldResolutionV35 {
        Resolved = "resolved",
        Suggested = "suggested",
        Unresolved = "unresolved",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FoldDestinationV35 {
    pub package: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    pub resolution: FoldResolutionV35,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub directory: Option<String>,
}

spyglass_core::wire_enum! {
    pub enum PackageMetadataImpactKindV35 {
        SourceManifest = "source-manifest",
        SourceTsconfig = "source-tsconfig",
        ConsumerDependency = "consumer-dependency",
        ProjectReference = "project-reference",
        WorkspaceEntry = "workspace-entry",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageMetadataImpactV35 {
    pub detail: String,
    pub file: String,
    pub kind: PackageMetadataImpactKindV35,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FoldBoundaryUsageV35 {
    pub consumed_symbols: usize,
    pub import_sites: usize,
    pub module_edges: usize,
    pub usage_namespace: UsageNamespace,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanConsequenceV35 {
    pub certain: StructuralDeltaV35,
    pub potential: StructuralDeltaV35,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanScaleFilesV35 {
    pub config: usize,
    pub other: usize,
    pub source: usize,
    pub test: usize,
    pub total: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanScaleImportsV35 {
    pub module_edges: usize,
    pub sites: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanScaleSymbolsV35 {
    pub externally_used: usize,
    pub module_exported: usize,
    pub package_public: usize,
    pub total: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanScaleV35 {
    pub files: PlanScaleFilesV35,
    pub imports: PlanScaleImportsV35,
    pub symbols: PlanScaleSymbolsV35,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanRouteBurdenV35 {
    pub supported: usize,
    pub total: usize,
    pub unsupported: usize,
}

fn deserialize_double_option<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanSurfaceV35 {
    pub consumed_surface_ratio: Option<f64>,
    pub externally_used_symbols: usize,
    pub module_exported_symbols: usize,
    pub module_only_exports: usize,
    pub package_public_symbols: usize,
    pub potentially_internalized_symbols: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub public_routes: Option<PlanRouteBurdenV35>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_double_option"
    )]
    pub reference_density: Option<Option<f64>>,
    pub unused_external_exports: usize,
    pub unused_external_surface_ratio: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanBoundaryFlowV35 {
    pub cycle: bool,
    pub destination_to_source: bool,
    pub source_to_destination: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanBoundaryV35 {
    pub consumer_packages: usize,
    pub dependency_packages: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flow: Option<PlanBoundaryFlowV35>,
    pub import_sites_crossing_boundary: usize,
    pub incoming_dependency_edges: usize,
    pub module_edges_crossing_boundary: usize,
    pub outgoing_dependency_edges: usize,
    pub package_boundaries_affected: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanIntentV35 {
    pub anchored: bool,
    pub anchors: Vec<SurfaceAnchor>,
    pub designed_exports: bool,
    pub publishable: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanIntelligenceV35 {
    pub boundary: PlanBoundaryV35,
    pub consequence: PlanConsequenceV35,
    pub intent: PlanIntentV35,
    pub scale: PlanScaleV35,
    pub surface: PlanSurfaceV35,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InternalizeSymbolPlanV35 {
    pub blockers: Vec<PlanBlockerV35>,
    pub evidence: Vec<ReductionEvidenceV35>,
    pub fingerprint: String,
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub intelligence: Option<PlanIntelligenceV35>,
    pub operation: ReductionOperation,
    pub planned_changes: Vec<PlannedChangeV35>,
    pub predicted_delta: StructuralDeltaV35,
    pub preserved_behavior: Vec<String>,
    pub public_routes: Vec<PublicExposureRouteV35>,
    pub status: PlanStatusV35,
    pub subject: ReductionSubjectV35,
    pub target: PlanPackageRefV35,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FoldPackagePlanV35 {
    pub blockers: Vec<PlanBlockerV35>,
    pub boundary_usage: FoldBoundaryUsageV35,
    pub cautions: Vec<OpportunityCaution>,
    pub consumed_surface: Vec<SymbolDependencyUsageV35>,
    pub dependency_edges: Vec<ModuleDependencyEdge>,
    pub destination: FoldDestinationV35,
    pub evidence: Vec<ReductionEvidenceV35>,
    pub external_consumers: Vec<String>,
    pub files: Vec<FoldFileV35>,
    pub fingerprint: String,
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub intelligence: Option<PlanIntelligenceV35>,
    pub operation: ReductionOperation,
    pub package_metadata: Vec<PackageMetadataImpactV35>,
    pub planned_changes: Vec<PlannedChangeV35>,
    pub potentially_internalized: Vec<String>,
    pub predicted_delta: PlanConsequenceV35,
    pub source: PlanPackageRefV35,
    pub status: PlanStatusV35,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ReductionPlanV35 {
    InternalizeSymbol(Box<InternalizeSymbolPlanV35>),
    FoldPackage(Box<FoldPackagePlanV35>),
}

impl ReductionPlanV35 {
    #[must_use]
    pub const fn operation(&self) -> ReductionOperation {
        match self {
            Self::InternalizeSymbol(_) => ReductionOperation::InternalizeSymbol,
            Self::FoldPackage(_) => ReductionOperation::FoldPackage,
        }
    }

    #[must_use]
    pub const fn status(&self) -> PlanStatusV35 {
        match self {
            Self::InternalizeSymbol(p) => p.status,
            Self::FoldPackage(p) => p.status,
        }
    }

    #[must_use]
    pub fn blockers(&self) -> &[PlanBlockerV35] {
        match self {
            Self::InternalizeSymbol(p) => &p.blockers,
            Self::FoldPackage(p) => &p.blockers,
        }
    }
}
