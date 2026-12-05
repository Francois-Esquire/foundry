use rustc_hash::FxHashSet;
use spyglass_core::discovery::{FileKind, classify_file};
use spyglass_core::surface::opportunities::ReductionOperation;
use spyglass_core::surface::report::{SurfaceAnchor, SurfaceSummary};

use super::dependencies::SurfaceDependenciesV35;
use super::opportunities::ReductionOpportunityV35;
use super::types::{
    FoldFileKindV35, PlanBoundaryFlowV35, PlanBoundaryV35, PlanConsequenceV35, PlanIntelligenceV35,
    PlanIntentV35, PlanRouteBurdenV35, PlanScaleFilesV35, PlanScaleImportsV35, PlanScaleSymbolsV35,
    PlanScaleV35, PlanSurfaceV35, PlannedChangeKindV35, PlannedChangeV35, ReductionPlanV35,
    StructuralDeltaV35,
};

fn ratio_or_null(numerator: usize, denominator: usize) -> Option<f64> {
    if denominator == 0 {
        None
    } else {
        Some(numerator as f64 / denominator as f64)
    }
}

pub(super) fn build_plan_intelligence_v35(
    plan: &ReductionPlanV35,
    summary: &SurfaceSummary,
    dependencies: &SurfaceDependenciesV35,
    opportunities: &[ReductionOpportunityV35],
    anchor: Option<&SurfaceAnchor>,
) -> PlanIntelligenceV35 {
    let scale = match plan {
        ReductionPlanV35::FoldPackage(p) => {
            let mut config = 0usize;
            let mut other = 0usize;
            let mut source = 0usize;
            let mut test = 0usize;
            for f in &p.files {
                match f.kind {
                    FoldFileKindV35::Config => config += 1,
                    FoldFileKindV35::Other => other += 1,
                    FoldFileKindV35::Source => source += 1,
                    FoldFileKindV35::Test => test += 1,
                }
            }
            PlanScaleV35 {
                files: PlanScaleFilesV35 {
                    config,
                    other,
                    source,
                    test,
                    total: p.files.len(),
                },
                imports: PlanScaleImportsV35 {
                    module_edges: p.boundary_usage.module_edges,
                    sites: p.boundary_usage.import_sites,
                },
                symbols: PlanScaleSymbolsV35 {
                    externally_used: summary.externally_used_symbols,
                    module_exported: summary.module_exported_symbols,
                    package_public: summary.package_public_symbols,
                    total: summary.total_symbols,
                },
            }
        }
        ReductionPlanV35::InternalizeSymbol(p) => {
            let rewrites: Vec<&PlannedChangeV35> = p
                .planned_changes
                .iter()
                .filter(|c| c.kind == PlannedChangeKindV35::RewriteImport)
                .collect();
            let importers: FxHashSet<&str> = rewrites.iter().map(|c| c.file.as_str()).collect();
            let route_files: FxHashSet<&str> =
                p.public_routes.iter().map(|r| r.file.as_str()).collect();
            let mut config = 0usize;
            let mut other = 0usize;
            let mut source = route_files.len();
            let mut test = 0usize;
            for file in &importers {
                if !route_files.contains(file) {
                    match classify_file(file) {
                        FileKind::Config => config += 1,
                        FileKind::Other => other += 1,
                        FileKind::Source | FileKind::Story => source += 1,
                        FileKind::Test => test += 1,
                    }
                }
            }
            PlanScaleV35 {
                files: PlanScaleFilesV35 {
                    config,
                    other,
                    source,
                    test,
                    total: config + other + source + test,
                },
                imports: PlanScaleImportsV35 {
                    module_edges: importers.len(),
                    sites: rewrites.len(),
                },
                symbols: PlanScaleSymbolsV35 {
                    externally_used: 0,
                    module_exported: 1,
                    package_public: 1,
                    total: 1,
                },
            }
        }
    };

    let consumed_surface_ratio = ratio_or_null(
        summary.externally_used_symbols,
        summary.package_public_symbols,
    );
    let unused_external_surface_ratio = ratio_or_null(
        summary.unused_external_exports,
        summary.package_public_symbols,
    );
    let surface = match plan {
        ReductionPlanV35::FoldPackage(p) => {
            let references: usize = p.consumed_surface.iter().map(|u| u.references).sum();
            PlanSurfaceV35 {
                consumed_surface_ratio,
                externally_used_symbols: summary.externally_used_symbols,
                module_exported_symbols: summary.module_exported_symbols,
                module_only_exports: summary.module_only_exports,
                package_public_symbols: summary.package_public_symbols,
                potentially_internalized_symbols: p.potentially_internalized.len(),
                public_routes: None,
                reference_density: Some(ratio_or_null(
                    references,
                    p.boundary_usage.consumed_symbols,
                )),
                unused_external_exports: summary.unused_external_exports,
                unused_external_surface_ratio,
            }
        }
        ReductionPlanV35::InternalizeSymbol(p) => {
            let unsupported_routes = p
                .planned_changes
                .iter()
                .filter(|c| c.kind == PlannedChangeKindV35::Unsupported)
                .count();
            PlanSurfaceV35 {
                consumed_surface_ratio,
                externally_used_symbols: summary.externally_used_symbols,
                module_exported_symbols: summary.module_exported_symbols,
                module_only_exports: summary.module_only_exports,
                package_public_symbols: summary.package_public_symbols,
                potentially_internalized_symbols: 1,
                public_routes: Some(PlanRouteBurdenV35 {
                    supported: p.public_routes.len().saturating_sub(unsupported_routes),
                    total: p.public_routes.len(),
                    unsupported: unsupported_routes,
                }),
                reference_density: None,
                unused_external_exports: summary.unused_external_exports,
                unused_external_surface_ratio,
            }
        }
    };

    let boundary = match plan {
        ReductionPlanV35::FoldPackage(p) => PlanBoundaryV35 {
            consumer_packages: dependencies.consumer_packages,
            dependency_packages: dependencies.dependency_packages,
            flow: Some(PlanBoundaryFlowV35 {
                cycle: p.cautions.iter().any(|c| c.reason == "dependency-cycle"),
                destination_to_source: !p.dependency_edges.is_empty(),
                source_to_destination: dependencies
                    .outgoing
                    .iter()
                    .any(|d| d.package == p.destination.package),
            }),
            import_sites_crossing_boundary: p.boundary_usage.import_sites,
            incoming_dependency_edges: dependencies.incoming.len(),
            module_edges_crossing_boundary: p.boundary_usage.module_edges,
            outgoing_dependency_edges: dependencies.outgoing.len(),
            package_boundaries_affected: 1,
        },
        ReductionPlanV35::InternalizeSymbol(_) => PlanBoundaryV35 {
            consumer_packages: dependencies.consumer_packages,
            dependency_packages: dependencies.dependency_packages,
            flow: None,
            import_sites_crossing_boundary: 0,
            incoming_dependency_edges: dependencies.incoming.len(),
            module_edges_crossing_boundary: 0,
            outgoing_dependency_edges: dependencies.outgoing.len(),
            package_boundaries_affected: 0,
        },
    };

    let consequence = match plan {
        ReductionPlanV35::FoldPackage(p) => p.predicted_delta,
        ReductionPlanV35::InternalizeSymbol(p) => PlanConsequenceV35 {
            certain: p.predicted_delta,
            potential: StructuralDeltaV35::default(),
        },
    };

    let mut reasons: FxHashSet<&str> = FxHashSet::default();
    let matching_opp = opportunities.iter().find(|entry| match plan {
        ReductionPlanV35::FoldPackage(p) => {
            entry.operation == ReductionOperation::FoldPackage
                && entry.subject.id == p.source.package
        }
        ReductionPlanV35::InternalizeSymbol(p) => {
            entry.operation == ReductionOperation::InternalizeSymbol
                && entry.subject.id == p.subject.id
        }
    });
    if let Some(opp) = matching_opp {
        for c in &opp.cautions {
            reasons.insert(c.reason.as_str());
        }
    }
    match plan {
        ReductionPlanV35::FoldPackage(p) => {
            for c in &p.cautions {
                reasons.insert(c.reason.as_str());
            }
        }
        ReductionPlanV35::InternalizeSymbol(p) => {
            for b in &p.blockers {
                reasons.insert(b.reason.as_str());
            }
        }
    }
    let intent = PlanIntentV35 {
        anchored: anchor.is_some(),
        anchors: anchor.map(|a| vec![a.clone()]).unwrap_or_default(),
        designed_exports: reasons.contains("designed-exports"),
        publishable: reasons.contains("publishable"),
    };

    PlanIntelligenceV35 {
        boundary,
        consequence,
        intent,
        scale,
        surface,
    }
}
